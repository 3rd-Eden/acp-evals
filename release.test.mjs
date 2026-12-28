import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { execa } from 'execa';
import pkg from './package.json' with { type: 'json' };

test('the packed CLI runs concurrent trials and replays them from a path with spaces', async function consumer(t) {
  const checkout = import.meta.dirname;
  const cwd = await mkdtemp(join(tmpdir(), 'acp-evals consumer '));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const modules = join(cwd, 'node_modules');
  const installed = join(modules, 'acp-evals');
  const run = execa({
    cwd,
    timeout: 60_000,
    extendEnv: false,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      npm_config_cache: join(cwd, 'empty-cache'),
      npm_config_offline: 'true'
    }
  });
  const pack = await run('npm', ['pack', '--json', '--pack-destination', cwd], { cwd: checkout });
  const [archive] = JSON.parse(pack.stdout);
  const names = archive.files.map(file => file.path);
  assert.equal(archive.filename, `acp-evals-${pkg.version}.tgz`);
  for (const file of [
    'docs/api.md',
    'docs/authoring.md',
    'docs/reference.md',
    'skills/acp-evals/SKILL.md',
    'codex/adapter-env.cjs',
    'codex/app-server.mjs',
    'codex/app-server.cmd',
    'session/claude-agent.mjs'
  ]) {
    assert.ok(names.includes(file), 'Missing ' + file);
  }
  assert.deepEqual(names.filter(name => name.endsWith('.acp-bundle')).sort(), [
    'examples/replay/grok-4.7.acp-bundle',
    'examples/replay/reel-e0f8.acp-bundle'
  ]);
  for (const name of names) {
    assert.doesNotMatch(
      name,
      /(^|\/)(?:\.|test\/|test-support\/|plan\/|node_modules\/|auth\.json|credentials\.json)/
    );
    assert.doesNotMatch(
      name,
      /^docs\/(?:verification\/.*\.json|index\.html|style\.css|replay\.js|v3-(?!rfc\.md$))/
    );
  }

  // Link only declared runtime dependencies. npm can now build both binaries with an empty cache.
  await mkdir(installed, { recursive: true });
  await Promise.all([
    run('tar', ['-xzf', archive.filename, '-C', installed, '--strip-components=1']),
    writeFile(join(cwd, 'package.json'), '{"private":true,"type":"module"}'),
    ...Object.keys(pkg.dependencies).map(async function link(name) {
      const path = join(modules, name);
      await mkdir(dirname(path), { recursive: true });
      await symlink(join(checkout, 'node_modules', name), path, 'junction');
    })
  ]);
  await run('npm', ['rebuild', 'acp-evals', '--ignore-scripts']);
  const bin = join(modules, '.bin', 'acp-evals');
  const [version, demo, plan] = await Promise.all([
    run(bin, ['--version']),
    run(bin, ['demo', '--condition', 'discovery', '--format', 'json']),
    run(bin, ['cleanup', '--plan', '--cwd', join(installed, 'examples/parser'), '--format', 'json'])
  ]);
  assert.equal(version.stdout, pkg.version);
  assert.equal(JSON.parse(demo.stdout).summary.passed, 1);
  assert.equal(JSON.parse(plan.stdout).summary.sessions, 12);

  const peer = join(cwd, 'local agent.mjs');
  const command = `"${process.execPath}" "${peer}"`;
  const agents = { local: { command, harness: 'local', model: 'fixture' } };
  await Promise.all([
    writeFile(peer, `import ${JSON.stringify(import.meta.resolve('./test-support/local-agent.mjs'))}`),
    writeFile(join(cwd, 'acp-evals.config.mjs'), 'export default ' + JSON.stringify({ agents })),
    writeFile(join(cwd, 'AGENTS.md'), 'Write one package per line.'),
    writeFile(
      join(cwd, 'release.acp-evals.mjs'),
      `
      import {agent,instructions,scenario} from 'acp-evals'
      import {exists} from 'acp-evals/scorers'
      import {evaluate} from 'acp-evals/testing'
      import assert from 'node:assert/strict'
      const file = exists('release.txt')
      assert.equal((await evaluate(file, {files:{}})).status,'failed')
      await assert.rejects(import('acp-evals/src/api.mjs'), {code:'ERR_PACKAGE_PATH_NOT_EXPORTED'})
      export default instructions('AGENTS.md',[
        scenario('Prepare release',{conditions:['absent','present']},[agent('local',[file])])
      ])
    `
    )
  ]);
  const barrier = join(cwd, 'prompts');
  const [session, live] = await Promise.all([
    run(join(modules, '.bin', 'acpx-session'), ['local', '--agent', command, '--', 'List packages']),
    run(bin, ['--live', '--format', 'json'], {
      env: { ACP_EVAL_MODE: 'delay', ACP_EVAL_BARRIER: barrier }
    })
  ]);
  assert.match(session.stdout, /Framework test turn ran\./);
  const report = JSON.parse(live.stdout);
  assert.equal(report.summary.live, 2);
  assert.equal(report.summary.passed, 2);
  assert.equal((await readdir(barrier)).length, 2);
  if (process.platform !== 'win32') assert.equal((await stat(join(cwd, '.acp-evals'))).mode & 0o077, 0);
  await rm(peer);
  const replay = JSON.parse((await run(bin, ['--format', 'json'])).stdout);
  assert.equal(replay.summary.live, 0);
  assert.equal(replay.summary.replayed, 2);
  assert.deepEqual(
    replay.trials.map(row => row.recordingId),
    report.trials.map(row => row.recordingId)
  );
});
