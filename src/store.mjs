import { hash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { root as directory } from '@openclaw/fs-safe';
import { fileStore } from '@openclaw/fs-safe/store';
import { z } from 'zod';
import { assertPath } from './snapshots.mjs';
import {
  agentFields,
  privateField,
  check,
  checkBundle,
  checkRecording,
  gradeEntry,
  metadataFields,
  portableEvidence,
  receiptEntry,
  seal,
  usageFields
} from './portable.mjs';

// Cache verified lookups only for immutable JSON loaded from disk.
const indexes = new WeakMap();
const privatePath =
  /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.acp-evals|\.codex|\.claude|\.gemini|\.opencode|\.cursor|credentials\.json|auth\.json)(?:$|\/)/i;
const secret =
  /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-[a-z\d_-]{20,}|gh[pousr]_[a-z\d]{30,}|Bearer [a-z\d._-]{12,})|(?:api[_-]?key|password|access[_-]?token)\s*[=:]\s*[^\s]{6,}/i;
const privateFile = { atomic: true, mode: 0o600, durable: true, trailingNewline: true };
const noLinks = /** @type {const} */ ({
  symlinks: 'reject',
  mutationSymlinks: 'reject',
  hardlinks: 'reject'
});

/** Refuse a linked state directory, including read-only inspection. Reads must never create state. */
async function state(root) {
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error('Expected state directory without symlinks');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  return fileStore({ rootDir: root, private: true });
}

// History belongs to the logical trial across revisions. Grades and receipts stay with the attempt.
async function journal(root, kind, owner, change = undefined) {
  const files = await state(root);
  const name = `v3-${kind}-${hash('sha256', owner)}.json`;
  const store = files.json(name, { lock: true });
  const empty = seal({ version: 3, kind, owner, items: [] });

  function verified(data) {
    check(data);
    if (data.version !== 3 || data.kind !== kind || data.owner !== owner || !Array.isArray(data.items)) {
      throw new Error(`Invalid ${kind} history`);
    }
    for (const item of data.items) {
      if (kind === 'attempts') {
        if (item.trialId !== owner) throw new Error('Wrong trial in attempt history');
      } else {
        check(item);
        if (item.recordingId !== owner) throw new Error('Result belongs to another recording');
        (kind === 'receipts' ? receiptEntry : gradeEntry).parse(item);
      }
    }

    return data.items;
  }

  if (!change) return verified(await store.readOr(empty));
  const result = await store.updateOr(empty, async function commit(data) {
    const items = verified(data);
    await change(items, files);

    return seal({ version: 3, kind, owner, items });
  });

  return verified(result);
}

/** Preserve one completed observation. The first complete attempt for these inputs becomes the default. */
export async function saveRecording(root, trial, evidence) {
  const {
    id: trialId,
    key,
    suite,
    scenario,
    prompts,
    condition,
    repeat,
    original,
    skillRoot,
    instructionRevision
  } = trial;
  const capture = portableEvidence(evidence);
  const { usage, metadata } = capture;
  let recording;
  await journal(root, 'attempts', trialId, async function publish(history, files) {
    const prior = history.filter(item => item.key === key);
    const identity = { id: randomUUID(), trialId, key, attempt: prior.length + 1 };
    recording = seal(
      JSON.parse(
        JSON.stringify({
          version: 3,
          ...identity,
          suite,
          scenario: { id: scenario.id, prompt: scenario.prompt },
          prompts,
          condition,
          repeat,
          agent: agentFields.parse(trial.agent),
          original,
          skillRoot,
          instructionRevision,
          evidence: capture
        })
      )
    );
    checkRecording(recording);
    const storage = await files.root();
    await storage.createJson(`v3-recording-${identity.id}.json`, recording, privateFile);
    history.push({
      ...identity,
      status: 'complete',
      selected: !prior.some(item => item.selected),
      usage,
      metadata
    });
  });

  return recording;
}

/** Account for interrupted sessions without retaining stacks, command lines or private failure output. */
export async function saveFailure(root, trial, error) {
  const { id: trialId, key } = trial;
  const history = await journal(root, 'attempts', trialId, function failure(items) {
    const attempt = items.filter(item => item.key === key).length + 1;
    const reason =
      error.name === 'AbortError'
        ? 'Cancelled'
        : error.name === 'TimeoutError'
          ? 'Timed out'
          : 'Capture failed';
    items.push({
      id: randomUUID(),
      trialId,
      key,
      attempt,
      status: 'failed',
      selected: false,
      reason,
      usage: usageFields.parse(error.usage ?? {}),
      metadata: metadataFields.parse(error.metadata ?? {})
    });
  });

  return history.at(-1);
}

/** Retrieve an immutable observation by ID, even after input edits or a change of selection. */
export async function readRecording(root, id) {
  if (!z.uuid().safeParse(id).success) throw new Error('Invalid recording ID');
  const files = await state(root);
  /** @type {Record<string, any>} */
  const recording = await files.readJson(`v3-recording-${id}.json`);
  checkRecording(recording);
  if (recording.id !== id) throw new Error('Recording ID mismatch');

  return recording;
}

/** Change only the selected observation for these exact inputs. */
export async function promote(root, id) {
  const record = await readRecording(root, id);
  await journal(root, 'attempts', record.trialId, function select(items) {
    const attempts = items.filter(item => item.key === record.key);
    if (!attempts.some(item => item.id === id && item.status === 'complete'))
      throw new Error('Unknown recording');
    for (const item of attempts) item.selected = item.id === id;
  });

  return record;
}

/** Select matching inputs from one source. A bundle never falls back to local history. */
export async function selectRecording(root, trial, { bundle = undefined, id = undefined } = {}) {
  const index = bundle && (indexes.get(bundle) ?? checkBundle(bundle));
  const history = index
    ? [...(index.attempts.get(trial.id) ?? [])]
    : await journal(root, 'attempts', trial.id);
  const complete = history.filter(item => item.status === 'complete');
  const chosen =
    id === undefined
      ? complete.find(item => item.key === trial.key && item.selected)
      : complete.find(item => item.id === id);
  const previous = chosen ?? (id === undefined ? complete.findLast(item => item.selected) : undefined);
  if (!previous) return { status: 'missing', reason: 'No complete recording for this trial', history };
  const recording = index ? index.recordings.get(previous.id) : await readRecording(root, previous.id);
  if (!recording) return { status: 'missing', reason: 'Attempt not included in this bundle', history };
  if (
    recording.key !== previous.key ||
    recording.trialId !== trial.id ||
    recording.attempt !== previous.attempt
  ) {
    throw new Error('Recording does not match attempt history');
  }

  const changed = [];
  if (!isDeepStrictEqual(recording.prompts, trial.prompts)) changed.push('prompts');
  if (!isDeepStrictEqual(recording.original.entries, trial.original.entries)) changed.push('staged files');
  for (const [field, value] of Object.entries(agentFields.parse(trial.agent))) {
    if (!isDeepStrictEqual(recording.agent[field], value)) changed.push(field);
  }
  if (
    recording.key !== trial.key ||
    changed.length ||
    recording.condition !== trial.condition ||
    recording.suite !== trial.suite ||
    recording.repeat !== trial.repeat ||
    !isDeepStrictEqual(recording.scenario, trial.scenario)
  ) {
    const reason = 'Changed inputs: ' + (changed.join(', ') || 'command or trial settings');

    return { status: 'stale', reason, history };
  }

  return { status: 'ready', recording, history };
}

/** Append a verifier result once for its recording and hidden input key. */
export async function saveReceipt(root, recording, receipt) {
  const entry = seal({ recordingId: recording.id, receipt });
  receiptEntry.parse(entry);
  await journal(root, 'receipts', recording.id, function append(items) {
    const existing = items.find(item => item.receipt.key === receipt.key);
    if (!existing) items.push(entry);
    else if (!isDeepStrictEqual(existing.receipt, receipt)) throw new Error('Conflicting verifier receipts');
  });
}

/** Return only an exact verifier match, or null when authorized verification is needed. */
export async function getReceipt(root, recording, key, { bundle = undefined } = {}) {
  if (bundle) {
    const index = indexes.get(bundle) ?? checkBundle(bundle);

    return index.receipts.get(recording.id + ':' + key) ?? null;
  }
  const entries = await journal(root, 'receipts', recording.id);

  return entries.find(item => item.recordingId === recording.id && item.receipt.key === key)?.receipt ?? null;
}

/** Preserve a grade separately from replay inputs and earlier grades. */
export async function saveGrade(root, recording, grade) {
  const entry = seal({ recordingId: recording.id, grade });
  gradeEntry.parse(entry);
  await journal(root, 'grades', recording.id, items => items.push(entry));
}

/** Read previous grades in submission order, including grades from superseded selections. */
export async function grades(root, recording) {
  const entries = await journal(root, 'grades', recording.id);

  return entries.map(item => item.grade);
}

/** Package explicitly selected attempts only. Keep both manifests even when removing file bodies. */
export async function makeBundle(root, recordings, { omit = [] } = {}) {
  const paths = new Set(omit.map(assertPath));
  const missing = new Set(paths);
  const data = { version: 3, recordings: [], attempts: [], grades: [], receipts: [], omissions: [] };
  for (const source of recordings) {
    const { id } = source;
    const [record, history, results, receipts] = await Promise.all([
      readRecording(root, id),
      journal(root, 'attempts', source.trialId),
      journal(root, 'grades', id),
      journal(root, 'receipts', id)
    ]);
    if (record.integrity !== source.integrity) throw new Error('Selected recording integrity mismatch');
    for (const item of history) {
      if (item.key === record.key) data.attempts.push({ ...item, selected: item.id === id });
    }
    data.grades.push(...results);
    data.receipts.push(...receipts);
    for (const [tree, manifest] of [
      ['original', record.original],
      ['workspace', record.evidence.workspace]
    ]) {
      for (const { kind, path } of manifest.entries) {
        if (kind !== 'file' || !paths.has(path)) continue;
        delete manifest.bodies[path];
        missing.delete(path);
        data.omissions.push({ recordingId: id, tree, path });
      }
    }
    const { integrity, ...derivative } = record;
    data.recordings.push(seal(derivative));
  }
  if (missing.size) throw new Error('Cannot omit unknown file: ' + [...missing].join(', '));

  const result = seal(data);
  checkBundle(result);

  return result;
}

async function bundleDirectory(path) {
  const dir = dirname(path);
  if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a real bundle directory');

  return directory(dir, noLinks);
}

/** Verify JSON only. No imports, project discovery, extraction or host execution. */
export async function readBundle(path) {
  const files = await bundleDirectory(path);

  const bundle = JSON.parse(await files.readText('./' + basename(path)), (_key, value) =>
    Object.freeze(value)
  );
  indexes.set(bundle, checkBundle(bundle));

  return bundle;
}

/** Publish a reviewed bundle privately and exclusively. */
export async function writeBundle(path, bundle) {
  checkBundle(bundle);
  for (const { original, evidence } of bundle.recordings) {
    for (const tree of [original, evidence.workspace]) {
      for (const [file, body] of Object.entries(tree.bodies)) {
        if (privatePath.test(file) || secret.test(Buffer.from(body, 'base64').toString('utf8'))) {
          throw new Error(
            `Possible credentials or harness profile in ${file}. Omit this file before export.`
          );
        }
      }
    }
  }
  const json =
    JSON.stringify(
      bundle,
      function review(key, value) {
        if (
          (privateField.test(key) && value !== '<private>') ||
          (typeof value === 'string' && secret.test(value))
        ) {
          throw new Error('Possible credentials in evidence. Review the export preview before sharing.');
        }

        return value;
      },
      2
    ) + '\n';
  const files = await bundleDirectory(path);
  await files.create('./' + basename(path), json, privateFile);
}

/** Present the actual prompts, arguments, outputs and file contents for review before sharing. */
export async function describeBundle(bundle) {
  checkBundle(bundle);
  const warnings = [
    'Review prompts, raw events, tool inputs and outputs, files, grades and verifier output for private data before sharing.',
    'Integrity checks detect changes. They do not authenticate the publisher.',
    'Workspace paths and private transport fields use placeholders.'
  ];
  if (bundle.omissions.length)
    warnings.push(
      'Omissions remove file bodies only. Copies may remain in transcripts, other files, grades and verifier output.'
    );
  const recordings = bundle.recordings.map(function review(record) {
    const { original, evidence, ...identity } = record;
    const { workspace, ...observations } = evidence;
    const files = {};
    for (const [tree, manifest] of [
      ['original', original],
      ['workspace', workspace]
    ]) {
      files[tree] = manifest.entries.map(function contents(entry) {
        if (entry.kind !== 'file') return entry;
        if (!Object.hasOwn(manifest.bodies, entry.path)) return { ...entry, status: 'omitted' };
        const body = manifest.bodies[entry.path];
        const text = Buffer.from(body, 'base64').toString('utf8');
        if (text.includes('\0') || Buffer.from(text).toString('base64') !== body)
          return { ...entry, base64: body };

        return { ...entry, text };
      });
    }

    return { ...identity, ...observations, ...files };
  });

  return { ...bundle, recordings, warnings };
}
