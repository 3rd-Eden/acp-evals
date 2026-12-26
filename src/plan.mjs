import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { discover, sourcePath } from './discover.mjs';
import { resolveRules } from './definitions.mjs';
import { assemble, checkInput, install, stage } from './stage.mjs';
import { affected } from './changed.mjs';

const fingerprint = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');

/**
 * Expand a trusted project to deterministic offline trials. repeat selects a one-based sample.
 * @param {{cwd?:string, root?:string, filter?:string, agent?:string, condition?:string, repeat?:number,
 * changed?:boolean, since?:string, filesFrom?:string, ci?:boolean}} [options] Project selection and focus checks.
 */
export async function plan({
  cwd = process.cwd(),
  root,
  filter,
  agent,
  condition,
  repeat,
  changed = false,
  since,
  filesFrom,
  ci = false
} = {}) {
  if (repeat !== undefined && (!Number.isSafeInteger(repeat) || repeat < 1)) {
    throw new Error('Select a positive repeat number starting at 1');
  }
  if ((since !== undefined || filesFrom !== undefined) && !changed)
    throw new Error('--since and --files-from require --changed');
  if (since !== undefined && filesFrom !== undefined)
    throw new Error('Choose either --since or --files-from');
  if (since !== undefined && !since.trim()) throw new Error('Empty --since revision');
  const project = await discover(cwd, { root });
  const { config, configPath, suites, inState } = project;
  const local = path => relative(project.cwd, path).split(sep).join('/');
  const diagnostics = new Set();
  const inputs = new Map();
  const all = [];
  const hidden = new Set();
  const privateInputs = new Set();
  const policy = { hidden, privateInputs, inState, cwd: project.cwd };
  for (const verifier of config.verifiers) {
    if ('request' in verifier && verifier.request.hidden) {
      const file = verifier.request.hidden;
      if (inState(file)) throw new Error('Hidden verifier input cannot use private state');
      hidden.add(file);
      let canonical;
      try {
        canonical = await realpath(file);
      } catch (error) {
        // A deleted hidden test invalidates verification only. Its consumers remain discoverable.
        if (error.code !== 'ENOENT') throw error;
        continue;
      }
      if (inState(canonical)) throw new Error('Hidden verifier input cannot use private state');
      hidden.add(canonical);
    }
  }
  for (const { path, suite, fixtures: inputsByScenario, fixtureInputs } of suites) {
    const dir = dirname(join(project.cwd, path));
    for (const { options, prompt } of suite.scenarios) {
      const { fixtures } = options;
      const mapped = typeof fixtures === 'string' || fixtures instanceof URL ? { '': fixtures } : fixtures;
      const sources = [];
      for (const [target, value] of Object.entries(mapped ?? {})) {
        if (typeof value === 'string' || value instanceof URL) {
          const source = sourcePath(dir, value);
          // A reference used as a fixture in an unrelated suite is still public here.
          if (suite.kind === 'skill') fixtureInputs.add(source);
          sources.push({ target, source });
        } else sources.push({ target, literal: value });
      }
      inputsByScenario.set(options, sources);
      for (const turn of [prompt].flat()) {
        if (turn.kind === 'promptFile') privateInputs.add(sourcePath(dir, turn.path));
      }
    }
  }

  let focus = 0;
  const staged = new Map();
  for (const { path, suite, ids, fixtures, fixtureInputs } of suites) {
    const dir = dirname(join(project.cwd, path));
    const source = sourcePath(dir, suite.path);
    const skill = suite.kind === 'skill';
    const target = skill ? `.agents/skills/${basename(dirname(source))}` : undefined;
    const resources = skill ? suite.resources : undefined;
    const candidateKey = JSON.stringify([suite.kind, source, resources, ...fixtureInputs]);
    if (!staged.has(candidateKey)) {
      staged.set(candidateKey, await stage(source, suite.kind, { ...policy, resources, fixtureInputs }));
    }
    const generatedResources = new Set();
    const resourcePaths = resources?.map(function resourcePath(item) {
      if (typeof item === 'string') return item;
      generatedResources.add(local(join(dirname(source), item.path)));

      return item.path;
    });
    const excludedResources = [...fixtureInputs].map(local);
    const { tree: candidate } = staged.get(candidateKey);
    const instructionRevision = fingerprint(candidate.entries);

    for (const item of suite.scenarios) {
      const { options, prompt } = item;
      const promptFiles = [];
      const texts = await Promise.all(
        [prompt].flat().map(async function readTurn(turn) {
          if (typeof turn === 'string') return turn;
          const file = sourcePath(dir, turn.path);
          promptFiles.push(local(file));
          const stat = await checkInput(file, policy);
          if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Expected a regular prompt file: ${file}`);
          const text = await readFile(file, 'utf8');
          if (!text.trim()) throw new Error(`Empty prompt file: ${file}`);

          return text;
        })
      );
      const id = options.id ?? fingerprint(texts).slice(0, 16);
      if (ids.has(id)) throw new Error(`Duplicate scenario "${id}" in ${path}. Supply distinct IDs.`);
      ids.add(id);
      const scenario = { id, prompt: texts[0] };
      const sources = fixtures.get(options);
      for (const input of sources) {
        if (!input.source) continue;
        const kind = input.target ? 'mapped' : 'directory';
        const key = kind + ':' + input.source;
        if (!staged.has(key)) staged.set(key, await stage(input.source, kind, policy));
        Object.assign(input, staged.get(key), { path: local(input.source) });
      }
      const fixture = assemble(sources);
      const conditions = options.conditions ?? [skill ? 'discovery' : 'present'];
      const agents = new Map();
      for (const selection of item.agents) {
        const name = selection.id;
        const configured = Object.hasOwn(config.agents, name) ? config.agents[name] : undefined;
        if (!configured && configPath) throw new ReferenceError(`Unknown agent "${name}" in ${path}`);
        const { reasoning, command, isolated, multiAgent, ...fields } = {
          ...configured,
          ...selection.options
        };
        const key = JSON.stringify([name, reasoning]);
        if (!agents.has(key)) {
          const resolved = {
            id: name,
            command,
            harness: name,
            optional: false,
            budget: config.budget,
            ...fields,
            ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
            settings: {
              ...(reasoning && { reasoning }),
              ...(isolated !== undefined && { isolated }),
              ...(multiAgent !== undefined && { multiAgent })
            }
          };
          agents.set(key, { resolved, rules: [], only: false });
        }
        const group = agents.get(key);
        group.rules.push(...selection.rules);
        group.only ||= selection.only;
        if (configPath && selection.rules.some(rule => rule.only)) focus = 3;
      }

      let installed;
      for (const mode of conditions) {
        const skillRoot = mode === 'absent' ? undefined : target;
        if (mode !== 'absent') installed ??= install(fixture, candidate, target);
        const original = mode === 'absent' ? fixture : installed;
        const prompts = [...texts];
        if (mode === 'explicit') prompts[0] = `Use the skill at ${skillRoot}/SKILL.md. ${prompts[0]}`;
        for (const { resolved, rules: declared, only } of agents.values()) {
          const {
            id: name,
            harness,
            command,
            model,
            settings,
            allowedTools,
            completeReadCoverage,
            timeoutMs
          } = resolved;
          let blocked;
          let rules = [];
          const registrations = changed ? new Set() : undefined;
          if (!configPath) blocked = `Configure agent "${name}" in acp-evals.config.mjs`;
          try {
            rules = resolveRules(declared, config, mode, registrations);
          } catch (error) {
            if (configPath || !(error instanceof ReferenceError)) throw error;
            blocked += `. ${error.message}`;
          }
          if (blocked) diagnostics.add(blocked);
          let priority = item.only ? 1 : 0;
          if (only) priority = 2;
          if ((blocked ? declared : rules).some(rule => rule.only)) priority = 3;
          focus = Math.max(focus, priority);
          const variant = settings.reasoning && settings.reasoning !== config.agents[name]?.reasoning;
          const suffix = variant ? `@${encodeURIComponent(settings.reasoning ?? '')}` : '';
          for (let sample = 1; sample <= (options.repeats ?? 1); sample++) {
            const trial = {
              id: `${path}#${encodeURIComponent(id)}:${encodeURIComponent(name)}${suffix}:${mode}:${sample}`,
              key: fingerprint([
                path,
                id,
                name,
                prompts,
                original.entries,
                harness,
                command,
                model,
                settings,
                allowedTools,
                completeReadCoverage ?? false,
                timeoutMs,
                mode,
                sample
              ]),
              suite: path,
              scenario,
              prompts,
              agent: resolved,
              condition: mode,
              repeat: sample,
              original,
              skillRoot,
              instructionRevision,
              rules,
              ungraded: !rules.length,
              reasons: [],
              ...(blocked && { blocked })
            };
            inputs.set(trial, {
              registrations,
              priority,
              source: local(source),
              resources: resourcePaths,
              generatedResources: skillRoot ? generatedResources : new Set(),
              excludedResources,
              fixtures: sources,
              promptFiles
            });
            all.push(trial);
          }
        }
      }
    }
  }

  const restricted = Boolean(filter || agent || condition || repeat);
  const partial = Boolean(focus || changed || restricted);
  if (focus) diagnostics.add(ci ? 'CI blocks committed .only focus' : 'Focused selection from .only');
  if (restricted) diagnostics.add(`Explicit filters ${JSON.stringify({ filter, agent, condition, repeat })}`);
  const graph = { ...project, privateInputs: new Set([...privateInputs, ...hidden].map(local)) };
  const changes = await affected(graph, inputs, diagnostics, changed ? { since, filesFrom } : undefined);
  const trials = [];
  const excluded = [];
  for (const trial of all) {
    const { id, suite, scenario } = trial;
    let reason;
    if (filter && ![suite, id, scenario.id, ...trial.prompts].some(value => value.includes(filter)))
      reason = 'filter';
    else if (agent && agent !== trial.agent.id) reason = 'agent';
    else if (condition && condition !== trial.condition) reason = 'condition';
    else if (repeat && repeat !== trial.repeat) reason = 'repeat';
    else if (inputs.get(trial).priority < focus) reason = '.only focus';
    else if (changed && !trial.reasons.length) reason = 'No changed dependencies';
    if (reason) excluded.push({ id, reason });
    else {
      if (focus === 3) trial.rules = trial.rules.filter(rule => rule.only);
      trials.push(trial);
    }
  }
  if (!all.length) throw new Error('No *.acp-evals.mjs, .js or .ts suites discovered');
  if (!trials.length && !excluded.some(item => item.reason === 'No changed dependencies')) {
    throw new Error('No trials match the selected filters and focus');
  }
  if (changed)
    diagnostics.add(`${trials.length} affected trials selected. Omit --changed for the full selection.`);

  return {
    trials,
    config,
    focused: Boolean(focus),
    partial,
    diagnostics: [...diagnostics],
    excluded,
    ...(changed && { changes })
  };
}
