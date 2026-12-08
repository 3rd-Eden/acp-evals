import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'jsonc-parser';
import { sessionStrategy, withSessionEnv } from './session/persistence.mjs';

function setEnv(t, key, value) {
  const prior = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  });
}

test('overlapping reviews isolate history, preserve settings and remove the private profiles on failure', async t => {
  const base = mkdtempSync(join(tmpdir(), 'acp-profile-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  setEnv(t, 'CURSOR_CONFIG_DIR', base);
  setEnv(t, 'GROK_HOME', base);
  setEnv(t, 'GROK_AUTH_PATH', undefined);
  setEnv(t, 'GROK_AUTH', undefined);
  setEnv(t, 'GROK_SESSION_ID', 'parent');
  setEnv(t, 'GROK_LEADER_SOCKET', '/original/leader.sock');
  setEnv(t, 'COPILOT_HOME', base);
  setEnv(t, 'GEMINI_CLI_HOME', base);
  setEnv(t, 'GEMINI_API_KEY', 'fixture');
  setEnv(t, 'GOOGLE_GENAI_USE_GCA', undefined);
  setEnv(t, 'GOOGLE_GENAI_USE_VERTEXAI', undefined);
  const config = '{\n// preserve the user setting\n"remoteExport":true,"remoteSessions":true,"custom":"kept",\n}';
  writeFileSync(join(base, 'settings.json'), config);
  writeFileSync(join(base, 'auth.json'), 'account fixture');
  writeFileSync(join(base, 'permissions.json'), 'cursor policy');
  writeFileSync(join(base, 'requirements.toml'), 'org = true');
  mkdirSync(join(base, '.gemini'));
  writeFileSync(join(base, '.gemini', 'settings.json'), '{}');
  for (const [harness, key, history] of [
    ['cursor', 'CURSOR_CONFIG_DIR', 'acp-sessions'], ['grok-build', 'GROK_HOME', 'sessions'],
    ['copilot', 'COPILOT_HOME', 'session-state'], ['gemini', 'GEMINI_CLI_HOME', '.gemini/tmp'],
  ]) {
    const original = join(base, history);
    mkdirSync(original, { recursive: true });
    writeFileSync(join(original, 'prior'), 'keep');
    const visited = [];
    async function check(env) {
      const dir = env[key];
      assert.notEqual(dir, base);
      assert.ok(!visited.includes(dir));
      visited.push(dir);
      if (process.platform !== 'win32') assert.equal(statSync(dir).mode & 0o077, 0);
      assert.ok(!existsSync(join(dir, history, 'prior')));
      if (harness === 'cursor') assert.equal(readFileSync(join(dir, 'permissions.json'), 'utf8'), 'cursor policy');
      if (harness === 'grok-build') {
        assert.equal(env.GROK_SESSION_ID, undefined);
        assert.equal(env.GROK_LEADER_SOCKET, undefined);
        assert.equal(env.GROK_AUTH_PATH, join(base, 'auth.json'));
        assert.ok(!existsSync(join(dir, 'auth.json')));
        assert.ok(existsSync(join(dir, 'requirements.toml')));
      }
      if (harness === 'copilot') {
        const settings = parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
        assert.deepEqual(settings, { custom: 'kept', remoteExport: false, remoteSessions: false });
      }
      mkdirSync(join(dir, history), { recursive: true });
      writeFileSync(join(dir, history, 'new'), 'test');
    }
    await withSessionEnv(harness, false, async first => {
      await check(first);
      await assert.rejects(withSessionEnv(harness, false, async second => {
        await check(second);
        throw new Error('test failure');
      }), /test failure/);
      assert.ok(existsSync(first[key]));
    });
    assert.ok(visited.every(path => !existsSync(path)));
    assert.deepEqual(readdirSync(original), ['prior']);
    await withSessionEnv(harness, true, env => assert.deepEqual(env, {}));
  }
  assert.equal(readFileSync(join(base, 'settings.json'), 'utf8'), config);
});

test('Gemini keeps other authentication routes on their existing profile', async t => {
  setEnv(t, 'GEMINI_API_KEY', undefined);
  assert.equal(sessionStrategy('gemini', false), 'adapter-default');
  await withSessionEnv('gemini', false, env => assert.deepEqual(env, {}));
  setEnv(t, 'GEMINI_API_KEY', 'test');
  const home = mkdtempSync(join(tmpdir(), 'gemini-auth-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  setEnv(t, 'GEMINI_CLI_HOME', home);
  setEnv(t, 'GOOGLE_GENAI_USE_GCA', undefined);
  setEnv(t, 'GOOGLE_GENAI_USE_VERTEXAI', undefined);
  assert.equal(sessionStrategy('gemini', false), 'gemini-api-key-private-profile');
  mkdirSync(join(home, '.gemini'));
  writeFileSync(join(home, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
  assert.equal(sessionStrategy('gemini', false), 'adapter-default');
  rmSync(join(home, '.gemini', 'settings.json'));
  writeFileSync(join(home, '.gemini', 'oauth_creds.json'), '{}');
  assert.equal(sessionStrategy('gemini', false), 'adapter-default');
  rmSync(join(home, '.gemini', 'oauth_creds.json'));
  setEnv(t, 'GOOGLE_GENAI_USE_VERTEXAI', 'true');
  assert.equal(sessionStrategy('gemini', false), 'adapter-default');
});


test('a POSIX termination signal removes the active one-shot profile', { skip: process.platform === 'win32' }, async t => {
  const source = mkdtempSync(join(tmpdir(), 'acp-signal-test-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const module = new URL('./session/persistence.mjs', import.meta.url).href;
  const script = `
    import { withSessionEnv } from ${JSON.stringify(module)};
    await withSessionEnv('cursor', false, env => {
      process.send(env.CURSOR_CONFIG_DIR);
      return new Promise(() => setInterval(() => {}, 60000));
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, CURSOR_CONFIG_DIR: source, TMPDIR: source }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  t.after(() => child.kill());
  const finished = once(child, 'exit');
  const [profile] = await Promise.race([once(child, 'message'), finished.then(() => { throw new Error('child exited before setup'); })]);
  assert.ok(existsSync(profile));
  child.kill('SIGTERM');
  await finished;
  assert.ok(!existsSync(profile));
});
