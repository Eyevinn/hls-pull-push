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
export { MediaStoreOutput } from './output_plugins/mediastore';
export { S3BucketOutput } from './output_plugins/s3bucket';
export { VoidOutput } from './output_plugins/void';

import api from './api';
import { IMediaStoreOutputOptions } from './output_plugins/mediastore';
import { IMediaPackageOutputOptions } from './output_plugins/mediapackage';
import { IS3BucketOutputOptions } from './output_plugins/s3bucket';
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
  | IS3BucketOutputOptions
  | IVoidOutputOptions
>;

export class HLSPullPush {
  private server: FastifyInstance;
  private PLUGINS: { [name: string]: IOutputPluginType };
  private SESSIONS: { [sessionId: string]: Session };
  private logger: ILogger;
  private fetcherStateStore: IFetcherStateStore;

  constructor(logger?: ILogger, fetcherStateStore?: IFetcherStateStore) {
    this.SESSIONS = {}; // in memory store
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
    this.SESSIONS[session.sessionId] = session;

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
    const session = this.SESSIONS[fetcherId];

    // Stop recording
    if (session.isActive()) {
      await session.StopHLSRecorder();
    }
    // Delete Session from store
    this.logger.info(
      `Deleting Fetcher Session [ ${fetcherId} ] from Session Storage`
    );
    delete this.SESSIONS[fetcherId];

    // Remove the persisted descriptor now that the session is deleted.
    await this.fetcherStateStore.remove(fetcherId);
  }

  isValidFetcher(fetcherId: string): boolean {
    return this.SESSIONS[fetcherId] ? true : false;
  }

  async getActiveFetchers() {
    // Remove any inactive sessions
    for (const sessionId of Object.keys(this.SESSIONS)) {
      if (this.SESSIONS[sessionId].isActive() === false) {
        delete this.SESSIONS[sessionId];
        // Keep persisted state from drifting away from live state.
        await this.fetcherStateStore.remove(sessionId);
      }
    }
    return Object.keys(this.SESSIONS).map((sessionId) =>
      this.SESSIONS[sessionId].toJSON()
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
