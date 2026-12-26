import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';

test('overlapping reviews isolate history, preserve settings and remove the private profiles on failure', async function overlap(t) {
  const base = mkdtempSync(join(tmpdir(), 'acp-profile-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  await execa(process.execPath, [fileURLToPath(new URL('./test-support/check-profiles.mjs', import.meta.url)), base], {
    extendEnv: false,
    env: {
      HOME: base, TMPDIR: base, CURSOR_CONFIG_DIR: base, GROK_HOME: base,
      GROK_SESSION_ID: 'parent', GROK_LEADER_SOCKET: '/original/leader.sock',
      COPILOT_HOME: base, GEMINI_CLI_HOME: base, GEMINI_API_KEY: 'fixture'
    }
  });
});

test('Gemini keeps other authentication routes on their existing profile', async function gemini(t) {
  const home = mkdtempSync(join(tmpdir(), 'gemini-auth-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const module = new URL('./session/persistence.mjs', import.meta.url).href;
  const script = `
    import { sessionStrategy, withSessionEnv } from ${JSON.stringify(module)};
    const strategy = sessionStrategy('gemini', false);
    await withSessionEnv('gemini', false, env => console.log(JSON.stringify({ strategy, env })));
  `;
  async function check(env, expected = 'adapter-default') {
    const { stdout } = await execa(process.execPath, ['--input-type=module', '-e', script], {
      extendEnv: false, env: { HOME: home, GEMINI_CLI_HOME: home, ...env }
    });
    const result = JSON.parse(stdout);
    assert.equal(result.strategy, expected);
    if (expected === 'adapter-default') assert.deepEqual(result.env, {});
    else {
      assert.ok(result.env.GEMINI_CLI_HOME);
      assert.notEqual(result.env.GEMINI_CLI_HOME, home);
      assert.ok(!existsSync(result.env.GEMINI_CLI_HOME));
    }
  }

  const key = { GEMINI_API_KEY: 'fixture' };
  await Promise.all([
    check({}), check(key, 'gemini-api-key-private-profile'),
    check({ ...key, GOOGLE_GENAI_USE_VERTEXAI: 'true' }),
    check({ ...key, GOOGLE_GENAI_USE_GCA: 'true' })
  ]);
  const config = join(home, '.gemini');
  mkdirSync(config);
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } }));
  await check(key);
  rmSync(join(config, 'settings.json'));
  writeFileSync(join(config, 'oauth_creds.json'), '{}');
  await check(key);
});

test('a POSIX termination signal removes the active one-shot profile', { skip: process.platform === 'win32' }, async function termination(t) {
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
  const [profile] = await Promise.race([once(child, 'message'), finished.then(function earlyExit() { throw new Error('child exited before setup'); })]);
  assert.ok(existsSync(profile));
  child.kill('SIGTERM');
  await finished;
  assert.ok(!existsSync(profile));
});
