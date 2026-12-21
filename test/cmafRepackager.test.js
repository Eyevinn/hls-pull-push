/* eslint-disable no-console, @typescript-eslint/no-var-requires */
// This is a standalone CommonJS test harness (the repo has no wired test
// runner), so it `require()`s the compiled module out of `dist/` and the
// no-var-requires rule does not apply here.
// Fixture-based unit test for the TS -> CMAF repackaging module.
//
// The repository has no wired test runner (`npm test` prints a warning and
// exits 0), so this standalone script exercises the compiled module against
// committed MPEG-TS fixtures using Node's built-in `assert`. Run it with:
//
//     npm run build && node test/cmafRepackager.test.js
//
// No live endpoint is required: the fixtures under test/fixtures are small
// MPEG-TS segments (H.264 video + AAC audio, and a video-only variant).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const muxjs = require('mux.js');

const {
  TsToCmafRepackager,
  repackageTsToCmaf,
  readBaseMediaDecodeTime,
  CmafRepackageError
} = require('../dist/src/util/cmafRepackager');

const FIXTURES = path.join(__dirname, 'fixtures');
const AV_FIXTURE = fs.readFileSync(
  path.join(FIXTURES, 'segment-video-audio.mpegts')
);
const VIDEO_FIXTURE = fs.readFileSync(
  path.join(FIXTURES, 'segment-video-only.mpegts')
);

const boxTypes = (bytes) =>
  muxjs.mp4.tools
    .inspect(Uint8Array.prototype.slice.call(bytes))
    .map((b) => b.type);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// --- A valid CMAF init segment is an ftyp followed by a moov -----------------
function assertValidInit(init) {
  assert.ok(init && init.data.byteLength > 0, 'init segment has bytes');
  assert.deepStrictEqual(
    boxTypes(init.data),
    ['ftyp', 'moov'],
    'init segment is ftyp + moov'
  );
}

// --- A valid CMAF media fragment is moof + mdat (possibly repeated) -----------
function assertValidFragment(fragment) {
  assert.ok(fragment && fragment.data.byteLength > 0, 'fragment has bytes');
  const types = boxTypes(fragment.data);
  assert.ok(types.length >= 2, 'fragment has at least two boxes');
  assert.strictEqual(types[0], 'moof', 'fragment starts with moof');
  assert.strictEqual(types[1], 'mdat', 'moof is followed by mdat');
  for (let i = 0; i < types.length; i += 2) {
    assert.strictEqual(types[i], 'moof', 'even boxes are moof');
    assert.strictEqual(types[i + 1], 'mdat', 'odd boxes are mdat');
  }
}

test('video+audio TS produces separate CMAF video and audio tracks', () => {
  const result = repackageTsToCmaf(AV_FIXTURE);
  const trackTypes = result.initSegments.map((i) => i.trackType).sort();
  assert.deepStrictEqual(
    trackTypes,
    ['audio', 'video'],
    'both audio and video init segments are produced'
  );
  assert.strictEqual(result.fragments.length, 2, 'one fragment per track');
  result.initSegments.forEach(assertValidInit);
  result.fragments.forEach(assertValidFragment);
});

test('video-only TS produces a single CMAF video track', () => {
  const result = repackageTsToCmaf(VIDEO_FIXTURE);
  assert.strictEqual(result.initSegments.length, 1, 'one init segment');
  assert.strictEqual(result.initSegments[0].trackType, 'video');
  assert.strictEqual(result.fragments.length, 1, 'one media fragment');
  assertValidInit(result.initSegments[0]);
  assertValidFragment(result.fragments[0]);
});

test('remux:true produces a single combined track', () => {
  const result = repackageTsToCmaf(AV_FIXTURE, { remux: true });
  assert.strictEqual(result.initSegments.length, 1, 'one combined init');
  assert.strictEqual(result.initSegments[0].trackType, 'combined');
  assert.strictEqual(result.fragments.length, 1, 'one combined fragment');
  assertValidInit(result.initSegments[0]);
  assertValidFragment(result.fragments[0]);
});

test('baseMediaDecodeTime is written into and read back from the fragment', () => {
  const bmdt = 90000; // 1s at the 90kHz video timescale
  const result = repackageTsToCmaf(
    VIDEO_FIXTURE,
    {},
    { baseMediaDecodeTime: bmdt }
  );
  assert.strictEqual(
    result.fragments[0].baseMediaDecodeTime,
    bmdt,
    'fragment reports the requested decode time'
  );
  assert.strictEqual(
    readBaseMediaDecodeTime(result.fragments[0].data),
    bmdt,
    'tfdt in the fragment carries the decode time'
  );
});

test('streaming repackager emits each track init only once', () => {
  const repackager = new TsToCmafRepackager();
  const first = repackager.repackage(AV_FIXTURE, { baseMediaDecodeTime: 0 });
  const second = repackager.repackage(AV_FIXTURE, {
    baseMediaDecodeTime: 90000
  });

  assert.strictEqual(
    first.initSegments.length,
    2,
    'first segment emits both track inits'
  );
  assert.strictEqual(
    second.initSegments.length,
    0,
    'second segment emits no init (already sent)'
  );
  assert.strictEqual(
    second.fragments.length,
    2,
    'second segment still has fragments'
  );
  first.initSegments.forEach(assertValidInit);
  second.fragments.forEach(assertValidFragment);

  const videoFragment = second.fragments.find((f) => f.trackType === 'video');
  assert.strictEqual(
    videoFragment.baseMediaDecodeTime,
    90000,
    'streaming consumer controls the fragment timeline'
  );
});

test('reset() re-emits init segments', () => {
  const repackager = new TsToCmafRepackager();
  repackager.repackage(VIDEO_FIXTURE);
  assert.strictEqual(
    repackager.repackage(VIDEO_FIXTURE).initSegments.length,
    0
  );
  repackager.reset();
  assert.strictEqual(
    repackager.repackage(VIDEO_FIXTURE).initSegments.length,
    1,
    'init is emitted again after reset()'
  );
});

test('empty input is rejected', () => {
  assert.throws(
    () => repackageTsToCmaf(Buffer.alloc(0)),
    CmafRepackageError,
    'empty buffer throws CmafRepackageError'
  );
});

test('non-MPEG-TS input yields no fragments and is rejected', () => {
  assert.throws(
    () => repackageTsToCmaf(Buffer.from('this is not a transport stream')),
    CmafRepackageError,
    'garbage input throws CmafRepackageError'
  );
});

let failures = 0;
for (const { name, fn } of tests) {
  try {
    fn();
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
