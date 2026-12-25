import fastify, { FastifyInstance } from 'fastify';
import { Session } from './util/session';
import {
  IFetcherStateStore,
  InMemoryFetcherStateStore
} from './util/fetcherStateStore';
import { AbstractLogger, ILogger } from './logger';
export { ILogger } from './logger';
export {
  FetcherDescriptor,
  IFetcherStateStore,
  InMemoryFetcherStateStore
} from './util/fetcherStateStore';
export { MediaPackageOutput } from './output_plugins/mediapackage';
export { MediaPackageV2Output } from './output_plugins/mediapackagev2';
export { MediaStoreOutput } from './output_plugins/mediastore';
export { S3BucketOutput } from './output_plugins/s3bucket';
export { FileSystemOutput } from './output_plugins/filesystem';
export { VoidOutput } from './output_plugins/void';
export {
  TsToCmafRepackager,
  repackageTsToCmaf,
  readBaseMediaDecodeTime,
  CmafRepackageError
} from './util/cmafRepackager';
export {
  CmafTrackType,
  ICmafInitSegment,
  ICmafMediaFragment,
  ICmafRepackageResult,
  ICmafRepackagerOptions,
  IRepackageSegmentOptions
} from './util/cmafRepackager';

import api from './api';
import { IMediaStoreOutputOptions } from './output_plugins/mediastore';
import { IMediaPackageOutputOptions } from './output_plugins/mediapackage';
import { IMediaPackageV2OutputOptions } from './output_plugins/mediapackagev2';
import { IS3BucketOutputOptions } from './output_plugins/s3bucket';
import { IFileSystemOutputOptions } from './output_plugins/filesystem';
import { IVoidOutputOptions } from './output_plugins/void';

import fastifySwagger from 'fastify-swagger';
import fastifyCors from 'fastify-cors';
import { IOutputPlugin, IOutputPluginDest } from './output_plugins/interface';

export interface IDestPayload {
  destination: string;
  username: string;
  password: string;
}

export type IOutputPluginType = IOutputPlugin<
  | IMediaStoreOutputOptions
  | IMediaPackageOutputOptions
  | IMediaPackageV2OutputOptions
  | IS3BucketOutputOptions
  | IFileSystemOutputOptions
  | IVoidOutputOptions
>;

export class HLSPullPush {
  private server: FastifyInstance;
  private PLUGINS: { [name: string]: IOutputPluginType };
  private SESSIONS: Map<string, Session>;
  private logger: ILogger;
  private fetcherStateStore: IFetcherStateStore;

  constructor(logger?: ILogger, fetcherStateStore?: IFetcherStateStore) {
    this.SESSIONS = new Map(); // in memory store
    this.PLUGINS = {};
    this.logger = logger || new AbstractLogger();
    // Pluggable persistence for fetcher state. Defaults to an in-memory store
    // so behaviour is unchanged when no store is supplied.
    this.fetcherStateStore =
      fetcherStateStore || new InMemoryFetcherStateStore();

    this.server = fastify({ ignoreTrailingSlash: true });
    this.server.register(fastifySwagger, {
      routePrefix: '/api/docs',
      swagger: {
        info: {
          title: 'Pull Push Service API',
          description:
            'Service that pulls from HLS live stream and pushes to Plugin Destination',
          version: '0.1.0'
        },
        tags: [{ name: 'fetcher', description: 'Fetcher related end-points' }]
      },
      exposeRoute: true
    });
    this.server.register(fastifyCors, {});
    this.server.get('/', async () => {
      return 'OK\n';
    });
  }

  async startFetcher({
    name,
    url,
    destPlugin,
    destPluginName,
    payload,
    concurrency,
    windowSize
  }: {
    name: string;
    url: string;
    destPlugin: IOutputPluginDest;
    destPluginName: string;
    payload: Record<string, unknown>;
    concurrency?: number;
    windowSize?: number;
  }): Promise<string> {
    // Create new session
    const session = new Session({
      name,
      url,
      plugin: destPlugin,
      dest: destPluginName,
      concurrency,
      windowSize
    });

    // Wait for the source multivariant manifest to be available before the
    // recorder starts pulling. Rejects (and the session is not stored) if the
    // manifest never becomes available within the configured timeout.
    await session.start();

    // Store Hls recorder in dictionary in-memory
    this.SESSIONS.set(session.sessionId, session);

    // Persist the fetcher descriptor so the set of running fetchers is always
    // reflected in the state store.
    await this.fetcherStateStore.add({
      sessionId: session.sessionId,
      name,
      url,
      output: destPluginName,
      payload,
      concurrency,
      windowSize
    });

    this.logger.info(`New Fetcher Session Created, id:[${session.sessionId}]`);
    return session.sessionId;
  }

  async stopFetcher(fetcherId: string) {
    const session = this.SESSIONS.get(fetcherId);

    // Stop recording
    if (session.isActive()) {
      await session.StopHLSRecorder();
    }
    // Delete Session from store
    this.logger.info(
      `Deleting Fetcher Session [ ${fetcherId} ] from Session Storage`
    );
    this.SESSIONS.delete(fetcherId);

    // Remove the persisted descriptor now that the session is deleted.
    await this.fetcherStateStore.remove(fetcherId);
  }

  isValidFetcher(fetcherId: string): boolean {
    return this.SESSIONS.has(fetcherId);
  }

  async getActiveFetchers() {
    // Remove any inactive sessions
    for (const [sessionId, session] of this.SESSIONS) {
      if (session.isActive() === false) {
        this.SESSIONS.delete(sessionId);
        // Keep persisted state from drifting away from live state.
        await this.fetcherStateStore.remove(sessionId);
      }
    }
    return Array.from(this.SESSIONS.values()).map((session) =>
      session.toJSON()
    );
  }

  registerPlugin(name: string, plugin: IOutputPluginType): void {
    if (!this.PLUGINS[name]) {
      this.PLUGINS[name] = plugin;
    }
    this.logger.info(`Registered output plugin '${name}'`);
  }

  getPluginFor(name: string): IOutputPluginType {
    try {
      const result = this.PLUGINS[name];
      if (!result) {
        this.logger.info(
          `Requested Plugin:'${name}' Not Found Amongst Registered Plugins: [${Object.keys(
            this.PLUGINS
          )}]`
        );
        return null;
      }
      return result;
    } catch (err) {
      console.error(err);
    }
  }

  getRegisteredPlugins(): IOutputPluginType[] {
    return Object.keys(this.PLUGINS).map((name) => this.PLUGINS[name]);
  }

  getLogger(): ILogger {
    return this.logger;
  }

  getFetcherStateStore(): IFetcherStateStore {
    return this.fetcherStateStore;
  }

  /**
   * Restore and restart every fetcher that was persisted before the service
   * last stopped. Must be called AFTER all output plugins have been registered
   * (e.g. just before `listen`) so each descriptor's plugin can be resolved by
   * name. The construction mirrors the POST /fetcher handler in `api.ts`:
   * resolve the plugin by its stored `output` name, re-create the output
   * destination from `payload`, then restart via `startFetcher`.
   *
   * Per-descriptor failures (unknown plugin, destination re-creation throwing)
   * are logged and skipped — and the stale descriptor is dropped so it is not
   * retried on every startup — so one bad descriptor never aborts the whole
   * restore.
   */
  async restoreFetchers(): Promise<void> {
    const descriptors = await this.fetcherStateStore.list();
    for (const descriptor of descriptors) {
      try {
        // Get Plugin from register if valid
        const requestedPlugin: IOutputPluginType = this.getPluginFor(
          descriptor.output
        );
        if (!requestedPlugin) {
          this.logger.error(
            `Cannot restore fetcher '${descriptor.name}' [${descriptor.sessionId}]: unsupported plugin type '${descriptor.output}', skipping`
          );
          // Drop the stale descriptor so it is not retried on every startup.
          await this.fetcherStateStore.remove(descriptor.sessionId);
          continue;
        }

        // Generate instance of plugin destination
        const outputDest: IOutputPluginDest =
          requestedPlugin.createOutputDestination(
            descriptor.payload,
            this.logger
          );

        const sessionId = await this.startFetcher({
          name: descriptor.name,
          url: descriptor.url,
          destPlugin: outputDest,
          destPluginName: descriptor.output,
          payload: descriptor.payload,
          concurrency: descriptor.concurrency,
          windowSize: descriptor.windowSize
        });
        outputDest.attachSessionId(sessionId);

        // The restarted fetcher persisted itself under a fresh session id, so
        // drop the old descriptor to keep the store from accumulating orphans.
        await this.fetcherStateStore.remove(descriptor.sessionId);

        this.logger.info(
          `Restored fetcher '${descriptor.name}' as new session [${sessionId}]`
        );
      } catch (err) {
        this.logger.error(
          `Failed to restore fetcher '${descriptor.name}' [${descriptor.sessionId}]: ${err}`
        );
        // Skip and drop the offending descriptor; continue with the rest.
        await this.fetcherStateStore.remove(descriptor.sessionId);
      }
    }
  }

  listen(port) {
    this.server.register(api, { instance: this, prefix: '/api/v1' });
    this.server.listen(port, '0.0.0.0', (err, address) => {
      if (err) {
        throw err;
      }
      this.logger.info(`HLSPullPush Service listening at ${address}`);
    });
  }
}
