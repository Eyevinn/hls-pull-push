/**
 * Serializable description of a fetcher, holding everything required to
 * reconstruct it after a service restart. A fetcher is fully reproducible from
 * these fields: the running plugin instance is not stored, it is re-derived
 * from `output` + `payload` via the registered plugin's
 * `createOutputDestination(payload, logger)`.
 */
export interface FetcherDescriptor {
  /** Generated id of the fetcher session. */
  sessionId: string;
  /** Human readable name of the fetcher. */
  name: string;
  /** Source HLS live stream URL to pull from. */
  url: string;
  /** Registered output plugin name used to push to. */
  output: string;
  /** Plugin-specific options object passed to `createOutputDestination`. */
  payload: Record<string, unknown>;
  /** Optional number of concurrent upload workers. */
  concurrency?: number;
  /** Optional live window size, in seconds. */
  windowSize?: number;
}

/**
 * Pluggable persistence abstraction for fetcher state. The interface is async
 * so a future network-backed implementation can satisfy it without any
 * signature changes. This library ships only the in-memory default; a concrete
 * network-backed key-value store is a deferred dependency/infra decision and is
 * intentionally left out here.
 */
export interface IFetcherStateStore {
  /** Persist (or overwrite) the descriptor for a fetcher. */
  add(descriptor: FetcherDescriptor): Promise<void>;
  /** Remove the descriptor for the given session id, if present. */
  remove(sessionId: string): Promise<void>;
  /** Return the descriptor for the given session id, or undefined if absent. */
  get(sessionId: string): Promise<FetcherDescriptor | undefined>;
  /** Return all stored fetcher descriptors. */
  list(): Promise<FetcherDescriptor[]>;
}

/**
 * Default in-memory implementation of {@link IFetcherStateStore}. State lives
 * only for the lifetime of the process, preserving the existing (non-persisted)
 * behaviour when no store is supplied.
 */
export class InMemoryFetcherStateStore implements IFetcherStateStore {
  private store: { [sessionId: string]: FetcherDescriptor } = {};

  async add(descriptor: FetcherDescriptor): Promise<void> {
    this.store[descriptor.sessionId] = descriptor;
  }

  async remove(sessionId: string): Promise<void> {
    delete this.store[sessionId];
  }

  async get(sessionId: string): Promise<FetcherDescriptor | undefined> {
    return this.store[sessionId];
  }

  async list(): Promise<FetcherDescriptor[]> {
    return Object.keys(this.store).map((sessionId) => this.store[sessionId]);
  }
}
