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
import {
  CmafTrackType,
  ICmafRepackageResult,
  TsToCmafRepackager
} from '../util/cmafRepackager';

const DEFAULT_FAIL_TIMEOUT = 5 * 1000;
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
    body?: Uint8Array | Buffer;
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
      try {
        // eslint-disable-next-line no-new
        new URL(ingestUrl.url);
      } catch (err) {
        throw new Error(
          "Payload parameter 'ingestUrls' contains an Invalid URL"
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
  private repackager: TsToCmafRepackager;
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
    this.repackager = deps.createRepackager
      ? deps.createRepackager()
      : new TsToCmafRepackager();
  }

  attachSessionId(id: string) {
    this.sessionId = id;
  }

  async uploadMediaPlaylist(opts: ILocalFileUpload): Promise<boolean> {
    try {
      const result = await this._uploadToAll(opts.fileName, opts.fileData);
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

  async uploadMediaSegment(opts: IRemoteFileUpload): Promise<boolean> {
    try {
      if (!opts.uri) {
        throw new Error('plugin only supports fetching remote files');
      }
      const segURI = opts.uri;
      this.logger.verbose(
        `(${this.sessionId}) Going to Fetch->${segURI}, repackage to CMAF and Upload as->${opts.fileName}`
      );
      const tsSegment = await this._fetchSource(segURI, this.failTimeoutMs);
      if (!tsSegment) {
        return false;
      }
      // Repackage the pulled MPEG-TS into CMAF (init + media fragment per
      // track). The init segment for a track is only returned the first time
      // the track is seen, so each init is uploaded exactly once.
      let repackaged: ICmafRepackageResult;
      try {
        repackaged = this.repackager.repackage(tsSegment);
      } catch (err) {
        this.logger.error(
          `(${this.sessionId}) Failed to repackage '${opts.fileName}' to CMAF: ${err.message}`
        );
        return false;
      }

      const base = stripExtension(opts.fileName);
      let ok = true;
      for (const init of repackaged.initSegments) {
        const name = this._cmafName(base, init.trackType, true);
        ok = (await this._uploadToAll(name, Buffer.from(init.data))) && ok;
      }
      for (const fragment of repackaged.fragments) {
        const name = this._cmafName(base, fragment.trackType, false);
        ok = (await this._uploadToAll(name, Buffer.from(fragment.data))) && ok;
      }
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

  private _cmafName(
    base: string,
    trackType: CmafTrackType,
    isInit: boolean
  ): string {
    return isInit
      ? `${base}-${trackType}-init.mp4`
      : `${base}-${trackType}.m4s`;
  }

  // Upload the same payload to every configured ingest endpoint, signing each
  // request with SigV4. Returns true only when every endpoint accepted it.
  private async _uploadToAll(fileName: string, body: Buffer): Promise<boolean> {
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
    body: Buffer,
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
