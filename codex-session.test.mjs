import mockEnv from 'mocked-env';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defineConfig, readJson } from 'acp-evals';
import { capture } from './src/capture.mjs';
import { sessionEnv, sessionStrategy } from './session/persistence.mjs';

test('Codex trial changes only thread/start and preserves the selected backend and its output', async function codex(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex eval ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = join(root, 'node_modules/@agentclientprotocol/codex-acp');
  const bundled = join(adapter, 'node_modules/@openai/codex/bin');
  mkdirSync(bundled, { recursive: true });
  const entry = join(adapter, 'index.mjs');
  writeFileSync(
    join(adapter, 'package.json'),
    JSON.stringify({ name: '@agentclientprotocol/codex-acp', main: './index.mjs' })
  );
  const requests = [
    { id: 1, method: 'thread/start', params: { cwd: root, config: { model: 'café' } } },
    { id: 2, method: 'turn/start', params: { input: ['unchanged'] } },
    { id: 3, method: 'thread/start', params: { ephemeral: false } }
  ];
  // Echo the app-server request stream and identify the binary and environment used.
  const backend = `const fs = require('node:fs');
    console.log(JSON.stringify({ file: __filename, args: process.argv.slice(2), options: process.env.NODE_OPTIONS,
      messages: fs.readFileSync(0,'utf8').trim().split('\\n').map(line => JSON.parse(line)) }));`;
  writeFileSync(join(bundled, 'codex.js'), backend);
  const override = join(root, 'custom backend.cjs');
  writeFileSync(override, '#!/usr/bin/env node\n' + backend, { mode: 0o755 });
  const overrideCommand = process.platform === 'win32' ? join(root, 'custom backend.cmd') : override;
  if (process.platform === 'win32')
    writeFileSync(overrideCommand, `@"${process.execPath}" "%~dp0custom backend.cjs" %*\r\n`);
  writeFileSync(
    entry,
    `
    import { writeFileSync } from 'node:fs';
    import { createRequire } from 'node:module';
    import { execaSync } from ${JSON.stringify(import.meta.resolve('execa'))};
    const require = createRequire(import.meta.url);
    const path = process.env.CODEX_PATH;
    const args = ['app-server', '-c', 'key="words with spaces"'];
    const child = execaSync(path || process.execPath, path ? args : [require.resolve('@openai/codex/bin/codex.js'), ...args], {
      input: ${JSON.stringify(requests.map(r => JSON.stringify(r)).join('\n') + '\n')}, encoding: 'utf8',
    });
    writeFileSync('probe.json', child.stdout);
    await import(${JSON.stringify(new URL('./test-support/local-agent.mjs', import.meta.url).href)});
  `
  );
  t.after(mockEnv({ CODEX_PATH: undefined, NODE_OPTIONS: '--no-warnings' }));
  for (const [harness, custom] of [
    ['codex', false],
    ['local', false],
    ['codex', true]
  ]) {
    if (custom) process.env.CODEX_PATH = overrideCommand;
    else delete process.env.CODEX_PATH;
    const run = await capture({
      original: { entries: [], bodies: {} },
      prompts: ['Probe.'],
      agent: {
        harness,
        model: 'fixture',
        command: [process.execPath, entry].map(value => JSON.stringify(value)).join(' '),
        timeoutMs: 20000
      }
    });
    assert.equal(run.metadata.sessionStrategy, harness === 'codex' ? 'codex-ephemeral' : 'adapter-default');
    const { status, value: probe } = await readJson(run.workspace, 'probe.json');
    assert.equal(status, 'ok');
    assert.equal(probe.file, custom ? override : join(bundled, 'codex.js'));
    assert.equal(probe.options, '--no-warnings');
    assert.deepEqual(probe.args, ['app-server', '-c', 'key="words with spaces"']);
    const expected = structuredClone(requests);
    if (harness === 'codex') {
      expected[0].params.ephemeral = true;
      expected[2].params.ephemeral = true;
    }
    assert.deepEqual(probe.messages, expected);
  }
});

test('Claude opts out at session/new and preserves the client options and the rest of the stream', async function claude(t) {
  const { execa } = await import('execa');
  const root = mkdtempSync(join(tmpdir(), 'Claude adapter '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, 'node_modules/@agentclientprotocol/claude-agent-acp');
  mkdirSync(pkg, { recursive: true });
  const entry = join(pkg, 'cli.mjs');
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { 'claude-agent-acp': 'cli.mjs' } }));
  writeFileSync(entry, 'for await (const chunk of process.stdin) process.stdout.write(chunk);');
  const other = join(root, 'other.mjs');
  writeFileSync(other, readFileSync(entry));
  const meta = {
    app: 1,
    claudeCode: { options: { model: 'reviewer', persistSession: true }, account: 'test' }
  };
  const request = { id: 2, method: 'session/new', params: { cwd: root, _meta: meta } };
  const prompt = '{ "method": "session/prompt", "params": {} }';
  const input = JSON.stringify(request) + '\n' + prompt + '\n';
  for (const [file, persist] of [
    [entry, false],
    [entry, true],
    [other, false]
  ]) {
    const { stdout } = await execa(process.execPath, [file], { env: sessionEnv('claude', persist), input });
    const [create, turn] = stdout.split('\n');
    const expected = structuredClone(request);
    expected.params._meta.claudeCode.options.persistSession = file !== entry || persist;
    assert.deepEqual(JSON.parse(create), expected);
    assert.equal(turn, prompt);
  }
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
