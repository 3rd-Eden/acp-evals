import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { execa } from 'execa';
import { snapshot } from '../../src/snapshots.mjs';
import { prepareVerification, runVerification } from '../../src/verify.mjs';
import { project } from './plan-project.mjs';

const empty = { evidence: { workspace: { entries: [], bodies: {} } } };
const options = {
  concurrency: 2,
  skip:
    process.env.ACP_EVALS_TEST_DOCKER !== '1' &&
    'Set ACP_EVALS_TEST_DOCKER=1 with the local pinned Node image'
};

describe('local Docker verifier', options, function backend() {
  test('verifies recorded files without TMPDIR, TMP or TEMP', async function sharedTemp(t) {
    const { cwd, write } = await project(t, {});
    const cli = join(import.meta.dirname, '../../cli.mjs');
    await execa(process.execPath, [cli, 'demo', '--copy', 'replay'], { cwd });
    const suite = 'replay/chapters.acp-evals.mjs';
    const config = 'replay/acp-evals.config.mjs';
    const [chapters] = await Promise.all([
      readFile(join(cwd, suite), 'utf8'),
      rename(join(cwd, config), join(cwd, 'replay/reel.config.mjs'))
    ]);
    await Promise.all([
      write(suite, "import {verify} from 'acp-evals'\n" + chapters.replace('timestamps,', "verify('read'),")),
      write(
        config,
        `import {defineVerifier} from 'acp-evals'
        import {exits} from 'acp-evals/scorers'
        import config from './reel.config.mjs'
        const request = {base:'final',command:['cat','chapters.vtt'],timeoutMs:5000}
        export default {...config,verifiers:[defineVerifier('read',request,[exits(0)])]}`
      )
    ]);
    const args = ['chapters', '--condition', 'discovery', '--from', 'reel-e0f8.acp-bundle', '--verify'];
    const { stdout, stderr, exitCode } = await execa(process.execPath, [cli, ...args, '--format', 'json'], {
      cwd: join(cwd, 'replay'),
      extendEnv: false,
      env: { PATH: process.env.PATH },
      reject: false
    });
    assert.equal(exitCode, 0, stderr || stdout);
    const { summary } = JSON.parse(stdout);
    assert.equal(summary.verified, 1);
    assert.equal(summary.live, 0);
  });

  test('runs one frozen hidden test on the final tree and the original control with a submitted test', async function control(t) {
    const dir = await mkdtemp(join(tmpdir(), 'acp-verify-control-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const hidden = join(dir, 'check.mjs');
    const source = join(dir, 'lib.mjs');
    await Promise.all([mkdir(join(dir, 'src')), writeFile(source, 'export const value = 1')]);
    const original = await snapshot(dir);
    await Promise.all([
      writeFile(source, 'export const value = 2'),
      writeFile(join(dir, 'src', 'test.mjs'), 'export {value} from "../lib.mjs"')
    ]);
    const recording = { original, evidence: { workspace: await snapshot(dir) } };
    await writeFile(
      hidden,
      `
      import { value } from './src/test.mjs'
      import { readFileSync } from 'node:fs'
      process.stdout.write(readFileSync(0))
      if (value !== 2) {
        console.error('expected 2, got', value)
        process.exitCode = 125
      }
    `
    );
    const request = { hidden, command: ['node', '../check.mjs'], cwd: 'src', stdin: 'ä\n', timeoutMs: 5000 };
    const overlay = [{ fromFinal: 'src/test.mjs', to: 'src/test.mjs' }];
    const [control, final] = await Promise.all([
      prepareVerification({ ...request, base: 'original', overlay }, recording),
      prepareVerification({ ...request, base: 'final' }, recording)
    ]);
    assert.ok('key' in control && 'key' in final);
    await writeFile(hidden, 'throw new Error("changed after preparation")');
    const first = runVerification(control);
    assert.ok(first instanceof Promise);
    const results = await Promise.all([first, runVerification(final)]);
    assert.deepEqual(results, [
      { key: control.key, verification: { code: 125, stdout: 'ä\n', stderr: 'expected 2, got 1\n' } },
      { key: final.key, verification: { code: 0, stdout: 'ä\n', stderr: '' } }
    ]);
  });

  test('provides only loopback, read-only staging and isolated scratch without host credentials or mounts', async function isolation(t) {
    const dir = await mkdtemp(join(tmpdir(), 'acp-verify-host-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const secret = join(dir, 'unshared');
    await writeFile(secret, randomUUID(), { mode: 0o600 });
    const command = [
      'node',
      '-e',
      `
      const { existsSync, readFileSync, writeFileSync } = require('node:fs')
      const assert = require('node:assert/strict')
      assert.equal(process.getuid(), 1000)
      assert.equal(process.env.HOME, '/tmp')
      assert.equal(process.env.ACP_EVALS_TEST_DOCKER, undefined)
      assert.equal(process.env.DOCKER_HOST, undefined)
      assert.equal(process.argv[2], '--privileged')
      for (const path of [process.argv[1], '/var/run/docker.sock', '/tmp/previous'])
        assert.ok(!existsSync(path))
      assert.deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo'])
      const status = readFileSync('/proc/self/status', 'utf8')
      assert.match(status, /^CapEff:\\s+0+$/m)
      assert.match(status, /^NoNewPrivs:\\s+1$/m)
      assert.throws(() => writeFileSync('blocked', 'x'), { code: 'EROFS' })
      writeFileSync('/tmp/previous', 'test')
      console.log('isolated')
    `,
      '--',
      secret,
      '--privileged'
    ];
    const prepared = await prepareVerification({ base: 'final', command, timeoutMs: 5000 }, empty);
    assert.ok('key' in prepared);
    for (const result of await Promise.all([runVerification(prepared), runVerification(prepared)])) {
      assert.deepEqual(result, {
        key: prepared.key,
        verification: { code: 0, stdout: 'isolated\n', stderr: '' }
      });
    }
  });

  test('distinguishes launch failure from a completed process', async function launch() {
    const command = ['no-such-executable-' + randomUUID()];
    const prepared = await prepareVerification({ base: 'final', command, timeoutMs: 5000 }, empty);
    assert.ok('key' in prepared);
    await assert.rejects(runVerification(prepared), /could not run the verifier command/);
  });

  for (const stream of ['stdout', 'stderr']) {
    test(`accepts exactly 1 MiB on ${stream} and rejects one additional byte`, async function output() {
      const command = ['node', '-e', `process.${stream}.write("ä".repeat(524288) + process.argv[1])`];
      const [limit, over] = await Promise.all(
        ['', 'x'].map(suffix =>
          prepareVerification({ base: 'final', command: [...command, suffix], timeoutMs: 5000 }, empty)
        )
      );
      assert.ok('key' in limit && 'key' in over);
      const [result] = await Promise.all([
        runVerification(limit),
        assert.rejects(runVerification(over), /output exceeds/)
      ]);
      assert.ok('verification' in result);
      assert.equal(result.verification.code, 0);
      assert.equal(result.verification[stream].length, 524288);
    });
  }

  for (const cancel of [true, false]) {
    const cause = cancel ? 'cancellation' : 'timeout';
    test(`removes a running container, detached child and staging directory after ${cause}`, async function cleanup(t) {
      const controller = new AbortController();
      const marker = randomUUID();
      const command = [
        'node',
        '-e',
        `
        require('node:child_process').spawn(process.execPath, [
          '-e', 'setInterval(() => {}, 1000)', process.argv[1]
        ], { detached: true, stdio: 'ignore' })
        setInterval(() => {}, 1000)
      `,
        marker
      ];
      const request = { base: 'final', command, timeoutMs: cancel ? 15000 : 3500 };
      const job = await prepareVerification(request, empty);
      assert.ok('key' in job);
      const attempt = runVerification(job, { signal: controller.signal });
      const settled = Promise.allSettled([attempt]);
      t.after(async function stopVerifier() {
        controller.abort();
        await settled;
      });
      const docker = execa({
        extendEnv: false,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', DOCKER_HOST: 'unix:///var/run/docker.sock' },
        timeout: 5000
      });
      const deadline = AbortSignal.timeout(6000);
      let id;
      while (!id) {
        await delay(50, undefined, { signal: deadline });
        const { stdout } = await docker('docker', [
          'container',
          'ls',
          '--filter=name=acp-verify-',
          '--no-trunc',
          '--format={{.ID}} {{.Command}}'
        ]);
        id = stdout
          .split('\n')
          .find(line => line.includes(marker))
          ?.split(' ')[0];
      }
      const { stdout: details } = await docker('docker', ['inspect', '--format={{json .HostConfig}}', id]);
      const sandbox = JSON.parse(details);
      assert.equal(sandbox.PidsLimit, 64);
      assert.equal(sandbox.NanoCpus, 1000000000);
      assert.equal(sandbox.Memory, 256 * 1024 * 1024);
      assert.equal(sandbox.MemorySwap, sandbox.Memory);
      assert.equal(sandbox.Ulimits.find(limit => limit.Name === 'fsize').Hard, 8 * 1024 * 1024);
      assert.equal(sandbox.Mounts.length, 1);
      assert.equal(sandbox.Mounts[0].ReadOnly, true);
      const parent = dirname(sandbox.Mounts[0].Source);
      const workspace = await stat(parent);
      assert.equal(workspace.mode & 0o777, 0o700);
      assert.equal(workspace.uid, process.getuid());
      while (true) {
        const { stdout } = await docker('docker', ['top', id, '-eo', 'pid,ppid']);
        const processes = stdout
          .trim()
          .split('\n')
          .slice(1)
          .map(row => row.trim().split(/\s+/));
        if (processes.some(([, parentId]) => processes.some(([pid]) => pid === parentId))) break;
        await delay(50, undefined, { signal: deadline });
      }
      if (cancel) controller.abort();
      await assert.rejects(attempt, cancel ? { name: 'AbortError' } : /timed out/);
      const { stdout } = await docker('docker', ['container', 'ls', '--all', '--filter=id=' + id, '--quiet']);
      assert.equal(stdout, '');
      assert.equal(existsSync(parent), false);
    });
  }
});
