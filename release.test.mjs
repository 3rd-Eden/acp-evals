import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { peerDefaults } from './test-support/capture.mjs';

const checkout = import.meta.dirname;
const { version, dependencies } = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'));

test('a packed install runs overlapping trials from a path with spaces', { timeout: 180_000 }, () => {
  const env = { ...process.env, ...peerDefaults };
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-release-'));
  try {
    const packed = spawnSync('npm', ['pack', '--json', '--pack-destination', root], {
      cwd: checkout, encoding: 'utf8', env, timeout: 60_000,
    });
    assert.equal(packed.status, 0, packed.stderr);
    const archive = JSON.parse(packed.stdout)[0];
    assert.equal(archive.filename, `acp-evals-${version}.tgz`);
    const names = archive.files.map(file => file.path ?? file.name);
    assert.ok(names.includes('package/cli.mjs') || names.includes('cli.mjs'));
    for (const file of ['skills/acp-evals/SKILL.md', 'iteration.mjs', 'session/conversation.mjs']) {
      assert.ok(names.some(name => name.endsWith(file)), 'Missing ' + file);
    }
    for (const file of ['adapter-env.cjs', 'app-server.mjs', 'app-server.cmd']) {
      assert.ok(names.some(name => name.endsWith('codex/' + file)), `missing Codex helper: ${file}`);
    }
    assert.equal(names.some(name => name.includes('node_modules') || name.includes('.env') || name.split('/').includes('test-support')), false);
    const tarball = join(root, archive.filename);

    const project = join(root, 'space dir');
    mkdirSync(project);
    const peer = join(project, 'local-agent.mjs');
    // Resolve the test agent's SDK from this checkout, regardless of the consumer's install layout.
    writeFileSync(peer, `import ${JSON.stringify(import.meta.resolve('./test-support/local-agent.mjs'))};\n`);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'spaced-consumer', private: true }));
    // Offline installs can use cached tarballs without registry metadata.
    if (env.npm_config_offline === 'true') {
      writeFileSync(join(project, 'package-lock.json'), readFileSync(join(checkout, 'package-lock.json')));
    }
    const installed = spawnSync('npm', ['install', '--no-audit', '--no-fund', tarball], {
      cwd: project, encoding: 'utf8', env, timeout: 120_000,
    });
    assert.equal(installed.status, 0, installed.stderr);
    const installedPackage = JSON.parse(readFileSync(join(project, 'node_modules/acp-evals/package.json'), 'utf8'));
    const installedClient = JSON.parse(readFileSync(join(project, 'node_modules/acpx/package.json'), 'utf8'));
    assert.equal(installedPackage.name, 'acp-evals');
    assert.equal(installedPackage.version, version);
    assert.equal(installedClient.version, dependencies.acpx);
    assert.equal(existsSync(join(project, 'node_modules/.bin/acpx')), true);

    const installedRoot = join(project, 'node_modules/acp-evals');
    const archived = spawnSync(process.execPath, ['--test', join(installedRoot, 'test/recorded-behavior.test.mjs')], {
      cwd: project, encoding: 'utf8', env, timeout: 30_000,
    });
    assert.equal(archived.status, 0, archived.stdout + archived.stderr);

    const check = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { gradeTrial, planSuite } from 'acp-evals';
      import { suite as agentSuite } from 'acp-evals/examples/agent-task';
      import { behaviorSuite, suite as authoringSuite } from 'acp-evals/examples/authoring';
      import { suite as receiptSuite } from 'acp-evals/examples/receipt';
      import { suite as skillSuite } from 'acp-evals/examples/skill';
      import { checks, suite as releaseSuite } from 'acp-evals/examples/release';
      import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const config = [{ id: 'local', harness: 'local', model: 'fixture' }];
      const root = join(process.cwd(), 'release plan');
      const agent = planSuite(agentSuite(config), { resultRoot: join(root, 'agent') });
      const authoring = planSuite(authoringSuite(config), { resultRoot: join(root, 'authoring') });
      const reviewed = join(root, 'reviewed', 'release');
      mkdirSync(reviewed, { recursive: true });
      writeFileSync(join(reviewed, 'SKILL.md'), 'Test skill for planning.');
      const behavior = planSuite(behaviorSuite(config, reviewed), { resultRoot: join(root, 'behavior') });
      const receipt = planSuite(receiptSuite(config), { resultRoot: join(root, 'receipt') });
      const skill = planSuite(skillSuite(config), { resultRoot: join(root, 'skill') });
      const release = planSuite(releaseSuite(config), { resultRoot: join(root, 'release') });
      const result = mkdtempSync(join(process.cwd(), 'release grade '));
      mkdirSync(join(result, 'workspace'));
      writeFileSync(join(result, 'run.json'), JSON.stringify({ process_exit: 0, terminal_status: 'completed' }));
      writeFileSync(join(result, 'workspace/release.txt'), 'api\\nweb\\n');
      await assert.rejects(gradeTrial(result, checks), /invalid trial recording/);
      assert.equal(existsSync(join(result, 'grade.json')), false);
      console.log(JSON.stringify({
        node: process.version,
        agent: agent.cells.length,
        authoring: authoring.cells.map(cell => cell.mode),
        behavior: behavior.cells.map(cell => cell.mode),
        receipt: receipt.cells.map(cell => cell.mode),
        skill: skill.cells.length,
        release: release.cells.map(cell => cell.mode),
      }));
    `], { cwd: project, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(check.status, 0, check.stderr);
    const api = JSON.parse(check.stdout);
    assert.equal(api.node, process.version);
    assert.equal(api.agent, 1);
    assert.deepEqual(api.authoring, ['absent']);
    assert.deepEqual(api.behavior, ['explicit']);
    assert.deepEqual(api.receipt, ['absent', 'present']);
    assert.equal(api.skill, 4);
    assert.deepEqual(api.release, ['absent', 'present']);

    const bin = join(project, 'node_modules/.bin/acp-evals');
    const help = spawnSync(bin, ['--help'], {
      cwd: project, encoding: 'utf8', env, timeout: 30_000,
    });
    assert.equal(help.status, 0, help.stderr);
    assert.equal(help.stderr, '');
    assert.match(help.stdout, /record \[options\] <suite>/);
    assert.match(help.stdout, /replay \[options\] <suite>/);

    const bundled = join(project, 'bundled.mjs');
    writeFileSync(bundled, "export { suite } from 'acp-evals/examples/instructions';\n");
    const bundledPlan = spawnSync(bin, ['plan', bundled], {
      cwd: project, encoding: 'utf8', env: { ...env, HARNESS: 'local', MODEL: 'fixture' }, timeout: 30_000,
    });
    assert.equal(bundledPlan.status, 0, bundledPlan.stderr);
    assert.deepEqual(bundledPlan.stdout.trimEnd().split('\n'), [
      'suite instructions', 'selected 6', 'maximum 6', 'case harness model mode repeat state reason',
      'summarize local fixture absent 1 missing no recording', 'summarize local fixture explicit 1 missing no recording', 'summarize local fixture discovery 1 missing no recording',
      'headers local fixture discovery 1 missing no recording',
      'receipt local fixture absent 1 missing no recording', 'receipt local fixture present 1 missing no recording',
      'If recorded 6 sessions 6 prompts',
      'Historical cost estimate {"currencies":{},"unknown":6}',
    ]);

    const agent = [process.execPath, peer, '--order'].map(JSON.stringify).join(' ');
    writeFileSync(join(project, 'suite.mjs'), `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { join } from 'node:path';
      const done = ({ workspace }) => assert.equal(readFileSync(join(workspace, 'done.txt'), 'utf8'), 'ok\\n');
      export const suite = {
        id: 'spaced',
        cases: [
          { id: 'slow', prompt: 'slow task', checks: { 'slow output exists': done } },
          { id: 'fast', prompt: 'fast task', checks: { 'fast output exists': done } },
        ],
        configurations: [{ id: 'local', harness: 'local', model: 'fixture', agentCommand: ${JSON.stringify(agent)} }],
      };
    `);
    const out = join(project, 'eval results');
    const run = spawnSync(bin, ['record', join(project, 'suite.mjs'), '--out', out, '--concurrency', '2'], {
      cwd: project, encoding: 'utf8', env, timeout: 30_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, '');
    assert.ok(run.stderr.indexOf('finished fast__') < run.stderr.indexOf('finished slow__'));
    const report = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
    assert.equal(report.schema_version, 1);
    assert.equal(report.gates.met, true);
    for (const row of report.rows) {
      assert.equal(readFileSync(join(out, row.evidence, 'workspace/done.txt'), 'utf8'), 'ok\n');
    }
    const graded = spawnSync(bin, ['grade', join(project, 'suite.mjs'), '--results', out], {
      cwd: project, encoding: 'utf8', env, timeout: 30_000,
    });
    assert.equal(graded.status, 0, graded.stderr);

    rmSync(peer);
    const missing = spawnSync(peer, { encoding: 'utf8' });
    assert.equal(missing.error.code, 'ENOENT');
    const log = join(project, 'launches.txt');
    const replay = spawnSync(bin, ['report', out, '--format', 'json'], {
      cwd: project, encoding: 'utf8', env: { ...env, ACP_EVAL_LAUNCH_LOG: log }, timeout: 30_000,
    });
    assert.equal(replay.status, 0, replay.stderr);
    assert.deepEqual(JSON.parse(replay.stdout), report);
    assert.equal(existsSync(log), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
