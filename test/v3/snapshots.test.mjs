import assert from 'node:assert/strict';
import { chmod, link, mkdir, readdir, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { resolveSecureTempRoot } from '@openclaw/fs-safe/secure-temp-root';
import { tempWorkspace } from '@openclaw/fs-safe/temp';
import {
  changes,
  materialize,
  readBytes,
  readJson,
  readText,
  snapshot,
  validateSnapshot
} from '../../src/snapshots.mjs';

async function directory(t) {
  const temp = await tempWorkspace({
    rootDir: resolveSecureTempRoot({ fallbackPrefix: 'acp-evals-tests' }),
    prefix: 'eval-tree-'
  });
  t.after(() => temp.cleanup());

  return temp.dir;
}

test('reads survive relocation, preserve empty values and distinguish unavailable evidence', async function portableReads(t) {
  const [dir, copy] = await Promise.all([directory(t), directory(t)]);
  await Promise.all([
    writeFile(join(dir, 'binary'), Buffer.from([0, 255])),
    writeFile(join(dir, 'empty'), ''),
    writeFile(join(dir, '__proto__'), 'null'),
    mkdir(join(dir, 'folder')),
    symlink('empty', join(dir, 'alias'))
  ]);
  const stored = JSON.parse(JSON.stringify(await snapshot(dir)));
  await materialize(stored, copy);
  assert.deepEqual(changes(stored, await snapshot(copy)), []);
  assert.deepEqual(
    stored.entries.map(entry => entry.path),
    ['__proto__', 'alias', 'binary', 'empty', 'folder']
  );

  const text = readText(stored, 'empty');
  assert.ok(text instanceof Promise);
  assert.deepEqual(await text, { status: 'ok', value: '' });
  assert.deepEqual(await readJson(stored, '__proto__'), { status: 'ok', value: null });
  assert.equal((await readJson(stored, 'empty')).status, 'invalid');
  assert.equal((await readText(stored, 'alias')).status, 'wrong-type');
  assert.equal((await readBytes(stored, 'folder')).status, 'wrong-type');
  assert.equal((await readText(stored, 'unknown')).status, 'missing');
  assert.equal((await readText(null, 'unknown')).status, 'unavailable');
  const bytes = await readBytes(stored, 'binary');
  bytes.value.fill(7);
  assert.deepEqual([...(await readBytes(stored, 'binary')).value], [0, 255]);

  delete stored.bodies.empty;
  assert.equal((await readJson(stored, 'empty')).status, 'unavailable');
  assert.throws(() => validateSnapshot(stored), /Missing snapshot body/);
  validateSnapshot(stored, { allowMissing: true });
  assert.deepEqual(changes(stored, await snapshot(copy)), []);
});

test('net changes preserve executable state, moves, directory markers and literal link targets', async function changesInCopy(t) {
  const [dir, copy] = await Promise.all([directory(t), directory(t)]);
  await Promise.all([
    writeFile(join(dir, 'AGENTS.md'), 'before'),
    writeFile(join(dir, 'check'), 'script', { mode: 0o700 }),
    writeFile(join(dir, 'moved'), 'text'),
    mkdir(join(dir, 'empty')),
    symlink('check', join(dir, 'link'))
  ]);
  const original = await snapshot(dir);
  await materialize(original, copy);
  assert.deepEqual(changes(original, await snapshot(copy)), []);
  await Promise.all([
    chmod(join(copy, 'check'), 0o600),
    rename(join(copy, 'moved'), join(copy, 'new')),
    unlink(join(copy, 'link')),
    unlink(join(copy, 'AGENTS.md'))
  ]);
  await Promise.all([mkdir(join(copy, 'AGENTS.md')), symlink('./check', join(copy, 'link'))]);
  const final = await snapshot(copy);
  const diff = changes(original, final);
  assert.deepEqual(
    diff.map(({ path, kind }) => [path, kind]),
    [
      ['AGENTS.md', 'modified'],
      ['check', 'modified'],
      ['link', 'modified'],
      ['moved', 'deleted'],
      ['new', 'created']
    ]
  );
  assert.equal(diff[0].before.kind, 'file');
  assert.equal(diff[0].after.kind, 'directory');
  assert.equal(diff[1].before.executable, true);
  assert.equal(diff[1].after.executable, false);
  assert.equal(diff[2].after.target, './check');
  assert.ok(Object.isFrozen(diff) && Object.isFrozen(diff[2]) && Object.isFrozen(diff[2].after));
  assert.equal(changes(null, final), null);
  assert.deepEqual(changes(original, await snapshot(dir)), []);
});

test('corrupt bodies, unsafe paths and forged manifests cannot be staged', async function invalidManifest(t) {
  const [dir, copy] = await Promise.all([directory(t), directory(t)]);
  await writeFile(join(dir, 'data'), 'value');
  const tree = await snapshot(dir);
  await assert.rejects(materialize(tree, dir), /fresh empty/);
  const [entry] = tree.entries;
  for (const path of ['../data', '.', 'a/../data', '/data', 'c:/data', 'a\\b', 'a\0b', 'a//b', '']) {
    await assert.rejects(readBytes(tree, path), /Invalid workspace path/);
    await assert.rejects(
      materialize({ entries: [{ ...entry, path }], bodies: { [path]: tree.bodies.data } }, copy)
    );
  }
  for (const entries of [
    [entry, entry],
    [entry, { kind: 'directory', path: 'data/sub' }],
    [{ kind: 'other', path: 'special' }]
  ]) {
    await assert.rejects(materialize({ ...tree, entries }, copy));
  }
  tree.bodies.data = Buffer.from('other').toString('base64');
  await assert.rejects(readBytes(tree, 'data'), /digest mismatch/);
  await assert.rejects(materialize(tree, copy), /digest mismatch/);
  assert.deepEqual(await readdir(copy), []);
});

test('capture rejects hard links and links traversing another link before a parent component', async function escapingLinks(t) {
  const [dir, outside] = await Promise.all([directory(t), directory(t)]);
  await writeFile(join(outside, 'private'), 'secret');
  await link(join(outside, 'private'), join(dir, 'alias'));
  await assert.rejects(snapshot(dir), /hard.?link/i);
  await unlink(join(dir, 'alias'));
  await mkdir(join(dir, 'nested'));
  await symlink('../nested', join(dir, 'nested', 'alias'));
  await symlink('nested/alias/../../private', join(dir, 'escape'));
  await assert.rejects(snapshot(dir), /Unsafe snapshot symlink/);
  await unlink(join(dir, 'escape'));
  await symlink(join(outside, 'private'), join(dir, 'escape'));
  await assert.rejects(snapshot(dir), /Unsafe snapshot symlink/);
});
