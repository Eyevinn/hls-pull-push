import {
  ILocalFileUpload,
  IOutputPlugin,
  IOutputPluginDest,
  IRemoteFileDeletion,
  IRemoteFileUpload
} from './interface';
import fetch from 'node-fetch';
import * as fs from 'fs';
import * as path from 'path';
import { AbortController } from 'abort-controller';
import { ILogger } from '../logger';

const DEFAULT_FAIL_TIMEOUT = 5 * 1000;
const MAX_RETRIES = 3;
const RETRY_DELAY = 1 * 1000;
const timer = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface IFileSystemOutputOptions {
  outputDir: string;
  subDir?: string;
  timeoutMs?: number;
}

export class FileSystemOutput
  implements IOutputPlugin<IFileSystemOutputOptions>
{
  createOutputDestination(
    opts: IFileSystemOutputOptions,
    logger: ILogger
  ): IOutputPluginDest {
    // verify opts
    if (!opts.outputDir) {
      throw new Error("Payload Missing 'outputDir' parameter");
    }
    return new FileSystemOutputDestination(opts, logger);
  }

  getPayloadSchema() {
    const payloadSchema = {
      type: 'object',
      description: 'Neccessary configuration data for filesystem output',
      properties: {
        outputDir: {
          description: 'Path to the local directory to write files to',
          type: 'string'
        },
        subDir: {
          description:
            'Optional subdirectory (relative to outputDir) to store files in',
          type: 'string'
        },
        timeoutMs: {
          description: 'Timeout for fetching source segments',
          type: 'number'
        }
      },
      example: {
        outputDir: '/tmp/hls-output',
        subDir: 'channel',
        timeoutMs: 5000
      },
      required: ['outputDir']
    };
    return payloadSchema;
  }
}

export class FileSystemOutputDestination implements IOutputPluginDest {
  private baseDir: string;
  private failTimeoutMs: number;
  private logger: ILogger;
  private sessionId?: string;

  constructor(opts: IFileSystemOutputOptions, logger: ILogger) {
    this.baseDir = path.resolve(opts.outputDir, opts.subDir || '');
    this.failTimeoutMs = opts.timeoutMs ? opts.timeoutMs : DEFAULT_FAIL_TIMEOUT;
    this.logger = logger;
  }

  attachSessionId(id: string) {
    this.sessionId = id;
  }

  async uploadMediaPlaylist(opts: ILocalFileUpload): Promise<boolean> {
    try {
      const result = await this._writeFile(opts.fileName, opts.fileData);
      if (!result) {
        this.logger.error(
          `(${this.sessionId}) [!]: Manifest (${opts.fileName}) Failed to write!`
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
      if (opts.uri) {
        const segURI = opts.uri;
        const fileName = opts.fileName;
        this.logger.verbose(
          `(${this.sessionId}) Going to Fetch->${segURI}, and Write as->${fileName}`
        );
        const result = await this._fetchAndWrite(
          segURI,
          fileName,
          this.failTimeoutMs
        );
        return result;
      } else {
        throw new Error('plugin only supports fetching remote files');
      }
    } catch (err) {
      this.logger.error(err);
      throw new Error('uploadMediaSegment Failed:' + err);
    }
  }

  async deleteMediaSegment(opts: IRemoteFileDeletion): Promise<boolean> {
    try {
      if (opts.fileName) {
        const result = await this._deleteFile(opts.fileName);
        this.logger.verbose(
          `(${this.sessionId}) File Deletion '${opts.fileName}' ${
            result ? 'successful' : 'failed'
          }`
        );
        return result;
      } else {
        throw new Error("plugin requires 'fileName' option");
      }
    } catch (err) {
      this.logger.error(err);
      throw new Error('deleteMediaSegment Failed:' + err);
    }
  }

  // .-----------------.
  // | PRIVATE METHODS |
  // '-----------------'

  /**
   * Resolve a requested file name against the configured base directory and
   * guard against path-traversal: manifest/segment names are influenced by the
   * (remote) source manifest, so a name such as `../../etc/passwd` must never
   * resolve outside `baseDir`. Throws if the resolved path escapes.
   */
  private _resolveWithinBase(fileName: string): string {
    const target = path.resolve(this.baseDir, fileName);
    const rel = path.relative(this.baseDir, target);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(
        `Refusing to write outside output directory: '${fileName}'`
      );
    }
    return target;
  }

  private async _writeFile(fileName: string, fileData: any): Promise<boolean> {
    try {
      const target = this._resolveWithinBase(fileName);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, fileData);
      this.logger.verbose(`[${this.sessionId}]: Wrote file: ${target}`);
      return true;
    } catch (err) {
      this.logger.error(
        `[${this.sessionId}]: [!] Problem occured when writing file: '${fileName}' to destination. Full Error: "${err}"`
      );
      return false;
    }
  }

  private async _deleteFile(fileName: string): Promise<boolean> {
    try {
      const target = this._resolveWithinBase(fileName);
      try {
        await fs.promises.unlink(target);
      } catch (err) {
        // Treat an already-absent file as a successful deletion.
        if (err.code !== 'ENOENT') {
          throw err;
        }
      }
      return true;
    } catch (err) {
      this.logger.error(
        `[${this.sessionId}]: [!] Problem occured when deleting file: '${fileName}'. Full Error: "${err}"`
      );
      return false;
    }
  }

  private async _fetchAndWrite(
    segURI: string,
    fileName: string,
    failTimeoutMs: number
  ): Promise<boolean> {
    let retryCount = 0;
    while (retryCount < MAX_RETRIES) {
      retryCount++;
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, failTimeoutMs);
      try {
        const response = await fetch(segURI, { signal: controller.signal });
        if (response.status >= 200 && response.status < 300) {
          const buffer = await response.buffer();
          clearTimeout(timeout);
          const result = await this._writeFile(fileName, buffer);
          return result;
        } else {
          this.logger.error(
            `(${
              this.sessionId
            }) Segment Unreachable! at ${segURI}. Returned code: ${
              response.status
            }. Retries left: [${MAX_RETRIES - retryCount + 1}]`
          );
          await timer(RETRY_DELAY);
        }
      } catch (err) {
        if (err.type === 'aborted') {
          this.logger.error(
            `(${this.sessionId}) Request Timeout for fetching (${failTimeoutMs}ms) ${segURI} (${retryCount})`
          );
        } else {
          this.logger.error(err);
        }
        return false;
      } finally {
        clearTimeout(timeout);
      }
    }
    this.logger.error(
      `(${this.sessionId}) Segment: '${fileName}' Write Failed!`
    );
    return false;
  }
}
