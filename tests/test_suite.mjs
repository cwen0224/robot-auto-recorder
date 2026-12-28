import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const OUT_DIR = path.resolve(__dirname, '..', 'src');
const codeGsPath = path.join(OUT_DIR, 'Code.gs');
const indexHtmlPath = path.join(OUT_DIR, 'Index.html');
const manifestJsonPath = path.join(OUT_DIR, 'appsscript.json');

const codeGs = fs.readFileSync(codeGsPath, 'utf8');
const indexHtml = fs.readFileSync(indexHtmlPath, 'utf8');
const appsscriptRaw = fs.readFileSync(manifestJsonPath, 'utf8');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name}\n  -> ${err.message}`);
    failed++;
  }
}

/* 1. Syntax & Manifest Checks */
test('appsscript.json is valid JSON with V8 & Asia/Taipei & minimal drive scope', () => {
  const m = JSON.parse(appsscriptRaw);
  assert.equal(m.runtimeVersion, 'V8');
  assert.equal(m.timeZone, 'Asia/Taipei');
  assert.deepEqual(m.oauthScopes, ['https://www.googleapis.com/auth/drive']);
  assert.equal(m.webapp.executeAs, 'USER_DEPLOYING');
});

test('Code.gs parses cleanly with vm.Script (zero syntax errors)', () => {
  new vm.Script(codeGs, { filename: 'Code.gs' });
});

const scriptMatches = [...indexHtml.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
assert.ok(scriptMatches.length >= 1, 'Expected at least one <script> block in Index.html');
const clientJs = scriptMatches.map((m) => m[1]).join('\n');

test('Index.html <script> parses cleanly with vm.Script (zero syntax errors)', () => {
  new vm.Script(clientJs, { filename: 'Index.html' });
});

/* Load pure client functions into isolated VM context */
const clientCtx = vm.createContext({
  console,
  Math,
  Number,
  String,
  Array,
  Object,
  Boolean,
  Float32Array,
  Uint8Array,
  ArrayBuffer,
  DataView,
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  atob: (b) => Buffer.from(b, 'base64').toString('binary'),
  window: { addEventListener: () => {} },
  sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  document: {
    getElementById: () => ({}),
    querySelectorAll: () => [],
  },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
});
vm.runInContext(clientJs, clientCtx);

/* 2. WAV 24-bit/48kHz Mono Encoder + Resampler Tests */
function decodeS24LE(bytes, byteOffset) {
  const b0 = bytes[byteOffset];
  const b1 = bytes[byteOffset + 1];
  const b2 = bytes[byteOffset + 2];
  let val = b0 | (b1 << 8) | (b2 << 16);
  if (val & 0x800000) val -= 0x1000000;
  return val;
}

test('WAV encoder header, byte length, and PCM_S24LE sample accuracy', () => {
  const testSamples = new Float32Array([0.0, 1.0, -1.0, 0.5, -0.5]);
  const res = clientCtx.encodeWav24BitMono(testSamples, 48000);
  assert.equal(res.byteLength, 44 + testSamples.length * 3);
  const view = new DataView(res.buffer);
  const bytes = res.bytes;

  const riff = String.fromCharCode(...bytes.slice(0, 4));
  const wave = String.fromCharCode(...bytes.slice(8, 12));
  const fmt = String.fromCharCode(...bytes.slice(12, 16));
  const data = String.fromCharCode(...bytes.slice(36, 40));

  assert.equal(riff, 'RIFF');
  assert.equal(wave, 'WAVE');
  assert.equal(fmt, 'fmt ');
  assert.equal(data, 'data');
  assert.equal(view.getUint32(4, true), 36 + 15);
  assert.equal(view.getUint16(20, true), 1);       // PCM
  assert.equal(view.getUint16(22, true), 1);       // 1 ch mono
  assert.equal(view.getUint32(24, true), 48000);   // 48kHz
  assert.equal(view.getUint32(28, true), 144000);  // byteRate = 48000 * 3
  assert.equal(view.getUint16(32, true), 3);       // blockAlign
  assert.equal(view.getUint16(34, true), 24);      // 24-bit
  assert.equal(view.getUint32(40, true), 15);      // dataSize

  assert.equal(decodeS24LE(bytes, 44 + 0), 0);
  assert.equal(decodeS24LE(bytes, 44 + 3), 8388607);
  assert.equal(decodeS24LE(bytes, 44 + 6), -8388608);
  assert.ok(Math.abs(decodeS24LE(bytes, 44 + 9) - 4194304) <= 1);
  assert.ok(Math.abs(decodeS24LE(bytes, 44 + 12) - (-4194304)) <= 1);
});

test('Linear resampler converts 44100 Hz -> 48000 Hz cleanly', () => {
  const srIn = 44100;
  const srOut = 48000;
  const durSec = 0.5;
  const input = new Float32Array(Math.round(srIn * durSec));
  for (let i = 0; i < input.length; i++) {
    input[i] = Math.sin(2 * Math.PI * 440 * (i / srIn));
  }
  const out = clientCtx.resampleFloat32Linear(input, srIn, srOut);
  assert.equal(out.length, Math.round(srOut * durSec));
  assert.ok(Math.abs(out[0]) < 1e-6);
  // Check peak stays near 1.0
  let maxAbs = 0;
  for (let i = 0; i < out.length; i++) {
    if (Math.abs(out[i]) > maxAbs) maxAbs = Math.abs(out[i]);
  }
  assert.ok(maxAbs > 0.99 && maxAbs <= 1.0);
});

/* 3. Pure-Onset RMS + ZCR Detection Tests (5 Scenarios) */
function makeSyntheticBuffer(durationSec, sr, events) {
  const buf = new Float32Array(Math.round(durationSec * sr));
  // Subtle ambient noise floor (~0.0005)
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let i = 0; i < buf.length; i++) {
    buf[i] = rand() * 0.0004;
  }
  for (const ev of events) {
    const startIdx = Math.max(0, Math.floor(ev.start * sr));
    const endIdx = Math.min(buf.length, Math.floor(ev.end * sr));
    for (let i = startIdx; i < endIdx; i++) {
      const t = (i - startIdx) / sr;
      if (ev.type === 'rumble') {
        // 40 Hz low-frequency thump -> ZCR ~ 0.0017 (< 0.01, must be rejected!)
        buf[i] += Math.sin(2 * Math.PI * 40 * t) * ev.amp;
      } else if (ev.type === 'hiss') {
        // High-frequency alternating breath/hiss -> ZCR ~ 0.9 (> 0.35, must be rejected!)
        buf[i] += (i % 2 === 0 ? 1 : -1) * ev.amp;
      } else if (ev.type === 'speech') {
        // Simulated voiced speech harmonic ~400-900 Hz -> ZCR ~ 0.03-0.08
        buf[i] += (0.7 * Math.sin(2 * Math.PI * 500 * t) + 0.3 * Math.sin(2 * Math.PI * 1000 * t)) * ev.amp;
      }
    }
  }
  return buf;
}

const AP = { safety_preroll_sec: 0.05, max_expected_human_lag_sec: 1.2 };

test('Onset Scenario A (seg_01): expected=0.051s, lag=+0.320s + rumble + hiss', () => {
  const sr = 48000;
  const trueOnset = 0.051 + 0.320; // 0.371s
  const buf = makeSyntheticBuffer(3.0, sr, [
    { type: 'rumble', start: 0.08, end: 0.16, amp: 0.15 },
    { type: 'hiss', start: 0.20, end: 0.28, amp: 0.08 },
    { type: 'speech', start: trueOnset, end: 1.5, amp: 0.25 },
  ]);
  const res = clientCtx.detectSpeechOnsetRmsZcr(buf, sr, 0.051, AP);
  assert.equal(res.fallback_used, false);
  assert.equal(res.per_word_time_stretch, false);
  assert.equal(res.detector, 'rms_plus_zcr');
  assert.ok(
    Math.abs(res.onset_offset_sec - 0.320) <= 0.03,
    `Expected offset ~0.320, got ${res.onset_offset_sec}`
  );
  assert.ok(
    Math.abs(res.trimmed_start_sec - 0.270) <= 0.03,
    `Expected trimmed_start ~0.270, got ${res.trimmed_start_sec}`
  );
});

test('Onset Scenario B (seg_02): mid-segment entry expected=8.374s, lag=+0.250s', () => {
  const sr = 48000;
  const expected = 8.374;
  const trueOnset = expected + 0.250; // 8.624s
  const buf = makeSyntheticBuffer(12.0, sr, [
    // Earlier co-host chatter well outside search window must NOT confuse detector
    { type: 'speech', start: 0.5, end: 4.0, amp: 0.25 },
    { type: 'speech', start: trueOnset, end: 10.5, amp: 0.25 },
  ]);
  const res = clientCtx.detectSpeechOnsetRmsZcr(buf, sr, expected, AP);
  assert.equal(res.fallback_used, false);
  assert.ok(
    Math.abs(res.onset_offset_sec - 0.250) <= 0.03,
    `Expected offset ~0.250, got ${res.onset_offset_sec}`
  );
  assert.ok(res.search_window_start_sec >= 7.8 && res.search_window_start_sec <= 7.9);
});

test('Onset Scenario C (seg_08): falsy expected=0.0s handled accurately', () => {
  const sr = 48000;
  const buf = makeSyntheticBuffer(3.0, sr, [
    { type: 'speech', start: 0.18, end: 1.5, amp: 0.25 },
  ]);
  const res = clientCtx.detectSpeechOnsetRmsZcr(buf, sr, 0.0, AP);
  assert.equal(res.fallback_used, false);
  assert.equal(res.first_target_relative_onset_sec, 0);
  assert.ok(
    Math.abs(res.onset_offset_sec - 0.18) <= 0.03,
    `Expected offset ~0.18, got ${res.onset_offset_sec}`
  );
});

test('Onset Scenario D (seg_07): expected=null safe fallback without NaN', () => {
  const sr = 48000;
  const buf = makeSyntheticBuffer(2.0, sr, [{ type: 'speech', start: 0.3, end: 1.0, amp: 0.2 }]);
  const res = clientCtx.detectSpeechOnsetRmsZcr(buf, sr, null, AP);
  assert.equal(res.fallback_used, true);
  assert.equal(res.onset_offset_sec, 0);
  assert.equal(res.trimmed_start_sec, 0);
  assert.equal(Number.isNaN(res.onset_offset_sec), false);
});

test('Onset Scenario E: pure silence safe fallback without NaN or crash', () => {
  const sr = 48000;
  const buf = new Float32Array(sr * 2);
  const res = clientCtx.detectSpeechOnsetRmsZcr(buf, sr, 0.1, AP);
  assert.equal(res.fallback_used, true);
  assert.equal(res.onset_offset_sec, 0);
  assert.equal(res.trimmed_start_sec, 0);
  assert.equal(Number.isNaN(res.onset_offset_sec), false);
});

test('Overlay playback timing handles positive and negative onset offsets', () => {
  const pos = clientCtx.computeOverlayPlaybackTiming(0.32, 0.27, 0.05);
  assert.ok(Math.abs(pos.takeStartOffsetSec - 0.27) < 1e-6);
  assert.ok(Math.abs(pos.guideDelaySec - 0.05) < 1e-6);
  assert.equal(pos.takeDelaySec, 0);

  const neg = clientCtx.computeOverlayPlaybackTiming(-0.12, 0, 0.05);
  assert.equal(neg.takeStartOffsetSec, 0);
  assert.ok(Math.abs(neg.takeDelaySec - 0.12) < 1e-6);
  assert.equal(neg.guideDelaySec, 0);
});

/* 4. Code.gs Mocked Integration Tests */
function createMockDriveEnv() {
  let idCounter = 1;
  const filesById = new Map();
  const foldersById = new Map();

  function makeIterator(arr) {
    let i = 0;
    return {
      hasNext: () => i < arr.length,
      next: () => arr[i++],
    };
  }

  function createMockFolder(id, name) {
    const folder = {
      id,
      name,
      getId: () => id,
      getName: () => name,
      getFiles: () => makeIterator([...filesById.values()].filter((f) => f.parents.has(id))),
      getFilesByName: (n) => makeIterator([...filesById.values()].filter((f) => f.parents.has(id) && f.name === n)),
      createFile: (a, b, c) => {
        if (typeof a === 'object' && a._isBlob) {
          return createMockFile(a.name, a.bytes, a.mimeType, id);
        }
        return createMockFile(a, Buffer.from(b, 'utf8'), c || 'text/plain', id);
      },
    };
    foldersById.set(id, folder);
    return folder;
  }

  function createMockFile(name, dataBuf, mimeType, parentFolderId) {
    const id = 'file_' + idCounter++;
    const file = {
      id,
      name,
      bytes: Buffer.from(dataBuf),
      mimeType: mimeType || 'application/octet-stream',
      trashed: false,
      parents: new Set([parentFolderId]),
      createdAt: new Date('2026-12-27T18:10:00+08:00'),
      getId: () => file.id,
      getName: () => file.name,
      getSize: () => file.bytes.length,
      getMimeType: () => file.mimeType,
      isTrashed: () => file.trashed,
      setTrashed: (flag) => { file.trashed = Boolean(flag); },
      getDateCreated: () => file.createdAt,
      setContent: (str) => {
        file.bytes = Buffer.from(str, 'utf8');
        return file;
      },
      getBlob: () => ({
        getDataAsString: () => file.bytes.toString('utf8'),
        getBytes: () => Array.from(file.bytes, (b) => (b > 127 ? b - 256 : b)),
      }),
      getParents: () => makeIterator([...file.parents].map((pid) => foldersById.get(pid)).filter(Boolean)),
      moveTo: (targetFolder) => {
        file.parents.clear();
        file.parents.add(targetFolder.getId());
        return file;
      },
    };
    filesById.set(id, file);
    return file;
  }

  const activeFolder = createMockFolder('1VKPRsRogYR6br0DTdPreACGqXLaLfUIi', 'active');
  const doneFolder = createMockFolder('1N0c_VZO5aJOw0zhGriQz0a0QgQxlJk6C', 'done');
  const outFolder = createMockFolder('OUT_EP01', 'cl1_out');

  const sampleDispatch = {
    $schema: 'teleprompter_dispatch.v1',
    episode_id: 'CL1_TEST',
    display_title: 'CL1 測試企劃',
    target_speaker: 'someone',
    status: 'ready',
    total_duration_sec: 120.5,
    fps: 30,
    created_at: '2026-12-27T18:00:00+08:00',
    audio: {
      guide_mix_filename: 'mix_48k.mp3',
      guide_mix_drive_file_id: 'GUIDE_FILE_ID',
      duration_sec: 120.5,
    },
    output: {
      output_folder_id: 'OUT_EP01',
      manifest_filename: 'recording_manifest.json',
      take_naming_pattern: '{segment_id}_{target_speaker}_take{take_num:02d}.wav',
      recording_spec: { container: 'wav', sample_rate_hz: 48000, bit_depth: 24, channels: 1 },
      alignment_policy: { mode: 'segment_onset_only', per_word_time_stretch: false, safety_preroll_sec: 0.05 },
    },
    segments: [
      { segment_id: 'seg_01', page_number: 1, title: '開場', start_sec: 0, end_sec: 10, duration_sec: 10, has_target_speaker: true, first_target_relative_onset_sec: 0.051, lines: [] },
      { segment_id: 'seg_02', page_number: 2, title: '搭檔純對話', start_sec: 10, end_sec: 25, duration_sec: 15, has_target_speaker: false, first_target_relative_onset_sec: null, lines: [] },
      { segment_id: 'seg_03', page_number: 3, title: '結語', start_sec: 25, end_sec: 40, duration_sec: 15, has_target_speaker: true, first_target_relative_onset_sec: 0.0, lines: [] },
    ],
  };

  const dispatchFile = createMockFile(
    'teleprompter_dispatch_CL1_TEST.json',
    Buffer.from(JSON.stringify(sampleDispatch), 'utf8'),
    'application/json',
    activeFolder.getId()
  );

  // Add a fake guide audio file (500 bytes)
  const guideBytes = Buffer.alloc(500);
  for (let i = 0; i < 500; i++) guideBytes[i] = i % 256;
  const guideFile = createMockFile('mix_48k.mp3', guideBytes, 'audio/mpeg', outFolder.getId());

  const DriveApp = {
    getFolderById: (id) => {
      if (!foldersById.has(id)) throw new Error('Folder not found: ' + id);
      return foldersById.get(id);
    },
    getFileById: (id) => {
      if (!filesById.has(id)) throw new Error('File not found: ' + id);
      return filesById.get(id);
    },
  };

  const Utilities = {
    formatDate: () => '2026-12-27T18:10:00+08:00',
    base64Decode: (b64) => {
      const buf = Buffer.from(b64, 'base64');
      return Array.from(buf, (b) => (b > 127 ? b - 256 : b));
    },
    base64Encode: (signedBytes) => {
      const u = Uint8Array.from(signedBytes, (b) => (b < 0 ? b + 256 : b));
      return Buffer.from(u).toString('base64');
    },
    newBlob: (signedBytes, mimeType, name) => {
      const u = Uint8Array.from(signedBytes, (b) => (b < 0 ? b + 256 : b));
      return { _isBlob: true, bytes: Buffer.from(u), mimeType, name };
    },
  };

  const LockService = {
    getScriptLock: () => ({
      waitLock: () => true,
      releaseLock: () => true,
    }),
  };

  const Logger = { log: () => {} };
  const HtmlService = {
    XFrameOptionsMode: { ALLOWALL: 'ALLOWALL' },
    createTemplateFromFile: () => ({
      evaluate: () => ({
        setTitle() { return this; },
        addMetaTag() { return this; },
        setXFrameOptionsMode() { return this; },
      }),
    }),
  };

  const ctx = vm.createContext({ DriveApp, Utilities, LockService, Logger, HtmlService, console, Math, Number, String, Array, Object, Boolean, JSON, RegExp, Date, Error });
  vm.runInContext(codeGs, ctx);

  return { ctx, activeFolder, doneFolder, outFolder, dispatchFile, guideFile, filesById };
}

function assertNoMsKeys(obj, label) {
  const keys = [];
  function walk(v, p) {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${p}[${i}]`));
    else if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v)) {
        if (/Ms$/i.test(k)) keys.push(`${p}.${k}`);
        walk(val, `${p}.${k}`);
      }
    }
  }
  walk(obj, label);
  assert.deepEqual(keys, [], `Found forbidden *Ms keys: ${keys.join(', ')}`);
}

test('Code.gs full lifecycle: list -> load -> multi-take (no overwrite) -> select -> auto-archive', () => {
  const env = createMockDriveEnv();
  const { ctx, activeFolder, doneFolder, dispatchFile, guideFile } = env;

  // 1. listActiveProjects
  const list = ctx.listActiveProjects();
  assert.equal(list.length, 1);
  assert.equal(list[0].episode_id, 'CL1_TEST');
  assert.equal(list[0].total_pages, 3);
  assert.equal(list[0].recordable_segments, 2);
  assert.equal(list[0].skipped_segments, 1);
  assert.equal(list[0].completed_segments, 0);

  // 2. loadProject initializes manifest cleanly
  const loaded = ctx.loadProject(dispatchFile.getId());
  assert.equal(loaded.manifest.$schema, 'recording_manifest.v1');
  assert.equal(loaded.manifest.total_segments, 2);
  assert.equal(loaded.manifest.skipped_segments, 1);
  assert.equal(loaded.manifest.segments[1].status, 'skipped');
  assertNoMsKeys(loaded.manifest, 'manifest_init');

  // 3. uploadTake #1 on seg_01
  const fakeWav = Buffer.alloc(104, 1);
  const up1 = ctx.uploadTake({
    dispatchFileId: dispatchFile.getId(),
    segmentId: 'seg_01',
    wavBase64: fakeWav.toString('base64'),
    expectedByteLength: fakeWav.length,
    durationSec: 0.0004,
    onsetOffsetSec: 0.32,
    trimmedStartSec: 0.27,
    alignment: { first_target_relative_onset_sec: 0.051, detected_onset_sec: 0.371, onset_offset_sec: 0.32, trimmed_start_sec: 0.27 },
  });
  assert.equal(up1.ok, true);
  assert.equal(up1.take.filename, 'seg_01_someone_take01.wav');
  assert.equal(up1.manifest.segments[0].selected_take, 1);
  assert.equal(up1.archived, false); // seg_03 still pending!
  assert.equal(dispatchFile.parents.has(activeFolder.getId()), true);

  // 4. uploadTake #2 on seg_01 (must NOT overwrite take01!)
  const up2 = ctx.uploadTake({
    dispatchFileId: dispatchFile.getId(),
    segmentId: 'seg_01',
    wavBase64: fakeWav.toString('base64'),
    expectedByteLength: fakeWav.length,
    durationSec: 0.0004,
    onsetOffsetSec: 0.15,
    trimmedStartSec: 0.1,
    alignment: { first_target_relative_onset_sec: 0.051, detected_onset_sec: 0.201, onset_offset_sec: 0.15, trimmed_start_sec: 0.1 },
  });
  assert.equal(up2.take.filename, 'seg_01_someone_take02.wav');
  assert.equal(up2.manifest.segments[0].takes.length, 2);
  assert.equal(up2.archived, false);

  // 5. Switch selected_take to 2 & star take 2
  const selRes = ctx.updateSegmentSelection({
    dispatchFileId: dispatchFile.getId(),
    segmentId: 'seg_01',
    selectedTake: 2,
    toggleStarTakeNumber: 2,
    starred: true,
  });
  assert.equal(selRes.manifest.segments[0].selected_take, 2);
  assert.equal(selRes.manifest.segments[0].takes[1].starred, true);
  assert.equal(selRes.archived, false);

  // 6. Upload take on seg_03 -> NOW all recordable segments complete -> auto-archive to done/!
  const up3 = ctx.uploadTake({
    dispatchFileId: dispatchFile.getId(),
    segmentId: 'seg_03',
    wavBase64: fakeWav.toString('base64'),
    expectedByteLength: fakeWav.length,
    durationSec: 0.0004,
    onsetOffsetSec: 0.0,
    trimmedStartSec: 0.0,
    alignment: { first_target_relative_onset_sec: 0.0, detected_onset_sec: 0.0, onset_offset_sec: 0.0, trimmed_start_sec: 0.0 },
  });
  assert.equal(up3.ok, true);
  assert.equal(up3.archived, true);
  assert.equal(up3.manifest.episode_completed, true);
  assert.equal(up3.manifest.status, 'completed');
  assert.equal(up3.manifest.completed_segments, 2);
  assert.equal(dispatchFile.parents.has(doneFolder.getId()), true);
  assert.equal(dispatchFile.parents.has(activeFolder.getId()), false);
  assertNoMsKeys(up3.manifest, 'manifest_final');

  // 7. Chunked audio streaming round-trip
  const meta = ctx.getAudioFileMeta(guideFile.getId());
  assert.equal(meta.sizeBytes, 500);
  const c1 = ctx.getAudioChunkBase64(guideFile.getId(), 0, 200);
  const c2 = ctx.getAudioChunkBase64(guideFile.getId(), 200, 300);
  assert.equal(c1.eof, false);
  assert.equal(c2.eof, true);
  const merged = Buffer.concat([Buffer.from(c1.base64, 'base64'), Buffer.from(c2.base64, 'base64')]);
  assert.equal(merged.length, 500);
  assert.equal(merged[0], 0);
  assert.equal(merged[499], 499 % 256);
});

/* 5. Regression Tests for Independent Blind Critic Findings */
test('Regression #1a (Critic repro): expected=0.0, actual=0.35 (silence < 15% of window)', () => {
  const sr = 48000;
  // 2.7s total buffer where speech runs continuously from 0.35s to 2.7s (only ~12.9% silence!)
  const buf = makeSyntheticBuffer(2.7, sr, [
    { type: 'speech', start: 0.35, end: 2.7, amp: 0.25 },
  ]);
  const res = clientCtx.detectSpeechOnsetRmsZcr(buf, sr, 0.0, AP);
  assert.equal(res.fallback_used, false, 'Must detect onset even when silence < 15%');
  assert.ok(
    Math.abs(res.onset_offset_sec - 0.35) <= 0.03,
    `Expected offset ~0.35, got ${res.onset_offset_sec}`
  );
  assert.ok(
    Math.abs(res.trimmed_start_sec - 0.30) <= 0.03,
    `Expected trimmed_start ~0.30, got ${res.trimmed_start_sec}`
  );
});

test('Regression #1b (Critic repro): expected=1.0, actual=0.80 (early onset)', () => {
  const sr = 48000;
  // 3.7s total buffer where speech starts early at 0.80s and continues strongly
  const buf = makeSyntheticBuffer(3.7, sr, [
    { type: 'speech', start: 0.80, end: 3.7, amp: 0.25 },
  ]);
  const res = clientCtx.detectSpeechOnsetRmsZcr(buf, sr, 1.0, AP);
  assert.equal(res.fallback_used, false, 'Must detect early onset at 0.80s');
  assert.ok(
    Math.abs(res.onset_offset_sec - (-0.20)) <= 0.03,
    `Expected offset ~-0.20, got ${res.onset_offset_sec}`
  );
  assert.equal(res.trimmed_start_sec, 0);
});

test('Regression #2 & #5-#11: Index.html static contract checks for worklet, silentGain, guards & delegated listeners', () => {
  // #2 AudioWorklet registration guard, stop signal, silentGain cleanup
  assert.ok(indexHtml.includes('state.workletLoaded'), 'Missing workletLoaded guard');
  assert.ok(indexHtml.includes('this.stopped = false;'), 'Missing processor stop flag');
  assert.ok(indexHtml.includes('if (this.stopped) return false;'), 'Missing return false when stopped');
  assert.ok(indexHtml.includes("postMessage('stop')"), 'Missing stop message in stopRecording');
  assert.ok(indexHtml.includes('state.recNode.port.close()'), 'Missing port.close() in stopRecording');
  assert.ok(indexHtml.includes('state.recSilentGain = silentGain'), 'Missing recSilentGain tracking');
  assert.ok(indexHtml.includes('state.recSilentGain.disconnect()'), 'Missing recSilentGain cleanup');

  // #5 initMicrophone disconnect + OverconstrainedError fallback
  assert.ok(indexHtml.includes('state.micSource.disconnect()'), 'Missing micSource disconnect');
  assert.ok(indexHtml.includes('OverconstrainedError'), 'Missing OverconstrainedError fallback');

  // #6 Dynamic safety_preroll_sec in togglePlayTake
  assert.ok(indexHtml.includes('takeObj.alignment.pre_roll_buffer_sec'), 'Missing dynamic preroll lookup');

  // #7 Double-submit manifest mutation lock
  assert.ok(indexHtml.includes('state.isMutatingManifest'), 'Missing isMutatingManifest guard');

  // #8 loadGuideAudio race guard
  assert.ok(indexHtml.includes('const reqDispatchId = state.dispatchFileId;'), 'Missing reqDispatchId race guard');

  // #9 Min-duration guard (< 0.25s)
  assert.ok(indexHtml.includes('durationSec < 0.25'), 'Missing min-duration guard');

  // #10 btnRecord disabled during countdown
  assert.ok(indexHtml.includes('state.isCountingDown'), 'Missing isCountingDown disable check');

  // #11 No inline onclick string interpolation with escapeAttr
  assert.equal(/onclick="[^"]*escapeAttr/.test(indexHtml), false, 'Found remaining inline onclick with escapeAttr');
  assert.ok(indexHtml.includes("data-action=\"open-project\""), 'Missing delegated open-project data attribute');
  assert.ok(indexHtml.includes("data-action=\"select-take\""), 'Missing delegated select-take data attribute');
});

test('Regression #3: Code.gs loadProject() acquires and releases LockService', () => {
  const env = createMockDriveEnv();
  let lockAcquired = 0;
  let lockReleased = 0;
  env.ctx.LockService = {
    getScriptLock: () => ({
      waitLock: () => { lockAcquired++; return true; },
      releaseLock: () => { lockReleased++; return true; },
    }),
  };
  env.ctx.loadProject(env.dispatchFile.getId());
  assert.equal(lockAcquired, 1, 'loadProject must call waitLock');
  assert.equal(lockReleased, 1, 'loadProject must releaseLock in finally');
});

test('Regression #4: Code.gs uploadTake() trashes corrupt WAV file on Drive size mismatch', () => {
  const env = createMockDriveEnv();
  let trashedCount = 0;
  const origGetFolderById = env.ctx.DriveApp.getFolderById;
  env.ctx.DriveApp.getFolderById = (id) => {
    const folder = origGetFolderById(id);
    if (id !== 'OUT_EP01') return folder;
    return Object.assign({}, folder, {
      createFile: (a, b, c) => {
        const f = folder.createFile(a, b, c);
        if (typeof a === 'object' && a._isBlob && /\.wav$/i.test(a.name)) {
          // Simulate Drive returning truncated size
          const origGetSize = f.getSize;
          f.getSize = () => Math.max(0, origGetSize() - 10);
          f.setTrashed = (flag) => {
            if (flag) {
              f.trashed = true;
              trashedCount++;
            }
          };
        }
        return f;
      },
    });
  };
  const fakeWav = Buffer.alloc(104, 1);
  assert.throws(() => {
    env.ctx.uploadTake({
      dispatchFileId: env.dispatchFile.getId(),
      segmentId: 'seg_01',
      wavBase64: fakeWav.toString('base64'),
      expectedByteLength: fakeWav.length,
      durationSec: 0.0004,
      onsetOffsetSec: 0.0,
      trimmedStartSec: 0.0,
    });
  }, /size mismatch/i);
  assert.equal(trashedCount, 1, 'Corrupt WAV must be trashed when Drive size mismatches');
});

test('Security: Code.gs doPost enforces RPC allowlist and passcode verification', () => {
  const env = createMockDriveEnv();
  const props = { APP_PASSCODE: '123456' };
  env.ctx.PropertiesService = {
    getScriptProperties: () => ({
      getProperty: (k) => props[k] || null,
    }),
  };
  env.ctx.ContentService = {
    MimeType: { JSON: 'application/json' },
    createTextOutput: (str) => ({
      _text: str,
      setMimeType() { return this; },
    }),
  };

  const callPost = (bodyObj) => {
    const out = env.ctx.doPost({ postData: { contents: JSON.stringify(bodyObj) } });
    return JSON.parse(out._text);
  };

  // 1. Public endpoints work without passcode
  const verRes = callPost({ fn: 'getVersion', args: [] });
  assert.equal(verRes.ok, true);
  assert.ok(String(verRes.result).startsWith('v'));

  // 2. Non-whitelisted/internal functions are forbidden
  const forbRes = callPost({ fn: 'readJsonFile_', args: [], passcode: '123456' });
  assert.equal(forbRes.ok, false);
  assert.match(forbRes.error, /Forbidden/i);

  // 3. Protected endpoint without passcode is rejected
  const unauthRes = callPost({ fn: 'listActiveProjects', args: [] });
  assert.equal(unauthRes.ok, false);
  assert.equal(unauthRes.code, 'UNAUTHORIZED');

  // 4. Protected endpoint with wrong passcode is rejected
  const wrongRes = callPost({ fn: 'listActiveProjects', args: [], passcode: '000000' });
  assert.equal(wrongRes.ok, false);
  assert.equal(wrongRes.code, 'UNAUTHORIZED');

  // 5. Protected endpoint with valid passcode succeeds
  const okRes = callPost({ fn: 'listActiveProjects', args: [], passcode: '123456' });
  assert.equal(okRes.ok, true);
  assert.ok(Array.isArray(okRes.result));

  // 6. Unset APP_PASSCODE fails closed (rejects 000000)
  delete props.APP_PASSCODE;
  assert.equal(env.ctx.verifyPasscode('000000'), false);
});

test('Feature: Code.gs deleteTake() trashes WAV and removes take from manifest', () => {
  const env = createMockDriveEnv();
  const fakeWav = Buffer.alloc(104, 1);
  const up = env.ctx.uploadTake({
    dispatchFileId: env.dispatchFile.getId(),
    segmentId: 'seg_01',
    wavBase64: fakeWav.toString('base64'),
    expectedByteLength: fakeWav.length,
    durationSec: 0.0004,
    onsetOffsetSec: 0.0,
    trimmedStartSec: 0.0,
  });
  const takeNum = up.take.take_number;
  const fileId = up.take.drive_file_id;
  const delRes = env.ctx.deleteTake({
    dispatchFileId: env.dispatchFile.getId(),
    segmentId: 'seg_01',
    takeNumber: takeNum,
  });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.deleted_take_number, takeNum);
  const seg = delRes.manifest.segments.find((s) => s.segment_id === 'seg_01');
  assert.equal(seg.takes.length, 0);
  assert.equal(seg.selected_take, null);
  assert.equal(env.ctx.DriveApp.getFileById(fileId).isTrashed(), true);
});

test('Feature: Code.gs uploadTake() records recording_speed_rate and post_speedup_factor', () => {
  const env = createMockDriveEnv();
  const fakeWav = Buffer.alloc(104, 1);
  const up = env.ctx.uploadTake({
    dispatchFileId: env.dispatchFile.getId(),
    segmentId: 'seg_01',
    wavBase64: fakeWav.toString('base64'),
    expectedByteLength: fakeWav.length,
    durationSec: 10.0,
    onsetOffsetSec: 0.0,
    trimmedStartSec: 0.0,
    recordingSpeedRate: 0.8,
  });
  assert.equal(up.take.recording_speed_rate, 0.8);
  assert.equal(up.take.post_speedup_factor, 1.25);
  assert.equal(up.take.alignment.recording_speed_rate, 0.8);
  assert.equal(up.take.alignment.post_speedup_factor, 1.25);
});

test('Target-Only Overlay Mode #1: has_target_speaker === false pages are skipped in navigation without blocking completion', () => {
  const segSkip = {
    segment_id: 'seg_02',
    has_target_speaker: false,
    start_sec: 10.0,
    end_sec: 20.0,
    lines: [{ speaker: 'orange', is_target_speaker: false, start_sec: 10.0, end_sec: 20.0, text: '搭檔對話' }],
  };
  const win = clientCtx.getEffectiveWindow(segSkip, true);
  assert.equal(win.hasTarget, false);
  assert.equal(win.skip, true);
  assert.equal(win.windowMode, 'skip');

  // Verify findAdjacentSegmentIdx skips non-target segment cleanly
  vm.runInContext(`state.dispatch = ${JSON.stringify({
    target_speaker: 'someone',
    segments: [
      { segment_id: 'seg_01', has_target_speaker: true, start_sec: 0, end_sec: 5, lines: [{ speaker: 'someone', is_target_speaker: true, start_sec: 0, end_sec: 5 }] },
      segSkip,
      { segment_id: 'seg_03', has_target_speaker: true, start_sec: 20, end_sec: 26, lines: [{ speaker: 'someone', is_target_speaker: true, start_sec: 20, end_sec: 26 }] },
    ],
  })};`, clientCtx);
  assert.equal(clientCtx.findAdjacentSegmentIdx(0, 1), 2, 'Forward navigation must skip seg_02');
  assert.equal(clientCtx.findAdjacentSegmentIdx(2, -1), 0, 'Backward navigation must skip seg_02');
});

test('Target-Only Overlay Mode #2: mixed pages (seg_08, seg_13) crop to target speaker window with 0.25s tail buffer and 0.0 rel onset', () => {
  const seg08 = {
    segment_id: 'seg_08',
    has_target_speaker: true,
    start_sec: 100.0,
    end_sec: 135.0,
    first_target_onset_sec: 121.728,
    first_target_relative_onset_sec: 21.728,
    lines: [
      { speaker: 'orange', is_target_speaker: false, start_sec: 100.0, end_sec: 121.5, text: '前段搭檔' },
      { speaker: 'someone', is_target_speaker: true, start_sec: 121.728, end_sec: 132.4, text: '目標講者' },
    ],
  };
  const w08 = clientCtx.getEffectiveWindow(seg08, true);
  assert.equal(w08.windowMode, 'target_only_overlay');
  assert.equal(w08.effectiveStartSec, 121.728);
  assert.equal(w08.effectiveEndSec, 132.4);
  assert.equal(w08.playbackEndSec, 132.65);
  assert.equal(w08.effectiveRelOnsetSec, 0.0);

  const seg13 = {
    segment_id: 'seg_13',
    has_target_speaker: true,
    start_sec: 200.0,
    end_sec: 235.1,
    first_target_onset_sec: 227.958,
    first_target_relative_onset_sec: 27.958,
    lines: [
      { speaker: 'cyan', is_target_speaker: false, start_sec: 200.0, end_sec: 227.8, text: '前段搭檔' },
      { speaker: 'someone', is_target_speaker: true, start_sec: 227.958, end_sec: 235.0, text: '目標講者' },
    ],
  };
  const w13 = clientCtx.getEffectiveWindow(seg13, true);
  assert.equal(w13.effectiveStartSec, 227.958);
  assert.equal(w13.effectiveEndSec, 235.0);
  // Clamped to segment.end_sec (235.1 < 235.25)
  assert.equal(w13.playbackEndSec, 235.1);
  assert.equal(w13.effectiveRelOnsetSec, 0.0);
});

test('Target-Only Overlay Mode #3: effectiveRelOnsetSec === 0.0 does not trigger falsy fallback in onset detection & manifest write', () => {
  const sr = 48000;
  const buf = makeSyntheticBuffer(2.0, sr, [{ start: 0.18, end: 1.5, amp: 0.25, type: 'speech' }]);
  const res = clientCtx.detectSpeechOnsetRmsZcr(buf, sr, 0.0, { safety_preroll_sec: 0.05 });
  assert.equal(res.fallback_used, false, '0.0 expected onset must NOT trigger falsy fallback');
  assert.equal(res.first_target_relative_onset_sec, 0.0);
  assert.ok(res.onset_offset_sec > 0.12 && res.onset_offset_sec < 0.24);
  assert.ok(res.trimmed_start_sec >= 0.07 && res.trimmed_start_sec <= 0.19);

  // Also verify Code.gs uploadTake persists window_mode, effective_start_sec, effective_end_sec
  const env = createMockDriveEnv();
  const fakeWav = Buffer.alloc(104, 1);
  const up = env.ctx.uploadTake({
    dispatchFileId: env.dispatchFile.getId(),
    segmentId: 'seg_01',
    wavBase64: fakeWav.toString('base64'),
    expectedByteLength: fakeWav.length,
    durationSec: 2.0,
    onsetOffsetSec: res.onset_offset_sec,
    trimmedStartSec: res.trimmed_start_sec,
    alignment: {
      first_target_relative_onset_sec: 0.0,
      detected_onset_sec: res.detected_onset_sec,
      onset_offset_sec: res.onset_offset_sec,
      trimmed_start_sec: res.trimmed_start_sec,
      window_mode: 'target_only_overlay',
      effective_start_sec: 121.728,
      effective_end_sec: 132.4,
    },
  });
  assert.equal(up.take.alignment.window_mode, 'target_only_overlay');
  assert.equal(up.take.alignment.effective_start_sec, 121.728);
  assert.equal(up.take.alignment.effective_end_sec, 132.4);
});

test('Teleprompter 16:9 selection & control-marker sanitization', () => {
  assert.equal(clientCtx.sanitizeTeleprompterText('這是||測試<|<句>|>子'), '這是測試句子');
  const seg = {
    lines: [{ text: 'fallback' }],
    lines_9_16: [{ text: '9:16短行' }],
    lines_16_9: [{ text: '16:9標準行', is_target_speaker: true, start_sec: 1.0, end_sec: 2.0 }],
  };
  const picked = clientCtx.getSegmentLines16x9(seg);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].text, '16:9標準行');
});

test('Feature: Code.gs splitSegment() splits a long segment into _p1 and _p2 and updates manifest', () => {
  const env = createMockDriveEnv();
  // Inject a multi-line target segment into dispatch
  const dispatch = JSON.parse(env.dispatchFile.getBlob().getDataAsString('UTF-8'));
  dispatch.segments[0].lines = [
    { speaker: 'someone', is_target_speaker: true, start_sec: 1.0, end_sec: 3.0, text: '第一句' },
    { speaker: 'someone', is_target_speaker: true, start_sec: 3.0, end_sec: 5.5, text: '第二句' },
    { speaker: 'someone', is_target_speaker: true, start_sec: 5.5, end_sec: 8.0, text: '第三句' },
  ];
  dispatch.segments[0].start_sec = 1.0;
  dispatch.segments[0].end_sec = 8.0;
  env.dispatchFile.setContent(JSON.stringify(dispatch));

  // Record a take BEFORE splitting to verify auto-trash of old takes
  const fakeWav = Buffer.alloc(104, 1);
  const oldUp = env.ctx.uploadTake({
    dispatchFileId: env.dispatchFile.getId(),
    segmentId: dispatch.segments[0].segment_id,
    wavBase64: fakeWav.toString('base64'),
    expectedByteLength: fakeWav.length,
    durationSec: 1.0,
    onsetOffsetSec: 0.0,
    trimmedStartSec: 0.0,
  });
  const oldTakeFileId = oldUp.take.drive_file_id;

  const res = env.ctx.splitSegment({
    dispatchFileId: env.dispatchFile.getId(),
    segmentId: dispatch.segments[0].segment_id,
    splitBeforeTargetLineIdx: 1,
  });
  assert.equal(res.ok, true);
  assert.equal(res.trashed_old_takes, 1);
  assert.equal(env.ctx.DriveApp.getFileById(oldTakeFileId).isTrashed(), true);
  assert.equal(res.dispatch.segments[0].segment_id, 'seg_01_p1');
  assert.equal(res.dispatch.segments[1].segment_id, 'seg_01_p2');
  assert.equal(res.dispatch.segments[0].lines.length, 1);
  assert.equal(res.dispatch.segments[1].lines.length, 2);
  assert.equal(res.dispatch.segments[1].start_sec, 3.0);
  assert.equal(res.dispatch.segments[1].end_sec, 8.0);
  assert.equal(res.manifest.segments.some((s) => s.segment_id === 'seg_01_p1'), true);
  assert.equal(res.manifest.segments.some((s) => s.segment_id === 'seg_01_p2'), true);

  // Now test unsplitSegment() merges _p1 and _p2 back into seg_01
  const unsplitRes = env.ctx.unsplitSegment({
    dispatchFileId: env.dispatchFile.getId(),
    segmentId: 'seg_01_p2',
  });
  assert.equal(unsplitRes.ok, true);
  assert.equal(unsplitRes.dispatch.segments[0].segment_id, 'seg_01');
  assert.equal(unsplitRes.dispatch.segments[0].lines.length, 3);
  assert.equal(unsplitRes.dispatch.segments[0].start_sec, 1.0);
  assert.equal(unsplitRes.dispatch.segments[0].end_sec, 8.0);
  assert.equal(unsplitRes.manifest.segments.some((s) => s.segment_id === 'seg_01'), true);
  assert.equal(unsplitRes.manifest.segments.some((s) => s.segment_id === 'seg_01_p1'), false);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
