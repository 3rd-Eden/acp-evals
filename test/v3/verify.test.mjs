import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { snapshot } from '../../src/snapshots.mjs';
import { prepareVerification, runVerification } from '../../src/verify.mjs';

const request = { base: 'final', command: ['node', 'test.mjs'], timeoutMs: 3000 };

describe('offline verifier preparation', { concurrency: true }, function offline() {
  test('keys track executable inputs across relocation and hidden edits', async function inputs(t) {
    const dir = await mkdtemp(join(tmpdir(), 'acp-verify-key-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const hidden = join(dir, 'test.mjs');
    const script = join(dir, 'app.mjs');
    await writeFile(script, 'export const value = 1');
    const original = await snapshot(dir);
    await writeFile(script, 'export const value = 2');
    const recording = { original, evidence: { workspace: await snapshot(dir) } };
    const relocated = join(dir, 'copy', 'test.mjs');
    await mkdir(join(dir, 'copy'));
    await Promise.all([hidden, relocated].map(file => writeFile(file, 'import "./app.mjs"')));
    const first = prepareVerification({ ...request, hidden }, recording);
    assert.ok(first instanceof Promise);
    const prepared = await first;
    assert.ok('key' in prepared);
    assert.match(prepared.key, /^[a-f0-9]{64}$/);
    assert.deepEqual(await prepareVerification({ ...request, hidden: relocated }, recording), prepared);
    const variants = await Promise.all(
      [
        { base: 'original' },
        { command: ['node', '--check', 'test.mjs'] },
        { stdin: 'data' },
        { timeoutMs: 3001 },
        { overlay: [{ fromFinal: 'app.mjs', to: 'checks/app.mjs' }] }
      ].map(change => prepareVerification({ ...request, hidden, ...change }, recording))
    );
    await writeFile(hidden, 'throw Error()');
    variants.push(await prepareVerification({ ...request, hidden }, recording));
    const keys = new Set([prepared.key]);
    for (const variant of variants) {
      assert.ok('key' in variant);
      assert.ok(!keys.has(variant.key));
      keys.add(variant.key);
    }

    await assert.rejects(runVerification({ ...prepared }), /locally prepared/);
    await assert.rejects(runVerification(prepared, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  });

  test('missing inputs leave the check unverified and tampered bytes stop preparation', async function missing(t) {
    const dir = await mkdtemp(join(tmpdir(), 'acp-verify-omit-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'script'), 'abc');
    const workspace = await snapshot(dir);
    const recording = { evidence: { workspace } };
    const hidden = join(dir, 'deleted');
    const overlay = [{ fromFinal: 'missing', to: 'test.mjs' }];
    assert.deepEqual(await prepareVerification({ ...request, hidden }, {}), {
      status: 'unverified',
      reason: 'Missing hidden verifier file deleted'
    });
    const cases = await Promise.all([
      prepareVerification(request, {}),
      prepareVerification({ ...request, hidden }, recording),
      prepareVerification({ ...request, overlay }, recording),
      prepareVerification(request, { evidence: { workspace: { entries: workspace.entries, bodies: {} } } })
    ]);
    for (const item of cases) {
      assert.ok('status' in item);
      assert.equal(item.status, 'unverified');
      assert.match(item.reason, /Missing/);
    }

    workspace.bodies.script = '';
    await assert.rejects(prepareVerification(request, recording), /digest mismatch/);
  });

  test('rejects link traversal, hidden aliases, overlay collisions and malformed commands', async function boundaries(t) {
    const dir = await mkdtemp(join(tmpdir(), 'acp-verify-path-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const hidden = join(dir, 'test.mjs');
    const alias = join(dir, 'alias');
    const hardlink = join(dir, 'hardlink');
    await Promise.all([
      writeFile(hidden, '1'),
      mkdir(join(dir, 'src')),
      symlink('src', join(dir, 'ref')),
      symlink('test.mjs', alias)
    ]);
    const workspace = await snapshot(dir);
    const recording = { evidence: { workspace } };
    const overlay = [{ fromFinal: 'test.mjs', to: 'ref/file' }];
    const changes = [
      { command: ['--privileged'] },
      { command: ['node', 'bad\0arg'] },
      { timeoutMs: 0 },
      { timeoutMs: 2 ** 31 },
      { env: { TOKEN: 'private' } }
    ];
    await Promise.all([
      ...changes.map(change =>
        assert.rejects(prepareVerification({ ...request, ...change }, {}), /Invalid|big|small|Unrecognized/)
      ),
      assert.rejects(
        prepareVerification({ ...request, hidden }, recording),
        /Hidden verifier file collision/
      ),
      assert.rejects(prepareVerification({ ...request, hidden: alias }, {}), /symlink/),
      assert.rejects(prepareVerification({ ...request, cwd: 'ref' }, recording), /directory/),
      assert.rejects(prepareVerification({ ...request, cwd: '../host' }, recording), /workspace path/),
      assert.rejects(prepareVerification({ ...request, overlay }, recording), /collision/),
      assert.rejects(prepareVerification({ ...request, overlay: [...overlay, ...overlay] }, {}), /Duplicate/),
      assert.rejects(
        prepareVerification({ ...request, overlay: [{ fromFinal: 'ref', to: 'other' }] }, recording),
        /regular/
      ),
      assert.rejects(
        prepareVerification(
          { ...request, overlay: [{ fromFinal: 'test.mjs', to: '../outside' }] },
          recording
        ),
        /workspace path/
      ),
      assert.rejects(
        prepareVerification({ ...request, overlay: [{ fromFinal: 'test.mjs', to: 'test.mjs' }] }, recording),
        /collision/
      )
    ]);
    await link(hidden, hardlink);
    await assert.rejects(prepareVerification({ ...request, hidden: hardlink }, {}), /hardlink/);
    await assert.rejects(
      prepareVerification(request, {
        evidence: {
          workspace: { entries: [{ kind: 'symlink', path: 'ref', target: '/tmp' }], bodies: {} }
        }
      }),
      /Unsafe snapshot symlink/
    );
  });
});
