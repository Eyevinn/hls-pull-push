// ********************************************************************/
// Signed-request (AWS SigV4) output plugin for the newer channel
// generation of the AWS media packaging service.
// --------------------------------------------------------------------
// The sibling `mediapackage.ts` plugin authenticates to the OLDER channel
// generation with WebDAV Digest auth. The newer channel generation instead
// requires every ingest request to be AWS Signature Version 4 (SigV4) signed.
//
// Rather than hand-roll the canonical-request/string-to-sign/signing-key
// algorithm, this plugin delegates signing to the AWS SDK's `SignatureV4`
// signer and sources credentials from the standard AWS credential provider
// chain (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`
// / profiles / instance roles), so it stays in lockstep with the SDK.
//
// Pulled MPEG-TS media is repackaged into CMAF (fragmented-MP4) via the
// internal `util/cmafRepackager` module before being PUT to the ingest
// endpoint(s); the newer generation ingests CMAF rather than raw TS.
// ********************************************************************/
import {
  ILocalFileUpload,
  IOutputPlugin,
  IOutputPluginDest,
  IRemoteFileUpload
} from './interface';
import { SignatureV4 } from '@aws-sdk/signature-v4';
import { HttpRequest } from '@aws-sdk/protocol-http';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { Sha256 } from '@aws-crypto/sha256-js';
import fetch from 'node-fetch';
import { AbortController } from 'abort-controller';
import { ILogger } from '../logger';
import muxjs from 'mux.js';
import {
  ICmafMediaFragment,
  ICmafRepackageResult,
  TsToCmafRepackager
} from '../util/cmafRepackager';

const DEFAULT_FAIL_TIMEOUT = 5 * 1000;
// The CMAF video timeline mux.js produces is on the 90kHz clock, and the
// per-segment `baseMediaDecodeTime` is expressed in that same unit.
const VIDEO_TIMESCALE = 90000;
// Source container extensions this plugin repackages to CMAF. Everything else
// (already-fragmented audio, WebVTT subtitles, ...) is passed through verbatim.
const TS_EXTENSIONS = new Set(['ts', 'mpegts', 'm2ts']);
const MAX_RETRIES = 3;
const RETRY_DELAY = 1 * 1000;
// SigV4 signing name of the newer channel generation's ingest API. This is an
// identifier that MUST match the integration target, so it is named here; the
// capability is described generically elsewhere in this file.
const DEFAULT_SIGNING_SERVICE = 'mediapackagev2';
const timer = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface IMediaPackageV2IngestUrl {
  url: string;
}

export interface IMediaPackageV2OutputOptions {
  /** Ingest endpoint URL(s) of the channel to PUT signed CMAF requests to. */
  ingestUrls: IMediaPackageV2IngestUrl[];
  /** AWS region the SigV4 signature is scoped to. */
  region: string;
  /** Override the SigV4 signing service name (defaults to the ingest API). */
  serviceName?: string;
  /** Timeout for fetching source segments / uploading, in ms. */
  timeoutMs?: number;
}

/** A request carrying the headers the signer added (Authorization, x-amz-*). */
export interface ISignedRequest {
  headers: Record<string, string>;
}

/** Minimal signer contract: signs an HTTP request and returns a copy carrying
 * the SigV4 headers. Satisfied by the AWS SDK `SignatureV4`; narrowed here so a
 * unit test can inject a stub without pulling in the whole SDK surface. */
export interface IRequestSigner {
  sign(request: HttpRequest): Promise<ISignedRequest>;
}

export interface ISignerConfig {
  service: string;
  region: string;
  credentials: ReturnType<typeof defaultProvider>;
  sha256: typeof Sha256;
}

/** Minimal HTTP response shape consumed by this plugin. */
export interface IFetchResponse {
  status: number;
  statusText?: string;
  buffer?: () => Promise<Buffer>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: Uint8Array | Buffer | string;
    signal?: unknown;
  }
) => Promise<IFetchResponse>;

/** Seams for unit testing: inject a stub signer / credentials / HTTP layer /
 * repackager so the plugin can be exercised with no live endpoint or AWS
 * credentials. Defaults wire up the real AWS SDK signer + credential chain. */
export interface IMediaPackageV2OutputDeps {
  createSigner?: (config: ISignerConfig) => IRequestSigner;
  credentialsProvider?: ReturnType<typeof defaultProvider>;
  fetch?: FetchLike;
  createRepackager?: () => TsToCmafRepackager;
}

const contentTypeFor = (fileName: string): string => {
  if (fileName.match(/\.m4s$/)) {
    return 'video/iso.segment';
  } else if (fileName.match(/\.mp4$/)) {
    return 'video/mp4';
  } else if (fileName.match(/\.m3u8$/)) {
    return 'application/vnd.apple.mpegurl';
  }
  return 'application/octet-stream';
};

const stripExtension = (fileName: string): string =>
  fileName.replace(/\.[^./]+$/, '');

const extensionOf = (fileName: string): string => {
  const match = fileName.match(/\.([^./]+)$/);
  return match ? match[1].toLowerCase() : '';
};

// A media playlist (and the segment pipeline) names segments
// `<rendition>_<index>.<ext>`, e.g. `channel_1000_7.ts`. The rendition key is
// everything up to the trailing `_<index>`, so every segment of one rendition
// repackages against the same init / CMAF timeline. Falls back to the
// extension-stripped name when there is no `_<index>` suffix.
const renditionKeyOf = (fileName: string): string => {
  const match = fileName.match(/^(.*)_\d+\.[^./]+$/);
  return match ? match[1] : stripExtension(fileName);
};

// The CMAF init object is uploaded once per rendition and referenced from the
// rewritten playlist via `#EXT-X-MAP`, so both sides must derive the same name.
const initNameFor = (renditionKey: string): string => `${renditionKey}.mp4`;

type TrackKind = 'video' | 'audio' | 'other';
interface ITrackMeta {
  kind: TrackKind;
  timescale: number;
}

// Minimal shape of the (untyped) box tree `mux.js`'s inspector returns; only
// the fields this plugin reads are declared.
interface IMp4Box {
  type: string;
  boxes?: IMp4Box[];
  handlerType?: string;
  timescale?: number;
  trackId?: number;
  samples?: { duration?: number }[];
}

const inspectBoxes = (data: Uint8Array): IMp4Box[] =>
  muxjs.mp4.tools.inspect(Uint8Array.prototype.slice.call(data)) as IMp4Box[];

// Read each track's kind + timescale out of a CMAF init segment (moov) so the
// media timeline can be advanced in the correct units per track.
const parseInitTracks = (init: Uint8Array): Map<number, ITrackMeta> => {
  const tracks = new Map<number, ITrackMeta>();
  const moov = inspectBoxes(init).find((b) => b.type === 'moov');
  if (!moov || !moov.boxes) {
    return tracks;
  }
  for (const trak of moov.boxes.filter((b) => b.type === 'trak')) {
    const tkhd = (trak.boxes || []).find((b) => b.type === 'tkhd');
    const mdia = (trak.boxes || []).find((b) => b.type === 'mdia');
    if (!tkhd || !mdia || !mdia.boxes) {
      continue;
    }
    const mdhd = mdia.boxes.find((b) => b.type === 'mdhd');
    const hdlr = mdia.boxes.find((b) => b.type === 'hdlr');
    const kind: TrackKind =
      hdlr && hdlr.handlerType === 'vide'
        ? 'video'
        : hdlr && hdlr.handlerType === 'soun'
        ? 'audio'
        : 'other';
    tracks.set(tkhd.trackId, {
      kind,
      timescale: (mdhd && mdhd.timescale) || VIDEO_TIMESCALE
    });
  }
  return tracks;
};

// Sum the sample durations of every `trun` per track id across a CMAF fragment
// (a combined fragment carries a `moof` per track).
const sumFragmentTrackDurations = (
  fragment: Uint8Array
): Map<number, number> => {
  const durations = new Map<number, number>();
  for (const moof of inspectBoxes(fragment).filter((b) => b.type === 'moof')) {
    for (const traf of (moof.boxes || []).filter((b) => b.type === 'traf')) {
      const tfhd = (traf.boxes || []).find((b) => b.type === 'tfhd');
      const trun = (traf.boxes || []).find((b) => b.type === 'trun');
      if (!tfhd) {
        continue;
      }
      const sum =
        trun && trun.samples
          ? trun.samples.reduce((acc, s) => acc + (s.duration || 0), 0)
          : 0;
      durations.set(tfhd.trackId, (durations.get(tfhd.trackId) || 0) + sum);
    }
  }
  return durations;
};

// The amount (in the 90kHz video clock) to advance the next fragment's
// `baseMediaDecodeTime` by, so the per-rendition CMAF timeline stays continuous.
// The video track's durations are already on the 90kHz clock; an audio-only
// rendition is converted from its own timescale.
const segmentDuration90k = (
  fragments: ICmafMediaFragment[],
  trackInfo?: Map<number, ITrackMeta>
): number => {
  const durations = new Map<number, number>();
  for (const fragment of fragments) {
    for (const [id, sum] of sumFragmentTrackDurations(fragment.data)) {
      durations.set(id, (durations.get(id) || 0) + sum);
    }
  }
  if (trackInfo) {
    for (const [id, meta] of trackInfo) {
      if (meta.kind === 'video' && durations.has(id)) {
        return durations.get(id) as number;
      }
    }
  }
  let best = 0;
  for (const [id, sum] of durations) {
    const timescale =
      (trackInfo && trackInfo.get(id)?.timescale) || VIDEO_TIMESCALE;
    best = Math.max(best, (sum / timescale) * VIDEO_TIMESCALE);
  }
  return Math.round(best);
};

// Per-rendition CMAF state: its own repackager (so each rendition emits its own
// init with its own codec config), a continuous media timeline, and a cache of
// the init object so a failed init upload can be retried on a later segment.
interface IRenditionState {
  repackager: TsToCmafRepackager;
  nextBaseMediaDecodeTime: number;
  trackInfo?: Map<number, ITrackMeta>;
  pendingInits: Map<string, Buffer>;
  confirmedInits: Set<string>;
}

export class MediaPackageV2Output
  implements IOutputPlugin<IMediaPackageV2OutputOptions>
{
  createOutputDestination(
    opts: IMediaPackageV2OutputOptions,
    logger: ILogger
  ): IOutputPluginDest {
    // verify opts
    if (!opts.ingestUrls || opts.ingestUrls.length === 0) {
      throw new Error("Payload Missing 'ingestUrls' parameter");
    }
    if (!opts.region) {
      throw new Error("Payload Missing 'region' parameter");
    }
    opts.ingestUrls.forEach((ingestUrl) => {
      let parsed: URL;
      try {
        parsed = new URL(ingestUrl.url);
      } catch (err) {
        throw new Error(
          "Payload parameter 'ingestUrls' contains an Invalid URL"
        );
      }
      // Signed ingest is only meaningful over TLS; reject http:, file:, etc.
      if (parsed.protocol !== 'https:') {
        throw new Error(
          "Payload parameter 'ingestUrls' must use the https scheme"
        );
      }
      // A query/fragment on the ingest URL cannot be carried through the
      // per-object path joining below, and would otherwise be sent on the wire
      // but left out of the SigV4 canonical request, breaking the signature.
      if (parsed.search || parsed.hash) {
        throw new Error(
          "Payload parameter 'ingestUrls' must not contain a query string or fragment"
        );
      }
    });

    return new MediaPackageV2OutputDestination(opts, logger);
  }

  getPayloadSchema() {
    const payloadSchema = {
      type: 'object',
      description:
        'Neccessary configuration data for signed (SigV4) channel ingest output',
      properties: {
        ingestUrls: {
          description: 'Ingest endpoint URL(s) of the channel',
          type: 'array',
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'url to ingest endpoint' }
            },
            example: {
              url: 'https://xxxxx.ingest.xxxxx.amazonaws.com/in/v1/xxxxx/1/xxxxx/channel'
            },
            required: ['url']
          }
        },
        region: {
          description: 'AWS region the SigV4 signature is scoped to',
          type: 'string',
          example: 'eu-north-1'
        },
        serviceName: {
          description: 'Override the SigV4 signing service name',
          type: 'string'
        },
        timeoutMs: {
          description: 'Timeout for fetching source segments',
          type: 'number',
          example: 5000
        }
      },
      required: ['ingestUrls', 'region']
    };
    return payloadSchema;
  }
}

export class MediaPackageV2OutputDestination implements IOutputPluginDest {
  private ingestUrls: IMediaPackageV2IngestUrl[];
  private region: string;
  private failTimeoutMs: number;
  private logger: ILogger;
  private signer: IRequestSigner;
  private fetch: FetchLike;
  private createRepackager: () => TsToCmafRepackager;
  private renditionStates = new Map<string, IRenditionState>();
  private sessionId?: string;

  constructor(
    opts: IMediaPackageV2OutputOptions,
    logger: ILogger,
    deps: IMediaPackageV2OutputDeps = {}
  ) {
    this.ingestUrls = opts.ingestUrls;
    this.region = opts.region;
    this.failTimeoutMs = opts.timeoutMs ? opts.timeoutMs : DEFAULT_FAIL_TIMEOUT;
    this.logger = logger;

    const credentials = deps.credentialsProvider ?? defaultProvider();
    const createSigner =
      deps.createSigner ??
      ((config: ISignerConfig): IRequestSigner => {
        const sigV4 = new SignatureV4(config);
        // Narrow the SDK signer's overloaded `sign` to the request-signing one.
        return { sign: (request) => sigV4.sign(request) };
      });
    this.signer = createSigner({
      service: opts.serviceName ?? DEFAULT_SIGNING_SERVICE,
      region: opts.region,
      credentials,
      sha256: Sha256
    });

    this.fetch = deps.fetch ?? (fetch as unknown as FetchLike);
    // One repackager is created PER RENDITION (keyed by the segment file name),
    // not shared, so each rendition emits its own init with its own codec
    // config and keeps its own CMAF timeline. Default to a combined (muxed)
    // CMAF track so one source segment maps to exactly one `.m4s` object, which
    // the single per-rendition media playlist can reference 1:1.
    this.createRepackager =
      deps.createRepackager ?? (() => new TsToCmafRepackager({ remux: true }));
  }

  attachSessionId(id: string) {
    this.sessionId = id;
  }

  private _getRenditionState(renditionKey: string): IRenditionState {
    let state = this.renditionStates.get(renditionKey);
    if (!state) {
      state = {
        repackager: this.createRepackager(),
        nextBaseMediaDecodeTime: 0,
        pendingInits: new Map<string, Buffer>(),
        confirmedInits: new Set<string>()
      };
      this.renditionStates.set(renditionKey, state);
    }
    return state;
  }

  async uploadMediaPlaylist(opts: ILocalFileUpload): Promise<boolean> {
    try {
      // Segments the session names `<rendition>_<index>.ts` are repackaged and
      // uploaded as CMAF `.m4s` + a per-rendition `.mp4` init, so the playlist
      // that references them is rewritten to agree (point at the `.m4s` objects
      // and declare the init via `#EXT-X-MAP`). Non-TS playlists (raw audio,
      // subtitles) and the multivariant playlist carry no `.ts` references and
      // pass through untouched.
      const fileData =
        typeof opts.fileData === 'string'
          ? this._rewritePlaylist(opts.fileData)
          : opts.fileData;
      const result = await this._uploadToAll(opts.fileName, fileData);
      if (!result) {
        this.logger.error(
          `(${this.sessionId}) [!]: Manifest (${opts.fileName}) Failed to upload!`
        );
      }
      return result;
    } catch (err) {
      this.logger.error(err);
      throw new Error('uploadMediaPlaylist Failed:' + err);
    }
  }

  // Rewrite a media playlist so its segment references and init reference match
  // the CMAF objects this plugin actually uploads: `<rendition>_<i>.ts` becomes
  // `<rendition>_<i>.m4s`, and a single `#EXT-X-MAP` for the rendition's init is
  // inserted before the first segment. A playlist with no `.ts` references
  // (multivariant, raw-audio, subtitle) is returned unchanged.
  private _rewritePlaylist(playlist: string): string {
    const tsRef = /([^\s"',]+?)_(\d+)\.ts\b/g;
    let renditionKey: string | undefined;
    const rewritten = playlist.replace(tsRef, (_match, prefix, index) => {
      if (renditionKey === undefined) {
        renditionKey = prefix;
      }
      return `${prefix}_${index}.m4s`;
    });
    if (renditionKey === undefined) {
      return playlist;
    }
    if (/#EXT-X-MAP:/.test(rewritten)) {
      return rewritten;
    }
    const mapTag = `#EXT-X-MAP:URI="${initNameFor(renditionKey)}"`;
    const lines = rewritten.split('\n');
    const firstSegmentTag = lines.findIndex((line) =>
      line.startsWith('#EXTINF')
    );
    if (firstSegmentTag === -1) {
      return rewritten;
    }
    lines.splice(firstSegmentTag, 0, mapTag);
    return lines.join('\n');
  }

  async uploadMediaSegment(opts: IRemoteFileUpload): Promise<boolean> {
    try {
      if (!opts.uri) {
        throw new Error('plugin only supports fetching remote files');
      }
      const segURI = opts.uri;
      const sourceSegment = await this._fetchSource(segURI, this.failTimeoutMs);
      if (!sourceSegment) {
        return false;
      }

      // Only MPEG-TS is repackaged to CMAF. Already-fragmented audio, WebVTT
      // subtitles, etc. are passed through verbatim under their original name,
      // so the repackager's "no elementary streams" error on e.g. `.vtt` never
      // turns a good segment into a failed upload (which the session would then
      // react to by dropping segments).
      if (!TS_EXTENSIONS.has(extensionOf(opts.fileName))) {
        this.logger.verbose(
          `(${this.sessionId}) Going to Fetch->${segURI} and pass through (no CMAF repackage) as->${opts.fileName}`
        );
        return await this._uploadToAll(opts.fileName, sourceSegment);
      }

      this.logger.verbose(
        `(${this.sessionId}) Going to Fetch->${segURI}, repackage to CMAF and Upload as->${opts.fileName}`
      );
      const renditionKey = renditionKeyOf(opts.fileName);
      const state = this._getRenditionState(renditionKey);

      // Repackage against this rendition's own init + continuous timeline. The
      // base decode time advances per segment so each fragment's `tfdt` is
      // ordered and appendable, rather than every fragment starting at 0.
      let repackaged: ICmafRepackageResult;
      try {
        repackaged = state.repackager.repackage(sourceSegment, {
          baseMediaDecodeTime: state.nextBaseMediaDecodeTime
        });
      } catch (err) {
        this.logger.error(
          `(${this.sessionId}) Failed to repackage '${opts.fileName}' to CMAF: ${err.message}`
        );
        return false;
      }

      // Cache each init the first (and only) time the repackager emits it, and
      // learn the track layout so the timeline can be advanced correctly.
      for (const init of repackaged.initSegments) {
        state.pendingInits.set(
          initNameFor(renditionKey),
          Buffer.from(init.data)
        );
        if (!state.trackInfo) {
          state.trackInfo = parseInitTracks(init.data);
        }
      }

      let ok = true;
      // (Re)attempt every init that has not yet been accepted by all endpoints
      // BEFORE uploading the fragment, so a failed init PUT is retried on a
      // later segment instead of leaving subsequent fragments without an init.
      for (const [initName, initData] of state.pendingInits) {
        if (state.confirmedInits.has(initName)) {
          continue;
        }
        const accepted = await this._uploadToAll(initName, initData);
        if (accepted) {
          state.confirmedInits.add(initName);
        } else {
          ok = false;
        }
      }

      const fragmentName = `${stripExtension(opts.fileName)}.m4s`;
      for (const fragment of repackaged.fragments) {
        ok =
          (await this._uploadToAll(fragmentName, Buffer.from(fragment.data))) &&
          ok;
      }

      // Advance the timeline by this segment's media duration regardless of
      // upload success, so the per-rendition CMAF timeline stays continuous.
      state.nextBaseMediaDecodeTime += segmentDuration90k(
        repackaged.fragments,
        state.trackInfo
      );

      if (!ok) {
        this.logger.error(
          `(${this.sessionId}) Segment: '${opts.fileName}' Upload Failed!`
        );
      }
      return ok;
    } catch (err) {
      this.logger.error(err);
      throw new Error('uploadMediaSegment Failed:' + err);
    }
  }

  // Upload the same payload to every configured ingest endpoint, signing each
  // request with SigV4. Returns true only when every endpoint accepted it.
  private async _uploadToAll(
    fileName: string,
    body: Buffer | string
  ): Promise<boolean> {
    let ok = true;
    for (let i = 0; i < this.ingestUrls.length; i++) {
      const result = await this._signAndUpload(
        this.ingestUrls[i].url,
        fileName,
        body,
        this.failTimeoutMs
      );
      if (!result) {
        this.logger.error(
          `(${this.sessionId}) Upload Failed! Endpoint [${i + 1}/${
            this.ingestUrls.length
          }] did not accept '${fileName}'`
        );
      } else {
        this.logger.verbose(
          `(${this.sessionId}) Upload Successful! Endpoint [${i + 1}/${
            this.ingestUrls.length
          }] accepted '${fileName}'`
        );
      }
      ok = ok && result;
    }
    return ok;
  }

  private async _signAndUpload(
    endpoint: string,
    fileName: string,
    body: Buffer | string,
    failTimeoutMs: number
  ): Promise<boolean> {
    const target = new URL(
      `${endpoint.replace(/\/+$/, '')}/${fileName.replace(/^\/+/, '')}`
    );
    let retryCount = 0;
    while (retryCount < MAX_RETRIES) {
      retryCount++;
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, failTimeoutMs);
      try {
        const request = new HttpRequest({
          method: 'PUT',
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port ? Number(target.port) : undefined,
          path: target.pathname,
          headers: {
            host: target.host,
            'content-type': contentTypeFor(fileName)
          },
          body
        });
        const signed = await this.signer.sign(request);
        const response = await this.fetch(target.toString(), {
          method: 'PUT',
          headers: signed.headers as Record<string, string>,
          body,
          signal: controller.signal
        });
        clearTimeout(timeout);
        if (response.status >= 200 && response.status < 300) {
          return true;
        }
        this.logger.error(
          `(${this.sessionId}) Ingest rejected '${fileName}' at ${
            target.host
          }. Returned code: ${response.status}. Retries left: [${
            MAX_RETRIES - retryCount
          }]`
        );
        await timer(RETRY_DELAY);
      } catch (err) {
        if (err.type === 'aborted') {
          this.logger.error(
            `(${this.sessionId}) Request Timeout for uploading (${failTimeoutMs}ms) ${fileName} (${retryCount})`
          );
        } else {
          this.logger.error(err);
        }
        return false;
      } finally {
        clearTimeout(timeout);
      }
    }
    return false;
  }

  private async _fetchSource(
    segURI: string,
    failTimeoutMs: number
  ): Promise<Buffer | undefined> {
    let retryCount = 0;
    while (retryCount < MAX_RETRIES) {
      retryCount++;
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, failTimeoutMs);
      try {
        const response = await this.fetch(segURI, {
          method: 'GET',
          signal: controller.signal
        });
        if (response.status >= 200 && response.status < 300) {
          const buffer = response.buffer ? await response.buffer() : undefined;
          clearTimeout(timeout);
          return buffer;
        }
        this.logger.error(
          `(${
            this.sessionId
          }) Segment Unreachable! at ${segURI}. Returned code: ${
            response.status
          }. Retries left: [${MAX_RETRIES - retryCount}]`
        );
        await timer(RETRY_DELAY);
      } catch (err) {
        if (err.type === 'aborted') {
          this.logger.error(
            `(${this.sessionId}) Request Timeout for fetching (${failTimeoutMs}ms) ${segURI} (${retryCount})`
          );
        } else {
          this.logger.error(err);
        }
        return undefined;
      } finally {
        clearTimeout(timeout);
      }
    }
    this.logger.error(
      `(${this.sessionId}) Source segment: '${segURI}' Fetch Failed!`
    );
    return undefined;
  }
}
