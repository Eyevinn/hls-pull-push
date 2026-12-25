Node library for building a service to pull Live HLS and push to a WebDAV endpoint

## Installation

```
npm install --save @eyevinn/hls-pull-push
```

## Usage

```javascript
import {
  HLSPullPush,
  MediaPackageOutput,
  MediaPackageV2Output,
  S3BucketOutput,
  FileSystemOutput
} from '@eyevinn/hls-pull-push';

const pullPushService = new HLSPullPush();
pullPushService.registerPlugin('mediapackage', new MediaPackageOutput());
pullPushService.registerPlugin('mediapackagev2', new MediaPackageV2Output());
pullPushService.registerPlugin('s3', new S3BucketOutput());
pullPushService.registerPlugin('filesystem', new FileSystemOutput());
pullPushService.listen(process.env.PORT || 8080);
```

## API

| ENDPOINT                      | METHOD | DESCRIPTION                                 |
| ----------------------------- | ------ | ------------------------------------------- |
| `/api/docs`                   | GET    | Live API documentation                      |
| `/api/v1/fetcher`             | POST   | Create a fetcher and start to pull and push |
| `/api/v1/fetcher`             | GET    | List of active fetchers                     |
| `/api/v1/fetcher/{fetcherId}` | DELETE |  Stop an active fetcher                     |

### POST JSON Template

```
{
  "name": <string>,       // Name of session
  "url": <string>,        // Reachable HTTP url to HLS live stream
  "output": <string>,     // Output plugin name
  "payload": <json>,      // Output plugin specific destination payload
  "concurrency": <number> // [OPTIONAL] Number of parallel downloads & uploads, default is 16
  "windowSize": <number>  // [OPTIONAL] Window size (seconds) for Media Playlist uploaded to output, default is 120
}
```

Example MediaPackage:

```
{
  "name": "eyevinn-mp",
  "url": "https://demo.vc.eyevinn.technology/channels/eyevinn/master.m3u8",
  "output": "mediapackage",
  "payload": {
    "ingestUrls": [ {
      "url": "https://033c20e6acf79d8f.mediapackage.eu-north-1.amazonaws.com/in/v2/8bca7c5e42d94296896a317c72714086/8bca7c5e42d94296896a317c72714abc/channel",
      "username": "***",
      "password": "***"
    } ]
  }
}
```

Example newer MediaPackage channel generation (CMAF / SigV4):

```
{
  "name": "eyevinn-mp2",
  "url": "https://demo.vc.eyevinn.technology/channels/eyevinn/master.m3u8",
  "output": "mediapackagev2",
  "payload": {
    "ingestUrls": [ {
      "url": "https://abc123.ingest.eu-north-1.amazonaws.com/in/v1/8bca7c5e42d94296896a317c72714086/1/8bca7c5e42d94296896a317c72714abc/channel"
    } ],
    "region": "eu-north-1"
  }
}
```

The `mediapackagev2` plugin targets the newer channel generation, which expects
CMAF (fragmented-MP4) ingest: pulled MPEG-TS segments are repackaged to CMAF and
each ingest request is AWS Signature Version 4 (SigV4) signed. Credentials are
sourced from the standard AWS credential provider chain (the `AWS_*` environment
variables, profiles or instance roles) and the signature is scoped to the
`region` given in the payload. An optional `serviceName` overrides the SigV4
signing-service name and `timeoutMs` the per-request timeout.

Example S3:

```
{
  "name": "eyevinn-s3",
  "url": "https://demo.vc.eyevinn.technology/channels/eyevinn/master.m3u8",
  "output": "s3",
  "payload": {
    "bucket": "lab-live-output",
    "folder": "S3_PLUGIN_CONTENT",
  },
}
```

Example AWS MediaStore:

```
{
  "name": "test",
  "url": "https://demo.vc.eyevinn.technology/channels/eyevinn/master.m3u8",
  "output": "mediastore",
  "payload: {
    "container": "test",
    "folder": "demo",
    "endpoint": "https://******.data.mediastore.******.amazonaws.com"
  }
}
```

Example Filesystem:

```
{
  "name": "eyevinn-fs",
  "url": "https://demo.vc.eyevinn.technology/channels/eyevinn/master.m3u8",
  "output": "filesystem",
  "payload": {
    "outputDir": "/tmp/hls-output",
    "subDir": "eyevinn"
  }
}
```

The filesystem plugin writes the pulled manifests and media segments to
`outputDir` (optionally under `subDir`). Directories are created as needed.
File names resolved from the source manifest are kept inside the configured
output directory; any name that would escape it (e.g. via `..`) is rejected.

> Note: To use the S3 and MediaStore plugin you need to set your [AWS environment variables](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-envvars.html) including `AWS_REGION`

> Note: The `mediapackagev2` plugin also needs AWS credentials set via the standard [AWS environment variables](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-envvars.html) (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, plus `AWS_SESSION_TOKEN` when using temporary credentials). The signing region is taken from the `region` field of the payload rather than `AWS_REGION`.

## Environment Variables

- `DEFAULT_LIVE_WINDOW_SIZE`: The size of desired default window size (in seconds) for output stream when input is a live playlist type. Default 120
- `REMOVED_SEGMENT_TTL`: For output plugins which support segment deletion, this variable determines the max age (in seconds) for a segment at an output destination that is no longer included in the output manifest before it is permanently deleted. Default 60

## Prerequisites

- nodejs >= 12.0.0
- In case of using the `MediaPackageOutput` plugin, you need to have an aws mediapackage channel set up expecting HLS as input.
- In case of using the `MediaPackageV2Output` plugin, you need to have a newer-generation channel set up expecting CMAF (fragmented-MP4) ingest, and AWS credentials available via the standard `AWS_*` environment variables together with the signing `region` supplied in the payload.

## Debugging

The service uses the debugging utility `debug`. To see relavant logs from the service, run with env `DEBUG` set to `hls-*`.

## Input HLS: Supported Types and Expected Behaviours

HLS streams using fMP4 and encryption are not supported in this service currently. As well as multitrack (demuxed) streams.
With that in mind, the service can take in HLS streams that are of the playlist types LIVE, EVENT or VOD.

When the HLS stream is a LIVE type, then the default `windowSize` will be set to 120 seconds, unless `windowSize` is present in the POST JSON.
If so then the default will be overwritten by the value found in the POST JSON.

When the HLS stream is an EVENT type, then the default `windowSize` is set to `-1` (infinite). It will try to have a growing window matching the source.
The service will assume that the HLS EVENT stream will eventually end/become a VOD. However, if `windowSize` is present in the POST JSON,
then the default will be overwritten by the value found in the POST JSON.

When the HLS stream is a VOD type, then the fetcher session will only need to pull and push once. The service will try to push all segments to the output at once (limited by the set `concurrency` number). Therefor, the fetcher session will not count as an active fetcher, and will not show up in the list obtained from the `GET/api/v1/fetcher` endpoint.

## Limitations and Future Work

- Currently, there are no operations in place to check if the request destination is already in use by another session.
  Allowing for multiple sessions uploading to the same destination and overwriting each others files.
- Until fixed, when HLS source is type EVENT but still has a sliding window, no fetching occurs.
- Fetcher List in GET endpoint do not communicate if fetcher sessions are faulty or not, only if they are active.

# About Eyevinn Technology

Eyevinn Technology is an independent consultant firm specialized in video and streaming. Independent in a way that we are not commercially tied to any platform or technology vendor.

At Eyevinn, every software developer consultant has a dedicated budget reserved for open source development and contribution to the open source community. This give us room for innovation, team building and personal competence development. And also gives us as a company a way to contribute back to the open source community.

Want to know more about Eyevinn and how it is to work here. Contact us at work@eyevinn.se!
