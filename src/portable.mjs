import { hash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { assertPath, validateSnapshot } from './snapshots.mjs';

/**
 * Bind JSON data and member order independently of indentation.
 * A publisher can replace both data and digest. They cannot confer execution authority.
 */
export function seal(data) {
  return { ...data, integrity: hash('sha256', JSON.stringify(data)) };
}

/** Check the envelope before interpreting any inner data. */
export function check(data) {
  const { integrity, ...payload } = data ?? {};
  if (integrity !== hash('sha256', JSON.stringify(payload))) throw new Error('Evidence integrity mismatch');
}

export const privateField =
  /^(?:env|environment|authorization|cookie|(?:.+[_-])?(?:api[_-]?key|password|secret|(?:access|refresh|auth)?[_-]?token)|credentials?|profile)$/i;
const text = z.string().min(1);
const name = text.refine(value => !/(?:^|\s)(?:file:|\/|[a-z]:[\\/]|\\\\)/i.test(value));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.int().positive();
const format = { version: z.literal(3), integrity: digest };
const identity = { id: z.uuid(), key: digest, trialId: name, attempt: count };
export const agentFields = z.object({
  id: name,
  harness: name,
  model: name,
  settings: z
    .strictObject({
      reasoning: name.optional(),
      isolated: z.boolean().optional(),
      multiAgent: z.boolean().optional()
    })
    .default({}),
  allowedTools: z.array(name).optional(),
  completeReadCoverage: z.boolean().optional(),
  timeoutMs: count.optional()
});
export const metadataFields = z.object({
  sessionStrategy: name.optional(),
  protocolVersion: z.int().nullable().optional(),
  promptsStarted: z.int().nonnegative().optional(),
  source: name.optional(),
  originalAttempt: count.optional()
});
const reading = z.strictObject({
  value: z.number().nonnegative().nullable(),
  unit: name,
  source: name.nullable()
});
export const usageFields = z.object({
  durationMs: reading.optional(),
  toolCalls: reading.optional(),
  inputTokens: reading.optional(),
  outputTokens: reading.optional(),
  peakContextTokens: reading.optional(),
  cost: reading.optional()
});
const attempt = z.strictObject({
  ...identity,
  status: z.enum(['complete', 'failed']),
  selected: z.boolean(),
  reason: text.optional(),
  usage: usageFields.strict(),
  metadata: metadataFields.strict()
});
const snapshot = z.strictObject({
  entries: z.array(z.unknown()),
  bodies: z.custom(value => value && typeof value === 'object')
});
const calls = z.array(
  z.strictObject({
    id: z.string(),
    source: z.enum(['tool_call', 'fs/read_text_file', 'fs/write_text_file']).optional(),
    title: z.string().optional(),
    kind: z.string().nullable(),
    status: z.string().nullable(),
    paths: z.array(z.string()),
    input: z.json(),
    output: z.json(),
    terminal: z
      .strictObject({ output: z.string(), exitCode: z.int().nullable(), cwd: z.string().optional() })
      .optional(),
    lines: z.array(count)
  })
);
const events = z.array(z.record(z.string(), z.json()));
const activity = z.strictObject({
  observations: z.array(
    z.strictObject({
      action: z.enum(['read', 'execute']),
      path: text,
      turn: count,
      callId: z.string().nullable(),
      lines: z.array(count),
      outcome: z.enum(['started', 'succeeded', 'failed', 'rejected', 'unknown']),
      exitCode: z.int().nullable()
    })
  ),
  coverage: z.array(
    z.strictObject({ action: z.literal('read'), path: text, turn: count, complete: z.boolean() })
  )
});
const observation = z.strictObject({
  turns: z
    .array(
      z.strictObject({
        prompt: z.string(),
        text: z.string(),
        reply: z.string().nullable(),
        stopReason: text.nullable(),
        events,
        calls
      })
    )
    .nonempty(),
  reply: z.string().nullable(),
  calls,
  events,
  activation: z.enum(['observed', 'ruled_out', 'unknown', 'not_applicable']),
  activity: activity.extend({ workspace: activity.optional() }),
  confirmedModel: name.nullable(),
  usage: usageFields.strict(),
  metadata: metadataFields.strict(),
  workspace: snapshot
});
const recording = z.strictObject({
  ...format,
  ...identity,
  suite: text,
  scenario: z.strictObject({ id: name, prompt: text }),
  prompts: z.array(text).nonempty(),
  condition: z.enum(['discovery', 'explicit', 'absent', 'present']),
  repeat: count,
  agent: agentFields.strict(),
  original: snapshot,
  evidence: observation,
  skillRoot: text.optional(),
  instructionRevision: digest.optional()
});
export const receiptEntry = z.strictObject({
  recordingId: z.uuid(),
  integrity: digest,
  receipt: z.strictObject({
    key: text,
    verification: z.strictObject({ code: z.int(), stdout: z.string(), stderr: z.string() })
  })
});
export const gradeEntry = z.strictObject({ recordingId: z.uuid(), integrity: digest, grade: z.json() });
const bundle = z.strictObject({
  ...format,
  recordings: z.array(z.unknown()).nonempty(),
  attempts: z.array(attempt).nonempty(),
  receipts: z.array(receiptEntry),
  grades: z.array(gradeEntry),
  omissions: z.array(
    z.strictObject({ recordingId: z.uuid(), tree: z.enum(['original', 'workspace']), path: text })
  )
});

/** Select captured fields only. Replace transient workspaces consistently across events and calls. */
export function portableEvidence(evidence) {
  const { turns, reply, calls, events, activity, activation, confirmedModel, workspace } = evidence;
  const cwd = events.find(event => event.method === 'session/new')?.params?.cwd;
  const transcript = JSON.stringify(
    { turns, reply, calls, events },
    function replacePrivateFields(key, value) {
      if (privateField.test(key)) return '<private>';
      if (key === 'params' && ['_auth/status_update', 'auth/status_update'].includes(this.method)) {
        return { redacted: true };
      }
      if (typeof value !== 'string') return value;
      if (evidence.profilePath) value = value.replaceAll(evidence.profilePath, '<profile>');
      if (cwd && value.includes(cwd)) return value.replaceAll(cwd, '<workspace>');
      if (/^(?:cwd|path|command|executable|home)$/i.test(key) || Array.isArray(this)) {
        if (/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(value)) return '<host>';
      }

      return value;
    }
  );

  return {
    ...JSON.parse(transcript),
    activity,
    activation,
    confirmedModel,
    workspace,
    usage: usageFields.parse(evidence.usage),
    metadata: metadataFields.parse(evidence.metadata)
  };
}

/** Verify manifests, transcript boundaries and recording identity. Only a declared derivative can lack bodies. */
export function checkRecording(record, allowMissing = false) {
  check(record);
  recording.parse(record);
  const { prompts, evidence, agent, original, suite, skillRoot } = record;
  assertPath(suite);
  if (skillRoot) assertPath(skillRoot);
  for (const item of [...evidence.activity.observations, ...evidence.activity.coverage])
    assertPath(item.path);
  validateSnapshot(original, { allowMissing });
  validateSnapshot(evidence.workspace, { allowMissing });
  const workspace = evidence.activity.workspace;
  if (workspace) {
    const staged = new Set();
    for (const { kind, path } of original.entries) if (kind === 'file') staged.add(path);
    for (const field of ['observations', 'coverage']) {
      for (const item of workspace[field]) {
        if (!staged.has(item.path) || item.turn > evidence.turns.length) {
          throw new Error('Workspace activity does not match staged files or turns');
        }
      }
    }
  }
  if (
    !isDeepStrictEqual(
      prompts,
      evidence.turns.map(turn => turn.prompt)
    ) ||
    !isDeepStrictEqual(
      evidence.calls,
      evidence.turns.flatMap(turn => turn.calls)
    ) ||
    evidence.reply !== evidence.turns.at(-1).reply ||
    (evidence.confirmedModel !== null && evidence.confirmedModel !== agent.model)
  ) {
    throw new Error('Recording inputs or conversation do not match');
  }
}

/** Bind each selection, attached result and omission to one of the exported recordings. */
export function checkBundle(data) {
  check(data);
  bundle.parse(data);
  const ids = new Map();
  const keys = new Set();
  const selected = new Map();
  const attempts = Map.groupBy(data.attempts, item => item.trialId);
  const knownAttempts = new Set();
  const counts = new Map();
  for (const item of data.attempts) {
    const next = (counts.get(item.key) ?? 0) + 1;
    if (knownAttempts.has(item.id) || item.attempt !== next) throw new Error('Invalid attempt history');
    counts.set(item.key, next);
    knownAttempts.add(item.id);
    if (!item.selected) continue;
    if (selected.has(item.key)) throw new Error('Ambiguous recording selection');
    selected.set(item.key, item);
  }
  const omissions = [];
  for (const record of data.recordings) {
    checkRecording(record, true);
    const { id, key, trialId, attempt } = record;
    if (ids.has(id) || keys.has(key)) throw new Error('Duplicate recording selection');
    ids.set(id, record);
    keys.add(key);
    const match = selected.get(key);
    if (
      !match ||
      match.id !== id ||
      match.attempt !== attempt ||
      match.trialId !== trialId ||
      match.status !== 'complete' ||
      !isDeepStrictEqual(match.usage, record.evidence.usage) ||
      !isDeepStrictEqual(match.metadata, record.evidence.metadata)
    ) {
      throw new Error('Bundle selection does not match recording');
    }
    for (const [tree, manifest] of [
      ['original', record.original],
      ['workspace', record.evidence.workspace]
    ]) {
      for (const { kind, path } of manifest.entries) {
        if (kind === 'file' && !Object.hasOwn(manifest.bodies, path))
          omissions.push({ recordingId: id, tree, path });
      }
    }
  }
  if (!isDeepStrictEqual(omissions, data.omissions))
    throw new Error('Missing or inconsistent bundle omissions');
  if (data.attempts.some(item => !keys.has(item.key) || selected.get(item.key)?.trialId !== item.trialId)) {
    throw new Error('Unknown bundle attempt');
  }

  const receipts = new Map();
  for (const entry of [...data.receipts, ...data.grades]) {
    check(entry);
    if (!ids.has(entry.recordingId)) throw new Error('Unknown recording for result');
    if (!entry.receipt) continue;
    const id = entry.recordingId + ':' + entry.receipt.key;
    if (receipts.has(id)) throw new Error('Ambiguous verifier receipt');
    receipts.set(id, entry.receipt);
  }

  return { recordings: ids, receipts, attempts };
}
