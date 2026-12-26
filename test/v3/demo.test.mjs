import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { execa } from 'execa';
import { config as parentConfig, project } from './plan-project.mjs';

const checkout = resolve(import.meta.dirname, '../..');
const suite = 'chapters.acp-evals.mjs';
const bundle = 'reel-e0f8.acp-bundle';
const config = 'acp-evals.config.mjs';

describe('demo --copy', { concurrency: true }, function starter() {
  test('a packed consumer can edit one score and reuse both original recordings', async function regrade(t) {
    const cwd = await mkdtemp(join(tmpdir(), 'acp demo '));
    t.after(() => rm(cwd, { force: true, recursive: true }));
    const installed = join(cwd, 'node_modules/acp-evals');
    const examples = join(installed, 'examples/replay');
    const run = execa({ cwd, env: { npm_config_offline: 'true', RECORD_REEL: '1' } });
    const { stdout: archive } = await run('npm', ['pack', '--silent', '--pack-destination', cwd], {
      cwd: checkout
    });
    await mkdir(installed, { recursive: true });
    await run('tar', ['-xzf', archive, '-C', installed, '--strip-components=1']);
    await Promise.all([
      symlink(join(checkout, 'node_modules'), join(installed, 'node_modules'), 'junction'),
      writeFile(join(cwd, config), "throw Error('unexpected project import')"),
      writeFile(join(cwd, 'local.acp-evals.mjs'), "throw Error('unexpected suite import')"),
      writeFile(join(examples, '.env'), 'private'),
      writeFile(join(examples, 'fixtures/extra.txt'), 'private'),
      writeFile(join(examples, 'local.acp-evals.mjs'), "throw Error('unexpected example import')")
    ]);

    const cli = join(installed, 'cli.mjs');
    const directory = 'my regrade';
    const target = join(cwd, directory);
    const copy = await run(process.execPath, [cli, 'demo', '--copy', directory, '--format', 'json']);
    assert.deepEqual(JSON.parse(copy.stdout), {
      directory,
      suite: 'my regrade/chapters.acp-evals.mjs',
      command: 'npx acp-evals --cwd "my regrade" --from reel-e0f8.acp-bundle'
    });
    assert.deepEqual((await readdir(target, { recursive: true })).sort(), [
      config,
      suite,
      'fixtures',
      join('fixtures', 'takes.csv'),
      bundle,
      'reel-e0f8.json',
      'skills',
      join('skills', 'chapters'),
      join('skills', 'chapters', 'SKILL.md')
    ]);
    assert.doesNotMatch(await readFile(join(target, config), 'utf8'), /RECORD_REEL|grok/i);
    const args = [cli, '--cwd', directory, '--from', bundle, '--format', 'json'];
    const first = await run(process.execPath, args, { reject: false });
    assert.equal(first.exitCode, 1, first.stderr);
    const before = JSON.parse(first.stdout);
    assert.deepEqual(
      before.trials.map(trial => trial.status),
      ['failed', 'passed']
    );
    const file = join(target, suite);
    const source = await readFile(file, 'utf8');
    await writeFile(file, source.replace(/^ +timestamps,$/m, ''));
    const after = JSON.parse((await run(process.execPath, args)).stdout);
    for (const report of [before, after]) {
      assert.equal(report.summary.live, 0);
      assert.equal(report.summary.replayed, 2);
      assert.deepEqual(
        report.trials.map(trial => trial.recordingId),
        ['9d23dd3d-a64e-48a1-a793-6b4203715bb5', '21b898f5-b592-4626-a45b-4009f2cf200a']
      );
    }
    assert.deepEqual(
      after.trials.map(trial => trial.scores.map(score => score.status)),
      [
        ['passed', 'passed', 'passed', 'passed'],
        ['passed', 'passed', 'passed', 'passed']
      ]
    );

    const inside = await run(process.execPath, [cli, 'demo', '--copy', 'copy'], {
      cwd: installed,
      reject: false
    });
    assert.equal(inside.exitCode, 2);
    assert.match(inside.stderr, /outside the acp-evals package/);
    await rm(join(examples, 'fixtures/takes.csv'));
    await symlink(join(examples, '.env'), join(examples, 'fixtures/takes.csv'));
    const linked = await run(process.execPath, [cli, 'demo', '--copy', 'copy'], { reject: false });
    assert.equal(linked.exitCode, 2);
    assert.match(linked.stderr, /symlink/i);
    assert.ok(!(await readdir(cwd)).includes('copy'));
  });

  test('the original project still runs its own suites after copying the demo', async function parent(t) {
    const { cwd } = await project(t, {
      [config]: parentConfig,
      'AGENTS.md': 'Save a receipt.',
      'release.acp-evals.mjs': `
        import {instructions,scenario,agent} from 'acp-evals'
        export default instructions('./AGENTS.md',[scenario('Prepare',[agent('luna',[])])])`
    });
    const cli = join(checkout, 'cli.mjs');
    const run = execa({ cwd });
    await run(process.execPath, [cli, 'demo', '--copy', 'regrade']);
    const { stdout } = await run(process.execPath, [cli, '--plan', '--format', 'json']);
    assert.deepEqual(
      JSON.parse(stdout).trials.map(trial => trial.suite),
      ['release.acp-evals.mjs']
    );
  });

  test('refuses existing files, links, unsafe paths and ambiguous commands', async function refuse(t) {
    const { cwd } = await project(t, { 'existing/notes': 'keep', file: 'keep' });
    await symlink(join(cwd, 'existing'), join(cwd, 'link'), 'junction');
    const run = execa({ cwd, reject: false });
    const cli = join(checkout, 'cli.mjs');
    const copy = ['demo', '--copy', 'regrade'];
    for (const args of [
      ...['existing', 'file', 'link', 'link/sub', '..', '.', join(cwd, 'absolute'), 'a;echo', 'NUL'].map(
        name => ['demo', '--copy', name]
      ),
      ['--condition', 'absent', ...copy],
      [...copy, '--live'],
      [...copy, '--plan'],
      [...copy, 'receipt'],
      [...copy, '--copy', 'other']
    ]) {
      const result = await run(process.execPath, [cli, ...args]);
      assert.equal(result.exitCode, 2, args.join(' '));
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /acp-evals:|error:/);
    }
    assert.deepEqual(await readdir(join(cwd, 'existing')), ['notes']);
    assert.equal(await readFile(join(cwd, 'file'), 'utf8'), 'keep');
    const attempts = await Promise.all([
      run(process.execPath, [cli, ...copy]),
      run(process.execPath, [cli, ...copy])
    ]);
    assert.deepEqual(attempts.map(result => result.exitCode).sort(), [0, 2]);
    assert.match(attempts.find(result => result.exitCode === 2).stderr, /already exists/);
    const output = attempts.find(result => result.exitCode === 0).stdout;
    assert.ok(output.includes('regrade/chapters.acp-evals.mjs'));
    assert.ok(output.includes('npx acp-evals --cwd regrade --from reel-e0f8.acp-bundle'));
  });
});
