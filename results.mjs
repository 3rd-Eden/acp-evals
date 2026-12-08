import { lstatSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import writeFileAtomic from 'write-file-atomic';
import { verifyRecording } from './recording.mjs';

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

const safeSegment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const modes = new Set(['absent', 'explicit', 'discovery', 'present']);
const statuses = new Set(['planned', 'running', 'interrupted', 'completed', 'failed', 'cancelled']);
export const SUITE_WRITER_LOCK = '.suite.lock';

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
  const id = verifyRecording(attempt.result, recordingContext(manifest, cell, attempt));
  if (attempt.recording_id != null && id !== attempt.recording_id) {
    throw new Error(`recording ID mismatch for ${cell.id}`);
  }
  if (current) {
    const run = regularJson(join(attempt.result, 'run.json'));
    const prompt = readFileSync(join(attempt.result, 'prompt.txt'), 'utf8');
    if (run.task !== cell.case_id || run.harness !== cell.harness || run.mode !== cell.mode
      || run.model_requested !== cell.model || prompt !== cell.prompt
      || !isDeepStrictEqual(run.allowed_tools, cell.allowed_tools ?? cell.allowedTools ?? null)) {
      throw new Error(`recording identity mismatch for ${cell.id}`);
    }
  }
  return id;
}

export function readGrade(result) {
  const grade = regularJson(join(result, 'grade.json'));
  if (grade !== null && (typeof grade !== 'object' || Array.isArray(grade))) {
    throw new Error(`invalid grade for ${result}`);
  }
  return grade;
}

export function validateGrade(grade, result) {
  if (grade.schema_version !== 1 || typeof grade.grader_revision !== 'string'
    || !Array.isArray(grade.assertions) || !grade.assertions.length
    || grade.assertions.some(assertion => !assertion || typeof assertion.id !== 'string' || assertion.name !== assertion.id
      || assertion.grader_revision !== grade.grader_revision || !['passed', 'failed', 'setup'].includes(assertion.outcome)
      || assertion.passed !== (assertion.outcome === 'passed')
      || (assertion.passed ? assertion.diagnostic !== null : typeof assertion.diagnostic !== 'string'))
    || new Set(grade.assertions.map(assertion => assertion.id)).size !== grade.assertions.length
    || grade.passed !== grade.assertions.every(assertion => assertion.passed)) {
    throw new Error(`invalid grade for ${result}`);
  }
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
  if (typeof path !== 'string' || path.split('/').some(part => !safeSegment.test(part) || part === '..')) {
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

export function readSuiteResults(directory) {
  const root = resolve(directory);
  const saved = regularJson(join(root, 'suite.json'));
  if (!saved) throw new Error(`missing suite results ${root}`);
  // Older manifests stored a comparison view of the same cells.
  const { comparisons, ...manifest } = saved;
  if (manifest.schema_version !== 1 || manifest.result_root !== '.' || typeof manifest.run_id !== 'string'
    || !safeSegment.test(manifest.run_id) || !Array.isArray(manifest.cells) || !manifest.cells.length) {
    throw new Error(`invalid suite results ${root}`);
  }
  const cells = new Map();
  const groups = new Map();
  for (const cell of manifest.cells) {
    if (!cell || typeof cell.case_id !== 'string' || typeof cell.configuration_id !== 'string'
      || !safeSegment.test(cell.case_id) || !safeSegment.test(cell.configuration_id)
      || cell.case_id.includes('__') || cell.configuration_id.includes('__')
      || typeof cell.harness !== 'string' || typeof cell.model !== 'string') {
      throw new Error('invalid suite cell identity');
    }
    const id = `${cell.case_id}__${cell.configuration_id}__${cell.mode}__r${cell.repeat}`;
    if (cell.id !== id || !safeSegment.test(id) || cells.has(id) || !Array.isArray(cell.attempts) || !cell.attempts.length
      || !Number.isSafeInteger(cell.repeat) || cell.repeat < 1 || !modes.has(cell.mode) || typeof cell.selected !== 'boolean'
      || typeof cell.base_prompt !== 'string' || typeof cell.prompt !== 'string'
      || (cell.mode === 'explicit'
        ? !cell.prompt.startsWith('Use the skill at ') || !cell.prompt.endsWith(` ${cell.base_prompt}`)
        : cell.prompt !== cell.base_prompt)) {
      throw new Error(`invalid suite cell ${id}`);
    }
    cells.set(id, cell);
    const key = `${cell.case_id}__${cell.configuration_id}__r${cell.repeat}`;
    const peer = groups.get(key);
    if (peer && (peer.harness !== cell.harness || peer.model !== cell.model || peer.base_prompt !== cell.base_prompt)) {
      throw new Error(`inconsistent suite trial group for ${id}`);
    }
    groups.set(key, cell);
    for (const [index, attempt] of cell.attempts.entries()) {
      if (!attempt || attempt.attempt !== index + 1 || attempt.result !== `${manifest.run_id}/${id}/attempt-${attempt.attempt}`
        || !statuses.has(attempt.status)
        || ((attempt.status === 'completed' || attempt.recording_id != null) && typeof attempt.recording_id !== 'string')) {
        throw new Error(`invalid suite attempt for ${id}`);
      }
    }
    const current = cell.attempts.at(-1);
    if (cell.result !== current.result || cell.attempt !== current.attempt || cell.status !== current.status
      || cell.execution_fingerprint !== current.execution_fingerprint || cell.replay_fingerprint !== current.replay_fingerprint) {
      throw new Error(`invalid suite cell attempt for ${id}`);
    }
  }
  const counts = { planned: cells.size, completed: 0, failed: 0, cancelled: 0, interrupted: 0, skipped: 0 };
  for (const cell of cells.values()) {
    if (['completed', 'failed', 'cancelled', 'interrupted'].includes(cell.status)) counts[cell.status] += 1;
    if (cell.selected === false) counts.skipped += 1;
  }
  if (Object.entries(counts).some(([key, count]) => manifest.counts?.[key] !== count)) {
    throw new Error('invalid suite result counts');
  }
  const resolved = mapPaths(manifest, path => resolveResult(root, path));
  for (const cell of resolved.cells) {
    for (const attempt of cell.attempts) {
      if (attempt.recording_id != null) verifyAttempt(resolved, cell, attempt, attempt === cell.attempts.at(-1));
    }
  }
  return { ...resolved, result_root: root };
}

export function writeJsonFile(path, value) {
  // write-file-atomic follows an existing symlink to its target.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`expected a regular results file: ${path}`);
  writeFileAtomic.sync(path, JSON.stringify(value, null, 2) + '\n');
}
