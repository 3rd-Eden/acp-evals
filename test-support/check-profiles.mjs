import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { withSessionEnv } from '../session/persistence.mjs';

const base = process.argv[2];
assert.ok(base && base === process.env.HOME && base === process.env.CURSOR_CONFIG_DIR);
assert.deepEqual(readdirSync(base), []);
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
  await withSessionEnv(harness, false, async function outer(first) {
    await check(first);
    await assert.rejects(withSessionEnv(harness, false, async function nested(second) {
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
