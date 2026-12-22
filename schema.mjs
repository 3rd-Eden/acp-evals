import { isCustomRateCard } from 'agent-models/rates';
import { z } from 'zod';
import { resolve } from 'node:path';

export const pricesSchema = z.custom(isCustomRateCard, 'expected a custom model rate card');

const toolName = z.string().min(1).refine(name => name.trim() === name && !name.includes(','));
const toolList = z.array(toolName).refine(names => new Set(names).size === names.length);

const nonBlank = z.string().refine(value => value.trim().length > 0, 'expected a non-blank string');
const resultPath = nonBlank.transform(path => resolve(path));
export const safeSegment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const segment = z.string().regex(safeSegment, 'expected a safe directory name');
const safeId = segment.max(64, 'expected a safe directory name')
  .refine(id => !id.includes('__') && !id.includes('..'), 'expected a safe directory name');
const positiveCount = z.int().min(1).max(10_000);
export const mode = z.enum(['absent', 'present', 'explicit', 'discovery'], { error: 'unknown trial mode' });
export const countArgument = z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(positiveCount);

const harnessOptions = {
  harness: nonBlank,
  model: nonBlank,
  agentCommand: nonBlank.nullish(),
  acpx: nonBlank.nullish(),
  allowedTools: toolList.optional(),
  persistSession: z.boolean({ error: 'persistSession must be a boolean' }).optional(),
  persistCodexSession: z.boolean({ error: 'persistCodexSession must be a boolean' }).optional(),
};

const instructions = z.strictObject({
  source: nonBlank,
  destination: nonBlank,
  kind: z.enum(['agents-md', 'skill']).nullish(),
});
const turns = z.array(z.strictObject({ prompt: nonBlank })).min(2);
const oneInput = value => (value.prompt == null) !== (value.turns == null);
const inputError = 'Supply either prompt or at least two turns';

const fixtures = z.record(nonBlank, nonBlank);
const maxTimeout = 2 ** 31 - 1;

/** Direct trials allow fractional milliseconds and signals from another realm. */
export const trialSchema = z.object({
  ...harnessOptions,
  task: nonBlank,
  prompt: nonBlank.optional(), turns: turns.optional(),
  result: resultPath,
  mode,
  fixtures: fixtures.default({}),
  instructions: instructions.loose().nullish(),
  timeoutMs: z.number().positive().max(maxTimeout).optional(),
  signal: z.custom(signal => typeof signal === 'object' && signal !== null
    && 'aborted' in signal && typeof signal.aborted === 'boolean'
    && 'addEventListener' in signal && typeof signal.addEventListener === 'function'
    && 'removeEventListener' in signal && typeof signal.removeEventListener === 'function',
    'signal must be an AbortSignal').optional(),
  recordingContext: z.unknown().optional(),
  evidenceRoot: z.string().optional(),
}).refine(oneInput, inputError).refine(value => value.mode === 'absent' || value.instructions, 'missing instructions');

// A saved suite can predate today's limits on new case IDs and repeat counts.
const savedId = segment.refine(id => !id.includes('__'));
export const savedSuiteSchema = z.object({
  schema_version: z.literal(1), result_root: z.literal('.'), run_id: segment, cells: z.array(z.unknown()).min(1),
});
export const savedCellSchema = z.object({
  case_id: savedId, configuration_id: savedId, harness: z.string(), model: z.string(),
  mode, repeat: z.int().positive(), selected: z.boolean(), attempts: z.array(z.unknown()).min(1),
  base_prompt: z.string(), prompt: z.string(), turns: turns.optional(),
}).refine(cell => !cell.turns || cell.turns[0].prompt === cell.base_prompt).refine(cell => cell.mode === 'explicit'
  ? cell.prompt.startsWith('Use the skill at ') && cell.prompt.endsWith(` ${cell.base_prompt}`)
  : cell.prompt === cell.base_prompt);
export const savedAttemptSchema = z.object({
  status: z.enum(['planned', 'running', 'interrupted', 'completed', 'failed', 'cancelled']),
  recording_id: z.string().nullish(),
}).refine(attempt => attempt.status !== 'completed' || attempt.recording_id != null);

const assertion = z.object({
  id: z.string(), name: z.string(), grader_revision: z.string(),
  outcome: z.enum(['passed', 'failed', 'setup']), passed: z.boolean(), diagnostic: z.string().nullable(),
}).refine(a => a.id === a.name && a.passed === (a.outcome === 'passed') && a.passed === (a.diagnostic === null));

export const gradeSchema = z.object({
  schema_version: z.literal(1), grader_revision: z.string(), passed: z.boolean(),
  assertions: z.array(assertion).min(1),
}).refine(grade => grade.assertions.every(a => a.grader_revision === grade.grader_revision)
  && new Set(grade.assertions.map(a => a.id)).size === grade.assertions.length
  && grade.passed === grade.assertions.every(a => a.passed));

/**
 * @typedef {object} CheckContext
 * @property {string} workspace Disposable copy of the saved workspace.
 * @property {Array<{prompt:string, reply:string, updates:object[], calls:object[], stopReason:string}>} turns Ordered ACP responses.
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
  prompt: nonBlank.optional(), turns: turns.optional(),
  fixtures: fixtures.nullish(),
  instructions: instructions.nullish(),
  checks: checksSchema,
  modes: z.array(mode).min(1)
    .refine(modes => new Set(modes).size === modes.length, 'duplicate mode').nullish(),
  repeats: positiveCount.nullish(),
}).refine(oneInput, inputError);

const configurationSchema = z.strictObject({
  ...harnessOptions,
  id: safeId,
  concurrency: positiveCount.nullish(),
  timeoutMs: z.int().min(1).max(maxTimeout).nullish().transform(value => value ?? null),
});

export const gatesSchema = z.strictObject({
  quality: z.strictObject({
    pass: z.array(mode).min(1, 'quality.pass must list at least one mode').nullish(),
    allowFailure: z.array(mode).nullish(),
    requireAllModes: z.boolean().optional(),
  }).refine(quality => !quality.requireAllModes || quality.pass != null, 'requireAllModes requires quality.pass').nullish(),
  efficiency: z.strictObject({
    metric: z.enum(['tool_calls', 'cost', 'duration', 'model_calls', 'peak_context_used']),
    maxDelta: z.number(),
  }).nullish(),
});

/** Check required modes against the complete trial matrix before applying any selection. */
export function validateQualityModes(quality, rows) {
  if (!quality?.pass) return;
  const available = new Set(rows.map(row => row.mode));
  for (const required of quality.pass) {
    if (!available.has(required)) throw new Error(`gates.quality.pass requires mode ${required}, which the suite does not produce`);
  }
}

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
  resultRoot: resultPath,
  concurrency: positiveCount.nullish().transform(value => value ?? 1),
  signal: z.instanceof(AbortSignal).nullish().transform(value => value ?? undefined),
  harnessConcurrency: z.record(nonBlank, positiveCount).nullish(),
  dryRun: z.boolean().optional(),
  filter: filterSchema.nullish(),
  observer: observer.nullish(),
});
