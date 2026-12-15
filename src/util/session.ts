import uuid from 'uuid/v4';
import clone from 'clone';
import {
  HLSRecorder,
  ISegments,
  PlaylistType,
  Segment
} from '@eyevinn/hls-recorder';
import { promise as fastq } from 'fastq';
import type { queueAsPromised } from 'fastq';
import { GetOnlyNewestSegments, ReplaceSegmentURLs } from './handleSegments';
import {
  GenerateAudioM3U8,
  GenerateMediaM3U8,
  GenerateSubtitleM3U8
} from '@eyevinn/hls-recorder/dist/util/manifest_generator.js';
import fetch from 'node-fetch';
import { AbortController } from 'abort-controller';
import Debug from 'debug';
import { IOutputPluginDest } from '../output_plugins/interface';
const debug = Debug('hls-pull-push');

const HLSRECORDER_RESTART_ON_ERROR =
  process.env.HLSRECORDER_RESTART_ON_ERROR === 'true';
const DEFAULT_LIVE_WINDOW_SIZE =
  parseInt(process.env.DEFAULT_LIVE_WINDOW_SIZE) || 2 * 60; // 120 seconds
const REMOVED_SEGMENT_TTL =
  parseInt(process.env.REMOVED_SEGMENT_TTL) || 1 * 60 * 1000; // 60 seconds
// How long (ms) to keep polling the source for a valid multivariant (master)
// manifest before giving up, and how often (ms) to poll in the meantime.
const WAIT_FOR_MASTER_MANIFEST_TIMEOUT =
  parseInt(process.env.WAIT_FOR_MASTER_MANIFEST_TIMEOUT) || 60 * 1000; // 60 seconds
const WAIT_FOR_MASTER_MANIFEST_INTERVAL =
  parseInt(process.env.WAIT_FOR_MASTER_MANIFEST_INTERVAL) || 2 * 1000; // 2 seconds

type ManifestTask = {
  fileName: string;
  fileData: string;
};

type SegmentTask = {
  uri: string;
  fileName: string;
};

type SegmentRemovalTask = {
  fileName: string;
};

type TrackMapper = {
  [key: string]: string;
};

interface IRemovedSegment {
  segmentFileName: string;
  timeOfRemoval: number;
}

export let extraTracksMapper: TrackMapper = {};
export function getMapperKey(type: string, g: string, l: string): string {
  return `${type === 'audio' ? 'a:::' : 's:::'}${g}:::${l}`;
}

export class Session {
  sessionId: string;
  created: string;
  hlsrecorder: HLSRecorder;
  active: boolean;
  collectedSegments: ISegments;
  targetWindowSize: number;
  currentWindowSize: number;
  concurrentWorkers?: number;
  sourceTargetDuration?: number;
  sourcePrevMseq?: number;
  atFirstIncrement: boolean;
  cookieJar?: string;
  sourceIsEvent: boolean;
  sourceURL: string;
  name: string;
  destination: string;
  masterM3U8?: string;
  m3u8Queue: queueAsPromised<ManifestTask>;
  segQueue: queueAsPromised<SegmentTask>;
  segRemovalQueue?: queueAsPromised<SegmentRemovalTask>;
  outputDestination: IOutputPluginDest;
  m3uPlaylistData: { mseq: number; dseq: number; targetDur: number };
  eventQueue: any[];
  eventQueueHasStopped: boolean;
  segmentGraveyard: IRemovedSegment[];

  constructor(params: {
    name: string;
    url: string;
    plugin: IOutputPluginDest;
    dest: string;
    concurrency?: number;
    windowSize?: number;
  }) {
    this.sessionId = uuid();
    this.created = new Date().toISOString();
    this.atFirstIncrement = true;
    this.sourceIsEvent = false;
    this.cookieJar = null;
    this.destination = params.dest;
    this.sourceURL = params.url;
    this.name = params.name;
    this.targetWindowSize = params.windowSize ? params.windowSize : -1;
    this.currentWindowSize = 0;
    this.hlsrecorder = new HLSRecorder(this.sourceURL, {
      recordDuration: -1,
      windowSize: this.targetWindowSize || -1,
      vod: true
    });
    if (params.concurrency) {
      this.concurrentWorkers = params.concurrency;
    } else {
      this.concurrentWorkers =
        parseInt(process.env.DEFAULT_UPLOAD_CONCURRENCY) || 16;
    }
    this.outputDestination = params.plugin;
    this.active = true;
    this.sourcePrevMseq = 0;
    this.collectedSegments = {
      video: {},
      audio: {},
      subtitle: {}
    };
    this.m3uPlaylistData = {
      mseq: 0,
      dseq: 0,
      targetDur: 0
    };
    this.segmentGraveyard = [];
    this.eventQueue = [];
    this.eventQueueHasStopped = true;
    // Init queue workers, one for segments, one for manifests
    this.m3u8Queue = fastq(
      this.outputDestination.uploadMediaPlaylist.bind(this.outputDestination),
      this.concurrentWorkers
    );
    this.segQueue = fastq(
      this.outputDestination.uploadMediaSegment.bind(this.outputDestination),
      this.concurrentWorkers
    );
    if (this.outputDestination.deleteMediaSegment) {
      this.segRemovalQueue = fastq(
        this.outputDestination.deleteMediaSegment.bind(this.outputDestination),
        this.concurrentWorkers
      );
    }
    // .-------------------------------------------.
    // |   Processing new recorder segment items   |
    // '-------------------------------------------'
    this.hlsrecorder.on('mseq-increment', async (data) => {
      // When stopped, either by 'StopHLSRecorder' or by Event content,
      // the Session will be set to inactive
      if (this.isActive()) {
        const dataCopy = clone(data);
        this.eventQueue.push(dataCopy);
        if (this.eventQueueHasStopped) {
          await this._RunEventQueue();
        }
      } else {
        debug(
          `[${this.sessionId}]: Event ignored due to Session being inactive`
        );
      }
    });

    this.hlsrecorder.on('error', async (err) => {
      debug(`[${this.sessionId}]: Error from HLS Recorder! ${err}`);
      if (HLSRECORDER_RESTART_ON_ERROR) {
        this.StopHLSRecorder();
      } else {
        const timer = (ms: number): Promise<void> => {
          return new Promise((res) => setTimeout(res, ms));
        };
        debug(`[${this.sessionId}]: Restarting HLS Recorder! ${err}`);
        await this.hlsrecorder.stop();
        await timer(2000);
        this.hlsrecorder.start();
      }
    });
  }

  /**
   * Waits for the source multivariant (master) manifest to be available and
   * then starts pulling/pushing. Resolves once the recorder has been started,
   * or rejects if the manifest never becomes available within the configured
   * timeout. When the manifest is immediately available this returns after a
   * single successful poll, preserving the previous start-immediately behavior.
   */
  async start(): Promise<void> {
    await this._waitForMultivariantManifest();
    // Start Recording the HLS stream
    this.hlsrecorder.start();
  }

  isActive(): boolean {
    return this.active;
  }

  async StopHLSRecorder(): Promise<void> {
    if (this.hlsrecorder) {
      try {
        await this.hlsrecorder.stop();
        this.active = false;
        debug(`[${this.sessionId}]: Recorder session set to inactive`);
      } catch (err) {
        debug(`[${this.sessionId}]: Error when stopping HLSRecorder`);
        throw new Error(err);
      }
    }
  }

  toJSON() {
    return {
      fetcherId: this.sessionId,
      created: this.created,
      name: this.name,
      url: this.sourceURL,
      dest: this.destination,
      concurrency: this.concurrentWorkers,
      windowSize: this.targetWindowSize,
      sourcePlaylistType: this._getSourcePlaylistType()
    };
  }

  /** PRIVATE FUNCTUIONS */

  // Returns true if the given manifest looks like a valid HLS multivariant
  // (master) playlist, i.e. it starts with #EXTM3U and declares variant
  // streams via #EXT-X-STREAM-INF.
  private _isMultivariantManifest(manifest: string): boolean {
    if (!manifest) {
      return false;
    }
    return (
      /^#EXTM3U/.test(manifest.trim()) && /#EXT-X-STREAM-INF/.test(manifest)
    );
  }

  // Polls the source URL until a valid multivariant (master) manifest is
  // reachable, or throws once the overall timeout has elapsed.
  private async _waitForMultivariantManifest(): Promise<void> {
    const deadline = Date.now() + WAIT_FOR_MASTER_MANIFEST_TIMEOUT;
    let lastError = 'no response yet';
    const timer = (ms: number): Promise<void> =>
      new Promise((res) => setTimeout(res, ms));

    while (Date.now() < deadline) {
      const controller = new AbortController();
      const requestTimeout = setTimeout(() => {
        controller.abort();
      }, WAIT_FOR_MASTER_MANIFEST_INTERVAL);
      try {
        const response = await fetch(this.sourceURL, {
          signal: controller.signal
        });
        if (response.status >= 200 && response.status < 300) {
          const manifest = await response.text();
          if (this._isMultivariantManifest(manifest)) {
            debug(
              `[${this.sessionId}]: Source multivariant manifest is available at ${this.sourceURL}`
            );
            return;
          }
          lastError =
            'source manifest is not a valid multivariant (master) playlist';
        } else {
          lastError = `source responded with status ${response.status}`;
        }
      } catch (err) {
        lastError = err && err.message ? err.message : String(err);
      } finally {
        clearTimeout(requestTimeout);
      }
      debug(
        `[${this.sessionId}]: Waiting for source multivariant manifest at ${this.sourceURL} (${lastError})`
      );
      await timer(WAIT_FOR_MASTER_MANIFEST_INTERVAL);
    }
    throw new Error(
      `Timed out after ${WAIT_FOR_MASTER_MANIFEST_TIMEOUT} ms waiting for a valid multivariant manifest at ${this.sourceURL}. Last error: ${lastError}`
    );
  }

  private async _RunEventQueue() {
    this.eventQueueHasStopped = false;
    while (this.eventQueue.length > 0) {
      const eventData = this.eventQueue.shift();
      await this._ProcessEventData(eventData);
    }
    this.eventQueueHasStopped = true;
  }

  private async _ProcessEventData(data: any) {
    if (data.type === PlaylistType.EVENT && !this.sourceIsEvent) {
      this.sourceIsEvent = true;
    } else if (
      data.type === PlaylistType.LIVE &&
      this.targetWindowSize === -1
    ) {
      this.targetWindowSize = DEFAULT_LIVE_WINDOW_SIZE; // Default to 2 minutes if source HLS steam is type LIVE.
    }
    if (data.cookieJar) {
      this.cookieJar = data.cookieJar;
    }
    const segsVideo = data.allPlaylistSegments['video'];
    debug(
      `[${
        this.sessionId
      }]: HLSRecorder event triggered. Recieved new segments. Totals amount per variant=${
        segsVideo[Object.keys(segsVideo)[0]].segList.length
      }`
    );

    extraTracksMapper = this._getExtraTracksMapper(data.allPlaylistSegments);
    // [ Upload Master ] If not already done...
    if (!this.masterM3U8) {
      try {
        debug(`[${this.sessionId}]: Trying to upload multivariant manifest...`);
        this.masterM3U8 = this._rewriteAllExtraMediaTracks(
          this.hlsrecorder.masterManifest,
          extraTracksMapper
        ).replace(/master/g, 'channel_');
        if (this.masterM3U8 !== '') {
          const result = await this.outputDestination.uploadMediaPlaylist({
            fileName: 'channel.m3u8',
            fileData: this.masterM3U8
          });
          if (result) {
            debug(
              `[${this.sessionId}]: MultiVariant Manifest sent to Output`,
              this.masterM3U8
            );
          } else {
            debug(
              `[${this.sessionId}]: (!) Sending MultiVariant Manifest to Output Failed`
            );
            this.masterM3U8 = null;
          }
        } else {
          debug(
            `[${this.sessionId}]: No multivariant manifest to be uploaded...`
          );
        }
      } catch (error) {
        console.error('Issue with Plugin Uploader', error);
      }
    }

    // Stop recorder if source became a VOD
    if (data.type === PlaylistType.VOD) {
      debug(
        `[${this.sessionId}]: Stopping HLSRecorder due to recording becoming a VOD`
      );
      await this.StopHLSRecorder();
    }
    // Get only the newest segment items
    let BottomSegs: ISegments = {
      video: {},
      audio: {},
      subtitle: {}
    };
    if (this.atFirstIncrement && data.type === PlaylistType.VOD) {
      BottomSegs = Object.assign({}, data.allPlaylistSegments);
    } else {
      const latestSegmentIndex = this._getLatestSegmentIndex(
        this.collectedSegments
      );
      BottomSegs = GetOnlyNewestSegments(
        data.allPlaylistSegments,
        latestSegmentIndex
      );
    }

    // [ Upload Segments ]: all newest segments to S3 Bucket
    let SegmentsWithNewURL: ISegments;
    let tasksSegments: any[];
    try {
      tasksSegments = await this._UploadAllSegments(this.segQueue, BottomSegs);
      // Let the Workers Work!
      const resultsSegments = [];
      for (const result of tasksSegments) {
        resultsSegments.push(await result);
      }
      const failedUploadsIndexes = [];
      resultsSegments.map((result, index) => {
        if (!result) {
          failedUploadsIndexes.push(index);
        }
      });
      if (failedUploadsIndexes.length > 0) {
        this._RemoveUnreachableSegments(failedUploadsIndexes, BottomSegs);
      }
      debug(`[${this.sessionId}]: Finished uploading all segments!`);

      // Add new uploaded editions to internal collection
      this._PushSegments(this.collectedSegments, BottomSegs);

      // Window Size & playlistData update
      if (this.targetWindowSize !== -1) {
        const segRemovalData = this._AdjustForWindowSize(
          this.collectedSegments
        );
        debug(
          `[${this.sessionId}]: Current Window Size [ ${this.currentWindowSize} ]. Target Window Size [ ${this.targetWindowSize} ]`
        );
        this.m3uPlaylistData.mseq += segRemovalData.segmentsReleased;
        debug(
          `[${this.sessionId}]: Sessions internal m3u8 media-sequence count ${
            segRemovalData.segmentsReleased === 0
              ? 'is unchanged'
              : `now at: [ ${this.m3uPlaylistData.mseq} ]`
          }`
        );
        if (segRemovalData.discontinuityTagsReleased !== 0) {
          this.m3uPlaylistData.dseq += segRemovalData.discontinuityTagsReleased;
          debug(
            `[${this.sessionId}]: Recorders internal discontinuity-sequence count now at: [ ${this.m3uPlaylistData.dseq} ]`
          );
        }
        // Delete Removed Segments via Plugin Delete function if implemented
        if (
          segRemovalData.removedSegmentsList.length > 0 &&
          this.segRemovalQueue
        ) {
          this.segmentGraveyard = this.segmentGraveyard.concat(
            segRemovalData.removedSegmentsList
          );
          await this._DeleteOlderSegments();
          debug(
            `[${this.sessionId}]: Finished deleting all segments at output destination!`
          );
        }
      }
      this.m3uPlaylistData.targetDur = this._getTargetDuration(
        this.collectedSegments
      );

      debug(
        `[${this.sessionId}]: Trying to Push all new hlsrecorder segments to Output`
      );

      if (
        this.atFirstIncrement ||
        this.sourceIsEvent ||
        data.type === PlaylistType.LIVE
      ) {
        // Make Segment Urls formatted and ready for Manifest Generation
        SegmentsWithNewURL = ReplaceSegmentURLs(this.collectedSegments);
        // Upload Recording Playlist Manifest to S3 Bucket
        const tasksManifest = await this._UploadAllManifest(
          this.m3u8Queue,
          SegmentsWithNewURL,
          this.m3uPlaylistData,
          this.masterM3U8 !== ''
        );
        // Let the Workers Work!
        const resultsManifest = [];
        for (const result of tasksManifest) {
          resultsManifest.push(await result);
        }
        debug(`[${this.sessionId}]: Finished uploading all m3u8 manifests!`);
      }
    } catch (err) {
      console.error(err);
    }
    // Set to False, no longer first increment
    this.atFirstIncrement = false;
  }

  private _getSourcePlaylistType() {
    if (this.hlsrecorder) {
      const typeEnum = this.hlsrecorder.sourcePlaylistType;
      switch (typeEnum) {
        case PlaylistType.LIVE:
          return 'LIVE';
        case PlaylistType.EVENT:
          return 'EVENT';
        case PlaylistType.VOD:
          return 'VOD';
        default:
          return 'NONE';
      }
    } else {
      return 'NONE';
    }
  }

  private async _DeleteOlderSegments(): Promise<void> {
    // Depending on TTL, get new list of segments to be deleted
    const segmentsToDelete: string[] = this.segmentGraveyard
      .filter(
        (segItem) => Date.now() >= segItem.timeOfRemoval + REMOVED_SEGMENT_TTL
      )
      .map((segItem) => segItem.segmentFileName);

    if (segmentsToDelete.length > 0) {
      const tasksRemoval = await this._RemoveAllSegments(
        this.segRemovalQueue,
        segmentsToDelete
      );

      const resultsDelete = [];
      for (const result of tasksRemoval) {
        resultsDelete.push(await result);
      }
      const successfullyDeletedSegments: string[] = segmentsToDelete.filter(
        (_, index) => resultsDelete[index]
      );
      // Permanently delete segments from graveyard
      this.segmentGraveyard = this.segmentGraveyard.filter(
        (segItem) =>
          !successfullyDeletedSegments.includes(segItem.segmentFileName)
      );
    }
  }

  private _RemoveUnreachableSegments = (failedIndexes, Segments) => {
    for (let i = 0; i < failedIndexes.length; i++) {
      const bandwidths = Object.keys(Segments['video']);
      const audioGroups = Object.keys(Segments['audio']);
      const subtitleGroups = Object.keys(Segments['subtitle']);

      const failedIndex = failedIndexes[i];
      if (failedIndex > -1) {
        // Remove from Video List
        bandwidths.forEach((bw) => {
          if (Segments['video'][bw].segList[failedIndex + 1]) {
            Segments['video'][bw].segList[failedIndex + 1].discontinuity = true;
          }
          Segments['video'][bw].segList.splice(failedIndex, 1);
        });
        // Remove from Audio List
        audioGroups.forEach((group) => {
          const langs = Object.keys(Segments['audio'][group]);
          langs.forEach((lang) => {
            if (Segments['audio'][group][lang].segList[failedIndex + 1]) {
              Segments['audio'][group][lang].segList[
                failedIndex + 1
              ].discontinuity = true;
            }
            Segments['audio'][group][lang].segList.splice(failedIndex, 1);
          });
        });
        // Remove from Subtitle List
        subtitleGroups.forEach((group) => {
          const langs = Object.keys(Segments['subtitle'][group]);
          langs.forEach((lang) => {
            if (Segments['subtitle'][group][lang].segList[failedIndex + 1]) {
              Segments['subtitle'][group][lang].segList[
                failedIndex + 1
              ].discontinuity = true;
            }
            Segments['subtitle'][group][lang].segList.splice(failedIndex, 1);
          });
        });
      }
    }
  };

  private _getLatestSegmentIndex(segments: ISegments): number {
    let endIndex: number;
    if (Object.keys(segments['video']).length > 0) {
      const bandwidths: string[] = Object.keys(segments['video']);
      const segList: Segment[] = segments['video'][bandwidths[0]].segList;
      if (segList.length > 0) {
        endIndex = segList[segList.length - 1].index;
      }
      return endIndex;
    }
    return -1;
  }

  private async _UploadAllSegments(
    taskQueue: queueAsPromised<SegmentTask>,
    segments: ISegments
  ): Promise<any[]> {
    const tasks = [];
    const bandwidths = Object.keys(segments['video']);
    const groupsAudio = Object.keys(segments['audio']);
    const groupsSubs = Object.keys(segments['subtitle']);
    // Start pushing segments for all variants before moving on the next
    const segListSize = segments['video'][bandwidths[0]].segList.length;
    for (let i = 0; i < segListSize; i++) {
      bandwidths.forEach((bw) => {
        const segmentUri = segments['video'][bw].segList[i].uri;
        if (segmentUri) {
          // Design of the File Name here:
          const keys = new URL(segmentUri).pathname.split('.');
          const sourceFileExtension = keys.length > 1 ? keys.pop() : 'ts';
          const segmentFileName = `channel_${bw}_${segments['video'][bw].segList[i].index}.${sourceFileExtension}`;
          const item = {
            uri: segmentUri,
            fileName: segmentFileName
          };
          tasks.push(taskQueue.push(item));
        }
      });
    }
    // For Demux Audio
    if (groupsAudio.length > 0) {
      // Start pushing segments for all variants before moving on the next
      const _lang = Object.keys(segments['audio'][groupsAudio[0]])[0];
      const segListSize =
        segments['audio'][groupsAudio[0]][_lang].segList.length;
      for (let i = 0; i < segListSize; i++) {
        groupsAudio.forEach((group) => {
          const languages = Object.keys(segments['audio'][group]);
          for (let k = 0; k < languages.length; k++) {
            const lang = languages[k];
            const segmentUri = segments['audio'][group][lang].segList[i].uri;
            if (segmentUri) {
              // Design of the File Name here:
              const keys = new URL(segmentUri).pathname.split('.');
              const sourceFileExtension = keys.length > 1 ? keys.pop() : 'aac';
              const segmentFileName = `channel_${
                extraTracksMapper[getMapperKey('audio', group, lang)]
              }_${
                segments['audio'][group][lang].segList[i].index
              }.${sourceFileExtension}`;
              const item = {
                uri: segmentUri,
                fileName: segmentFileName
              };
              tasks.push(taskQueue.push(item));
            }
          }
        });
      }
    }
    // For Subtitles
    if (groupsSubs.length > 0) {
      // Start pushing segments for all variants before moving on the next
      const _lang = Object.keys(segments['subtitle'][groupsSubs[0]])[0];
      const segListSize =
        segments['subtitle'][groupsSubs[0]][_lang].segList.length;
      for (let i = 0; i < segListSize; i++) {
        groupsSubs.forEach((group) => {
          const languages = Object.keys(segments['subtitle'][group]);
          for (let k = 0; k < languages.length; k++) {
            const lang = languages[k];
            const segmentUri = segments['subtitle'][group][lang].segList[i].uri;
            if (segmentUri) {
              // Design of the File Name here:
              const keys = new URL(segmentUri).pathname.split('.');
              const sourceFileExtension = keys.length > 1 ? keys.pop() : 'vtt';
              const segmentFileName = `channel_${
                extraTracksMapper[getMapperKey('subtitle', group, lang)]
              }_${
                segments['subtitle'][group][lang].segList[i].index
              }.${sourceFileExtension}`;
              const item = {
                uri: segmentUri,
                fileName: segmentFileName
              };
              tasks.push(taskQueue.push(item));
            }
          }
        });
      }
    }

    return tasks;
  }

  private async _RemoveAllSegments(
    taskQueue: queueAsPromised<SegmentRemovalTask>,
    fileNameList: string[]
  ) {
    const tasks = [];
    fileNameList.forEach((name) => {
      const item: SegmentRemovalTask = {
        fileName: name
      };
      tasks.push(taskQueue.push(item));
    });

    return tasks;
  }

  private async _UploadAllManifest(
    taskQueue: queueAsPromised<ManifestTask>,
    segments: ISegments,
    m3uPlaylistData: { mseq: number; dseq: number; targetDur: number },
    multiVariantExists: boolean
  ): Promise<any[]> {
    const tasks = [];
    const bandwidths = Object.keys(segments['video']);
    const groupsAudio = Object.keys(segments['audio']);
    const groupsSubs = Object.keys(segments['subtitle']);
    // Upload all Playlist Manifest, Start with Video, then do Audio if exists
    bandwidths.forEach(async (bw) => {
      const generatorOptions = {
        mseq: m3uPlaylistData.mseq,
        dseq: m3uPlaylistData.dseq,
        targetDuration: m3uPlaylistData.targetDur,
        allSegments: segments
      };
      GenerateMediaM3U8(parseInt(bw), generatorOptions).then(
        (playlistM3u8: string) => {
          const playlistToBeUploaded: string = playlistM3u8.replace(
            /master/g,
            'channel'
          );
          let name;
          if (multiVariantExists) {
            name = `channel_${bw}.m3u8`;
          } else {
            name = 'channel.m3u8';
          }
          const item = {
            fileName: name,
            fileData: playlistToBeUploaded
          };

          // For Debugging
          if (bw === bandwidths[0]) {
            debug(playlistToBeUploaded);
          }

          tasks.push(taskQueue.push(item));
        }
      );
    });
    // For Demux Audio
    if (groupsAudio.length > 0) {
      groupsAudio.forEach(async (group, gi) => {
        const languages = Object.keys(segments['audio'][group]);
        for (let k = 0; k < languages.length; k++) {
          const lang = languages[k];
          const generatorOptions = {
            mseq: m3uPlaylistData.mseq,
            dseq: m3uPlaylistData.dseq,
            targetDuration: m3uPlaylistData.targetDur,
            allSegments: segments
          };
          GenerateAudioM3U8(group, lang, generatorOptions).then(
            (playlistM3u8: string) => {
              const playlistToBeUploaded: string = playlistM3u8.replace(
                /master/g,
                'channel'
              );
              let name;
              if (multiVariantExists) {
                name = `channel_${
                  extraTracksMapper[getMapperKey('audio', group, lang)]
                }.m3u8`;
              } else {
                name = 'channel.m3u8';
              }
              const item = {
                fileName: name,
                fileData: playlistToBeUploaded
              };

              // For Debugging
              if (gi === 0 && k === 0) {
                debug(playlistToBeUploaded);
              }

              tasks.push(taskQueue.push(item));
            }
          );
        }
      });
    }
    // For Subtitles
    if (groupsSubs.length > 0) {
      groupsSubs.forEach(async (group, gi) => {
        const languages = Object.keys(segments['subtitle'][group]);
        for (let k = 0; k < languages.length; k++) {
          const lang = languages[k];
          const generatorOptions = {
            mseq: m3uPlaylistData.mseq,
            dseq: m3uPlaylistData.dseq,
            targetDuration: m3uPlaylistData.targetDur,
            allSegments: segments
          };
          GenerateSubtitleM3U8(group, lang, generatorOptions).then(
            (playlistM3u8) => {
              const playlistToBeUploaded: string = playlistM3u8.replace(
                /master/g,
                'channel'
              );
              let name;
              if (multiVariantExists) {
                name = `channel_${
                  extraTracksMapper[getMapperKey('subtitle', group, lang)]
                }.m3u8`;
              } else {
                name = 'channel.m3u8';
              }
              const item = {
                fileName: name,
                fileData: playlistToBeUploaded
              };

              // For Debugging
              if (gi === 0 && k === 0) {
                debug(playlistToBeUploaded);
              }

              tasks.push(taskQueue.push(item));
            }
          );
        }
      });
    }
    return tasks;
  }

  private _PushSegments = (
    Segments: ISegments,
    newSegments: ISegments
  ): void => {
    const bandwidths = Object.keys(newSegments['video']);
    const groupsAudio = Object.keys(newSegments['audio']);
    const groupsSubs = Object.keys(newSegments['subtitle']);

    // Start with pushing video segments
    bandwidths.forEach((bw) => {
      if (newSegments['video'][bw].segList.length > 0) {
        if (!Segments['video'][bw]) {
          Segments['video'][bw] = {
            mediaSeq: -1,
            segList: []
          };
        }
        // update mseq
        Segments['video'][bw].mediaSeq = newSegments['video'][bw].mediaSeq;
        // update seglist
        for (
          let idx = 0;
          idx < newSegments['video'][bw].segList.length;
          idx++
        ) {
          const newVideoSegment = newSegments['video'][bw].segList[idx];
          // Do not add duplicate seg items. Discontinuity tags and others are allowed.
          if (
            !Segments['video'][bw].segList.some(
              (seg) => seg.index === newVideoSegment.index && seg.index !== null
            )
          ) {
            Segments['video'][bw].segList.push(newVideoSegment);

            // Log what has been pushed - REMOVE LATER
            let segInfo: string;
            if (newVideoSegment.index) {
              segInfo = `index=${newVideoSegment.index}`;
            } else if (newVideoSegment.endlist) {
              segInfo = `endlist-tag`;
            } else {
              segInfo = `other hls tag`;
            }
            debug(
              `[${this.sessionId}]: Added Segments(${segInfo}) to Cache-HLS Playlist_${bw}\nseg_uri=${newVideoSegment.uri}`
            );

            // Update Session's current window size based on segment duration.
            if (bw === Object.keys(Segments['video'])[0]) {
              if (this.targetWindowSize !== -1) {
                this.currentWindowSize += newVideoSegment?.duration
                  ? newVideoSegment.duration
                  : 0;
              }
            }
          }
        }
      }
    });
    // Same for Audio if exists any
    if (groupsAudio.length > 0) {
      for (let i = 0; i < groupsAudio.length; i++) {
        const group = groupsAudio[i];
        if (!Segments['audio'][group]) {
          Segments['audio'][group] = {};
        }
        Object.keys(newSegments['audio'][group]).forEach((lang) => {
          // update mseq
          if (!Segments['audio'][group][lang]) {
            Segments['audio'][group][lang] = {
              mediaSeq: -1,
              segList: []
            };
          }
          Segments['audio'][group][lang].mediaSeq =
            newSegments['audio'][group][lang].mediaSeq;

          for (
            let idx = 0;
            idx < newSegments['audio'][group][lang].segList.length;
            idx++
          ) {
            // update seglist
            const newAudioSegment =
              newSegments['audio'][group][lang].segList[idx];
            if (
              !Segments['audio'][group][lang].segList.some(
                (seg) => seg.index === newAudioSegment.index
              )
            ) {
              Segments['audio'][group][lang].segList.push(newAudioSegment);

              // Log what has been pushed - REMOVE LATER
              let segInfo: string;
              if (newAudioSegment.index) {
                segInfo = `index=${newAudioSegment.index}`;
              } else if (newAudioSegment.endlist) {
                segInfo = `endlist-tag`;
              } else {
                segInfo = `other hls tag`;
              }
              debug(
                `[${this.sessionId}]: (aud) Added Segments(${segInfo}) to Cache-HLS Playlist_${group}-${lang}`
              );
            }
          }
        });
      }
    }
    // And same for Subtitles if any exists
    if (groupsSubs.length > 0) {
      for (let i = 0; i < groupsSubs.length; i++) {
        const group = groupsSubs[i];
        if (!Segments['subtitle'][group]) {
          Segments['subtitle'][group] = {};
        }
        Object.keys(newSegments['subtitle'][group]).forEach((lang) => {
          // update mseq
          if (!Segments['subtitle'][group][lang]) {
            Segments['subtitle'][group][lang] = {
              mediaSeq: -1,
              segList: []
            };
          }
          Segments['subtitle'][group][lang].mediaSeq =
            newSegments['subtitle'][group][lang].mediaSeq;

          for (
            let idx = 0;
            idx < newSegments['subtitle'][group][lang].segList.length;
            idx++
          ) {
            // update seglist
            const newsubtitleSegment =
              newSegments['subtitle'][group][lang].segList[idx];
            if (
              !Segments['subtitle'][group][lang].segList.some(
                (seg) => seg.index === newsubtitleSegment.index
              )
            ) {
              Segments['subtitle'][group][lang].segList.push(
                newsubtitleSegment
              );

              // Log what has been pushed - REMOVE LATER
              let segInfo: string;
              if (newsubtitleSegment.index) {
                segInfo = `index=${newsubtitleSegment.index}`;
              } else if (newsubtitleSegment.endlist) {
                segInfo = `endlist-tag`;
              } else {
                segInfo = `other hls tag`;
              }
              debug(
                `[${this.sessionId}]: (sub) Added Segments(${segInfo}) to Cache-HLS Playlist_${group}-${lang}`
              );
            }
          }
        });
      }
    }
  };

  private _AdjustForWindowSize(Segments: ISegments): {
    segmentsReleased: number;
    discontinuityTagsReleased: number;
    removedSegmentsList: IRemovedSegment[];
  } {
    const output = {
      segmentsReleased: 0,
      discontinuityTagsReleased: 0,
      removedSegmentsList: []
    };
    while (this.currentWindowSize > this.targetWindowSize) {
      // Add tag to for all media
      const bandwidths = Object.keys(Segments['video']);
      const groups = Object.keys(Segments['audio']);
      const groupsSubs = Object.keys(Segments['subtitle']);
      // Abort if there is nothing to shift!
      if (
        bandwidths.length === 0 ||
        Segments['video'][bandwidths[0]].segList.length === 0
      ) {
        break;
      }
      // Start Shifting on all video lists
      bandwidths.forEach((bw, index) => {
        const releasedSegmentItem = Segments['video'][bw].segList.shift();
        if (releasedSegmentItem?.uri) {
          const keys = new URL(releasedSegmentItem?.uri).pathname.split('.');
          const sourceFileExtension = keys.length > 1 ? keys.pop() : 'ts';
          const segmentFileName = `channel_${bw}_${releasedSegmentItem.index}.${sourceFileExtension}`;
          const removedItem: IRemovedSegment = {
            segmentFileName: segmentFileName,
            timeOfRemoval: Date.now()
          };
          output.removedSegmentsList.push(removedItem);
        }
        if (index === 0) {
          if (releasedSegmentItem?.duration) {
            // Reduce current window size... and assume that audio and sub tracks are aligned.
            this.currentWindowSize -= releasedSegmentItem?.duration
              ? releasedSegmentItem.duration
              : 0;
            output.segmentsReleased++;
          }
          if (releasedSegmentItem?.discontinuity) {
            output.discontinuityTagsReleased++;
          }
        }
      });
      // Shifting on all audio lists
      groups.forEach((group) => {
        const langs = Object.keys(Segments['audio'][group]);
        for (let i = 0; i < langs.length; i++) {
          const lang = langs[i];
          const releasedSegmentItem =
            Segments['audio'][group][lang].segList.shift();
          if (releasedSegmentItem?.uri) {
            const keys = new URL(releasedSegmentItem?.uri).pathname.split('.');
            const sourceFileExtension = keys.length > 1 ? keys.pop() : 'aac';
            const segmentFileName = `channel_${
              extraTracksMapper[getMapperKey('audio', group, lang)]
            }_${releasedSegmentItem.index}.${sourceFileExtension}`;
            const removedItem: IRemovedSegment = {
              segmentFileName: segmentFileName,
              timeOfRemoval: Date.now()
            };
            output.removedSegmentsList.push(removedItem);
          }
        }
      });
      // Shifting on all subtitle lists
      groupsSubs.forEach((group) => {
        const langs = Object.keys(Segments['subtitle'][group]);
        for (let i = 0; i < langs.length; i++) {
          const lang = langs[i];
          const releasedSegmentItem =
            Segments['subtitle'][group][lang].segList.shift();
          if (releasedSegmentItem?.uri) {
            const keys = new URL(releasedSegmentItem?.uri).pathname.split('.');
            const sourceFileExtension = keys.length > 1 ? keys.pop() : 'vtt';
            const segmentFileName = `channel_${
              extraTracksMapper[getMapperKey('subtitle', group, lang)]
            }_${releasedSegmentItem.index}.${sourceFileExtension}`;
            const removedItem: IRemovedSegment = {
              segmentFileName: segmentFileName,
              timeOfRemoval: Date.now()
            };
            output.removedSegmentsList.push(removedItem);
          }
        }
      });
    }

    return output;
  }

  private _getTargetDuration(Segments: ISegments): number {
    let maxDuration = 0;
    const bandwidths = Object.keys(Segments['video']);
    if (bandwidths.length > 0) {
      const segList = Segments['video'][bandwidths[0]].segList;
      segList.forEach((seg) => {
        if (seg.duration !== null && seg.duration > maxDuration) {
          maxDuration = seg.duration;
        }
      });
    }
    return Math.ceil(maxDuration);
  }

  private _getExtraTracksMapper = (all_segments) => {
    const tracks = {};
    let variant_count = 0;
    let audio_lang_count = 0;
    const audio_segments = all_segments.audio;
    Object.keys(audio_segments).forEach((g) => {
      variant_count++;
      Object.keys(audio_segments[g]).forEach((l) => {
        tracks[`a:::${g}:::${l}`] = `audio${variant_count}_${audio_lang_count}`;
        audio_lang_count++;
      });
    });
    let subtitle_lang_count = 0;
    const subtitle_segments = all_segments.subtitle;
    Object.keys(subtitle_segments).forEach((g) => {
      variant_count++;
      Object.keys(subtitle_segments[g]).forEach((l) => {
        tracks[
          `s:::${g}:::${l}`
        ] = `text${variant_count}_${subtitle_lang_count}`;
        subtitle_lang_count++;
      });
    });
    return tracks;
  };

  private _rewriteAllExtraMediaTracks(
    masterManifest: string,
    mapper: TrackMapper
  ): string {
    const mediaTrackRegex = /EXT-X-MEDIA:TYPE=(AUDIO|SUBTITLES).*URI="(.+?)"/g;
    let rewrittenManifest = masterManifest;
    let match;
    while ((match = mediaTrackRegex.exec(masterManifest)) !== null) {
      const type = match[1];
      const uri = match[2];
      const [_, mediaTrack, languageCode] = uri.match(/_(\S+)_([a-z]+)\.m3u8$/);
      const prefix = type === 'AUDIO' ? 'a:::' : 's:::';
      const key = `${prefix}${mediaTrack}:::${languageCode}`;
      const mappedValue = mapper[key];
      if (mappedValue) {
        const replacement = `channel_${mappedValue}.m3u8`;
        const regex = new RegExp(uri.replace(/\./, '\\.') + '(?=[^\\w])');
        rewrittenManifest = rewrittenManifest.replace(regex, replacement);
      }
    }
    return rewrittenManifest;
  }
}
