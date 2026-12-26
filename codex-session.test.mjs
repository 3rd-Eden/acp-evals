import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { execa } from 'execa';
import { defineConfig } from 'acp-evals';
import { sessionEnv, sessionStrategy } from './session/persistence.mjs';

const require = createRequire(import.meta.url);
const observer = new URL('./test-support/adapter-input.mjs', import.meta.url).href;

function privateHome(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'acp adapter ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  return { PATH: process.env.PATH, HOME: root, CODEX_HOME: root, USERPROFILE: root };
}

async function adapterInput(entry, env, input = '') {
  const { stdout } = await execa(process.execPath, ['--import', observer, entry, '--version'], {
    env, extendEnv: false, input, timeout: 20000
  });
  const [report, version] = stdout.split('\n');
  assert.match(version, /\d+\.\d+\.\d+/);

  return JSON.parse(report);
}

test('Codex uses the selected backend and starts ephemeral threads without a model turn', async function codex(t) {
  const env = privateHome(t);
  const entry = require.resolve('@agentclientprotocol/codex-acp');
  const bundled = createRequire(entry).resolve('@openai/codex/bin/codex.js');
  const override = join(import.meta.dirname, 'node_modules/.bin', process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const options = sessionEnv('codex');
  const [standard, custom, plain] = await Promise.all([
    adapterInput(entry, { ...env, ...options }),
    adapterInput(entry, { ...env, ...options, CODEX_PATH: override }),
    adapterInput(entry, env)
  ]);
  assert.equal(plain.command, undefined);
  assert.equal(standard.bundled, bundled);
  assert.equal(standard.override, undefined);
  assert.equal(custom.override, override);
  assert.equal(custom.bundled, undefined);
  assert.equal(custom.command, standard.command);
  assert.equal(standard.options, process.env.NODE_OPTIONS);
  assert.equal(custom.options, process.env.NODE_OPTIONS);

  await checkThreads(t, env, standard.command, { ACP_EVALS_CODEX_JS: standard.bundled });
  await checkThreads(t, env, custom.command, { ACP_EVALS_CODEX_PATH: custom.override });
});

async function checkThreads(t, env, command, backend) {
  const server = execa(command, ['app-server', '-c', 'analytics.enabled=false'], {
    env: { ...env, ...backend, ACP_EVALS_NODE: process.execPath },
    extendEnv: false, timeout: 30000
  });
  t.after(() => server.kill());
  function send(message) {
    server.stdin.write(JSON.stringify(message) + '\n');
  }
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'acp-evals', version: '1' } } });
  const threads = [];
  for await (const line of server) {
    const { id, result, error } = JSON.parse(line);
    assert.ifError(error);
    if (id === 1) {
      send({ method: 'initialized' });
      send({ id: 2, method: 'thread/start', params: { cwd: env.HOME } });
    } else if (id === 2 || id === 3) {
      threads.push(result.thread);
      if (id === 2) send({ id: 3, method: 'thread/start', params: { cwd: env.HOME, ephemeral: false } });
      else server.stdin.end();
    }
  }
  await server;
  assert.equal(threads.length, 2);
  for (const thread of threads) {
    assert.equal(thread.cwd, env.HOME);
    assert.equal(thread.ephemeral, true);
    assert.equal(thread.path, null);
  }
}

test('Claude opts out at session/new and preserves the client options and the rest of the stream', async function claude(t) {
  const env = privateHome(t);
  const manifest = require.resolve('@agentclientprotocol/claude-agent-acp/package.json');
  const entry = join(dirname(manifest), require(manifest).bin['claude-agent-acp']);
  const meta = {
    app: 1,
    claudeCode: { options: { model: 'reviewer', persistSession: true }, account: 'test' }
  };
  const request = { id: 2, method: 'session/new', params: { cwd: env.HOME, _meta: meta } };
  const prompt = '{ "method": "session/prompt", "params": {} }';
  const input = JSON.stringify(request) + '\n' + prompt + '\n';
  const [privateRun, persistent, unrelated] = await Promise.all([
    adapterInput(entry, { ...env, ...sessionEnv('claude') }, input),
    adapterInput(entry, { ...env, ...sessionEnv('claude', true) }, input),
    adapterInput(require.resolve('@agentclientprotocol/codex-acp'), { ...env, ...sessionEnv('claude') }, input)
  ]);
  const [create, turn] = privateRun.input.split('\n');
  meta.claudeCode.options.persistSession = false;
  assert.deepEqual(JSON.parse(create), request);
  assert.equal(turn, prompt);
  assert.equal(persistent.input, input);
  assert.equal(unrelated.input, input);
});

test('each harness uses its storage strategy and rejects legacy persistence settings', async function persistence() {
  for (const [harness, strategy] of [
    ['codex', 'codex-ephemeral'],
    ['claude', 'claude-no-transcript'],
    ['opencode', 'opencode-memory'],
    ['cursor', 'cursor-private-profile'],
    ['grok-build', 'grok-private-profile'],
    ['copilot', 'copilot-private-profile'],
    ['custom', 'adapter-default']
  ]) {
    assert.equal(sessionStrategy(harness, false), strategy);
    assert.deepEqual(sessionEnv(harness, true), {});
    const target = { harness, model: 'fixture', command: 'local' };
    for (const setting of ['persistSession', 'persistCodexSession']) {
      assert.throws(
        () => defineConfig({ agents: { target: { ...target, [setting]: true } } }),
        new RegExp(setting)
      );
    }
  }
  assert.deepEqual(sessionEnv('opencode'), { OPENCODE_DB: ':memory:' });
});
