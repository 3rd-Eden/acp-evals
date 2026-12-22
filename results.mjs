import { lstatSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import writeFileAtomic from 'write-file-atomic';
import { gradeSchema, safeSegment, savedAttemptSchema, savedCellSchema, savedSuiteSchema } from './schema.mjs';
import { readVerifiedRecording } from './recording.mjs';

export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function regularJson(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`expected a regular results file: ${path}`);
  return readJson(path);
}

export const SUITE_WRITER_LOCK = '.suite.lock';

export function cellId(caseId, configurationId, mode, repeat) {
  return `${caseId}__${configurationId}__${mode}__r${repeat}`;
}

// Counts use the latest attempt. A filtered plan can omit skipped cells.
export function suiteCounts(cells, skipped = cells.filter(cell => !cell.selected).length) {
  const counts = { planned: cells.length, completed: 0, failed: 0, cancelled: 0, interrupted: 0, skipped };
  for (const cell of cells) {
    const status = cell.attempts.at(-1)?.status;
    if (['completed', 'failed', 'cancelled', 'interrupted'].includes(status)) counts[status] += 1;
  }
  return counts;
}

export function recordingContext(manifest, cell, attempt) {
  return {
    suite_id: manifest.suite_id,
    run_id: manifest.run_id,
    cell_id: cell.id,
    attempt: attempt.attempt,
    execution_fingerprint: attempt.execution_fingerprint,
    replay_fingerprint: attempt.replay_fingerprint,
    ...(attempt.comparison_fingerprint === undefined ? {} : { comparison_fingerprint: attempt.comparison_fingerprint }),
  };
}

export function verifyAttempt(manifest, cell, attempt, current = true) {
  const verified = readVerifiedRecording(attempt.result, recordingContext(manifest, cell, attempt));
  if (attempt.recording_id != null && verified.recordingId !== attempt.recording_id) {
    throw new Error(`recording ID mismatch for ${cell.id}`);
  }
  if (current) {
    const { run, prompt } = verified;
    if (run.task !== cell.case_id || run.harness !== cell.harness || run.mode !== cell.mode
      || run.model_requested !== cell.model || prompt !== cell.prompt
      || !isDeepStrictEqual(run.followups, cell.turns?.slice(1).map(turn => turn.prompt))
      || !isDeepStrictEqual(run.allowed_tools, cell.allowed_tools ?? cell.allowedTools ?? null)) {
      throw new Error(`recording identity mismatch for ${cell.id}`);
    }
  }
  return verified;
}

export function readGrade(result) {
  const grade = regularJson(join(result, 'grade.json'));
  if (grade !== null && (typeof grade !== 'object' || Array.isArray(grade))) {
    throw new Error(`invalid grade for ${result}`);
  }
  return grade;
}

export function validateGrade(grade, result) {
  if (!gradeSchema.safeParse(grade).success) throw new Error(`invalid grade for ${result}`);
}

export function readBoundGrade(result, recordingId, revision) {
  const grade = readGrade(result);
  if (!grade) return null;
  if (grade.recording_id !== recordingId) throw new Error(`stale grade recording ID for ${result}`);
  if (revision !== undefined && grade.grader_revision !== revision) throw new Error(`stale grader revision for ${result}`);
  validateGrade(grade, result);
  return grade;
}

function mapPaths(manifest, map) {
  return {
    ...manifest,
    cells: manifest.cells.map(cell => ({
      ...cell,
      result: map(cell.result),
      attempts: cell.attempts.map(attempt => ({ ...attempt, result: map(attempt.result) })),
    })),
  };
}

export function writeSuiteResults(directory, manifest) {
  const portable = mapPaths(manifest, path => path == null ? null : relative(directory, path).split(sep).join('/'));
  writeJsonFile(join(directory, 'suite.json'), { ...portable, result_root: '.' });
}

function resolveResult(root, path) {
  if (path == null) return null;
  if (typeof path !== 'string' || path.split('/').some(part => !safeSegment.test(part))) {
    throw new Error(`invalid suite result path: ${path}`);
  }
  let resolved = root;
  for (const part of path.split('/')) {
    resolved = join(resolved, part);
    const stat = lstatSync(resolved, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`expected a regular result directory: ${resolved}`);
  }
  return resolved;
}

export function localResultPath(root, path) {
  if (!path) return null;
  if (typeof path !== 'string' || path.split(/[\\/]/).includes('..')) throw new Error(`invalid suite result path: ${path}`);
  root = resolve(root);
  return resolveResult(root, relative(root, resolve(root, path)).split(sep).join('/'));
}

/** @param {string} directory
 * @param {(attempt: import('./suite.mjs').SuiteAttempt, recording: import('./recording.mjs').VerifiedRecording) => void} [onVerified]
 */
export function readSuiteResults(directory, onVerified) {
  const root = resolve(directory);
  const saved = regularJson(join(root, 'suite.json'));
  if (!saved) throw new Error(`missing suite results ${root}`);
  // Older manifests stored a comparison view of the same cells.
  const { comparisons, ...manifest } = saved;
  if (!savedSuiteSchema.safeParse(manifest).success) throw new Error(`invalid suite results ${root}`);
  const cells = new Set();
  const groups = new Map();
  for (const cell of manifest.cells) {
    if (!savedCellSchema.safeParse(cell).success) throw new Error('invalid suite cell identity');
    const id = cellId(cell.case_id, cell.configuration_id, cell.mode, cell.repeat);
    if (cell.id !== id || cells.has(id)) throw new Error(`invalid suite cell ${id}`);
    cells.add(id);
    const key = `${cell.case_id}__${cell.configuration_id}__r${cell.repeat}`;
    const peer = groups.get(key);
    if (peer && (peer.harness !== cell.harness || peer.model !== cell.model || peer.base_prompt !== cell.base_prompt
      || !isDeepStrictEqual(peer.turns, cell.turns))) {
      throw new Error(`inconsistent suite trial group for ${id}`);
    }
    groups.set(key, cell);
    for (const [index, attempt] of cell.attempts.entries()) {
      if (!savedAttemptSchema.safeParse(attempt).success || attempt.attempt !== index + 1
        || attempt.result !== `${manifest.run_id}/${id}/attempt-${attempt.attempt}`) {
        throw new Error(`invalid suite attempt for ${id}`);
      }
    }
    const current = cell.attempts.at(-1);
    if (cell.result !== current.result || cell.attempt !== current.attempt || cell.status !== current.status
      || cell.execution_fingerprint !== current.execution_fingerprint || cell.replay_fingerprint !== current.replay_fingerprint) {
      throw new Error(`invalid suite cell attempt for ${id}`);
    }
  }
  const counts = suiteCounts(manifest.cells);
  if (Object.entries(counts).some(([key, count]) => manifest.counts?.[key] !== count)) {
    throw new Error('invalid suite result counts');
  }
  const resolved = mapPaths(manifest, path => resolveResult(root, path));
  for (const cell of resolved.cells) {
    for (const attempt of cell.attempts) {
      if (attempt.recording_id == null) continue;
      const verified = verifyAttempt(resolved, cell, attempt, attempt === cell.attempts.at(-1));
      onVerified?.(attempt, verified);
    }
  }
  return { ...resolved, result_root: root };
}

export function writeJsonFile(path, value) {
  // write-file-atomic follows an existing symlink to its target.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`expected a regular results file: ${path}`);
  writeFileAtomic.sync(path, JSON.stringify(value, null, 2) + '\n');
}
