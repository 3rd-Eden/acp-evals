import { win32, posix } from 'node:path';
import { createAgentRegistry } from 'acpx/agent-registry';
import { z } from 'zod';
import { skillResource } from './input-paths.mjs';
import { assertPath } from './snapshots.mjs';

const text = z.string().regex(/\S/, 'Expected non-blank text');
const id = text.refine(value => value === value.trim(), 'Remove surrounding whitespace from ID');
const source = z.union([
  text,
  z.instanceof(URL).refine(url => url.protocol === 'file:', 'Expected file URL')
]);
const path = z.string().transform(assertPath);
const conditions = z
  .array(z.enum(['present', 'absent', 'discovery', 'explicit']))
  .nonempty()
  .refine(items => new Set(items).size === items.length, 'Duplicate condition');
const timeout = z
  .int()
  .positive()
  .max(2 ** 31 - 1);
const capacity = {
  sessions: z.int().nonnegative().optional(),
  concurrency: z.int().positive().optional()
};
const limits = z.strictObject({ ...capacity, retries: z.int().nonnegative().optional() });
const overrides = { reasoning: text.optional() };
const target = z.strictObject({
  command: text,
  model: text,
  harness: text.optional(),
  isolated: z.boolean().optional(),
  multiAgent: z.boolean().optional(),
  optional: z.boolean().optional(),
  budget: limits.optional(),
  timeoutMs: timeout.optional(),
  allowedTools: z.array(text).optional(),
  completeReadCoverage: z.boolean().optional(),
  ...overrides
});

const policySchema = z.strictObject({
  id: id.optional(),
  file: path.optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  reportOnly: z.literal(true).optional(),
  unit: text.optional(),
  when: conditions.optional()
});

/**
 * Name a requirement or measurement without executing it. Bounds are inclusive.
 * Set file to a workspace-relative path to receive its final UTF-8 text in context.file.
 */
export function defineScore(name, scorer, options = {}) {
  const label = id.parse(name);
  if (typeof scorer !== 'function') throw new TypeError(`${label} needs a scorer function`);

  const policy = { ...scorer.policy, ...policySchema.parse(options) };
  const { min, max, reportOnly, unit } = policy;
  const bounded = min !== undefined || max !== undefined;
  if (min !== undefined && max !== undefined && min > max)
    throw new RangeError(`${label} has min greater than max`);
  if (bounded && reportOnly) throw new TypeError(`${label} cannot combine bounds with reportOnly`);
  if (!bounded && !reportOnly && (unit || scorer.measurement)) {
    throw new TypeError(`${label} needs min, max or reportOnly for a measurement`);
  }
  if (
    scorer.policy &&
    !scorer.policy.reportOnly &&
    scorer.policy.min === undefined &&
    scorer.policy.max === undefined &&
    (bounded || reportOnly)
  ) {
    throw new TypeError(`${label} cannot apply numeric policy to a requirement`);
  }

  if (policy.when) Object.freeze(policy.when);

  return Object.freeze(
    Object.assign(scorer.bind(undefined), {
      id: policy.id ?? scorer.id ?? label,
      label,
      policy: Object.freeze(policy)
    })
  );
}

/** Select a named project score from the active config. */
export function score(name) {
  return { kind: 'score', id: id.parse(name) };
}

/** Focus every trial selecting this shared reference. */
score.only = name => ({ ...score(name), only: true });

/** Refer to a configured verification command or group without running it. */
export function verify(name) {
  return { kind: 'verifier', id: id.parse(name) };
}

const definition = z.custom(
  value => typeof value === 'function' && 'id' in value && 'label' in value && 'policy' in value,
  'Expected a named score. Use defineScore(name, scorer, options) for a metric.'
);
const scoreRef = z.strictObject({ kind: z.literal('score'), id, only: z.boolean().optional() });
const verifierRef = z.strictObject({ kind: z.literal('verifier'), id });
const rule = z.union([definition, scoreRef, verifierRef]);
const request = z.strictObject({
  base: z.enum(['original', 'final']),
  command: z.tuple([text], z.string()),
  hidden: source.optional(),
  cwd: z.union([z.literal('.'), path]).optional(),
  overlay: z.array(z.strictObject({ fromFinal: path, to: path })).optional(),
  stdin: z.string().optional(),
  timeoutMs: timeout
});
export { request as verifierRequest };
const leaf = z.strictObject({ id, request, rules: z.array(z.union([definition, scoreRef])).nonempty() });
const group = z.strictObject({ id, members: z.array(verifierRef).nonempty() });

/** Declare a verification command and its rules, or group other verifier references. */
export function defineVerifier(name, requestOrMembers, rules) {
  if (Array.isArray(requestOrMembers) && rules === undefined) {
    return group.parse({ id: name, members: requestOrMembers.flat(Infinity) });
  }

  return leaf.parse({ id: name, request: requestOrMembers, rules: rules?.flat(Infinity) });
}

// Discovery validates the export again in a separate tsx namespace. Keep the original
// array positions across both passes without adding fields to the public config.
export const registrationGroups = Symbol.for('acp-evals.registrationGroups');
const registrations = z.array(z.unknown()).transform(items => items.flat(Infinity));

const configSchema = z.strictObject({
  agents: z
    .record(
      id.refine(key => key !== '__proto__'),
      target
    )
    .default({}),
  budget: limits.default({}),
  taskBudget: z.strictObject(capacity).default({}),
  scores: registrations.pipe(z.array(definition)).default([]),
  verifiers: registrations.pipe(z.array(z.union([leaf, group]))).default([])
});

/** Validate all registrations, including unused groups, and apply per-field budget defaults. */
export function defineConfig(raw = {}) {
  const config = configSchema.parse(raw);
  const { sessions = 10, concurrency = 2, retries = 0 } = config.budget;
  config.budget = { sessions, concurrency, retries };
  config.taskBudget.sessions ??= sessions;
  config.taskBudget.concurrency ??= concurrency;
  for (const [name, agent] of Object.entries(config.agents)) {
    if (!agent.harness) {
      // Infer from the declared executable even when no adapter is installed on the replay host.
      const { command } = agent;
      const registry = createAgentRegistry({
        overrides: { trial: command },
        resolveExecutable: file => file
      });
      const launch = registry.inspect('trial')?.launch;
      // acpx leaves package launchers (npx, uvx, etc.) uninspected.
      const executable = launch?.kind === 'installed' ? launch.argv[0] : command.trim().split(/\s+/, 1)[0];
      agent.harness = win32
        .basename(executable)
        .toLowerCase()
        .replace(/(?:-code)?-acp$/, '');
    }
    if ((agent.isolated || agent.multiAgent) && agent.harness !== 'codex')
      throw new Error(`Agent "${name}" needs harness "codex" for isolated or multiAgent`);
    if (agent.multiAgent && !agent.isolated)
      throw new Error(`Agent "${name}" needs isolated: true for multiAgent`);
    agent.budget ??= {};
    agent.budget.sessions ??= sessions;
    agent.budget.concurrency ??= concurrency;
    agent.budget.retries ??= retries;
  }
  for (const key of ['scores', 'verifiers']) {
    const groups =
      raw[key]?.[registrationGroups] ??
      raw[key]?.map(entry => [entry].flat(Infinity).map(item => key + ':' + item.id)) ??
      [];
    Object.defineProperty(config[key], registrationGroups, { value: groups });
    const ids = new Set();
    for (const item of config[key]) {
      if (ids.has(item.id)) throw new Error(`Duplicate ID in ${key}: ${item.id}`);
      ids.add(item.id);
    }
  }
  resolveRules(
    config.verifiers.map(item => verify(item.id)),
    config
  );

  return config;
}

/** Expand a trial's rules in declaration order. Shared verifier leaves contribute once. */
export function resolveRules(rules, config, condition, registrations = undefined) {
  const scores = new Map(config.scores.map(item => [item.id, item]));
  const verifiers = new Map(config.verifiers.map(item => [item.id, item]));
  const expanded = new Set();
  const active = new Set();
  const ids = new Set();
  const resolved = [];

  function expand(items, verifier) {
    for (const item of items) {
      if (item.kind === 'verifier') {
        registrations?.add('verifiers:' + item.id);
        if (active.has(item.id)) throw new Error(`Verifier cycle through ${item.id}`);
        if (expanded.has(item.id)) continue;
        const named = verifiers.get(item.id);
        if (!named) throw new ReferenceError(`Unknown verifier "${item.id}" in project config`);
        active.add(item.id);
        if (named.members) expand(named.members);
        else expand(named.rules, { id: named.id, request: named.request });
        active.delete(item.id);
        expanded.add(item.id);
        continue;
      }

      if (item.kind === 'score') registrations?.add('scores:' + item.id);
      const definition = item.kind === 'score' ? scores.get(item.id) : item;
      if (!definition) throw new ReferenceError(`Unknown score "${item.id}" in project config`);
      const { label, policy } = definition;
      const id = verifier ? `${verifier.id}.${definition.id}` : definition.id;
      if (ids.has(id)) throw new Error(`Duplicate score ID "${id}"`);
      ids.add(id);
      if (condition && policy.when && !policy.when.includes(condition)) continue;
      resolved.push({
        id,
        label,
        policy,
        only: item.only === true,
        definition,
        ...(verifier && { verifier })
      });
    }
  }

  expand(z.array(rule).parse(rules.flat(Infinity)));

  return resolved;
}

/** Read this prompt relative to its suite at discovery. Bare strings are always text. */
export function promptFile(file) {
  return { kind: 'promptFile', path: source.parse(file) };
}

const prompt = z.union([text, z.strictObject({ kind: z.literal('promptFile'), path: source })]);
const literal = z.strictObject({ text: z.string(), executable: z.boolean().optional() });
const fixtureMap = z
  .custom(
    value =>
      value &&
      typeof value === 'object' &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
      !Object.hasOwn(value, '__proto__')
  )
  .pipe(z.record(path, z.union([source, literal])))
  .refine(function disjointTargets(files) {
    for (const target of Object.keys(files)) {
      for (let dir = posix.dirname(target); dir !== '.'; dir = posix.dirname(dir)) {
        if (Object.hasOwn(files, dir)) return false;
      }
    }

    return true;
  }, 'Overlapping fixture destinations');
export const scenarioOptions = z.strictObject({
  id: id.optional(),
  conditions: conditions.optional(),
  fixtures: z.union([source, fixtureMap]).optional(),
  timeoutMs: timeout.optional(),
  repeats: z.int().positive().optional()
});

/** Select one configured target, with an optional reasoning override. Empty lists are ungraded. */
export function agent(name, options, rules) {
  if (rules === undefined) {
    rules = options;
    options = {};
  }

  return {
    kind: 'agent',
    id: id.parse(name),
    options: z.strictObject(overrides).parse(options),
    rules: z.array(rule).parse(rules.flat(Infinity)),
    only: false
  };
}

/** Assign shared rules to each alias. */
agent.each = (names, rules) =>
  z
    .array(id)
    .nonempty()
    .parse(names)
    .map(name => agent(name, rules));

/** Mark a target for focused execution. */
agent.only = (...args) => ({ ...agent(...args), only: true });

/** Declare one request or a list of turns in the same session, optionally with fixtures, repeats and a session timeout in milliseconds. */
export function scenario(input, options, agents) {
  if (agents === undefined) {
    agents = options;
    options = {};
  }

  return {
    kind: 'scenario',
    prompt: z.union([prompt, z.array(prompt).nonempty()]).parse(input),
    options: scenarioOptions.parse(options),
    agents: z
      .array(
        z.custom(
          value => value && typeof value === 'object' && 'kind' in value && value.kind === 'agent',
          'Expected agent()'
        )
      )
      .nonempty()
      .parse(agents.flat(Infinity)),
    only: false
  };
}

/** Mark the whole scenario for focused execution. */
scenario.only = (...args) => ({ ...scenario(...args), only: true });

function suite(kind, file, scenarios) {
  const items = z
    .array(
      z.custom(
        value => value && typeof value === 'object' && 'kind' in value && value.kind === 'scenario',
        'Expected scenario()'
      )
    )
    .nonempty()
    .parse(scenarios.flat(Infinity));
  const allowed = kind === 'skill' ? ['absent', 'discovery', 'explicit'] : ['absent', 'present'];
  const ids = new Set();
  for (const { options } of items) {
    if (ids.has(options.id)) throw new Error(`Duplicate scenario ID "${options.id}"`);
    if (options.id) ids.add(options.id);
    for (const condition of options.conditions ?? []) {
      if (!allowed.includes(condition)) throw new Error(`Invalid ${kind} condition "${condition}"`);
    }
  }

  return { kind, path: source.parse(file), scenarios: items };
}

const resource = path.refine(
  value =>
    !/[*?[\]{}]/.test(value) &&
    value
      .split('/')
      .every(name => !name.startsWith('.') && name.toLowerCase() !== 'skill.md' && skillResource(name)),
  'Expected a public skill-relative resource path without wildcards'
);
const resources = z
  .array(z.union([resource, literal.extend({ path: resource })]))
  .refine(function disjointResources(items) {
    const paths = new Map();
    for (const item of items) {
      const generated = typeof item !== 'string';
      const path = (generated ? item.path : item).normalize().toLowerCase();
      if (paths.has(path)) return false;
      paths.set(path, generated);
    }
    for (const [path, generated] of paths) {
      for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) {
        if (paths.has(dir) && (generated || paths.get(dir))) return false;
      }
    }

    return true;
  }, 'Duplicate skill resource or overlapping generated file');
export const skillOptions = z.strictObject({ resources: resources.optional() });

/**
 * Collect a skill suite. Select public paths or supply generated files as { path, text, executable? }.
 * Use [] for SKILL.md alone.
 */
export function skill(file, options, scenarios) {
  if (scenarios === undefined) return suite('skill', file, options);

  return { ...suite('skill', file, scenarios), ...skillOptions.parse(options) };
}

/** Collect an instruction suite supporting present and absent conditions. */
export function instructions(file, scenarios) {
  return suite('instructions', file, scenarios);
}
