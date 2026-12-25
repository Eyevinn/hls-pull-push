/* eslint-disable no-console, @typescript-eslint/no-var-requires */
// This is a standalone CommonJS test harness (the repo has no wired test
// runner), so it `require()`s the compiled module out of `dist/` and the
// no-var-requires rule does not apply here.
// Unit tests for the signed-request (SigV4) CMAF ingest output plugin.
//
// The repository has no wired test runner (`npm test` prints a warning and
// exits 0), so this standalone script exercises the compiled module using
// Node's built-in `assert`. Run it with:
//
//     npm run build && node test/mediapackagev2.test.js
//
// No live endpoint is required: the SigV4 signer (except where a case uses the
// real one with fake static credentials), the AWS credential provider and the
// HTTP layer are all injected as stubs, while committed MPEG-TS fixtures are
// repackaged to real CMAF so the produced ingest bodies can be inspected.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const muxjs = require('mux.js');

const {
  MediaPackageV2Output,
  MediaPackageV2OutputDestination
} = require('../dist/src/output_plugins/mediapackagev2');

const FIXTURES = path.join(__dirname, 'fixtures');
const AV_FIXTURE = fs.readFileSync(
  path.join(FIXTURES, 'segment-video-audio.mpegts')
);
const VIDEO_FIXTURE = fs.readFileSync(
  path.join(FIXTURES, 'segment-video-only.mpegts')
);

const REGION = 'eu-north-1';
const ENDPOINT = 'https://abc123.ingest.eu-north-1.amazonaws.com/in/channel';

const boxTypes = (bytes) =>
  muxjs.mp4.tools
    .inspect(Uint8Array.prototype.slice.call(bytes))
    .map((b) => b.type);

// `baseMediaDecodeTime` of the first `moof` in a CMAF fragment.
const firstTfdt = (bytes) => {
  const buf = Uint8Array.prototype.slice.call(bytes);
  const moof = muxjs.mp4.tools.findBox(buf, ['moof'])[0];
  const traf = muxjs.mp4.tools.findBox(moof, ['traf'])[0];
  const tfdt = muxjs.mp4.tools.findBox(traf, ['tfdt'])[0];
  return muxjs.mp4.tools.parseTfdt(tfdt).baseMediaDecodeTime;
};

const noopLogger = {
  verbose: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

// Stub SigV4 signer: adds an Authorization header mimicking the AWS SDK signer.
const makeSigner = (onConstruct) => (config) => {
  if (onConstruct) {
    onConstruct(config);
  }
  return {
    sign: async (request) => ({
      ...request,
      headers: {
        ...request.headers,
        authorization:
          'AWS4-HMAC-SHA256 Credential=AKIA_TEST/20261222/' +
          REGION +
          '/mediapackagev2/aws4_request, SignedHeaders=host, Signature=deadbeef',
        'x-amz-date': '20261222T000000Z'
      }
    })
  };
};

const stubCredentials = async () => ({
  accessKeyId: 'AKIA_TEST',
  secretAccessKey: 'SECRET_TEST'
});

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// --- (a) one combined CMAF object per segment, SigV4-signed --------------------
test('uploadMediaSegment repackages a muxed segment to ONE combined CMAF object + init and SigV4-signs every PUT', async () => {
  let signerConfig;
  let signCalls = 0;
  const createSigner = makeSigner((config) => {
    signerConfig = config;
  });
  const signCounting = (config) => {
    const signer = createSigner(config);
    return {
      sign: async (r) => {
        signCalls += 1;
        return signer.sign(r);
      }
    };
  };

  const puts = [];
  const fetchStub = async (url, init) => {
    if (init.method === 'GET') {
      return { status: 200, buffer: async () => AV_FIXTURE };
    }
    puts.push({ url, headers: init.headers, body: init.body });
    return { status: 200 };
  };

  const dest = new MediaPackageV2OutputDestination(
    { ingestUrls: [{ url: ENDPOINT }], region: REGION },
    noopLogger,
    {
      createSigner: signCounting,
      credentialsProvider: stubCredentials,
      fetch: fetchStub
    }
  );
  dest.attachSessionId('test-session');

  const result = await dest.uploadMediaSegment({
    uri: 'https://origin.example/live/channel_500_1.ts',
    fileName: 'channel_500_1.ts'
  });
  assert.strictEqual(result, true, 'upload reports success');

  assert.ok(signerConfig, 'signer was constructed');
  assert.strictEqual(signerConfig.region, REGION, 'signer uses the AWS region');
  assert.strictEqual(
    signerConfig.service,
    'mediapackagev2',
    'signer uses the channel-ingest signing service'
  );

  // One muxed source segment => exactly one per-rendition init (.mp4) + one
  // combined media fragment (.m4s): two signed PUTs. No orphaned -video/-audio
  // objects that the playlist could not reference.
  assert.strictEqual(signCalls, 2, 'every ingest request was signed');
  assert.strictEqual(puts.length, 2, 'two CMAF objects were PUT');

  const inits = puts.filter((p) => p.url.endsWith('.mp4'));
  const fragments = puts.filter((p) => p.url.endsWith('.m4s'));
  assert.strictEqual(inits.length, 1, 'one init segment uploaded');
  assert.strictEqual(fragments.length, 1, 'one media fragment uploaded');
  assert.ok(
    inits[0].url.endsWith('/channel_500.mp4'),
    'init is named after the rendition'
  );
  assert.ok(
    fragments[0].url.endsWith('/channel_500_1.m4s'),
    'fragment keeps the segment index so the playlist can reference it 1:1'
  );

  assert.deepStrictEqual(
    boxTypes(inits[0].body),
    ['ftyp', 'moov'],
    'init body is a CMAF ftyp+moov segment'
  );
  const fragBoxes = boxTypes(fragments[0].body);
  assert.strictEqual(fragBoxes[0], 'moof', 'fragment body starts with moof');
  assert.strictEqual(fragBoxes[1], 'mdat', 'moof is followed by mdat');
  assert.ok(
    !fragments[0].body.equals(AV_FIXTURE),
    'fragment body is repackaged CMAF, not raw TS'
  );

  puts.forEach((p) => {
    assert.ok(
      p.headers &&
        p.headers.authorization &&
        p.headers.authorization.startsWith('AWS4-HMAC-SHA256'),
      'every PUT carries a SigV4 Authorization header'
    );
  });
});

// --- (b) one init PER RENDITION (finding #1) ----------------------------------
test('uploadMediaSegment keeps a separate init per rendition (codec config can differ)', async () => {
  const puts = [];
  const fetchStub = async (url, init) => {
    if (init.method === 'GET') {
      // The 2000 rendition is served the video-only fixture, the 1000 the AV.
      return {
        status: 200,
        buffer: async () => (url.includes('2000') ? VIDEO_FIXTURE : AV_FIXTURE)
      };
    }
    puts.push(url.split('/').pop());
    return { status: 200 };
  };
  const dest = new MediaPackageV2OutputDestination(
    { ingestUrls: [{ url: ENDPOINT }], region: REGION },
    noopLogger,
    {
      createSigner: makeSigner(),
      credentialsProvider: stubCredentials,
      fetch: fetchStub
    }
  );
  dest.attachSessionId('test-session');

  await dest.uploadMediaSegment({
    uri: 'https://o/channel_1000_1.ts',
    fileName: 'channel_1000_1.ts'
  });
  await dest.uploadMediaSegment({
    uri: 'https://o/channel_2000_1.ts',
    fileName: 'channel_2000_1.ts'
  });

  assert.ok(
    puts.includes('channel_1000.mp4'),
    'the 1000 rendition got its own init'
  );
  assert.ok(
    puts.includes('channel_2000.mp4'),
    'the 2000 rendition got its own init (not only the first rendition)'
  );
  assert.ok(puts.includes('channel_1000_1.m4s'), '1000 fragment uploaded');
  assert.ok(puts.includes('channel_2000_1.m4s'), '2000 fragment uploaded');
});

// --- (c) continuous, increasing fragment timeline (finding #2) ----------------
test('uploadMediaSegment advances baseMediaDecodeTime across segments of a rendition', async () => {
  const fragBodies = [];
  const fetchStub = async (url, init) => {
    if (init.method === 'GET') {
      return { status: 200, buffer: async () => AV_FIXTURE };
    }
    if (url.endsWith('.m4s')) {
      fragBodies.push(init.body);
    }
    return { status: 200 };
  };
  const dest = new MediaPackageV2OutputDestination(
    { ingestUrls: [{ url: ENDPOINT }], region: REGION },
    noopLogger,
    {
      createSigner: makeSigner(),
      credentialsProvider: stubCredentials,
      fetch: fetchStub
    }
  );
  dest.attachSessionId('test-session');

  await dest.uploadMediaSegment({
    uri: 'https://o/channel_1000_1.ts',
    fileName: 'channel_1000_1.ts'
  });
  await dest.uploadMediaSegment({
    uri: 'https://o/channel_1000_2.ts',
    fileName: 'channel_1000_2.ts'
  });

  assert.strictEqual(fragBodies.length, 2, 'two fragments uploaded');
  const t1 = firstTfdt(fragBodies[0]);
  const t2 = firstTfdt(fragBodies[1]);
  assert.strictEqual(t1, 0, 'first fragment starts at baseMediaDecodeTime 0');
  assert.ok(
    t2 > t1,
    `second fragment tfdt (${t2}) advances past the first (${t1}); not stuck at 0`
  );
});

// --- (d) uploaded playlists agree with the uploaded objects (finding #3) ------
test('uploadMediaPlaylist rewrites .ts references to .m4s and injects #EXT-X-MAP for the init', async () => {
  const puts = [];
  const dest = new MediaPackageV2OutputDestination(
    { ingestUrls: [{ url: ENDPOINT }], region: REGION },
    noopLogger,
    {
      createSigner: makeSigner(),
      credentialsProvider: stubCredentials,
      fetch: async (url, init) => {
        puts.push({ url, body: init.body });
        return { status: 200 };
      }
    }
  );
  dest.attachSessionId('test-session');

  const mediaPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXTINF:2.0,',
    'channel_1000_1.ts',
    '#EXTINF:2.0,',
    'channel_1000_2.ts',
    '#EXT-X-ENDLIST',
    ''
  ].join('\n');

  await dest.uploadMediaPlaylist({
    fileName: 'channel_1000.m3u8',
    fileData: mediaPlaylist
  });
  const out = puts[0].body;
  assert.ok(!/\.ts(\s|$)/m.test(out), 'no raw .ts references remain');
  assert.ok(out.includes('channel_1000_1.m4s'), 'segment 1 points at the .m4s');
  assert.ok(out.includes('channel_1000_2.m4s'), 'segment 2 points at the .m4s');
  assert.ok(
    out.includes('#EXT-X-MAP:URI="channel_1000.mp4"'),
    'an EXT-X-MAP for the rendition init was injected'
  );
  const mapIdx = out.indexOf('#EXT-X-MAP');
  const firstInf = out.indexOf('#EXTINF');
  assert.ok(
    mapIdx !== -1 && mapIdx < firstInf,
    'EXT-X-MAP appears before the first segment'
  );

  // A multivariant playlist carries no segment references and must pass through.
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
    'channel_1000.m3u8',
    ''
  ].join('\n');
  await dest.uploadMediaPlaylist({
    fileName: 'channel.m3u8',
    fileData: master
  });
  assert.strictEqual(
    puts[1].body,
    master,
    'multivariant playlist is uploaded unchanged'
  );
});

// --- (e) non-TS segments pass through unharmed (finding #5) -------------------
test('uploadMediaSegment passes a WebVTT subtitle segment through unchanged and reports success', async () => {
  const VTT = Buffer.from('WEBVTT\n\n00:00.000 --> 00:02.000\nhi\n');
  const puts = [];
  const dest = new MediaPackageV2OutputDestination(
    { ingestUrls: [{ url: ENDPOINT }], region: REGION },
    noopLogger,
    {
      createSigner: makeSigner(),
      credentialsProvider: stubCredentials,
      fetch: async (url, init) => {
        if (init.method === 'GET') {
          return { status: 200, buffer: async () => VTT };
        }
        puts.push({ url, body: init.body });
        return { status: 200 };
      }
    }
  );
  dest.attachSessionId('test-session');

  const result = await dest.uploadMediaSegment({
    uri: 'https://o/channel_text_1.vtt',
    fileName: 'channel_text_1.vtt'
  });
  assert.strictEqual(
    result,
    true,
    'a subtitle segment does not fail the upload (would otherwise drop good segments)'
  );
  assert.strictEqual(
    puts.length,
    1,
    'exactly one object uploaded for the .vtt'
  );
  assert.ok(
    puts[0].url.endsWith('/channel_text_1.vtt'),
    'the subtitle keeps its name (not repackaged to CMAF)'
  );
  assert.ok(
    puts[0].body.equals(VTT),
    'subtitle bytes are passed through as-is'
  );
});

// --- (f) a failed init upload is retried (finding #4) -------------------------
test('uploadMediaSegment retries the cached init on a later segment when its first PUT fails', async () => {
  let initPutAttempts = 0;
  const okPuts = [];
  const dest = new MediaPackageV2OutputDestination(
    { ingestUrls: [{ url: ENDPOINT }], region: REGION },
    noopLogger,
    {
      createSigner: makeSigner(),
      credentialsProvider: stubCredentials,
      fetch: async (url, init) => {
        if (init.method === 'GET') {
          return { status: 200, buffer: async () => AV_FIXTURE };
        }
        if (url.endsWith('.mp4')) {
          initPutAttempts += 1;
          if (initPutAttempts === 1) {
            throw new Error('network blip on first init PUT');
          }
        }
        okPuts.push(url.split('/').pop());
        return { status: 200 };
      }
    }
  );
  dest.attachSessionId('test-session');

  const r1 = await dest.uploadMediaSegment({
    uri: 'https://o/channel_1000_1.ts',
    fileName: 'channel_1000_1.ts'
  });
  const r2 = await dest.uploadMediaSegment({
    uri: 'https://o/channel_1000_2.ts',
    fileName: 'channel_1000_2.ts'
  });

  assert.strictEqual(
    r1,
    false,
    'first segment reports failure (its init PUT failed)'
  );
  assert.strictEqual(
    initPutAttempts,
    2,
    'the init PUT was retried on the next segment'
  );
  assert.ok(
    okPuts.includes('channel_1000.mp4'),
    'the init was eventually accepted'
  );
  assert.strictEqual(
    r2,
    true,
    'second segment succeeds once the cached init is accepted'
  );
});

// --- (g) payload validation ---------------------------------------------------
test('createOutputDestination rejects a payload missing the ingest endpoint', () => {
  const plugin = new MediaPackageV2Output();
  assert.throws(
    () => plugin.createOutputDestination({ region: REGION }, noopLogger),
    /ingestUrls/
  );
  assert.throws(
    () =>
      plugin.createOutputDestination(
        { ingestUrls: [], region: REGION },
        noopLogger
      ),
    /ingestUrls/
  );
});

test('createOutputDestination rejects a payload missing the AWS region', () => {
  const plugin = new MediaPackageV2Output();
  assert.throws(
    () =>
      plugin.createOutputDestination(
        { ingestUrls: [{ url: 'https://abc.ingest.example/in/channel' }] },
        noopLogger
      ),
    /region/
  );
});

test('createOutputDestination rejects non-https and query/fragment ingest URLs (finding #6 + minor)', () => {
  const plugin = new MediaPackageV2Output();
  const reject = (url, re) =>
    assert.throws(
      () =>
        plugin.createOutputDestination(
          { ingestUrls: [{ url }], region: REGION },
          noopLogger
        ),
      re,
      `expected rejection for ${url}`
    );
  reject('http://abc.ingest.example/in/channel', /https/);
  reject('file:///etc/passwd', /https/);
  reject('https://abc.ingest.example/in/channel?token=abc', /query string/);
  reject('https://abc.ingest.example/in/channel#frag', /query string/);
  // A clean https URL is accepted.
  assert.doesNotThrow(() =>
    plugin.createOutputDestination(
      {
        ingestUrls: [{ url: 'https://abc.ingest.example/in/channel' }],
        region: REGION
      },
      noopLogger
    )
  );
});

// --- (h) the REAL SignatureV4 signer with fake static credentials (minor) -----
test('uploadMediaSegment with the real SignatureV4 signer produces a valid SigV4 Authorization', async () => {
  let authorization;
  const dest = new MediaPackageV2OutputDestination(
    { ingestUrls: [{ url: ENDPOINT }], region: REGION },
    noopLogger,
    {
      // No createSigner override: exercise the real @aws-sdk SignatureV4.
      credentialsProvider: async () => ({
        accessKeyId: 'AKIAFAKEEXAMPLE',
        secretAccessKey: 'fakeSecretKeyForTestOnly'
      }),
      fetch: async (url, init) => {
        if (init.method === 'GET') {
          return { status: 200, buffer: async () => AV_FIXTURE };
        }
        authorization = authorization || init.headers.authorization;
        return { status: 200 };
      }
    }
  );
  dest.attachSessionId('test-session');

  const result = await dest.uploadMediaSegment({
    uri: 'https://o/channel_1000_1.ts',
    fileName: 'channel_1000_1.ts'
  });
  assert.strictEqual(result, true, 'upload succeeds with the real signer');
  assert.ok(authorization, 'an Authorization header was produced');
  assert.ok(
    authorization.startsWith('AWS4-HMAC-SHA256 Credential=AKIAFAKEEXAMPLE/'),
    'Authorization is a SigV4 signature for the given credentials'
  );
  assert.ok(
    authorization.includes(`/${REGION}/mediapackagev2/aws4_request`),
    'the credential scope is region + ingest service'
  );
  assert.ok(
    /Signature=[0-9a-f]{64}/.test(authorization),
    'a 64-hex-char signature is present'
  );
});

test('getPayloadSchema marks both ingestUrls and region as required', () => {
  const schema = new MediaPackageV2Output().getPayloadSchema();
  assert.deepStrictEqual(schema.required.sort(), ['ingestUrls', 'region']);
});

(async () => {
  let failures = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`  ok  - ${name}`);
    } catch (err) {
      failures += 1;
      console.error(`  FAIL - ${name}`);
      console.error(`        ${err.message}`);
    }
  }

  console.log(`\n${tests.length - failures}/${tests.length} passed`);
  if (failures > 0) {
    process.exit(1);
  }
})();
