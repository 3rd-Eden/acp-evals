import assert from 'node:assert/strict';
import test from 'node:test';
import {
  agent,
  defineConfig,
  defineScore,
  defineVerifier,
  instructions,
  promptFile,
  scenario,
  score,
  skill,
  verify
} from 'acp-evals';
import { exits, exists, skillUsed, toolCalls } from 'acp-evals/scorers';

test('collects shared nested lists and turns without evaluating any score', async function collect() {
  const shared = defineScore('never invoked at collection', () => assert.fail());
  const file = new URL('./cleanup.md', import.meta.url);
  const target = agent.only('astra', { reasoning: 'high' }, [[score.only('accuracy')], verify('parser')]);
  const cleanup = scenario.only(
    [promptFile(file), 'Finish the edits'],
    {
      id: 'cleanup',
      fixtures: './parser',
      repeats: 2,
      conditions: ['absent', 'discovery', 'explicit']
    },
    [[agent.each(['luna', 'haiku'], [[shared]])], target]
  );
  const suite = skill('../SKILL.md', [[cleanup]]);
  assert.equal(suite.scenarios[0].only, true);
  assert.deepEqual(cleanup.prompt, [{ kind: 'promptFile', path: file }, 'Finish the edits']);
  assert.deepEqual(
    cleanup.agents.map(item => item.id),
    ['luna', 'haiku', 'astra']
  );
  assert.equal(cleanup.agents[1].rules[0], shared);
  assert.deepEqual(target.options, { reasoning: 'high' });
  assert.equal(target.only, true);
  assert.deepEqual(target.rules, [{ kind: 'score', id: 'accuracy', only: true }, verify('parser')]);

  const plain = instructions('AGENTS.md', [scenario('prompt.md', [agent('luna', [])])]);
  assert.equal(plain.scenarios[0].prompt, 'prompt.md');
  assert.deepEqual(plain.scenarios[0].agents[0].rules, []);
});

test('rejects invalid scenario declarations before execution', async function rejectDeclarations() {
  const targets = [agent('luna', [])];
  const duplicate = scenario('request', { id: 'shared' }, targets);
  assert.throws(() => instructions('AGENTS.md', [duplicate, duplicate]), /Duplicate scenario/);
  assert.throws(
    () => instructions('AGENTS.md', [scenario('request', { conditions: ['explicit'] }, targets)]),
    /explicit/
  );
  assert.throws(
    () => skill('SKILL.md', [scenario('request', { conditions: ['present'] }, targets)]),
    /present/
  );
  assert.throws(
    () => scenario('request', { conditions: ['absent', 'absent'] }, targets),
    /Duplicate condition/
  );
  assert.throws(() => scenario([], targets));
  assert.throws(() => scenario('request', { repeats: 0 }, targets), /repeats/);
  for (const timeoutMs of [0, -1, 0.1, 2 ** 31, '1000', null])
    assert.throws(() => scenario('request', { timeoutMs }, targets), /timeoutMs/);
  assert.equal(scenario('request', { timeoutMs: 2 ** 31 - 1 }, targets).options.timeoutMs, 2 ** 31 - 1);
  assert.throws(() => agent('luna', [toolCalls()]), /defineScore/);
  assert.throws(() => agent('luna', [Promise.resolve(exists('file'))]), /defineScore/);
});

test('applies independent shared and per-agent limits, preserving zero overrides', async function budgets() {
  const settings = { command: 'codex-acp', model: 'model-a' };
  const raw = {
    budget: { sessions: 7, retries: 1 },
    taskBudget: { concurrency: 3 },
    agents: {
      luna: settings,
      astra: { ...settings, budget: { sessions: 0, concurrency: 1, retries: 0 } }
    }
  };
  const config = defineConfig(raw);
  assert.deepEqual(config.agents.luna.budget, { sessions: 7, retries: 1, concurrency: 2 });
  assert.deepEqual(config.agents.astra.budget, { sessions: 0, retries: 0, concurrency: 1 });
  assert.deepEqual(config.taskBudget, { concurrency: 3, sessions: 7 });
  assert.equal(settings.budget, undefined);
  assert.deepEqual(defineConfig(config), config);
  assert.deepEqual(defineConfig().budget, { sessions: 10, retries: 0, concurrency: 2 });
  assert.throws(() => defineConfig({ ...raw, budget: { sessions: -1 } }), /sessions/);
  assert.throws(() => defineConfig({ ...raw, taskBudget: { concurrency: 0 } }), /concurrency/);
  assert.throws(
    () => defineConfig({ ...raw, agents: { luna: { ...settings, budget: { retries: 0.1 } } } }),
    /retries/
  );
});

test('rejects invalid references, cycles and ID collisions even in unused verifier groups', async function validateVerifiers() {
  const request = { base: 'final', command: ['node', '--check', 'tags.mjs'], timeoutMs: 2000 };
  const check = defineVerifier('syntax', request, [exits(0)]);
  const group = defineVerifier('parser', [verify('syntax')]);
  const rule = skillUsed(false);
  assert.doesNotThrow(() =>
    defineConfig({ verifiers: [group, defineVerifier('all', [verify('syntax'), verify('parser')]), check] })
  );
  const nested = defineConfig({ scores: [[rule]], verifiers: [[group, [check]]] });
  assert.deepEqual(nested.scores, [rule]);
  assert.deepEqual(nested.verifiers, [group, check]);
  assert.deepEqual(defineConfig(nested), nested);
  assert.throws(() => defineConfig({ scores: [rule, [[rule]]] }), /Duplicate/);
  assert.throws(() => defineConfig({ verifiers: [check, [[check]]] }), /Duplicate/);
  assert.throws(() => defineConfig({ scores: [[[score('missing')]]] }), /defineScore/);
  assert.throws(() => defineConfig({ verifiers: [[[{ ...check, request: { ...request, timeoutMs: 0 } }]]] }));
  assert.throws(() => defineConfig({ verifiers: [check, check] }), /Duplicate/);
  assert.throws(() => defineConfig({ verifiers: [group] }), /Unknown verifier.*syntax/);
  assert.throws(
    () => defineConfig({ verifiers: [defineVerifier('tags', request, [score('missing')])] }),
    /Unknown score.*missing/
  );
  assert.throws(
    () => defineConfig({ verifiers: [group, defineVerifier('syntax', [verify('parser')])] }),
    /cycle/
  );
  assert.throws(
    () => defineConfig({ verifiers: [defineVerifier('tags', request, [rule, [rule]])] }),
    /Duplicate/
  );
  assert.throws(() => defineVerifier('tags', { ...request, timeoutMs: 0 }, [rule]), /timeoutMs/);
  assert.throws(() => defineVerifier('tags', { ...request, cwd: '../' }, [rule]), /path/);
});

test('rejects private and ambiguous skill selections at declaration', async function resources() {
  const cases = [scenario('Review the guide', [agent('luna', [])])];
  for (const name of [
    '',
    '.',
    './a',
    '../a',
    'a/../b',
    'a//b',
    '/tmp',
    'a\\b',
    'C:/data',
    'a/*',
    'a/?',
    'a/[ab]',
    '.hidden',
    'a/.tokens',
    'SKILL.md',
    'a/SKILL.md',
    'a/AGENTS.md',
    'evals',
    'a/tests',
    'a/score.mjs',
    'cases.acp-evals.mjs',
    'acp-evals.config.mjs',
    'node_modules',
    'a/auth.json'
  ]) {
    for (const resource of [name, { path: name, text: '' }]) {
      assert.throws(
        () => skill('SKILL.md', { resources: [resource] }, cases),
        /resources|workspace path/i,
        name
      );
    }
  }
  assert.throws(() => skill('SKILL.md', { resources: 'references' }, cases), /resources/);
  assert.throws(() => skill('SKILL.md', { resource: [] }, cases), /resource/);
});

test('generated files must have one unambiguous destination', async function collisions() {
  const cases = [scenario('Review the guide', [agent('luna', [])])];
  const file = { path: 'scripts/tool', text: 'echo ok' };
  const child = { path: 'scripts/tool/child', text: '' };
  for (const resources of [
    [file, file],
    [file.path, file],
    ['Scripts', file],
    ['scripts', file],
    [file, 'scripts'],
    [file, child],
    [child.path, file],
    [{ path: file.path }],
    [{ ...file, executable: 1 }],
    [{ ...file, source: './tool' }]
  ]) {
    assert.throws(() => skill('SKILL.md', { resources }, cases), /resources/);
  }
});
