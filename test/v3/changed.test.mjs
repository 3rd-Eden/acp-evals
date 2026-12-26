import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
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
  test('staged resources do not import runner code or follow publication links', async function resources(t) {
    const script = 'skills/platform/scripts/format.mjs';
    const cases = 'skills/writing-tests/evals/cases.json';
    const suite = 'evals/test.acp-evals.mjs';
    const { cwd, write } = await project(t, {
      ...files,
      'skills/platform/SKILL.md': 'Run [format](scripts/format.mjs). See [answers](evals/answers.md).',
      [script]: 'import { readFile } from "node:fs/promises"; await readFile(process.argv[2])',
      'skills/platform/README.md': '[Contribute](../../CONTRIBUTING.md)',
      'skills/platform/evals/answers.md': 'private',
      'CONTRIBUTING.md': '[Cases](' + cases + ')',
      [cases]: '["Test"]',
      [suite]: `import cases from '../${cases}' with {type:'json'}
        ${files[suite].replace("'Test'", 'cases[0]')}`,
      'AGENTS.md': 'Use `platform`.',
      'changes.txt': cases
    });
    const options = { cwd, changed: true, filesFrom: 'changes.txt' };
    const selected = await plan(options);
    assert.deepEqual(
      selected.trials.map(row => row.scenario.id),
      ['test']
    );
    assert.deepEqual(selected.trials[0].reasons, [cases + ' → ' + suite + ' → test']);
    await write('changes.txt', 'skills/platform/evals/answers.md');
    assert.deepEqual((await plan(options)).trials, []);
    await write('changes.txt', script);
    const changed = await plan(options);
    assert.deepEqual(
      changed.trials.map(row => row.condition),
      ['explicit', 'discovery', 'present', 'present']
    );
    assert.ok(changed.trials.every(row => row.reasons[0].includes(script + ' → skills/platform/SKILL.md')));
  });

  test('private skill copies stay reachable by path without making public names ambiguous', async function copies(t) {
    const { cwd, write, git } = await repository(t);
    const copy = 'skills/platform/evals/fixtures/platform';
    const skill = files['skills/platform/SKILL.md'];
    const cli = join(cwd, 'node_modules/acp-evals/cli.mjs');
    const changed = [cli, '--plan', '--changed', '--files-from', 'ignored.log', '--format', 'json'];
    await Promise.all([
      write(copy + '/SKILL.md', skill),
      write(copy + '/notes.md', 'Trial hints.'),
      write('skills/writing-tests/SKILL.md', 'Read [the copy](../platform/evals/fixtures/platform/SKILL.md).'),
      write('ignored.log', 'evals/test.acp-evals.mjs')
    ]);
    await git('add', 'skills');
    await git('commit', '-qm', 'Test a private variant');
    const selected = await execa(process.execPath, changed, { cwd });
    assert.deepEqual(
      JSON.parse(selected.stdout).trials.map(row => row.scenario.id),
      ['test']
    );

    await Promise.all([
      write('skills/writing-tests/SKILL.md', 'Test the public API.'),
      write('ignored.log', copy + '/notes.md')
    ]);
    const linked = await execa(process.execPath, changed, { cwd });
    assert.deepEqual(
      JSON.parse(linked.stdout).trials.map(row => row.reasons),
      [[copy + '/notes.md → ' + copy + '/SKILL.md → skills/writing-tests/SKILL.md → test']]
    );

    await Promise.all([write('public/alternate/SKILL.md', skill), write('ignored.log', 'package.json')]);
    const ambiguous = await execa(process.execPath, changed, { cwd });
    const { trials, diagnostics } = JSON.parse(ambiguous.stdout);
    assert.deepEqual(trials.map(row => row.scenario.id), ['review', 'review']);
    assert.ok(diagnostics.some(reason => reason.includes('ambiguous skill build-or-reuse')));
  });

  test('private directories and inputs do not shadow names when a suite uses them', async function mounts(t) {
    const { cwd } = await project(t, {
      ...files,
      'acp-evals.config.mjs': definitions.replace(hidden, 'checks-source/platform/SKILL.md'),
      'AGENTS.md': 'Use `platform`.',
      'checks-source/platform/SKILL.md': 'Private check.',
      'prompts/platform/SKILL.md': 'Check both manuals.',
      'skills/platform/draft/platform/SKILL.md': 'Draft.',
      'tests/platform/SKILL.md': 'Use the manual.',
      'tests/platform/manual.md': 'Suite manual.',
      'fixtures/platform/SKILL.md': 'Use the other manual.',
      'fixtures/platform/manual.md': 'Mounted manual.',
      'evals/test.acp-evals.mjs': `import {skill, scenario, agent, promptFile} from 'acp-evals'
        export default skill('../tests/platform/SKILL.md', [
          scenario(promptFile('../prompts/platform/SKILL.md'), {
            id:'test', fixtures:{'other':'../fixtures/platform'}
          }, [agent('astra',[])])
        ])`,
      'changes.txt': 'tests/platform/manual.md\nfixtures/platform/manual.md'
    });
    const cli = join(cwd, 'node_modules/acp-evals/cli.mjs');
    const changed = [cli, '--plan', '--changed', '--files-from', 'changes.txt', '--format', 'json'];
    const { stdout } = await execa(process.execPath, changed, { cwd });
    const { trials } = JSON.parse(stdout);
    assert.deepEqual(trials.map(row => row.scenario.id), ['test']);
    assert.deepEqual(trials[0].reasons, [
      'fixtures/platform/manual.md → fixtures/platform → test',
      'tests/platform/manual.md → tests/platform/SKILL.md → test'
    ]);
  });

  test('skill paths follow listed dependencies through cycles but ignore example arguments', async function skillPaths(t) {
    const { cwd, write } = await project(t, {
      ...files,
      'skills/platform/SKILL.md': 'Read `formatter/SKILL.md`. Example: `check PATH/TO/SKILL.md`.',
      'skills/formatter/SKILL.md': 'Refer to [platform](../platform/SKILL.md).',
      'skills/formatter/styles.md': 'Format headings.',
      'AGENTS.md': 'Use `platform`.',
      'changes.txt': 'skills/formatter/styles.md'
    });
    const options = { cwd, changed: true, filesFrom: 'changes.txt' };
    const selected = await plan(options);
    assert.deepEqual(
      selected.trials.map(row => row.condition),
      ['explicit', 'discovery', 'present', 'present']
    );
    for (const row of selected.trials) {
      assert.equal(row.reasons.length, 1);
      assert.match(row.reasons[0], /styles.md → skills\/formatter\/SKILL.md → skills\/platform\/SKILL.md/);
    }
    await Promise.all([
      write('skills/platform/SKILL.md', 'Read [required](../missing/SKILL.md).'),
      write('changes.txt', 'package.json')
    ]);
    const unresolved = await plan(options);
    assert.deepEqual(
      unresolved.trials.map(row => row.condition),
      ['explicit', 'discovery', 'present', 'present']
    );
    for (const row of unresolved.trials) assert.match(row.reasons[0], /unresolved skill link/);
  });

  test('current imports do not run dependency analysis on unrelated historical scripts', async function revisions(t) {
    const { cwd, write, git } = await repository(t);
    const path = 'skills/platform/scripts/format.mjs';
    await write(path, 'import fs from "node:fs"; fs.readFileSync(process.argv[2])');
    await git('add', path);
    await git('commit', '-qm', 'Standalone command');
    await Promise.all([
      write(path, 'export const prompt = "Fix it"'),
      write(
        'evals/test.acp-evals.mjs',
        `import {prompt} from '../${path}'
        ${files['evals/test.acp-evals.mjs'].replace("'Test'", 'prompt')}`
      ),
      write('ignored.log', 'package.json')
    ]);
    const options = { cwd, changed: true, filesFrom: 'ignored.log' };
    assert.deepEqual((await plan(options)).trials, []);
    await write('ignored.log', path);
    const selected = await plan(options);
    assert.deepEqual(
      selected.trials.map(row => row.scenario.id),
      ['cleanup', 'cleanup', 'review', 'review', 'test']
    );
  });

  test('registered modules select direct and nested consumers across revisions', async function registry(t) {
    const { cwd, write, git } = await repository(t);
    const setup = config.replace('{defineConfig}', '{defineConfig as project}').replace(
      'export default defineConfig({',
      `
        import { scores as marketing } from './marketing.mjs'
        import { scores as other, verifiers as checks } from './other.mjs'
        import * as groups from './group.mjs'
        export default project({scores:[other, marketing],verifiers:[checks, groups.default],`
    );
    const marketing = `import {defineScore} from 'acp-evals'
      import {readFileSync} from 'node:fs'
      const limit = Number(readFileSync(new URL('./old.txt',import.meta.url)))
      export const scores = [[defineScore('copy',()=>1,{max:limit})]]`;
    const suite = `import {instructions,scenario,agent,score,verify} from 'acp-evals'
      export default instructions('../AGENTS.md',[
        scenario('Copy',{id:'direct'},[agent('luna',[score('copy')])]),
        scenario('Check',{id:'leaf'},[agent('astra',[verify('lint')])]),
        scenario('All',{id:'nested'},[agent('luna',[verify('all')])]),
        scenario('Other',{id:'other'},[agent('astra',[score('other')])]),
        scenario('Manual',{id:'manual'},[agent('astra',[])])])`;
    await Promise.all([
      write('acp-evals.config.mjs', setup),
      write('marketing.mjs', marketing + ";throw Error('old code ran')"),
      write('old.txt', '1'),
      write(
        'other.mjs',
        `import {defineScore,defineVerifier,score} from 'acp-evals'
        export const scores = [defineScore('other',()=>true)]
        export const verifiers = [defineVerifier('lint',
          {base:'final',command:['node'],timeoutMs:100},[score('copy')])]`
      ),
      write(
        'group.mjs',
        `import {defineVerifier,verify} from 'acp-evals'
        export default [defineVerifier('all',[verify('inner')]),[defineVerifier('inner',[verify('lint')])]]`
      ),
      write('evals/glue.acp-evals.mjs', suite),
      rm(join(cwd, 'evals/review.acp-evals.mjs')),
      rm(join(cwd, 'evals/test.acp-evals.mjs'))
    ]);
    await git('add', '.');
    await git('commit', '-qm', 'Project checks');
    await Promise.all([
      write('marketing.mjs', marketing.replace('old.txt', 'new.txt')),
      write('new.txt', '2'),
      rm(join(cwd, 'old.txt'))
    ]);
    const consumers = ['direct', 'leaf', 'nested'];
    const cli = join(cwd, 'node_modules/acp-evals/cli.mjs');
    const changes = ['old.txt', 'new.txt', 'marketing.mjs', 'group.mjs', 'other.mjs'];
    await Promise.all(
      changes.map(async function check(path, index) {
        const file = 'paths-' + index;
        await write(file, path);
        const { stdout } = await execa(
          process.execPath,
          [cli, '--plan', '--changed', '--files-from', file, '--format', 'json'],
          { cwd }
        );
        const report = JSON.parse(stdout);
        const expected =
          path === 'group.mjs' ? ['nested'] : path === 'other.mjs' ? ['leaf', 'nested', 'other'] : consumers;
        assert.deepEqual(
          report.trials.map(row => row.scenario.id),
          expected,
          path
        );
        for (const row of report.trials) {
          assert.ok(row.reasons[0].startsWith(path + ' → '));
          if (row.scenario.id !== 'other') assert.equal(row.scores[0].policy.max, 2);
        }
      })
    );
  });

  test('shared, side-effect and computed config imports stay project-wide', async function shared(t) {
    const source = `import { score } from './score.mjs'
      ${config.replace('agents:{', 'scores:[score],agents:{')}`;
    const { cwd, write } = await project(t, {
      ...files,
      'paths.txt': 'nested.mjs',
      'evals/glue.acp-evals.mjs': files['evals/test.acp-evals.mjs'],
      'evals/review.acp-evals.mjs': files['evals/test.acp-evals.mjs']
    });
    for (const code of [
      source.replace("'model-a'", 'score.id'),
      "import './score.mjs'\n" + source,
      source.replace('[score]', '[...[score]]'),
      source.replace('[score]', '[true ? score : null]')
    ]) {
      await write('acp-evals.config.mjs', code);
      assert.equal((await plan({ cwd, changed: true, filesFrom: 'paths.txt' })).trials.length, 3, code);
    }
  });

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
        import {hasText} from 'acp-evals/scorers'
        const checks = [agent('luna', [verify('parser'), hasText({file:'.acp-evals/source.mjs'})])]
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
    for (const code of [
      'import "../source.mjs"',
      'import(path)',
      'import "./.acp-evals/source.mjs"',
      'import fs from "node:fs"; fs.readFileSync(".acp-evals/source.mjs")',
      'import fs from "node:fs"; fs.readFileSync(process.argv[2])'
    ]) {
      await write(hidden, code);
      const current = await plan(options);
      assert.deepEqual(
        current.trials.map(row => row.scenario.id),
        ['mapped', 'literal', 'missing']
      );
      assert.ok(current.trials.every(row => row.reasons[0].includes('Conservative selection')));
    }
  });

  test('a hidden check edit replays only its consumers and preserves failures', async function replay(t) {
    const { cwd, write } = await project(t, {});
    const cli = join(cwd, 'node_modules/acp-evals/cli.mjs');
    await execa(process.execPath, [cli, 'demo', '--copy', 'demo'], { cwd });
    const suite = 'demo/chapters.acp-evals.mjs';
    const setup = 'demo/acp-evals.config.mjs';
    const args = [cli, '--cwd', 'demo', '--from', 'reel-e0f8.acp-bundle', '--format', 'json'];
    const run = execa({ cwd, reject: false });
    const [before, source, settings] = await Promise.all([
      run(process.execPath, args),
      readFile(join(cwd, suite), 'utf8'),
      readFile(join(cwd, setup), 'utf8')
    ]);
    const [original] = JSON.parse(before.stdout).trials;
    assert.equal(original.status, 'failed');
    await Promise.all([
      write(
        setup,
        `import {defineVerifier} from 'acp-evals'
        import {exits} from 'acp-evals/scorers'
        const check = defineVerifier('parser',
          {base:'final', hidden:'${hidden}', command:['node','parser.test.mjs'], timeoutMs:100},
          [exits(0,{when:['absent']})])
        ${settings.replace('agents:', 'verifiers: [check], agents:')}`
      ),
      write(
        suite,
        `import {verify} from 'acp-evals'
        import {hasText} from 'acp-evals/scorers'
        ${source.replace('timestamps,', "timestamps, verify('parser'), hasText({file:'subscription.mjs'}),")}`
      ),
      write(
        'demo/' + hidden,
        `import './subscription.mjs'
        import {readFileSync} from 'node:fs'
        readFileSync(new URL('./chapters.vtt', import.meta.url))`
      ),
      write('demo/paths.txt', 'reel-e0f8.json')
    ]);
    const changed = [...args, '--changed', '--files-from', 'paths.txt'];
    const unrelated = await run(process.execPath, changed);
    assert.deepEqual(JSON.parse(unrelated.stdout).trials, []);

    await write('demo/paths.txt', hidden);
    const replay = await run(process.execPath, changed);
    const { trials, summary } = JSON.parse(replay.stdout);
    assert.deepEqual(
      trials.map(row => row.condition),
      ['absent']
    );
    const [row] = trials;
    assert.deepEqual(row.reasons, [hidden + ' → parser → chapters']);
    assert.equal(row.recordingId, original.recordingId);
    assert.equal(row.key, original.key);
    assert.equal(summary.replayed, 1);
    assert.equal(summary.sessions, 0);
    assert.equal(summary.live, 0);
    assert.equal(summary.verifications, 1);
    assert.equal(summary.verified, 0);
    assert.deepEqual(
      row.scores.slice(-3).map(score => score.status),
      ['failed', 'unverified', 'failed']
    );
    assert.match(row.scores.at(-2).reason, /No matching verifier receipt/);
    assert.match(row.scores.at(-1).message, /Missing file.*subscription\.mjs/);
    assert.ok(!row.staged.some(entry => entry.path === 'subscription.mjs'));
  });

  test('shared hidden checks respect the base, overlay and cwd of every verifier', async function mounts(t) {
    const { cwd } = await project(t, {
      'acp-evals.config.mjs': `import {defineVerifier} from 'acp-evals'
        import {exits} from 'acp-evals/scorers'
        const request = {base:'final', hidden:'${hidden}', command:['node','../parser.test.mjs'],
          cwd:'lib', timeoutMs:100}
        const original = {...request, base:'original'}
        const checks = [
          defineVerifier('final', request, [exits(0)]),
          defineVerifier('other', {...request,cwd:'other'}, [exits(0)]),
          defineVerifier('original', original, [exits(0)]),
          defineVerifier('overlay', {...original,overlay:[{fromFinal:'tags.mjs',to:'lib/tags.mjs'}]}, [exits(0)]),
          defineVerifier('renamed', {...original,overlay:[{fromFinal:'lib/tags.mjs',to:'tags.mjs'}]}, [exits(0)])
        ]
        ${config.replace('agents:', 'verifiers: checks, agents:')}`,
      'AGENTS.md': 'Write lib/tags.mjs.',
      'tags.acp-evals.mjs': `import {instructions, scenario, agent, verify, defineScore} from 'acp-evals'
        import {exists, hasText} from 'acp-evals/scorers'
        const file = 'lib/tags.mjs'
        const output = defineScore('tags', () => true, {file})
        export default instructions('AGENTS.md', [
          scenario('Conditional', {id:'conditional', conditions:['present','absent']}, [agent('luna', [
            verify('final'), exists(file), hasText({file,when:['present']}), defineScore(file,()=>true)
          ])]),
          scenario('Shared', {id:'shared'}, [agent('luna', [verify('final'), verify('original'), output])]),
          scenario('Covered', {id:'covered'}, [agent('luna', [verify('final'), verify('overlay'), output])]),
          scenario('Cwd', {id:'cwd'}, [agent('luna', [verify('final'), verify('other'), output])]),
          scenario('Source', {id:'source'}, [agent('luna', [verify('renamed'), output])])
        ])`,
      [hidden]: `import './lib/tags.mjs'
        import {readFileSync} from 'node:fs'
        readFileSync('tags.mjs')`,
      'paths.txt': 'unrelated.txt',
      'unrelated.txt': ''
    });
    const cli = join(cwd, 'node_modules/acp-evals/cli.mjs');
    const args = [cli, '--plan', '--changed', '--files-from', 'paths.txt', '--format', 'json'];
    const { stdout } = await execa(process.execPath, args, { cwd });
    const { trials } = JSON.parse(stdout);
    assert.deepEqual(
      trials.map(row => [row.scenario.id, row.condition]),
      [
        ['conditional', 'absent'],
        ['shared', 'present'],
        ['cwd', 'present'],
        ['source', 'present']
      ]
    );
    assert.deepEqual(trials[2].reasons, ['Conservative selection: unresolved file read in ' + hidden]);
    for (const index of [0, 1, 3])
      assert.ok(trials[index].reasons.some(reason => /unresolved import/.test(reason)));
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
