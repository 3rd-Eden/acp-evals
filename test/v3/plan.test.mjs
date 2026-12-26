import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { plan } from '../../src/plan.mjs';
import { readText } from '../../src/snapshots.mjs';
import { config, project } from './plan-project.mjs';

const path = 'skills/parser/evals/glue.acp-evals.mjs';
const request = `
import { agent, scenario, skill, promptFile, defineScore } from 'acp-evals'
import { prompt } from '../../../shared/content.mjs'
const score = defineScore('clean', () => true, {when:['discovery','explicit']})
const agents = agent.each(['luna','astra'], [score])
export default skill('../SKILL.md',[
  scenario([prompt, 'Now explain.'],{id:'cleanup', fixtures:'./data', conditions:['absent','discovery','explicit'],repeats:2},agents),
  scenario('Which dependency?',{id:'lookup',fixtures:'./data',repeats:2},agents)
])`;
const files = {
  'package.json': '{"type":"module"}',
  'acp-evals.config.mjs': config,
  'skills/parser/SKILL.md': 'Read references/npm.md',
  'skills/parser/references/npm.md': 'Use npm.',
  'skills/parser/scripts/parse.mjs': 'export const x = 1',
  'skills/parser/.env': 'token',
  'skills/parser/scores.mjs': 'return true',
  'skills/parser/other/SKILL.md': 'Secret',
  'skills/parser/other/scripts/helper.js': 'Secret',
  'skills/parser/nested/AGENTS.md': 'Secret',
  'skills/parser/evals/data/tags.mjs': 'const tags = []',
  'shared/content.mjs': `import {promptFile} from 'acp-evals'
    export const prompt = promptFile(new URL('./cleanup.md', import.meta.url))`,
  'shared/cleanup.md': 'Clean up.\n',
  [path]: request
};

describe('trial planning', { concurrency: true }, function cases() {
  test('expands a skill comparison, preserves exact turns, and excludes private resources', async function expandSkill(t) {
    const { cwd, write } = await project(t, files);
    const pending = plan({ cwd });
    assert.ok(pending instanceof Promise);
    const { trials, partial } = await pending;
    assert.equal(partial, false);
    assert.equal(trials.length, 16);
    assert.equal(new Set(trials.map(trial => trial.id)).size, 16);
    assert.equal(new Set(trials.map(trial => trial.key)).size, 16);
    const absent = trials.find(trial => trial.condition === 'absent');
    assert.deepEqual(
      absent.original.entries.map(entry => entry.path),
      ['tags.mjs']
    );
    assert.equal(absent.ungraded, true);
    const explicit = trials.find(trial => trial.condition === 'explicit');
    assert.deepEqual(explicit.prompts, [
      'Use the skill at .agents/skills/parser/SKILL.md. Clean up.\n',
      'Now explain.'
    ]);
    assert.equal(explicit.scenario.prompt, 'Clean up.\n');
    assert.deepEqual(Object.keys(explicit.original.bodies).sort(), [
      '.agents/skills/parser/SKILL.md',
      '.agents/skills/parser/references/npm.md',
      '.agents/skills/parser/scripts/parse.mjs',
      'tags.mjs'
    ]);
    assert.deepEqual(await readText(explicit.original, 'tags.mjs'), {
      status: 'ok',
      value: 'const tags = []'
    });
    const selected = await plan({ cwd, filter: 'cleanup', agent: 'astra', condition: 'explicit', repeat: 2 });
    assert.equal(selected.trials.length, 1);
    assert.equal(selected.partial, true);
    assert.equal(selected.trials[0].agent.settings.reasoning, 'high');
    assert.equal(selected.trials[0].agent.budget.sessions, 4);
    await write('skills/parser/references/npm.md', 'New reference');
    const changed = await plan({ cwd });
    for (const before of trials) {
      const after = changed.trials.find(trial => trial.id === before.id);
      assert.notEqual(after.instructionRevision, before.instructionRevision);
      assert.equal(after.key === before.key, before.condition === 'absent');
    }
  });

  test('keys survive budget, prompt-file move and grading edits but track effective reasoning', async function checkIdentity(t) {
    const { cwd, write } = await project(t, files);
    const original = await plan({ cwd });
    await Promise.all([
      write('acp-evals.config.mjs', config.replace('sessions:4', 'sessions:0')),
      write(path, request.replace("'clean'", "'different'")),
      write('shared/moved.md', files['shared/cleanup.md']),
      write('shared/content.mjs', files['shared/content.mjs'].replace('cleanup.md', 'moved.md'))
    ]);
    const revised = await plan({ cwd });
    assert.deepEqual(
      revised.trials.map(trial => trial.key),
      original.trials.map(trial => trial.key)
    );
    await write('acp-evals.config.mjs', config.replace("'high'", "'low'"));
    const next = await plan({ cwd });
    for (const before of original.trials) {
      const after = next.trials.find(trial => trial.id === before.id);
      assert.equal(before.key === after.key, before.agent.id === 'luna');
    }
  });

  test('merges rules on the same effective agent and focuses shared dependencies across all their trials', async function focusScores(t) {
    const suite = `import {instructions,scenario,agent,score,defineScore} from 'acp-evals'
      const shared = score.only('shared')
      export default instructions('./AGENTS.md',[
        scenario('First',{id:'first'},[
          agent('astra',[defineScore('one',()=>true)]),
          agent('astra',{reasoning:'high'},[shared]),
          agent('astra',{reasoning:'low'},[shared])
        ]),
        scenario('Second',[agent('luna',[])])
      ])`;
    const { cwd, write } = await project(t, {
      'AGENTS.md': 'Be kind.',
      'acp-evals.config.mjs': config
        .replace('{defineConfig}', '{defineScore,defineConfig}')
        .replace('agents:{', "scores:[defineScore('shared',()=>true)],agents:{"),
      'test.acp-evals.mjs': suite
    });
    const focused = await plan({ cwd, ci: true });
    assert.equal(focused.focused, true);
    assert.equal(focused.trials.length, 2);
    assert.match(focused.diagnostics.join(' '), /CI/);
    assert.deepEqual(
      focused.trials.map(trial => trial.rules.map(rule => rule.id)),
      [['shared'], ['shared']]
    );
    await write('test.acp-evals.mjs', suite.replace('score.only', 'score'));
    const all = await plan({ cwd });
    assert.equal(all.trials.length, 3);
    assert.deepEqual(
      all.trials[0].rules.map(rule => rule.id),
      ['one', 'shared']
    );
    assert.deepEqual(
      all.trials.slice(0, 2).map(trial => trial.id),
      focused.trials.map(trial => trial.id)
    );
    await write('test.acp-evals.mjs', suite.replace("defineScore('one',()=>true)", 'shared'));
    await assert.rejects(plan({ cwd }), /Duplicate score ID/);
  });

  test('protects fixture boundaries, hidden files and reserved destinations', async function isolateSources(t) {
    const { cwd, write } = await project(t, files);
    const link = join(cwd, 'skills/parser/evals/data/link');
    await symlink('../../SKILL.md', link);
    await assert.rejects(plan({ cwd }), /symlink/);
    const hiddenConfig = config
      .replace('{defineConfig}', '{defineConfig,defineVerifier,defineScore}')
      .replace(
        'agents:{',
        `verifiers:[defineVerifier('hidden',{hidden:'skills/parser/evals/data/tags.mjs',command:['node'],base:'final',timeoutMs:100},[defineScore('verify',()=>true)])],agents:{`
      );
    await write('acp-evals.config.mjs', hiddenConfig);
    await assert.rejects(plan({ cwd }), /Hidden verifier input/);
    await write(path, request.replaceAll('./data', './other'));
    await write('skills/parser/evals/other/.agents/skills/parser/manual', 'duplicate');
    await assert.rejects(plan({ cwd }), /collide/);
  });

  test('applies scenario and agent focus before dispatch and rejects empty filters', async function focusTrials(t) {
    const single = `import {instructions,scenario,agent} from 'acp-evals'
      export default instructions('./AGENTS.md',[
        scenario.only('First',{id:'first'},[agent('luna',[]),agent('astra',[])]),
        scenario('Second',{id:'second'},[agent('luna',[])])
      ])`;
    const { cwd, write } = await project(t, {
      'AGENTS.md': 'Use a receipt',
      'acp-evals.config.mjs': config,
      'release.acp-evals.mjs': single
    });
    const first = await plan({ cwd });
    assert.equal(first.focused, true);
    assert.deepEqual(
      first.trials.map(trial => trial.scenario.id),
      ['first', 'first']
    );
    await write(
      'release.acp-evals.mjs',
      single.replace('scenario.only', 'scenario').replace("agent('astra'", "agent.only('astra'")
    );
    const selected = await plan({ cwd });
    assert.deepEqual(
      selected.trials.map(trial => trial.agent.id),
      ['astra']
    );
    await assert.rejects(plan({ cwd, agent: 'luna' }), /No trials/);
    await assert.rejects(plan({ cwd, repeat: 0 }), /positive repeat/);
    await write(
      'release.acp-evals.mjs',
      single.replace("{id:'first'},", '').replace("'Second',{id:'second'},", "'First',")
    );
    await assert.rejects(plan({ cwd }), /Duplicate scenario/);
  });
});
