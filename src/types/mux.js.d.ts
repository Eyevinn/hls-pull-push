// Minimal ambient type declarations for the parts of `mux.js` used by the
// TS-to-CMAF repackager. `mux.js` does not ship its own types and there is no
// published `@types/mux.js` package, so we declare only the small surface we
// actually consume (the MPEG-TS -> fMP4 transmuxer plus a couple of box tools).
declare module 'mux.js' {
  export interface ITransmuxerOptions {
    /**
     * Mux audio and video into a single combined fMP4 segment. When `false`
     * the transmuxer emits one segment per elementary stream (separate CMAF
     * tracks), which is the shape live CMAF ingest expects.
     */
    remux?: boolean;
    /** Keep the source MPEG-TS timestamps instead of rebasing them to zero. */
    keepOriginalTimestamps?: boolean;
    /** Decode time (in track timescale) written into the first fragment. */
    baseMediaDecodeTime?: number;
  }

  export interface ITransmuxedSegment {
    /** `combined` when remuxing, otherwise the elementary stream type. */
    type: 'video' | 'audio' | 'combined';
    /** ISO BMFF initialization segment (ftyp + moov) for the track. */
    initSegment: Uint8Array;
    /** ISO BMFF media fragment(s) (moof + mdat). */
    data: Uint8Array;
    info?: Record<string, unknown>;
  }

  export interface ITransmuxer {
    on(event: 'data', handler: (segment: ITransmuxedSegment) => void): void;
    on(event: string, handler: (arg: unknown) => void): void;
    push(bytes: Uint8Array): void;
    flush(): void;
    setBaseMediaDecodeTime(time: number): void;
  }

  export interface ITransmuxerConstructor {
    new (options?: ITransmuxerOptions): ITransmuxer;
  }

  export interface IParsedBox {
    type: string;
    size: number;
    [key: string]: unknown;
  }

  export interface IMp4Tools {
    inspect(bytes: Uint8Array): IParsedBox[];
    findBox(bytes: Uint8Array, path: string[]): Uint8Array[];
    parseTfdt(data: Uint8Array): {
      version: number;
      baseMediaDecodeTime: number;
    };
  }

  export interface IMuxjs {
    mp4: {
      Transmuxer: ITransmuxerConstructor;
      tools: IMp4Tools;
    };
  }

  const muxjs: IMuxjs;
  export default muxjs;
}
