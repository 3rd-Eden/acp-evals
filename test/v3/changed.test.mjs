import assert from 'node:assert/strict';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { execa } from 'execa';
import { plan } from '../../src/plan.mjs';
import { config, project } from './plan-project.mjs';

const reference = 'skills/platform/references/npm.md';
const hidden = 'evals/checks/parser.test.mjs';
const definitions = config
  .replace('{defineConfig}', '{defineConfig,defineVerifier,defineScore}')
  .replace(
    'agents:{',
    `verifiers:[defineVerifier('parser',{hidden:'${hidden}',command:['node'],base:'final',timeoutMs:100},[defineScore('verify',()=>true)])], agents:{`
  );
const files = {
  'package.json': '{"type":"module"}',
  '.gitignore': 'node_modules\nignored.log\n',
  'acp-evals.config.mjs': definitions,
  'skills/platform/SKILL.md': '---\nname: build-or-reuse\n---\nCheck references/npm.md',
  [reference]: 'Use npm.',
  'AGENTS.md': 'Use `build-or-reuse` for ownership reviews.',
  'skills/writing-tests/SKILL.md': 'Test the public API.',
  [hidden]: 'import assert from "node:assert/strict"',
  'evals/glue.acp-evals.mjs': `
    import { skill, scenario, agent, verify } from 'acp-evals'
    import { score } from '../score.mjs'
    export default skill('../skills/platform/SKILL.md',[
      scenario('Clean up',{id:'cleanup',conditions:['absent','explicit','discovery']},[agent('luna',[score,verify('parser')])])])`,
  'score.mjs': `export { score } from './nested.mjs'`,
  'nested.mjs': `import {defineScore} from 'acp-evals';export const score=defineScore('ok',()=>true)`,
  'evals/review.acp-evals.mjs': `
    import { instructions, scenario, agent } from 'acp-evals'
    import { score } from '../score.mjs'
    export default instructions('../AGENTS.md',[
      scenario('Review',{id:'review'},[agent.each(['luna','astra'],[score])])])`,
  'evals/test.acp-evals.mjs': `
    import { skill, scenario, agent } from 'acp-evals'
    export default skill('../skills/writing-tests/SKILL.md',[
      scenario('Test',{id:'test'},[agent('astra',[])])])`
};

async function repository(t, nested = false) {
  const { cwd, write } = await project(t, files);
  const git = (...args) =>
    execa(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        '-c',
        'commit.gpgSign=false',
        ...args
      ],
      { cwd }
    );
  if (nested) {
    await mkdir(join(cwd, 'app'));
    for (const name of [
      'package.json',
      'acp-evals.config.mjs',
      'skills',
      'evals',
      'AGENTS.md',
      'score.mjs',
      'nested.mjs'
    ]) {
      await rename(join(cwd, name), join(cwd, 'app', name));
    }
  }
  await git('init', '-q');
  await git('add', '.');
  await git('commit', '-qm', 'Initial project');

  return { cwd, write, git };
}

describe('changed-only trial plans', { concurrency: true }, function cases() {
  test('CI rechecks only consumers of a scorer’s data and keeps it out of the workspace', async function scorerData(t) {
    const { cwd, write } = await project(t, {
      ...files,
      'nested.mjs': `import {defineScore,readText as readFile,readJson} from 'acp-evals'
        import {readFileSync as read} from 'node:fs'
        const max = JSON.parse(read(new URL('./threshold.json', import.meta.url))).limit
        export const score = defineScore('size',async ({workspace}) => {
          await readJson(workspace,'summary.json')
          return (await readFile(workspace,'summary.txt')).value.length
        },{max})`,
      'threshold.json': '{"limit":5}',
      'evals/threshold.json': '{"limit":1}',
      'paths.txt': 'threshold.json'
    });
    const initial = await plan({ cwd });
    await write('threshold.json', '{"limit":9}');
    const cli = join(cwd, 'node_modules/acp-evals/cli.mjs');
    const run = await execa(
      process.execPath,
      [cli, '--changed', '--files-from', 'paths.txt', '--ci', '--format', 'json'],
      { cwd, reject: false }
    );
    const report = JSON.parse(run.stdout);
    assert.deepEqual(
      report.trials.map(row => row.scenario.id),
      ['cleanup', 'cleanup', 'cleanup', 'review', 'review']
    );
    assert.equal(run.exitCode, 2);
    assert.equal(report.summary.live, 0);
    for (const row of report.trials) {
      assert.equal(row.scores[0].policy.max, 9);
      assert.equal(row.key, initial.trials.find(trial => trial.id === row.id).key);
      assert.match(row.reasons[0], /threshold\.json → nested\.mjs → score\.mjs/);
      assert.ok(!row.staged.some(entry => entry.path.includes('threshold.json')));
    }
    await write('paths.txt', 'evals/threshold.json');
    assert.deepEqual((await plan({ cwd, changed: true, filesFrom: 'paths.txt' })).trials, []);
  });

  test('module-relative reads use the old and new locations without evaluating old code', async function dataHistory(t) {
    const { cwd, write, git } = await repository(t);
    const suite = 'evals/test.acp-evals.mjs';
    const entry = `import * as fs from 'fs/promises'
      const input = new URL('../old%20file.csv',import.meta.url)
      const prompt = await fs.readFile(input, 'utf8')
      ${files[suite].replace("'Test'", 'prompt')}`;
    await Promise.all([write(suite, entry + ";throw Error('historic')"), write('old file.csv', 'Old')]);
    await git('add', '.');
    await git('commit', '-qm', 'Previous data location');
    await Promise.all([
      write(suite, entry.replace('old%20file.csv', 'data.md')),
      write('data.md', 'New'),
      rm(join(cwd, 'old file.csv'))
    ]);
    for (const path of ['old file.csv', 'data.md']) {
      await write('ignored.log', path);
      const current = await plan({ cwd, changed: true, filesFrom: 'ignored.log' });
      assert.deepEqual(
        current.trials.map(row => row.scenario.id),
        ['test']
      );
      assert.equal(current.trials[0].scenario.prompt, 'New');
      assert.equal(current.trials[0].reasons[0], path + ' → ' + suite + ' → test');
    }
  });

  test('dynamic reads in a shared helper retain its consumers and explain why', async function dynamicRead(t) {
    const { cwd } = await project(t, {
      ...files,
      'nested.mjs': `import fs from 'node:fs'
        const read = path => fs.promises.readFile(path)
        await read(new URL('./data.csv', import.meta.url))
        ${files['nested.mjs']}`,
      'data.csv': 'x',
      'other.csv': 'y',
      'paths.txt': 'other.csv'
    });
    const result = await plan({ cwd, changed: true, filesFrom: 'paths.txt' });
    assert.deepEqual(
      result.trials.map(row => row.scenario.id),
      ['cleanup', 'cleanup', 'cleanup', 'review', 'review']
    );
    assert.ok(result.diagnostics.some(reason => /dynamic file read in nested\.mjs/.test(reason)));
  });

  test('hidden imports use each trial’s staged files, even when a host namesake exists', async function mountedImports(t) {
    const suite = 'evals/glue.acp-evals.mjs';
    const { cwd, write } = await project(t, {
      ...files,
      [suite]: `import {skill, scenario, agent, verify} from 'acp-evals'
        const checks = [agent('luna', [verify('parser')])]
        export default skill('../skills/platform/SKILL.md', [
          scenario('Mapped', {id:'mapped', fixtures:{'lib/tags.mjs':'./source.mjs'}}, checks),
          scenario('Literal', {id:'literal', fixtures:{'lib/tags.mjs':{text:'export default []'}}}, checks),
          scenario('Missing', {id:'missing'}, checks)
        ])`,
      [hidden]: 'import "./lib/tags.mjs"',
      'evals/source.mjs': 'export default []',
      'unrelated.txt': '',
      'changes.txt': 'unrelated.txt'
    });
    const options = { cwd, changed: true, filesFrom: 'changes.txt' };
    const first = await plan(options);
    assert.deepEqual(
      first.trials.map(row => row.scenario.id),
      ['missing']
    );
    assert.match(first.trials[0].reasons[0], /unresolved import .*lib\/tags.mjs/);
    await write('evals/checks/lib/tags.mjs', 'throw Error("host only")');
    await write('changes.txt', 'evals/source.mjs');
    const second = await plan(options);
    assert.deepEqual(
      second.trials.map(row => row.scenario.id),
      ['mapped', 'missing']
    );
    assert.match(second.trials[0].reasons[0], /source\.mjs/);
    assert.deepEqual(
      Object.keys(second.trials[0].original.bodies).filter(p => !p.startsWith('.agents/')),
      ['lib/tags.mjs']
    );
    await write('changes.txt', 'unrelated.txt');
    for (const code of [
      `import {readFile} from 'node:fs/promises'
      await readFile(new URL('./lib/tags.mjs', import.meta.url))`,
      `const {readFileSync: read} = await import('fs')
      read('./lib/tags.mjs')`
    ]) {
      await write(hidden, code);
      const mounted = await plan(options);
      assert.deepEqual(
        mounted.trials.map(row => row.scenario.id),
        ['missing']
      );
      assert.match(mounted.trials[0].reasons[0], /unresolved file read/);
    }
    for (const code of ['import "../source.mjs"', 'import(path)', 'import "./.acp-evals/source.mjs"']) {
      await write(hidden, code);
      const current = await plan(options);
      assert.deepEqual(
        current.trials.map(row => row.scenario.id),
        ['mapped', 'literal', 'missing']
      );
      assert.ok(current.trials.every(row => row.reasons[0].includes('Conservative selection')));
    }
  });

  test('path lists follow listed skills without exposing them, retain absent controls, and explain exclusions', async function selectListedSkills(t) {
    const { cwd, write } = await project(t, files);
    const filesFrom = 'changes.txt';
    await write(filesFrom, reference + '\n');
    const changed = await plan({ cwd, changed: true, filesFrom });
    assert.deepEqual(
      changed.trials.map(trial => trial.condition),
      ['explicit', 'discovery', 'present', 'present']
    );
    assert.equal(changed.partial, true);
    assert.ok(changed.excluded.every(item => item.reason.includes('dependencies')));
    for (const trial of changed.trials) {
      assert.match(trial.reasons[0], /npm\.md.*SKILL\.md/);
      if (trial.condition === 'present') {
        assert.match(trial.reasons[0], /AGENTS\.md/);
        assert.ok(trial.uncertain);
        assert.deepEqual(Object.keys(trial.original.bodies), ['AGENTS.md']);
      }
    }
    await write(filesFrom, '');
    assert.deepEqual((await plan({ cwd, changed: true, filesFrom })).trials, []);
    await write(filesFrom, '../outside');
    await assert.rejects(plan({ cwd, changed: true, filesFrom }), /Invalid workspace path/);
    await assert.rejects(plan({ cwd, changed: true }), /Git change query failed/);
  });

  test('Git and path lists isolate agent setting changes, including committed edits since a merge base', async function selectAgents(t) {
    const { cwd, write, git } = await repository(t);
    await write('acp-evals.config.mjs', definitions.replace("'high'", "'low'"));
    await git('add', 'acp-evals.config.mjs');
    await write('ignored.log', 'acp-evals.config.mjs');
    const plans = await Promise.all([
      plan({ cwd, changed: true }),
      plan({ cwd, changed: true, filesFrom: 'ignored.log' })
    ]);
    for (const selected of plans) {
      assert.deepEqual(
        selected.trials.map(trial => trial.agent.id),
        ['astra', 'astra']
      );
    }
    await git('commit', '-qm', 'Adjust reasoning');
    assert.equal((await plan({ cwd, changed: true })).trials.length, 0);
    const since = await plan({ cwd, changed: true, since: 'HEAD~1' });
    assert.deepEqual(
      since.trials.map(trial => trial.agent.id),
      ['astra', 'astra']
    );
    await assert.rejects(plan({ cwd, changed: true, since: 'does-not-exist' }), /Git change query failed/);
  });

  test('follows renamed shared imports in both revisions and never executes historical source', async function followImports(t) {
    const { cwd, write, git } = await repository(t);
    await write('nested.mjs', "throw new Error('must never execute old code');export const score=0");
    await git('add', 'nested.mjs');
    await git('commit', '-qm', 'Historic code');
    await rename(join(cwd, 'nested.mjs'), join(cwd, 'moved.mjs'));
    await write('moved.mjs', files['nested.mjs']);
    await write('score.mjs', files['score.mjs'].replace('nested.mjs', 'moved.mjs'));
    await git('add', 'score.mjs');
    const selected = await plan({ cwd, changed: true });
    assert.deepEqual(selected.changes, ['moved.mjs', 'nested.mjs', 'score.mjs']);
    assert.equal(selected.trials.length, 5);
    for (const trial of selected.trials) {
      assert.ok(trial.reasons.some(reason => reason.includes('nested.mjs')));
      assert.ok(trial.reasons.some(reason => reason.includes('moved.mjs')));
    }
  });

  test('deleted hidden tests select only verifier consumers without invalidating model evidence', async function deleteHidden(t) {
    const { cwd, write } = await repository(t);
    const original = await plan({ cwd });
    await rm(join(cwd, hidden));
    await write('ignored.log', hidden);
    for (const filesFrom of [undefined, 'ignored.log']) {
      const current = await plan({ cwd, changed: true, filesFrom });
      assert.equal(current.trials.length, 3);
      for (const trial of current.trials) {
        assert.equal(trial.scenario.id, 'cleanup');
        assert.equal(trial.key, original.trials.find(before => before.id === trial.id).key);
        assert.equal(trial.rules[1].verifier.request.hidden, join(cwd, hidden));
        assert.match(trial.reasons[0], /parser\.test\.mjs/);
      }
    }
  });

  test('nested projects retain repository-relative path list semantics and Git comparison scope', async function selectNested(t) {
    const { cwd, write } = await repository(t, true);
    await write('app/' + reference, 'changed in nested project');
    await write('ignored.log', 'app/' + reference + '\nelsewhere/irrelevant.mjs\n');
    for (const filesFrom of [undefined, '../ignored.log']) {
      const current = await plan({ cwd: join(cwd, 'app'), changed: true, filesFrom });
      assert.deepEqual(current.changes, [reference]);
      assert.deepEqual(
        current.trials.map(trial => trial.condition),
        ['explicit', 'discovery', 'present', 'present']
      );
    }
  });

  test('uncertain dynamic imports retain their consumers and explain the fallback', async function explainDynamic(t) {
    const { cwd, write } = await project(t, {
      ...files,
      'score.mjs': "const path='./nested.mjs';export const { score } = await import(path)"
    });
    await write('unrelated.mjs', '');
    await write('ignored.log', 'unrelated.mjs\n');
    const changed = await plan({ cwd, changed: true, filesFrom: 'ignored.log' });
    assert.equal(changed.trials.length, 5);
    assert.ok(changed.diagnostics.some(reason => reason.includes('dynamic import')));
    await write('ignored.log', '.acp-evals/records/foo.json\n');
    assert.equal((await plan({ cwd, changed: true, filesFrom: 'ignored.log' })).trials.length, 0);
  });
});
