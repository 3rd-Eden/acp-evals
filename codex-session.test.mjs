import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runTrial } from './index.mjs';
import { planSuite } from './suite.mjs';

test('Codex trial changes only thread/start and preserves the selected backend and its output', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codex eval ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const adapter = join(root, 'node_modules/@agentclientprotocol/codex-acp');
  const bundled = join(adapter, 'node_modules/@openai/codex/bin');
  mkdirSync(bundled, { recursive: true });
  const entry = join(adapter, 'index.mjs');
  writeFileSync(join(adapter, 'package.json'), JSON.stringify({ name: '@agentclientprotocol/codex-acp', main: './index.mjs' }));
  const requests = [
    { id: 1, method: 'thread/start', params: { cwd: root, config: { model: 'café' } } },
    { id: 2, method: 'turn/start', params: { input: ['unchanged'] } },
    { id: 3, method: 'thread/start', params: { ephemeral: false } },
  ];
  // Echo the app-server request stream and identify the binary and environment used.
  const backend = `const fs = require('node:fs');
    console.log(JSON.stringify({ file: __filename, args: process.argv.slice(2), options: process.env.NODE_OPTIONS,
      messages: fs.readFileSync(0,'utf8').trim().split('\\n').map(line => JSON.parse(line)) }));`;
  writeFileSync(join(bundled, 'codex.js'), backend);
  const override = join(root, 'custom backend.cjs');
  writeFileSync(override, '#!/usr/bin/env node\n' + backend, { mode: 0o755 });
  const overrideCommand = process.platform === 'win32' ? join(root, 'custom backend.cmd') : override;
  if (process.platform === 'win32') writeFileSync(overrideCommand, `@"${process.execPath}" "%~dp0custom backend.cjs" %*\r\n`);
  writeFileSync(entry, `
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
  `);
  const saved = { CODEX_PATH: process.env.CODEX_PATH, NODE_OPTIONS: process.env.NODE_OPTIONS };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.NODE_OPTIONS = '--no-warnings';
  for (const [name, harness, persistent, custom] of [
    ['bundled', 'codex', undefined, false],
    ['persistent', 'codex', true, false],
    ['other', 'local', undefined, false],
    ['custom', 'codex', false, true],
  ]) {
    if (custom) process.env.CODEX_PATH = overrideCommand;
    else delete process.env.CODEX_PATH;
    const result = join(root, name);
    const run = await runTrial({
      task: 'probe', mode: 'absent', model: 'fixture', prompt: 'Probe.', harness, result,
      agentCommand: [process.execPath, entry].map(value => JSON.stringify(value)).join(' '),
      persistCodexSession: persistent, timeoutMs: 20000,
    });
    assert.equal(run.terminal_status, 'completed', run.error);
    const probe = JSON.parse(readFileSync(join(result, 'workspace/probe.json')));
    assert.equal(probe.file, custom ? override : join(bundled, 'codex.js'));
    assert.equal(probe.options, '--no-warnings');
    assert.deepEqual(probe.args, ['app-server', '-c', 'key="words with spaces"']);
    const expected = structuredClone(requests);
    if (harness === 'codex' && !persistent) {
      expected[0].params.ephemeral = true;
      expected[2].params.ephemeral = true;
    }
    assert.deepEqual(probe.messages, expected);
  }
});

test('persistence changes live reuse and comparisons while keeping offline Codex replay compatible', () => {
  const suite = {
    id: 'check', cases: [{ id: 'case', prompt: 'Answer.', checks: { answer() {} } }],
    configurations: [{ id: 'codex', harness: 'codex', model: 'fixture' }],
  };
  const cell = () => planSuite(suite, { resultRoot: tmpdir() }).cells[0];
  const ephemeral = cell();
  suite.configurations[0].persistCodexSession = true;
  const persisted = cell();
  assert.notEqual(ephemeral.execution_fingerprint, persisted.execution_fingerprint);
  assert.notEqual(ephemeral.attempts[0].comparison_fingerprint, persisted.attempts[0].comparison_fingerprint);
  assert.equal(ephemeral.replay_fingerprint, persisted.replay_fingerprint);
});

test('Claude opts out at session/new and preserves the client options and the rest of the stream', async t => {
  const { execa } = await import('execa');
  const { sessionEnv } = await import('./session/persistence.mjs');
  const root = mkdtempSync(join(tmpdir(), 'Claude adapter '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, 'node_modules/@agentclientprotocol/claude-agent-acp');
  mkdirSync(pkg, { recursive: true });
  const entry = join(pkg, 'cli.mjs');
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ bin: { 'claude-agent-acp': 'cli.mjs' } }));
  writeFileSync(entry, "for await (const chunk of process.stdin) process.stdout.write(chunk);");
  const other = join(root, 'other.mjs');
  writeFileSync(other, readFileSync(entry));
  const meta = { app: 1, claudeCode: { options: { model: 'reviewer', persistSession: true }, account: 'test' } };
  const request = { id: 2, method: 'session/new', params: { cwd: root, _meta: meta } };
  const prompt = '{ "method": "session/prompt", "params": {} }';
  const input = JSON.stringify(request) + '\n' + prompt + '\n';
  for (const [file, persist] of [[entry, false], [entry, true], [other, false]]) {
    const { stdout } = await execa(process.execPath, [file], { env: sessionEnv('claude', persist), input });
    const [create, turn] = stdout.split('\n');
    const expected = structuredClone(request);
    expected.params._meta.claudeCode.options.persistSession = file !== entry || persist;
    assert.deepEqual(JSON.parse(create), expected);
    assert.equal(turn, prompt);
  }
});

test('each harness records its storage strategy and compares only matching live settings', async () => {
  const { sessionEnv, sessionStrategy } = await import('./session/persistence.mjs');
  for (const [harness, strategy] of [
    ['codex', 'codex-ephemeral'], ['claude', 'claude-no-transcript'], ['opencode', 'opencode-memory'],
    ['cursor', 'cursor-private-profile'], ['grok-build', 'grok-private-profile'],
    ['copilot', 'copilot-private-profile'], ['custom', 'adapter-default'],
  ]) {
    assert.equal(sessionStrategy(harness, false), strategy);
    assert.deepEqual(sessionEnv(harness, true), {});
    const config = { id: 'check', harness, model: 'test' };
    const plan = () => planSuite({
      id: 'suite', configurations: [config], cases: [{ id: 'case', prompt: 'Review.', checks: { answer() {} } }],
    }, { resultRoot: tmpdir() }).cells[0];
    const first = plan();
    config.persistSession = true;
    const second = plan();
    assert.equal(first.execution_fingerprint === second.execution_fingerprint, strategy === 'adapter-default');
    assert.equal(first.attempts[0].comparison_fingerprint === second.attempts[0].comparison_fingerprint, strategy === 'adapter-default');
    assert.equal(first.replay_fingerprint, second.replay_fingerprint);
  }
  assert.deepEqual(sessionEnv('opencode'), { OPENCODE_DB: ':memory:' });
});
