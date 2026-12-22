/* eslint-disable no-console, @typescript-eslint/no-var-requires */
// This is a standalone CommonJS test harness (the repo has no wired test
// runner), so it `require()`s the compiled module out of `dist/` and the
// no-var-requires rule does not apply here.
// Unit test for the signed-request (SigV4) CMAF ingest output plugin.
//
// The repository has no wired test runner (`npm test` prints a warning and
// exits 0), so this standalone script exercises the compiled module using
// Node's built-in `assert`. Run it with:
//
//     npm run build && node test/mediapackagev2.test.js
//
// No live endpoint and no real AWS credentials are required: the SigV4 signer,
// the AWS credential provider and the HTTP layer are all injected as stubs,
// while a committed MPEG-TS fixture is repackaged to real CMAF so the produced
// ingest body can be inspected.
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

const boxTypes = (bytes) =>
  muxjs.mp4.tools
    .inspect(Uint8Array.prototype.slice.call(bytes))
    .map((b) => b.type);

const noopLogger = {
  verbose: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// --- (a) a signed CMAF ingest request is produced ----------------------------
test('uploadMediaSegment repackages to CMAF and SigV4-signs every ingest PUT', async () => {
  const REGION = 'eu-north-1';
  const ENDPOINT = 'https://abc123.ingest.eu-north-1.amazonaws.com/in/channel';

  // Stub AWS credential provider (never reads real AWS_* env).
  const credentialsProvider = async () => ({
    accessKeyId: 'AKIA_TEST',
    secretAccessKey: 'SECRET_TEST'
  });

  // Stub SigV4 signer: capture the config it is constructed with and add an
  // Authorization header when asked to sign, mimicking the AWS SDK signer.
  let signerConfig;
  let signCalls = 0;
  const createSigner = (config) => {
    signerConfig = config;
    return {
      sign: async (request) => {
        signCalls += 1;
        return {
          ...request,
          headers: {
            ...request.headers,
            authorization:
              'AWS4-HMAC-SHA256 Credential=AKIA_TEST/20261222/' +
              REGION +
              '/mediapackagev2/aws4_request, SignedHeaders=host, Signature=deadbeef',
            'x-amz-date': '20261222T000000Z'
          }
        };
      }
    };
  };

  // Stub HTTP layer: serve the TS fixture on GET, record every PUT.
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
    { createSigner, credentialsProvider, fetch: fetchStub }
  );
  dest.attachSessionId('test-session');

  const result = await dest.uploadMediaSegment({
    uri: 'https://origin.example/live/seg001.ts',
    fileName: 'seg001.ts'
  });
  assert.strictEqual(result, true, 'upload reports success');

  // Signer was constructed with the correct region / service / credentials.
  assert.ok(signerConfig, 'signer was constructed');
  assert.strictEqual(signerConfig.region, REGION, 'signer uses the AWS region');
  assert.strictEqual(
    signerConfig.service,
    'mediapackagev2',
    'signer uses the channel-ingest signing service'
  );
  assert.strictEqual(
    signerConfig.credentials,
    credentialsProvider,
    'signer uses the provided AWS credential provider'
  );

  // The AV fixture yields two track inits (ftyp+moov) + two media fragments
  // (moof+mdat): four signed PUTs to the single endpoint.
  assert.strictEqual(signCalls, 4, 'every ingest request was signed');
  assert.strictEqual(puts.length, 4, 'four CMAF objects were PUT');

  const inits = puts.filter((p) => p.url.endsWith('-init.mp4'));
  const fragments = puts.filter((p) => p.url.endsWith('.m4s'));
  assert.strictEqual(inits.length, 2, 'two init segments uploaded');
  assert.strictEqual(fragments.length, 2, 'two media fragments uploaded');

  // Every PUT body is CMAF (fragmented-MP4), NOT the raw MPEG-TS it came from.
  inits.forEach((p) => {
    assert.deepStrictEqual(
      boxTypes(p.body),
      ['ftyp', 'moov'],
      'init body is a CMAF ftyp+moov segment'
    );
  });
  fragments.forEach((p) => {
    const types = boxTypes(p.body);
    assert.strictEqual(types[0], 'moof', 'fragment body starts with moof');
    assert.strictEqual(types[1], 'mdat', 'moof is followed by mdat');
    assert.ok(
      !p.body.equals(AV_FIXTURE),
      'fragment body is repackaged CMAF, not raw TS'
    );
  });

  // Every PUT carries the SigV4 Authorization header the signer produced.
  puts.forEach((p) => {
    assert.ok(
      p.headers && p.headers.authorization,
      'PUT carries a SigV4 Authorization header'
    );
    assert.ok(
      p.headers.authorization.startsWith('AWS4-HMAC-SHA256'),
      'Authorization header is a SigV4 signature'
    );
  });
});

// --- (b) payload validation rejects missing endpoint / region ----------------
test('createOutputDestination rejects a payload missing the ingest endpoint', () => {
  const plugin = new MediaPackageV2Output();
  assert.throws(
    () => plugin.createOutputDestination({ region: 'eu-north-1' }, noopLogger),
    /ingestUrls/,
    'missing endpoint is rejected'
  );
  assert.throws(
    () =>
      plugin.createOutputDestination(
        { ingestUrls: [], region: 'eu-north-1' },
        noopLogger
      ),
    /ingestUrls/,
    'empty endpoint list is rejected'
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
    /region/,
    'missing region is rejected'
  );
});

test('getPayloadSchema marks both ingestUrls and region as required', () => {
  const schema = new MediaPackageV2Output().getPayloadSchema();
  assert.deepStrictEqual(
    schema.required.sort(),
    ['ingestUrls', 'region'],
    'schema requires endpoint and region'
  );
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
