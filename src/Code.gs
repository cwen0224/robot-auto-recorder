/**
 * Unattended Guide-Vocal Multi-Take Web Recording Studio — GAS V8 Backend
 *
 * Schema contracts:
 *  - Input dispatch JSON:    teleprompter_dispatch.v1
 *  - Output manifest JSON:   recording_manifest.v1 (all time fields *_sec, 4 decimals)
 *  - Output audio format:    WAV PCM_S24LE, 48000 Hz, 24-bit, 1 channel (mono)
 */

const ROOT_FOLDER_ID = '1pnA2J7ksUNNiKi4mqkKw9vEioKpfwCh9';
const ACTIVE_FOLDER_ID = '1VKPRsRogYR6br0DTdPreACGqXLaLfUIi';
const DONE_FOLDER_ID = '1N0c_VZO5aJOw0zhGriQz0a0QgQxlJk6C';
const RECORDINGS_FOLDER_ID = '1CgzPsCxSjTza8Zcz9dK7ShoEqdFMocoH';

const DISPATCH_FILE_REGEX = /^teleprompter_dispatch_.*\.json$/i;
const DEFAULT_MANIFEST_FILENAME = 'recording_manifest.json';
const DEFAULT_TAKE_PATTERN = '{segment_id}_{target_speaker}_take{take_num:02d}.wav';
const MAX_AUDIO_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB binary (~2.67 MiB Base64)
const LOCK_TIMEOUT_MS = 30000;

/**
 * Web App entry point.
 */
function doGet(e) {
  return HtmlService.createTemplateFromFile('Index')
    .evaluate()
    .setTitle('導唱多軌雲端錄音棚 · Unattended Guide-Vocal Studio')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/* ============================================================================
 * Helpers
 * ============================================================================ */

function isValidNumber_(v) {
  return typeof v === 'number' && !Number.isNaN(v) && Number.isFinite(v);
}

function round4_(n) {
  if (!isValidNumber_(Number(n))) return 0;
  return Math.round(Number(n) * 10000) / 10000;
}

function pad2_(n) {
  const num = Math.max(0, Math.floor(Number(n) || 0));
  return (num < 10 ? '0' : '') + num;
}

function formatTaipeiIso_(date) {
  const d = date || new Date();
  return Utilities.formatDate(d, 'Asia/Taipei', "yyyy-MM-dd'T'HH:mm:ss'+08:00'");
}

function getOutputFolderId_(dispatch) {
  if (dispatch && dispatch.output && dispatch.output.output_folder_id) {
    return String(dispatch.output.output_folder_id);
  }
  if (dispatch && dispatch.output_folder_id) {
    return String(dispatch.output_folder_id);
  }
  return RECORDINGS_FOLDER_ID;
}

function getManifestFilename_(dispatch) {
  if (dispatch && dispatch.output && dispatch.output.manifest_filename) {
    return String(dispatch.output.manifest_filename);
  }
  return DEFAULT_MANIFEST_FILENAME;
}

function getTakeNamingPattern_(dispatch) {
  if (dispatch && dispatch.output && dispatch.output.take_naming_pattern) {
    return String(dispatch.output.take_naming_pattern);
  }
  return DEFAULT_TAKE_PATTERN;
}

function formatTakeFilename_(pattern, segmentId, targetSpeaker, takeNum) {
  const tpl = pattern || DEFAULT_TAKE_PATTERN;
  return tpl
    .replace(/\{segment_id\}/g, String(segmentId))
    .replace(/\{target_speaker\}/g, String(targetSpeaker))
    .replace(/\{take_num:02d\}/g, pad2_(takeNum))
    .replace(/\{take_num\}/g, String(takeNum));
}

function formatTakeId_(takeNum) {
  return 'take' + pad2_(takeNum);
}

function escapeRegex_(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildTakeFilenameRegex_(pattern, segmentId, targetSpeaker) {
  const marker = '__TAKE_NUM_MARKER__';
  const templated = (pattern || DEFAULT_TAKE_PATTERN)
    .replace(/\{segment_id\}/g, String(segmentId))
    .replace(/\{target_speaker\}/g, String(targetSpeaker))
    .replace(/\{take_num:02d\}/g, marker)
    .replace(/\{take_num\}/g, marker);
  const escaped = escapeRegex_(templated).replace(marker, '(\\d+)');
  return new RegExp('^' + escaped + '$', 'i');
}

function readJsonFile_(file) {
  const content = file.getBlob().getDataAsString('UTF-8');
  return JSON.parse(content);
}

function findNonTrashedFilesByName_(folder, filename) {
  const iter = folder.getFilesByName(filename);
  const matches = [];
  while (iter.hasNext()) {
    const f = iter.next();
    if (!f.isTrashed()) {
      matches.push(f);
    }
  }
  return matches;
}

function findUniqueFileByName_(folder, filename) {
  const matches = findNonTrashedFilesByName_(folder, filename);
  return matches.length > 0 ? matches[0] : null;
}

function verifyDriveFileExists_(fileId) {
  if (!fileId) return { exists: false, size: 0, file: null };
  try {
    const f = DriveApp.getFileById(String(fileId));
    if (f.isTrashed()) {
      return { exists: false, size: 0, file: null };
    }
    return { exists: true, size: f.getSize(), file: f };
  } catch (err) {
    return { exists: false, size: 0, file: null };
  }
}

function listFolderWavFiles_(folder) {
  const files = [];
  const iter = folder.getFiles();
  while (iter.hasNext()) {
    const f = iter.next();
    if (f.isTrashed()) continue;
    const name = f.getName();
    if (/\.wav$/i.test(name)) {
      files.push({
        id: f.getId(),
        name: name,
        size: f.getSize(),
        createdAt: f.getDateCreated ? f.getDateCreated() : new Date(),
      });
    }
  }
  return files;
}

function isFileInFolder_(file, folderId) {
  const parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === folderId) {
      return true;
    }
  }
  return false;
}

function getAudioSpecFromDispatch_(dispatch) {
  const rs = (dispatch && dispatch.output && dispatch.output.recording_spec) || {};
  const sampleRate = isValidNumber_(rs.sample_rate_hz) ? rs.sample_rate_hz : 48000;
  const bitDepth = isValidNumber_(rs.bit_depth) ? rs.bit_depth : 24;
  const channels = isValidNumber_(rs.channels) ? rs.channels : 1;
  return {
    format: String(rs.container || 'wav').toUpperCase(),
    encoding: bitDepth === 24 ? 'PCM_S24LE' : 'PCM_S' + bitDepth + 'LE',
    sample_rate_hz: sampleRate,
    bit_depth: bitDepth,
    channels: channels,
  };
}

function getSafetyPrerollSec_(dispatch) {
  const ap = (dispatch && dispatch.output && dispatch.output.alignment_policy) || {};
  return isValidNumber_(ap.safety_preroll_sec) ? ap.safety_preroll_sec : 0.05;
}

function buildInitialManifest_(dispatch, dispatchFilename) {
  const outputFolderId = getOutputFolderId_(dispatch);
  const segs = Array.isArray(dispatch.segments) ? dispatch.segments : [];
  const manifestSegments = segs.map(function (s) {
    const hasTarget = s.has_target_speaker !== false;
    return {
      segment_id: s.segment_id,
      has_target_speaker: hasTarget,
      selected_take: null,
      status: hasTarget ? 'pending' : 'skipped',
      takes: [],
    };
  });

  const manifest = {
    $schema: 'recording_manifest.v1',
    episode_id: dispatch.episode_id || '',
    dispatch_filename: dispatchFilename || '',
    target_speaker: dispatch.target_speaker || 'someone',
    output_folder_id: outputFolderId,
    updated_at: formatTaipeiIso_(new Date()),
    status: 'in_progress',
    episode_completed: false,
    completed_segments: 0,
    total_segments: 0,
    total_pages: segs.length,
    skipped_segments: 0,
    audio_spec: getAudioSpecFromDispatch_(dispatch),
    segments: manifestSegments,
  };

  recomputeManifestStats_(dispatch, manifest);
  return manifest;
}

/**
 * Reconciles an existing manifest against dispatch segments and actual Drive .wav files.
 * Guarantees take numbering never collides or overwrites existing files.
 */
function reconcileManifest_(dispatch, dispatchFilename, existingManifest, outputFolder) {
  const dispatchSegs = Array.isArray(dispatch.segments) ? dispatch.segments : [];
  const outputFolderId = getOutputFolderId_(dispatch);
  const targetSpeaker = dispatch.target_speaker || 'someone';
  const takePattern = getTakeNamingPattern_(dispatch);
  const audioSpec = getAudioSpecFromDispatch_(dispatch);
  const safetyPreroll = getSafetyPrerollSec_(dispatch);
  const wavFiles = outputFolder ? listFolderWavFiles_(outputFolder) : [];

  const existingById = {};
  if (existingManifest && Array.isArray(existingManifest.segments)) {
    existingManifest.segments.forEach(function (ms) {
      if (ms && ms.segment_id) {
        existingById[ms.segment_id] = ms;
      }
    });
  }

  const mergedSegments = dispatchSegs.map(function (ds) {
    const hasTarget = ds.has_target_speaker !== false;
    const prev = existingById[ds.segment_id];
    const takes = prev && Array.isArray(prev.takes) ? prev.takes.slice() : [];
    const knownIds = {};
    const knownTakeNums = {};
    takes.forEach(function (t) {
      if (t.drive_file_id) knownIds[t.drive_file_id] = true;
      if (isValidNumber_(t.take_number)) knownTakeNums[t.take_number] = true;
    });

    // Discover any orphaned WAV files in outputFolder that aren't recorded in manifest yet
    const rx = buildTakeFilenameRegex_(takePattern, ds.segment_id, targetSpeaker);
    wavFiles.forEach(function (wf) {
      const m = wf.name.match(rx);
      if (!m) return;
      const takeNum = parseInt(m[1], 10);
      if (!knownIds[wf.id] && !knownTakeNums[takeNum]) {
        const bytesPerSec = audioSpec.sample_rate_hz * (audioSpec.bit_depth / 8) * audioSpec.channels;
        const estDur = wf.size > 44 ? round4_((wf.size - 44) / bytesPerSec) : 0;
        const expectedRelOnset = isValidNumber_(ds.first_target_relative_onset_sec)
          ? round4_(ds.first_target_relative_onset_sec)
          : null;
        takes.push({
          take_number: takeNum,
          take_id: formatTakeId_(takeNum),
          filename: wf.name,
          drive_file_id: wf.id,
          recorded_at: formatTaipeiIso_(wf.createdAt),
          duration_sec: estDur,
          file_size_bytes: wf.size,
          sample_rate_hz: audioSpec.sample_rate_hz,
          bit_depth: audioSpec.bit_depth,
          channels: audioSpec.channels,
          starred: false,
          onset_offset_sec: 0,
          trimmed_start_sec: 0,
          recovered_from_drive: true,
          alignment: {
            first_target_relative_onset_sec: expectedRelOnset,
            detected_onset_sec: null,
            onset_offset_sec: 0,
            trimmed_start_sec: 0,
            pre_roll_buffer_sec: round4_(safetyPreroll),
            per_word_time_stretch: false,
            detector: 'rms_plus_zcr',
          },
        });
        knownIds[wf.id] = true;
        knownTakeNums[takeNum] = true;
      }
    });

    takes.sort(function (a, b) {
      return (a.take_number || 0) - (b.take_number || 0);
    });

    let selectedTake = null;
    if (hasTarget && prev && prev.selected_take !== null && isValidNumber_(Number(prev.selected_take))) {
      const candidate = Number(prev.selected_take);
      if (takes.some(function (t) { return t.take_number === candidate; })) {
        selectedTake = candidate;
      }
    }

    return {
      segment_id: ds.segment_id,
      has_target_speaker: hasTarget,
      selected_take: hasTarget ? selectedTake : null,
      status: hasTarget ? (selectedTake !== null ? 'completed' : 'pending') : 'skipped',
      takes: takes,
    };
  });

  const manifest = {
    $schema: 'recording_manifest.v1',
    episode_id: dispatch.episode_id || (existingManifest && existingManifest.episode_id) || '',
    dispatch_filename: dispatchFilename || (existingManifest && existingManifest.dispatch_filename) || '',
    target_speaker: targetSpeaker,
    output_folder_id: outputFolderId,
    updated_at: (existingManifest && existingManifest.updated_at) || formatTaipeiIso_(new Date()),
    status: (existingManifest && existingManifest.status) || 'in_progress',
    episode_completed: Boolean(existingManifest && existingManifest.episode_completed),
    completed_segments: 0,
    total_segments: 0,
    total_pages: dispatchSegs.length,
    skipped_segments: 0,
    audio_spec: audioSpec,
    segments: mergedSegments,
  };

  recomputeManifestStats_(dispatch, manifest);
  return manifest;
}

function recomputeManifestStats_(dispatch, manifest) {
  const segs = Array.isArray(manifest.segments) ? manifest.segments : [];
  let recordable = 0;
  let completed = 0;
  let skipped = 0;
  let totalTakes = 0;

  segs.forEach(function (seg) {
    const takes = Array.isArray(seg.takes) ? seg.takes : [];
    totalTakes += takes.length;
    if (seg.has_target_speaker === false) {
      skipped += 1;
      seg.status = 'skipped';
      seg.selected_take = null;
      return;
    }
    recordable += 1;
    const hasSelected =
      seg.selected_take !== null &&
      isValidNumber_(seg.selected_take) &&
      takes.some(function (t) {
        return t.take_number === seg.selected_take && Boolean(t.drive_file_id);
      });
    if (hasSelected) {
      seg.status = 'completed';
      completed += 1;
    } else {
      seg.status = 'pending';
    }
  });

  manifest.total_segments = recordable;
  manifest.completed_segments = completed;
  manifest.total_pages = segs.length;
  manifest.skipped_segments = skipped;
  if (completed < recordable || recordable === 0) {
    manifest.episode_completed = false;
    manifest.status = 'in_progress';
  }
  return {
    recordable_segments: recordable,
    completed_segments: completed,
    total_pages: segs.length,
    skipped_segments: skipped,
    total_takes: totalTakes,
  };
}

function writeManifestAtomic_(outputFolder, manifestFilename, manifest) {
  const jsonStr = JSON.stringify(manifest, null, 2);
  const existingFiles = findNonTrashedFilesByName_(outputFolder, manifestFilename);
  if (existingFiles.length > 0) {
    const targetFile = existingFiles[0];
    targetFile.setContent(jsonStr);
    return targetFile.getId();
  }
  const created = outputFolder.createFile(manifestFilename, jsonStr, 'application/json');
  return created.getId();
}

function getNextTakeNumber_(segment, outputFolder, takePattern, targetSpeaker) {
  let maxNum = 0;
  const takes = Array.isArray(segment.takes) ? segment.takes : [];
  takes.forEach(function (t) {
    if (isValidNumber_(t.take_number) && t.take_number > maxNum) {
      maxNum = t.take_number;
    }
  });

  const rx = buildTakeFilenameRegex_(takePattern, segment.segment_id, targetSpeaker);
  const iter = outputFolder.getFiles();
  while (iter.hasNext()) {
    const f = iter.next();
    if (f.isTrashed()) continue;
    const m = f.getName().match(rx);
    if (m) {
      const n = parseInt(m[1], 10);
      if (isValidNumber_(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  return maxNum + 1;
}

/**
 * Verifies every recordable segment has a valid selected_take whose drive_file_id
 * exists (non-trashed) in Drive. If complete, marks manifest completed and moves
 * dispatch JSON from ACTIVE_FOLDER_ID to DONE_FOLDER_ID.
 */
function checkAndArchiveIfComplete_(dispatchFile, dispatch, manifest, outputFolder) {
  recomputeManifestStats_(dispatch, manifest);
  const segs = Array.isArray(manifest.segments) ? manifest.segments : [];
  const missing = [];
  let recordableCount = 0;
  let verifiedCount = 0;

  segs.forEach(function (seg) {
    if (seg.has_target_speaker === false) return;
    recordableCount += 1;
    if (seg.selected_take === null || !isValidNumber_(seg.selected_take)) {
      missing.push({ segment_id: seg.segment_id, reason: 'no_selected_take' });
      return;
    }
    const takeObj = (seg.takes || []).find(function (t) {
      return t.take_number === seg.selected_take;
    });
    if (!takeObj || !takeObj.drive_file_id) {
      missing.push({ segment_id: seg.segment_id, reason: 'selected_take_missing_file_id' });
      return;
    }
    const check = verifyDriveFileExists_(takeObj.drive_file_id);
    if (!check.exists) {
      missing.push({ segment_id: seg.segment_id, reason: 'drive_file_not_found', drive_file_id: takeObj.drive_file_id });
      return;
    }
    verifiedCount += 1;
  });

  if (recordableCount > 0 && missing.length === 0) {
    manifest.episode_completed = true;
    manifest.status = 'completed';
    manifest.completed_segments = verifiedCount;
    manifest.updated_at = formatTaipeiIso_(new Date());

    let archived = false;
    if (dispatchFile && isFileInFolder_(dispatchFile, ACTIVE_FOLDER_ID)) {
      const doneFolder = DriveApp.getFolderById(DONE_FOLDER_ID);
      dispatchFile.moveTo(doneFolder);
      archived = true;
    } else if (dispatchFile && isFileInFolder_(dispatchFile, DONE_FOLDER_ID)) {
      archived = true;
    }

    return {
      archived: archived,
      episode_completed: true,
      verified_takes: verifiedCount,
      missing: [],
    };
  }

  manifest.episode_completed = false;
  manifest.status = 'in_progress';
  return {
    archived: false,
    episode_completed: false,
    verified_takes: verifiedCount,
    missing: missing,
  };
}

/* ============================================================================
 * Public RPC Endpoints (called via google.script.run)
 * ============================================================================ */

/**
 * Scans ACTIVE_FOLDER_ID for teleprompter_dispatch_*.json and returns lightweight project cards.
 */
function listActiveProjects() {
  const activeFolder = DriveApp.getFolderById(ACTIVE_FOLDER_ID);
  const files = activeFolder.getFiles();
  const projects = [];

  while (files.hasNext()) {
    const file = files.next();
    if (file.isTrashed()) continue;
    const filename = file.getName();
    if (!DISPATCH_FILE_REGEX.test(filename)) continue;

    try {
      const dispatch = readJsonFile_(file);
      const outputFolderId = getOutputFolderId_(dispatch);
      const manifestFilename = getManifestFilename_(dispatch);
      let existingManifest = null;

      try {
        const outputFolder = DriveApp.getFolderById(outputFolderId);
        const manifestFile = findUniqueFileByName_(outputFolder, manifestFilename);
        if (manifestFile) {
          existingManifest = readJsonFile_(manifestFile);
        }
      } catch (innerErr) {
        // Output folder may be empty or unreadable during preview; continue gracefully.
      }

      const segs = Array.isArray(dispatch.segments) ? dispatch.segments : [];
      const recordableSegs = segs.filter(function (s) { return s.has_target_speaker !== false; });
      const skippedSegs = segs.length - recordableSegs.length;

      let completedSegments = 0;
      let totalTakes = 0;
      let status = 'pending';
      let updatedAt = dispatch.created_at || null;

      if (existingManifest && Array.isArray(existingManifest.segments)) {
        const msById = {};
        existingManifest.segments.forEach(function (ms) {
          if (ms && ms.segment_id) msById[ms.segment_id] = ms;
          if (ms && Array.isArray(ms.takes)) totalTakes += ms.takes.length;
        });
        recordableSegs.forEach(function (s) {
          const ms = msById[s.segment_id];
          if (
            ms &&
            ms.selected_take !== null &&
            isValidNumber_(ms.selected_take) &&
            Array.isArray(ms.takes) &&
            ms.takes.some(function (t) { return t.take_number === ms.selected_take && t.drive_file_id; })
          ) {
            completedSegments += 1;
          }
        });
        status = existingManifest.status || (completedSegments > 0 ? 'in_progress' : 'pending');
        updatedAt = existingManifest.updated_at || updatedAt;
      }

      projects.push({
        fileId: file.getId(),
        filename: filename,
        episode_id: dispatch.episode_id || filename.replace(/\.json$/i, ''),
        display_title: dispatch.display_title || dispatch.episode_id || filename,
        target_speaker: dispatch.target_speaker || 'someone',
        total_duration_sec: isValidNumber_(dispatch.total_duration_sec) ? round4_(dispatch.total_duration_sec) : 0,
        total_pages: segs.length,
        recordable_segments: recordableSegs.length,
        skipped_segments: skippedSegs,
        completed_segments: completedSegments,
        total_takes: totalTakes,
        status: status,
        updated_at: updatedAt,
      });
    } catch (err) {
      // Skip malformed JSON files while preserving visibility of valid projects
      Logger.log('Failed parsing dispatch file ' + filename + ': ' + err);
    }
  }

  projects.sort(function (a, b) {
    return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
  });

  return projects;
}

/**
 * Loads full dispatch JSON and initializes/reconciles recording_manifest.json.
 */
function loadProject(dispatchFileId) {
  if (!dispatchFileId) {
    throw new Error('dispatchFileId is required');
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    const dispatchFile = DriveApp.getFileById(String(dispatchFileId));
    const dispatchFilename = dispatchFile.getName();
    const dispatch = readJsonFile_(dispatchFile);
    const outputFolderId = getOutputFolderId_(dispatch);
    const outputFolder = DriveApp.getFolderById(outputFolderId);
    const manifestFilename = getManifestFilename_(dispatch);

    const manifestFile = findUniqueFileByName_(outputFolder, manifestFilename);
    let manifest;
    if (manifestFile) {
      const existing = readJsonFile_(manifestFile);
      manifest = reconcileManifest_(dispatch, dispatchFilename, existing, outputFolder);
    } else {
      manifest = buildInitialManifest_(dispatch, dispatchFilename);
      manifest = reconcileManifest_(dispatch, dispatchFilename, manifest, outputFolder);
      writeManifestAtomic_(outputFolder, manifestFilename, manifest);
    }

    return {
      dispatchFileId: dispatchFile.getId(),
      dispatchFilename: dispatchFilename,
      dispatch: dispatch,
      manifest: manifest,
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Returns metadata for streaming a Drive audio file (MP3 guide or WAV take).
 */
function getAudioFileMeta(fileId) {
  if (!fileId) {
    throw new Error('fileId is required');
  }
  const file = DriveApp.getFileById(String(fileId));
  if (file.isTrashed()) {
    throw new Error('Audio file is trashed: ' + fileId);
  }
  return {
    fileId: file.getId(),
    filename: file.getName(),
    mimeType: file.getMimeType() || 'audio/mpeg',
    sizeBytes: file.getSize(),
    chunkSizeBytes: MAX_AUDIO_CHUNK_BYTES,
  };
}

/**
 * Returns a Base64-encoded binary slice of a Drive audio file so google.script.run
 * never exceeds response size limits on large files (e.g. 5.59 MB+ MP3).
 */
function getAudioChunkBase64(fileId, offsetBytes, lengthBytes) {
  if (!fileId) {
    throw new Error('fileId is required');
  }
  const file = DriveApp.getFileById(String(fileId));
  if (file.isTrashed()) {
    throw new Error('Audio file is trashed: ' + fileId);
  }
  const bytes = file.getBlob().getBytes();
  const total = bytes.length;
  const start = Math.max(0, Math.floor(Number(offsetBytes) || 0));
  const len = Math.min(
    MAX_AUDIO_CHUNK_BYTES,
    Math.max(0, Math.floor(Number(lengthBytes) || MAX_AUDIO_CHUNK_BYTES))
  );
  const end = Math.min(total, start + len);
  const slice = start < end ? bytes.slice(start, end) : [];

  return {
    fileId: file.getId(),
    offsetBytes: start,
    lengthBytes: slice.length,
    totalSizeBytes: total,
    base64: slice.length > 0 ? Utilities.base64Encode(slice) : '',
    eof: end >= total,
  };
}

/**
 * Appends a new lossless 48kHz/24-bit mono WAV take without ever overwriting existing files.
 * Protected by LockService.
 */
function uploadTake(payload) {
  if (!payload || !payload.dispatchFileId || !payload.segmentId || !payload.wavBase64) {
    throw new Error('Missing required fields in uploadTake payload');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    const dispatchFile = DriveApp.getFileById(String(payload.dispatchFileId));
    const dispatchFilename = dispatchFile.getName();
    const dispatch = readJsonFile_(dispatchFile);
    const outputFolderId = getOutputFolderId_(dispatch);
    const outputFolder = DriveApp.getFolderById(outputFolderId);
    const manifestFilename = getManifestFilename_(dispatch);
    const takePattern = getTakeNamingPattern_(dispatch);
    const targetSpeaker = dispatch.target_speaker || 'someone';
    const audioSpec = getAudioSpecFromDispatch_(dispatch);
    const safetyPreroll = getSafetyPrerollSec_(dispatch);

    const manifestFile = findUniqueFileByName_(outputFolder, manifestFilename);
    const existingManifest = manifestFile ? readJsonFile_(manifestFile) : null;
    const manifest = reconcileManifest_(dispatch, dispatchFilename, existingManifest, outputFolder);

    const seg = manifest.segments.find(function (s) {
      return s.segment_id === payload.segmentId;
    });
    if (!seg) {
      throw new Error('Segment not found in dispatch: ' + payload.segmentId);
    }

    const bytes = Utilities.base64Decode(String(payload.wavBase64));
    const expectedSize = Number(payload.expectedByteLength);
    if (isValidNumber_(expectedSize) && expectedSize > 0 && bytes.length !== expectedSize) {
      throw new Error(
        'Decoded WAV byte length mismatch: expected ' + expectedSize + ', got ' + bytes.length
      );
    }

    // Strict non-overwrite take number allocation
    let takeNum = getNextTakeNumber_(seg, outputFolder, takePattern, targetSpeaker);
    let filename = formatTakeFilename_(takePattern, seg.segment_id, targetSpeaker, takeNum);
    while (findUniqueFileByName_(outputFolder, filename) !== null) {
      takeNum += 1;
      filename = formatTakeFilename_(takePattern, seg.segment_id, targetSpeaker, takeNum);
    }

    const blob = Utilities.newBlob(bytes, 'audio/wav', filename);
    const createdFile = outputFolder.createFile(blob);
    const actualSize = createdFile.getSize();
    if (isValidNumber_(expectedSize) && expectedSize > 0 && actualSize !== expectedSize) {
      try {
        createdFile.setTrashed(true);
      } catch (trashErr) {
        Logger.log('Failed trashing corrupt WAV ' + filename + ': ' + trashErr);
      }
      throw new Error(
        'Drive saved file size mismatch: expected ' + expectedSize + ', got ' + actualSize
      );
    }

    const alignIn = payload.alignment || {};
    const onsetOffsetSec = isValidNumber_(payload.onsetOffsetSec)
      ? round4_(payload.onsetOffsetSec)
      : (isValidNumber_(alignIn.onset_offset_sec) ? round4_(alignIn.onset_offset_sec) : 0);
    const trimmedStartSec = isValidNumber_(payload.trimmedStartSec)
      ? round4_(payload.trimmedStartSec)
      : round4_(Math.max(0, onsetOffsetSec - safetyPreroll));
    const expectedRelOnset = isValidNumber_(alignIn.first_target_relative_onset_sec)
      ? round4_(alignIn.first_target_relative_onset_sec)
      : null;
    const detectedOnset = isValidNumber_(alignIn.detected_onset_sec)
      ? round4_(alignIn.detected_onset_sec)
      : null;

    const recSpeedRateRaw = Number(payload.recordingSpeedRate);
    const recSpeedRate = isValidNumber_(recSpeedRateRaw) && recSpeedRateRaw >= 0.5 && recSpeedRateRaw <= 2.0
      ? round4_(recSpeedRateRaw)
      : 1.0;
    const postSpeedupFactor = round4_(1.0 / recSpeedRate);

    const newTake = {
      take_number: takeNum,
      take_id: formatTakeId_(takeNum),
      filename: filename,
      drive_file_id: createdFile.getId(),
      recorded_at: formatTaipeiIso_(new Date()),
      duration_sec: isValidNumber_(payload.durationSec) ? round4_(payload.durationSec) : 0,
      file_size_bytes: actualSize,
      sample_rate_hz: audioSpec.sample_rate_hz,
      bit_depth: audioSpec.bit_depth,
      channels: audioSpec.channels,
      starred: Boolean(payload.starred),
      recording_speed_rate: recSpeedRate,
      post_speedup_factor: postSpeedupFactor,
      onset_offset_sec: onsetOffsetSec,
      trimmed_start_sec: trimmedStartSec,
      alignment: {
        first_target_relative_onset_sec: expectedRelOnset,
        detected_onset_sec: detectedOnset,
        onset_offset_sec: onsetOffsetSec,
        trimmed_start_sec: trimmedStartSec,
        pre_roll_buffer_sec: round4_(safetyPreroll),
        recording_speed_rate: recSpeedRate,
        post_speedup_factor: postSpeedupFactor,
        window_mode: alignIn.window_mode ? String(alignIn.window_mode) : 'full_page',
        effective_start_sec: isValidNumber_(alignIn.effective_start_sec) ? round4_(alignIn.effective_start_sec) : null,
        effective_end_sec: isValidNumber_(alignIn.effective_end_sec) ? round4_(alignIn.effective_end_sec) : null,
        per_word_time_stretch: false,
        detector: 'rms_plus_zcr',
      },
    };

    seg.takes.push(newTake);

    if (seg.selected_take === null || payload.selectAsActive === true) {
      seg.selected_take = takeNum;
    }

    manifest.updated_at = formatTaipeiIso_(new Date());
    const archiveResult = checkAndArchiveIfComplete_(dispatchFile, dispatch, manifest, outputFolder);
    writeManifestAtomic_(outputFolder, manifestFilename, manifest);

    return {
      ok: true,
      take: newTake,
      manifest: manifest,
      archived: archiveResult.archived,
      episode_completed: archiveResult.episode_completed,
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Switches selected_take and/or toggles starred on a take, then checks auto-archive.
 * Protected by LockService.
 */
function updateSegmentSelection(payload) {
  if (!payload || !payload.dispatchFileId || !payload.segmentId) {
    throw new Error('Missing required fields in updateSegmentSelection payload');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    const dispatchFile = DriveApp.getFileById(String(payload.dispatchFileId));
    const dispatchFilename = dispatchFile.getName();
    const dispatch = readJsonFile_(dispatchFile);
    const outputFolderId = getOutputFolderId_(dispatch);
    const outputFolder = DriveApp.getFolderById(outputFolderId);
    const manifestFilename = getManifestFilename_(dispatch);

    const manifestFile = findUniqueFileByName_(outputFolder, manifestFilename);
    const existingManifest = manifestFile ? readJsonFile_(manifestFile) : null;
    const manifest = reconcileManifest_(dispatch, dispatchFilename, existingManifest, outputFolder);

    const seg = manifest.segments.find(function (s) {
      return s.segment_id === payload.segmentId;
    });
    if (!seg) {
      throw new Error('Segment not found: ' + payload.segmentId);
    }

    if (payload.selectedTake !== undefined) {
      if (payload.selectedTake === null) {
        seg.selected_take = null;
      } else {
        const takeNum = Number(payload.selectedTake);
        const found = (seg.takes || []).find(function (t) {
          return t.take_number === takeNum;
        });
        if (!found) {
          throw new Error('Take not found for segment ' + payload.segmentId + ': take ' + takeNum);
        }
        seg.selected_take = takeNum;
      }
    }

    if (payload.toggleStarTakeNumber !== undefined) {
      const starNum = Number(payload.toggleStarTakeNumber);
      const starTake = (seg.takes || []).find(function (t) {
        return t.take_number === starNum;
      });
      if (!starTake) {
        throw new Error('Take not found to star: ' + starNum);
      }
      starTake.starred =
        payload.starred !== undefined ? Boolean(payload.starred) : !starTake.starred;
    }

    manifest.updated_at = formatTaipeiIso_(new Date());
    const archiveResult = checkAndArchiveIfComplete_(dispatchFile, dispatch, manifest, outputFolder);
    writeManifestAtomic_(outputFolder, manifestFilename, manifest);

    return {
      ok: true,
      manifest: manifest,
      archived: archiveResult.archived,
      episode_completed: archiveResult.episode_completed,
      missing: archiveResult.missing,
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Deletes a specific take (trashes the Drive WAV file and removes it from manifest).
 * Protected by LockService.
 */
function deleteTake(payload) {
  if (!payload || !payload.dispatchFileId || !payload.segmentId || payload.takeNumber === undefined) {
    throw new Error('Missing required fields in deleteTake payload');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    const dispatchFile = DriveApp.getFileById(String(payload.dispatchFileId));
    const dispatchFilename = dispatchFile.getName();
    const dispatch = readJsonFile_(dispatchFile);
    const outputFolderId = getOutputFolderId_(dispatch);
    const outputFolder = DriveApp.getFolderById(outputFolderId);
    const manifestFilename = getManifestFilename_(dispatch);

    const manifestFile = findUniqueFileByName_(outputFolder, manifestFilename);
    const existingManifest = manifestFile ? readJsonFile_(manifestFile) : null;
    const manifest = reconcileManifest_(dispatch, dispatchFilename, existingManifest, outputFolder);

    const seg = manifest.segments.find(function (s) {
      return s.segment_id === payload.segmentId;
    });
    if (!seg) {
      throw new Error('Segment not found: ' + payload.segmentId);
    }

    const takeNum = Number(payload.takeNumber);
    const idx = (seg.takes || []).findIndex(function (t) {
      return t.take_number === takeNum;
    });
    if (idx === -1) {
      throw new Error('Take not found: take ' + takeNum);
    }

    const removed = seg.takes[idx];
    if (removed.drive_file_id) {
      try {
        const f = DriveApp.getFileById(String(removed.drive_file_id));
        if (!f.isTrashed()) f.setTrashed(true);
      } catch (trashErr) {
        Logger.log('deleteTake trash warning: ' + trashErr);
      }
    }

    seg.takes.splice(idx, 1);
    if (seg.selected_take === takeNum) {
      seg.selected_take = seg.takes.length > 0 ? seg.takes[seg.takes.length - 1].take_number : null;
    }

    recomputeManifestStats_(dispatch, manifest);
    manifest.updated_at = formatTaipeiIso_(new Date());
    writeManifestAtomic_(outputFolder, manifestFilename, manifest);

    return {
      ok: true,
      deleted_take_number: takeNum,
      manifest: manifest,
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Splits a recordable segment into two segments at splitBeforeTargetLineIdx
 * (index among target-speaker lines, 1 <= idx < targetLines.length).
 * Updates dispatch JSON and reconciles recording_manifest.json atomically.
 */
function splitSegment(payload) {
  if (!payload || !payload.dispatchFileId || !payload.segmentId || payload.splitBeforeTargetLineIdx === undefined) {
    throw new Error('Missing required fields in splitSegment payload');
  }
  const splitTargetIdx = Math.floor(Number(payload.splitBeforeTargetLineIdx));
  if (!isValidNumber_(splitTargetIdx) || splitTargetIdx < 1) {
    throw new Error('splitBeforeTargetLineIdx must be >= 1');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    const dispatchFile = DriveApp.getFileById(String(payload.dispatchFileId));
    const dispatchFilename = dispatchFile.getName();
    const dispatch = readJsonFile_(dispatchFile);
    const segs = Array.isArray(dispatch.segments) ? dispatch.segments : [];
    const segIdx = segs.findIndex(function (s) { return s && s.segment_id === payload.segmentId; });
    if (segIdx === -1) {
      throw new Error('Segment not found: ' + payload.segmentId);
    }

    const orig = segs[segIdx];
    const allLines = Array.isArray(orig.lines_16_9)
      ? orig.lines_16_9
      : (Array.isArray(orig.lines_16x9) ? orig.lines_16x9 : (Array.isArray(orig.lines) ? orig.lines : []));
    const targetIndices = [];
    for (let i = 0; i < allLines.length; i++) {
      if (allLines[i] && allLines[i].is_target_speaker === true) {
        targetIndices.push(i);
      }
    }
    if (splitTargetIdx >= targetIndices.length) {
      throw new Error('splitBeforeTargetLineIdx out of range');
    }

    const splitLinePos = targetIndices[splitTargetIdx];
    const firstLines = allLines.slice(0, splitLinePos);
    const secondLines = allLines.slice(splitLinePos);
    if (firstLines.length === 0 || secondLines.length === 0) {
      throw new Error('Cannot produce empty segment after split');
    }

    const makeSubSeg = function (subLines, suffix, partLabel) {
      const firstLine = subLines[0];
      const lastLine = subLines[subLines.length - 1];
      const sStart = isValidNumber_(firstLine.start_sec) ? round4_(firstLine.start_sec) : round4_(orig.start_sec || 0);
      const sEnd = isValidNumber_(lastLine.end_sec) ? round4_(lastLine.end_sec) : round4_(orig.end_sec || sStart);
      const tLines = subLines.filter(function (l) { return l && l.is_target_speaker === true; });
      const firstTStart = tLines.length > 0 && isValidNumber_(tLines[0].start_sec)
        ? round4_(tLines[0].start_sec)
        : sStart;
      const rebasedLines = subLines.map(function (l) {
        const copy = Object.assign({}, l);
        if (isValidNumber_(l.start_sec)) copy.rel_start_sec = round4_(Math.max(0, l.start_sec - sStart));
        if (isValidNumber_(l.end_sec)) copy.rel_end_sec = round4_(Math.max(0, l.end_sec - sStart));
        return copy;
      });
      const sub = Object.assign({}, orig, {
        segment_id: orig.segment_id + suffix,
        title: (orig.title || orig.segment_id) + ' (' + partLabel + ')',
        start_sec: sStart,
        end_sec: sEnd,
        duration_sec: round4_(Math.max(0.05, sEnd - sStart)),
        has_target_speaker: tLines.length > 0,
        first_target_onset_sec: firstTStart,
        first_target_relative_onset_sec: round4_(Math.max(0, firstTStart - sStart)),
        lines: rebasedLines,
      });
      if (Array.isArray(orig.lines_16_9)) sub.lines_16_9 = rebasedLines;
      if (Array.isArray(orig.lines_16x9)) sub.lines_16x9 = rebasedLines;
      return sub;
    };

    const segA = makeSubSeg(firstLines, '_p1', '上段');
    const segB = makeSubSeg(secondLines, '_p2', '下段');
    segs.splice(segIdx, 1, segA, segB);
    segs.forEach(function (s, idx) { s.page_number = idx + 1; });
    dispatch.segments = segs;

    dispatchFile.setContent(JSON.stringify(dispatch, null, 2));

    const outputFolderId = getOutputFolderId_(dispatch);
    const outputFolder = DriveApp.getFolderById(outputFolderId);
    const manifestFilename = getManifestFilename_(dispatch);
    const manifestFile = findUniqueFileByName_(outputFolder, manifestFilename);
    const existingManifest = manifestFile ? readJsonFile_(manifestFile) : null;

    // Auto-trash any existing takes belonging to the pre-split segment_id
    let trashedOldTakes = 0;
    if (existingManifest && Array.isArray(existingManifest.segments)) {
      const oldManifestSeg = existingManifest.segments.find(function (s) {
        return s && s.segment_id === orig.segment_id;
      });
      if (oldManifestSeg && Array.isArray(oldManifestSeg.takes)) {
        oldManifestSeg.takes.forEach(function (t) {
          if (t && t.drive_file_id) {
            try {
              const f = DriveApp.getFileById(String(t.drive_file_id));
              if (!f.isTrashed()) {
                f.setTrashed(true);
                trashedOldTakes += 1;
              }
            } catch (trashErr) {
              Logger.log('splitSegment trash old take warning: ' + trashErr);
            }
          }
        });
      }
    }

    const manifest = reconcileManifest_(dispatch, dispatchFilename, existingManifest, outputFolder);
    manifest.updated_at = formatTaipeiIso_(new Date());
    writeManifestAtomic_(outputFolder, manifestFilename, manifest);

    return {
      ok: true,
      dispatch: dispatch,
      manifest: manifest,
      newSegmentIndex: segIdx,
      trashed_old_takes: trashedOldTakes,
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Merges a previously split pair (<base>_p1 and <base>_p2) back into <base>.
 * Auto-trashes any takes belonging to _p1 or _p2 and updates dispatch + manifest atomically.
 */
function unsplitSegment(payload) {
  if (!payload || !payload.dispatchFileId || !payload.segmentId) {
    throw new Error('Missing required fields in unsplitSegment payload');
  }
  const m = String(payload.segmentId).match(/^(.+)_p[12]$/);
  if (!m) {
    throw new Error('Segment is not a split part (_p1/_p2): ' + payload.segmentId);
  }
  const baseId = m[1];
  const id1 = baseId + '_p1';
  const id2 = baseId + '_p2';

  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    const dispatchFile = DriveApp.getFileById(String(payload.dispatchFileId));
    const dispatchFilename = dispatchFile.getName();
    const dispatch = readJsonFile_(dispatchFile);
    const segs = Array.isArray(dispatch.segments) ? dispatch.segments : [];
    const idx1 = segs.findIndex(function (s) { return s && s.segment_id === id1; });
    const idx2 = segs.findIndex(function (s) { return s && s.segment_id === id2; });
    if (idx1 === -1 || idx2 === -1 || idx2 !== idx1 + 1) {
      throw new Error('Cannot find adjacent split pair ' + id1 + ' + ' + id2);
    }

    const segA = segs[idx1];
    const segB = segs[idx2];
    const linesA = Array.isArray(segA.lines_16_9) ? segA.lines_16_9 : (Array.isArray(segA.lines) ? segA.lines : []);
    const linesB = Array.isArray(segB.lines_16_9) ? segB.lines_16_9 : (Array.isArray(segB.lines) ? segB.lines : []);
    const mergedLinesRaw = linesA.concat(linesB);
    const sStart = isValidNumber_(segA.start_sec) ? round4_(segA.start_sec) : 0;
    const sEnd = isValidNumber_(segB.end_sec) ? round4_(segB.end_sec) : sStart;
    const tLines = mergedLinesRaw.filter(function (l) { return l && l.is_target_speaker === true; });
    const firstTStart = tLines.length > 0 && isValidNumber_(tLines[0].start_sec) ? round4_(tLines[0].start_sec) : sStart;
    const rebasedLines = mergedLinesRaw.map(function (l) {
      const copy = Object.assign({}, l);
      if (isValidNumber_(l.start_sec)) copy.rel_start_sec = round4_(Math.max(0, l.start_sec - sStart));
      if (isValidNumber_(l.end_sec)) copy.rel_end_sec = round4_(Math.max(0, l.end_sec - sStart));
      return copy;
    });

    const cleanTitle = String(segA.title || baseId).replace(/\s*\(上段\)\s*$/, '');
    const merged = Object.assign({}, segA, {
      segment_id: baseId,
      title: cleanTitle,
      start_sec: sStart,
      end_sec: sEnd,
      duration_sec: round4_(Math.max(0.05, sEnd - sStart)),
      has_target_speaker: tLines.length > 0,
      first_target_onset_sec: firstTStart,
      first_target_relative_onset_sec: round4_(Math.max(0, firstTStart - sStart)),
      lines: rebasedLines,
    });
    if (Array.isArray(segA.lines_16_9)) merged.lines_16_9 = rebasedLines;
    if (Array.isArray(segA.lines_16x9)) merged.lines_16x9 = rebasedLines;

    segs.splice(idx1, 2, merged);
    segs.forEach(function (s, idx) { s.page_number = idx + 1; });
    dispatch.segments = segs;
    dispatchFile.setContent(JSON.stringify(dispatch, null, 2));

    const outputFolderId = getOutputFolderId_(dispatch);
    const outputFolder = DriveApp.getFolderById(outputFolderId);
    const manifestFilename = getManifestFilename_(dispatch);
    const manifestFile = findUniqueFileByName_(outputFolder, manifestFilename);
    const existingManifest = manifestFile ? readJsonFile_(manifestFile) : null;

    let trashedOldTakes = 0;
    if (existingManifest && Array.isArray(existingManifest.segments)) {
      [id1, id2].forEach(function (oldId) {
        const oldSeg = existingManifest.segments.find(function (s) { return s && s.segment_id === oldId; });
        if (oldSeg && Array.isArray(oldSeg.takes)) {
          oldSeg.takes.forEach(function (t) {
            if (t && t.drive_file_id) {
              try {
                const f = DriveApp.getFileById(String(t.drive_file_id));
                if (!f.isTrashed()) {
                  f.setTrashed(true);
                  trashedOldTakes += 1;
                }
              } catch (err) {}
            }
          });
        }
      });
    }

    const manifest = reconcileManifest_(dispatch, dispatchFilename, existingManifest, outputFolder);
    manifest.updated_at = formatTaipeiIso_(new Date());
    writeManifestAtomic_(outputFolder, manifestFilename, manifest);

    return {
      ok: true,
      dispatch: dispatch,
      manifest: manifest,
      newSegmentIndex: idx1,
      trashed_old_takes: trashedOldTakes,
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Manual/auto verification endpoint that checks all selected takes exist in Drive
 * and moves dispatch JSON to DONE_FOLDER_ID if complete.
 */
function checkEpisodeArchive(dispatchFileId) {
  if (!dispatchFileId) {
    throw new Error('dispatchFileId is required');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    const dispatchFile = DriveApp.getFileById(String(dispatchFileId));
    const dispatchFilename = dispatchFile.getName();
    const dispatch = readJsonFile_(dispatchFile);
    const outputFolderId = getOutputFolderId_(dispatch);
    const outputFolder = DriveApp.getFolderById(outputFolderId);
    const manifestFilename = getManifestFilename_(dispatch);

    const manifestFile = findUniqueFileByName_(outputFolder, manifestFilename);
    const existingManifest = manifestFile ? readJsonFile_(manifestFile) : null;
    const manifest = reconcileManifest_(dispatch, dispatchFilename, existingManifest, outputFolder);

    const archiveResult = checkAndArchiveIfComplete_(dispatchFile, dispatch, manifest, outputFolder);
    manifest.updated_at = formatTaipeiIso_(new Date());
    writeManifestAtomic_(outputFolder, manifestFilename, manifest);

    return {
      ok: true,
      manifest: manifest,
      archived: archiveResult.archived,
      episode_completed: archiveResult.episode_completed,
      verified_takes: archiveResult.verified_takes,
      missing: archiveResult.missing,
    };
  } finally {
    lock.releaseLock();
  }
}


var APP_VERSION = /*__BUILD_VERSION__*/'v2026-12-27 19:25'/*__END_BUILD_VERSION__*/;

var PUBLIC_RPC_METHODS_ = {
  verifyPasscode: true,
  getVersion: true,
};

var PROTECTED_RPC_METHODS_ = {
  listActiveProjects: true,
  loadProject: true,
  getAudioFileMeta: true,
  getAudioChunkBase64: true,
  uploadTake: true,
  updateSegmentSelection: true,
  deleteTake: true,
  splitSegment: true,
  unsplitSegment: true,
  checkEpisodeArchive: true,
};

function getVersion() {
  return APP_VERSION;
}

function verifyPasscode(code) {
  var expected = PropertiesService.getScriptProperties().getProperty('APP_PASSCODE');
  if (!expected) {
    return false;
  }
  return String(code || '') === String(expected);
}

function doPost(e) {
  try {
    var payload = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var fnName = String(payload.fn || '');
    var args = Array.isArray(payload.args) ? payload.args : [];

    var isPublic = PUBLIC_RPC_METHODS_[fnName] === true;
    var isProtected = PROTECTED_RPC_METHODS_[fnName] === true;
    if (!isPublic && !isProtected) {
      return ContentService
        .createTextOutput(JSON.stringify({ ok: false, error: 'Forbidden function: ' + fnName }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    if (isProtected && !verifyPasscode(payload.passcode)) {
      return ContentService
        .createTextOutput(JSON.stringify({ ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized: invalid passcode' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    var fn = globalThis[fnName];
    if (typeof fn !== 'function') {
      throw new Error('Function not implemented: ' + fnName);
    }
    var result = fn.apply(null, args);
    return ContentService
      .createTextOutput(JSON.stringify({ ok: true, result: result }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: err && err.message ? err.message : String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}
