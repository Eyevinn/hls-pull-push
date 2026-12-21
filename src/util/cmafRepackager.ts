// ********************************************************************/
// TS -> CMAF repackaging module
// --------------------------------------------------------------------
// Converts pulled MPEG-TS media into CMAF (fragmented-MP4) tracks that are
// suitable for live media ingest: one initialization segment (ftyp + moov)
// per track plus a media fragment (moof + mdat) per source segment.
//
// This module is intentionally DECOUPLED from transport/auth. It takes the
// raw bytes already produced by the segment pipeline (see
// `util/handleSegments.ts`) and returns in-memory CMAF buffers. A future
// output plugin is expected to own the actual upload/windowing (see the
// MPEG-TS output plugins under `output_plugins/` for the transport shape).
//
// The heavy lifting (demuxing the transport stream and generating ISO BMFF
// boxes) is delegated to `mux.js`, the maintained video.js transmuxer, rather
// than hand-rolling bitstream parsing. See the PR for the dependency rationale.
// ********************************************************************/
import muxjs from 'mux.js';

/** CMAF track types this module can emit. `combined` is only produced when
 * audio and video are remuxed into a single track. */
export type CmafTrackType = 'video' | 'audio' | 'combined';

/** A CMAF initialization segment (ftyp + moov) for a single track. */
export interface ICmafInitSegment {
  trackType: CmafTrackType;
  data: Uint8Array;
}

/** A CMAF media fragment (moof + mdat) for a single track. */
export interface ICmafMediaFragment {
  trackType: CmafTrackType;
  data: Uint8Array;
  /** Decode time (in the track's timescale) of the first sample, read back
   * from the fragment's `tfdt` box. `undefined` if it could not be parsed. */
  baseMediaDecodeTime?: number;
}

/** Result of repackaging a single MPEG-TS segment. */
export interface ICmafRepackageResult {
  /** Initialization segment(s) produced for this call. When used via
   * {@link TsToCmafRepackager} these are only populated the first time a given
   * track is seen, so an ingest consumer uploads each init exactly once. */
  initSegments: ICmafInitSegment[];
  /** Media fragment(s) produced for this source segment. */
  fragments: ICmafMediaFragment[];
}

export interface ICmafRepackagerOptions {
  /**
   * When `true`, audio and video are muxed into a single combined CMAF track.
   * Defaults to `false` so each elementary stream becomes its own CMAF track,
   * matching how live CMAF ingest models separate renditions.
   */
  remux?: boolean;
  /**
   * When `true`, the source MPEG-TS timestamps are preserved instead of being
   * rebased to zero. Useful when the caller relies on the original program
   * timeline to drive `baseMediaDecodeTime`.
   */
  keepOriginalTimestamps?: boolean;
}

export interface IRepackageSegmentOptions {
  /**
   * Decode time (in the track timescale, 90kHz for video) written into the
   * produced fragment's `tfdt`. A streaming consumer advances this per source
   * segment to keep a continuous fragment timeline.
   */
  baseMediaDecodeTime?: number;
}

/** Thrown when the input could not be repackaged into CMAF. */
export class CmafRepackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CmafRepackageError';
  }
}

const toUint8Array = (input: Uint8Array | ArrayBuffer | Buffer): Uint8Array => {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  throw new CmafRepackageError(
    'Unsupported input type: expected a Buffer, Uint8Array or ArrayBuffer'
  );
};

// Defensive copy so callers own a buffer that mux.js will not mutate/reuse.
const copy = (data: Uint8Array): Uint8Array =>
  Uint8Array.prototype.slice.call(data);

/** Read the `baseMediaDecodeTime` back out of a produced CMAF fragment by
 * walking moof > traf > tfdt. Exposed so a consumer can chain fragments. */
export const readBaseMediaDecodeTime = (
  fragment: Uint8Array | ArrayBuffer | Buffer
): number | undefined => {
  const bytes = toUint8Array(fragment);
  const moof = muxjs.mp4.tools.findBox(bytes, ['moof'])[0];
  if (!moof) {
    return undefined;
  }
  const traf = muxjs.mp4.tools.findBox(moof, ['traf'])[0];
  if (!traf) {
    return undefined;
  }
  const tfdt = muxjs.mp4.tools.findBox(traf, ['tfdt'])[0];
  if (!tfdt) {
    return undefined;
  }
  return muxjs.mp4.tools.parseTfdt(tfdt).baseMediaDecodeTime;
};

/**
 * Repackage a single MPEG-TS segment into CMAF init + media fragment(s).
 *
 * This is a stateless, one-shot helper: it always returns the init segment(s)
 * alongside the media fragment(s). For a streaming pull (where the init only
 * needs to be emitted once per track), use {@link TsToCmafRepackager}.
 */
export const repackageTsToCmaf = (
  tsSegment: Uint8Array | ArrayBuffer | Buffer,
  repackagerOptions: ICmafRepackagerOptions = {},
  segmentOptions: IRepackageSegmentOptions = {}
): ICmafRepackageResult => {
  const input = toUint8Array(tsSegment);
  if (input.byteLength === 0) {
    throw new CmafRepackageError('Cannot repackage an empty segment');
  }

  const transmuxer = new muxjs.mp4.Transmuxer({
    remux: repackagerOptions.remux ?? false,
    keepOriginalTimestamps: repackagerOptions.keepOriginalTimestamps ?? false,
    baseMediaDecodeTime: segmentOptions.baseMediaDecodeTime ?? 0
  });

  const transmuxed: ICmafRepackageResult = { initSegments: [], fragments: [] };
  let caught: Error | undefined;
  transmuxer.on('error', (err) => {
    caught = err instanceof Error ? err : new Error(String(err));
  });
  transmuxer.on('data', (segment) => {
    const trackType = segment.type as CmafTrackType;
    transmuxed.initSegments.push({
      trackType,
      data: copy(segment.initSegment)
    });
    const data = copy(segment.data);
    transmuxed.fragments.push({
      trackType,
      data,
      baseMediaDecodeTime: readBaseMediaDecodeTime(data)
    });
  });

  // mux.js runs its pipeline synchronously on flush(), so all 'data' events
  // have fired by the time flush() returns.
  transmuxer.push(input);
  transmuxer.flush();

  if (caught) {
    throw new CmafRepackageError(`Transmuxing failed: ${caught.message}`);
  }
  if (transmuxed.fragments.length === 0) {
    throw new CmafRepackageError(
      'No elementary streams were found in the input; is it a valid MPEG-TS segment?'
    );
  }
  return transmuxed;
};

/**
 * Stateful wrapper around {@link repackageTsToCmaf} for a continuous pull.
 *
 * Feed source MPEG-TS segments in order via {@link TsToCmafRepackager.repackage}.
 * The initialization segment for each track is returned only the first time
 * that track is seen, so an ingest consumer uploads each init exactly once and
 * then appends media fragments. The caller supplies `baseMediaDecodeTime` per
 * segment (derived from the HLS segment durations) to keep the CMAF timeline
 * continuous, preserving parity with the existing pipeline's windowing model.
 */
export class TsToCmafRepackager {
  private readonly options: ICmafRepackagerOptions;
  private readonly emittedInit = new Set<CmafTrackType>();

  constructor(options: ICmafRepackagerOptions = {}) {
    this.options = options;
  }

  repackage(
    tsSegment: Uint8Array | ArrayBuffer | Buffer,
    segmentOptions: IRepackageSegmentOptions = {}
  ): ICmafRepackageResult {
    const result = repackageTsToCmaf(tsSegment, this.options, segmentOptions);
    const initSegments = result.initSegments.filter((init) => {
      if (this.emittedInit.has(init.trackType)) {
        return false;
      }
      this.emittedInit.add(init.trackType);
      return true;
    });
    return { initSegments, fragments: result.fragments };
  }

  /** Forget which init segments have been emitted (e.g. on a stream restart). */
  reset(): void {
    this.emittedInit.clear();
  }
}
