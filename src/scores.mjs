import { z } from 'zod';
import { changes, readText } from './snapshots.mjs';

const units = {
  toolCalls: 'calls',
  durationMs: 'ms',
  inputTokens: 'tokens',
  outputTokens: 'tokens',
  peakContextTokens: 'tokens',
  cost: 'unknown'
};

/** Isolate the public evidence for an attempt. A missing reading never implies zero. */
export function scoreContext(evidence = {}) {
  const {
    agent = {},
    recording = {},
    scenario = {},
    condition = 'present',
    verification = null,
    activation = 'unknown',
    workspace = null,
    original = null,
    activity = {},
    turns = [],
    calls = [],
    events = [],
    reply = turns.at(-1)?.reply ?? null,
    signal = new AbortController().signal
  } = evidence;

  const usage = {};
  for (const [key, unit] of Object.entries(units)) {
    usage[key] = { value: null, unit, source: null, ...evidence.usage?.[key] };
  }
  const context = structuredClone({
    scenario: { id: scenario.id ?? '', prompt: scenario.prompt ?? '' },
    condition,
    agent: {
      id: agent.id ?? '',
      harness: agent.harness ?? '',
      model: agent.model ?? '',
      confirmedModel: agent.confirmedModel ?? evidence.confirmedModel ?? null,
      settings: agent.settings ?? {}
    },
    recording: {
      id: recording.id ?? '',
      repeat: recording.repeat ?? 1,
      attempt: recording.attempt ?? 1,
      metadata: recording.metadata ?? evidence.metadata ?? {}
    },
    turns,
    calls,
    events,
    reply,
    activation,
    activity: {
      observations: activity.observations ?? [],
      coverage: activity.coverage ?? [],
      workspace: {
        observations: activity.workspace?.observations ?? [],
        coverage: activity.workspace?.coverage ?? []
      }
    },
    workspace,
    original,
    changes: evidence.changes === undefined ? changes(original, workspace) : evidence.changes,
    verification,
    usage
  });

  // Keep the live signal outside the serializable, read-only evidence.
  const pending = Object.values(context);
  while (pending.length) {
    const value = pending.pop();
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) pending.push(child);
    }
  }

  return Object.freeze({ ...context, signal });
}

const detail = {
  message: z.string().optional(),
  actual: z.json().optional(),
  expected: z.json().optional(),
  metadata: z.json().optional(),
  lines: z.array(z.int().positive()).optional()
};
const unverified = z.strictObject({ status: z.literal('unverified'), reason: z.string().regex(/\S/) });
const requirement = z.strictObject({ pass: z.boolean(), ...detail });
const measurement = z.strictObject({ value: z.number(), ...detail });

/** Await one resolved rule, retaining selected diagnostics while isolating grader errors. */
export async function grade({ id, label, policy, definition }, context) {
  const { file, min, max, reportOnly, unit } = policy;
  const result = { id, label, policy, ...(unit && { unit }) };
  const numeric = min !== undefined || max !== undefined || reportOnly;
  const cancelled = { ...result, status: 'cancelled', reason: 'Scoring cancelled' };
  let raw;
  if (context.signal.aborted) return cancelled;
  try {
    if (file !== undefined) {
      const text = await readText(context.workspace, file);
      if (context.signal.aborted) return cancelled;
      if (text.status !== 'ok') {
        if (text.status === 'unavailable' || reportOnly)
          return { ...result, status: 'unverified', reason: text.message };

        return { ...result, status: 'failed', message: text.message };
      }
      context = Object.freeze({ ...context, file: text.value });
    }
    raw = await definition(context);
  } catch (error) {
    if (context.signal.aborted) return cancelled;
    const message =
      error instanceof Error
        ? error.message
        : typeof error === 'string'
          ? error
          : 'Scorer threw a non-Error value';

    return { ...result, status: 'error', message };
  }
  if (context.signal.aborted) return cancelled;

  // A scorer may return invalid objects, including circular diagnostic data.
  try {
    if (raw?.status === 'unverified') return { ...result, ...unverified.parse(raw) };
    if (numeric) {
      const reading = measurement.parse(typeof raw === 'number' ? { value: raw } : raw);
      const failed = (min !== undefined && reading.value < min) || (max !== undefined && reading.value > max);

      return { ...result, ...reading, status: reportOnly ? 'reported' : failed ? 'failed' : 'passed' };
    }
    const { pass, ...diagnostics } = requirement.parse(typeof raw === 'boolean' ? { pass: raw } : raw);

    return { ...result, ...diagnostics, status: pass ? 'passed' : 'failed' };
  } catch (error) {
    const expected = numeric ? 'a finite measurement' : 'a boolean verdict';
    const detail = error instanceof z.ZodError ? z.prettifyError(error) : 'Diagnostics must be JSON values.';
    const message =
      !numeric && typeof raw === 'number'
        ? 'A measurement requires min, max or reportOnly.'
        : `Expected ${expected} or an unverified reason. ${detail}`;

    return { ...result, status: 'error', message: `Invalid scorer result. ${message}` };
  }
}
