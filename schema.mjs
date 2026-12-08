import { isCustomRateCard } from 'agent-models/rates';
import { z } from 'zod';

export const pricesSchema = z.custom(isCustomRateCard, 'expected a custom model rate card');

const toolName = z.string().min(1).refine(name => name.trim() === name && !name.includes(','));
const toolList = z.array(toolName).refine(names => new Set(names).size === names.length);

export function validateAllowedTools(tools, label = 'allowedTools') {
  if (tools !== undefined && !toolList.safeParse(tools).success) {
    throw new Error(`${label} must be a list of unique non-empty tool names without commas`);
  }
}

const nonBlank = z.string().refine(value => value.trim().length > 0, 'expected a non-blank string');
const safeId = z.string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'expected a safe directory name')
  .refine(id => !id.includes('__') && !id.includes('..'), 'expected a safe directory name');
const positiveCount = z.int().min(1).max(10_000);
const mode = z.enum(['absent', 'present', 'explicit', 'discovery']);

/**
 * @typedef {object} CheckContext
 * @property {string} workspace Disposable copy of the saved workspace.
 * @property {string} saved Path of the original recorded workspace.
 * @property {string} result Path of the recorded trial.
 * @property {Record<string, unknown>} run Recorded trial metadata.
 */

/** @typedef {(context: CheckContext) => unknown} SuiteCheck */

/** @type {import('zod').ZodType<SuiteCheck>} */
const check = z.custom(value => typeof value === 'function', 'expected a check function');

export const checksSchema = z.record(nonBlank, check)
  .refine(checks => Object.keys(checks).length > 0, 'expected at least one named check');

const caseSchema = z.strictObject({
  id: safeId,
  prompt: nonBlank,
  fixtures: z.record(nonBlank, nonBlank).nullish(),
  instructions: z.strictObject({
    source: nonBlank,
    destination: nonBlank,
    kind: z.enum(['agents-md', 'skill']).nullish(),
  }).nullish(),
  checks: checksSchema,
  modes: z.array(mode).min(1)
    .refine(modes => new Set(modes).size === modes.length, 'duplicate mode').nullish(),
  repeats: positiveCount.nullish(),
});

const configurationSchema = z.strictObject({
  id: safeId,
  harness: nonBlank,
  model: nonBlank,
  agentCommand: nonBlank.nullish(),
  persistSession: z.boolean().optional(),
  persistCodexSession: z.boolean().optional(),
  acpx: nonBlank.nullish(),
  allowedTools: toolList.optional(),
  concurrency: positiveCount.nullish(),
  timeoutMs: z.int().min(1).max(2 ** 31 - 1).nullish().transform(value => value ?? null),
});

export const gatesSchema = z.strictObject({
  quality: z.strictObject({
    pass: z.array(mode).nullish(),
    allowFailure: z.array(mode).nullish(),
  }).nullish(),
  efficiency: z.strictObject({
    metric: z.enum(['tool_calls', 'cost', 'duration', 'model_calls', 'peak_context_used']),
    maxDelta: z.number(),
  }).nullish(),
});

/**
 * @template {import('zod').ZodType<{ id: string }>} Schema
 * @param {Schema} schema
 * @param {string} label
 */
function uniqueIds(schema, label) {
  return z.array(schema).min(1).superRefine((items, ctx) => {
    const seen = new Set();
    for (const [index, item] of items.entries()) {
      if (seen.has(item.id)) ctx.addIssue({
        code: 'custom', path: [index, 'id'], message: `duplicate ${label} id ${item.id}`,
      });
      seen.add(item.id);
    }
  });
}

export const suiteSchema = z.strictObject({
  id: safeId,
  cases: uniqueIds(caseSchema, 'case'),
  configurations: uniqueIds(configurationSchema, 'configuration'),
  repeats: positiveCount.nullish().transform(value => value ?? 1),
  graderRevision: z.string().nullish().transform(value => value ?? null),
  gates: gatesSchema.nullish().transform(value => value ?? {}),
});

const filterStrings = z.array(nonBlank).min(1).optional();
export const filterSchema = z.strictObject({
  cases: filterStrings,
  configurations: filterStrings,
  harnesses: filterStrings,
  models: filterStrings,
  modes: z.array(mode).min(1).optional(),
  repeats: z.array(positiveCount).min(1).optional(),
});

/**
 * @typedef {Readonly<
 *   ({ type: 'suite', phase: 'planned' | 'finished' }
 *   | { type: 'trial', phase: 'started' | 'finished' | 'reused' | 'skipped', id: string })
 *   & Record<string, unknown>
 * >} SuiteEvent
 */

/** @type {import('zod').ZodType<(event: SuiteEvent) => void>} */
const observer = z.custom(value => typeof value === 'function', 'expected an observer function');

export const suiteOptionsSchema = z.strictObject({
  resultRoot: nonBlank,
  concurrency: positiveCount.nullish().transform(value => value ?? 1),
  signal: z.instanceof(AbortSignal).nullish().transform(value => value ?? undefined),
  harnessConcurrency: z.record(nonBlank, positiveCount).nullish(),
  dryRun: z.boolean().optional(),
  filter: filterSchema.nullish(),
  observer: observer.nullish(),
});
