import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { capture } from '../../src/capture.mjs';
import { plan } from '../../src/plan.mjs';
import { changes, readText } from '../../src/snapshots.mjs';
import {
  describeBundle,
  getReceipt,
  grades,
  makeBundle,
  promote,
  readBundle,
  readRecording,
  saveFailure,
  saveGrade,
  saveReceipt,
  saveRecording,
  selectRecording,
  writeBundle
} from '../../src/store.mjs';
import { project } from './plan-project.mjs';

const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));
const receipt = { key: 'hidden-a', verification: { code: 1, stdout: 'checks ran', stderr: 'wrong output' } };
const command = `"${process.execPath}" "${peer}"`;
const suite = `import {agent,instructions,scenario,defineScore} from 'acp-evals'
export default instructions('./AGENTS.md',[scenario('prepare',{
  id:'prepare', fixtures:'./data'
},[agent('luna',[defineScore('ready',({reply})=>reply==='ready')])])])`;
const files = {
  'AGENTS.md': 'Sort lines',
  'data/original.txt': 'before',
  'acp-evals.config.mjs': `export default {agents:{luna:{harness:"local",model:"fixture",command:${JSON.stringify(command)}}}}`,
  'case.acp-evals.mjs': suite
};

async function setup(t, scenario) {
  const { cwd, write } = await project(t, files);
  if (scenario) {
    const file = join(cwd, 'session.json');
    await Promise.all([
      write('session.json', JSON.stringify(scenario)),
      write(
        'acp-evals.config.mjs',
        `export default {agents:{luna:{harness:"local",model:"fixture",command:${JSON.stringify(command + ' "--scenario=' + file + '"')}}}}`
      )
    ]);
  }
  const {
    trials: [trial]
  } = await plan({ cwd });
  const evidence = await capture(trial);

  return { cwd, write, root: join(cwd, '.acp-evals'), trial, evidence };
}

describe('private recordings', { concurrency: true }, function cases() {
  test('keeps failures and fresh attempts while grades and receipts follow the observation', async function attempts(t) {
    const { cwd, root, trial, evidence, write } = await setup(t);
    const selection = selectRecording(root, trial);
    assert.ok(selection instanceof Promise);
    assert.equal((await selection).status, 'missing');
    assert.equal(existsSync(root), false);
    const error = Object.assign(new Error('private command'), {
      usage: evidence.usage,
      metadata: { promptsStarted: 1 }
    });
    await saveFailure(root, trial, error);
    const failed = await selectRecording(root, trial);
    assert.equal(failed.status, 'missing');
    assert.deepEqual(failed.history[0].usage, evidence.usage);
    assert.equal(JSON.stringify(failed).includes('private command'), false);
    const first = await saveRecording(root, trial, evidence);
    assert.equal(first.attempt, 2);
    assert.equal(first.repeat, 1);
    const firstGrade = { rule: 'ready', status: 'failed' };
    const regrade = { rule: 'ready', status: 'passed' };
    const [fresh] = await Promise.all([
      saveRecording(root, trial, evidence),
      saveReceipt(root, first, receipt),
      saveGrade(root, first, firstGrade)
    ]);
    const result = await selectRecording(root, trial);
    assert.deepEqual(result.recording, first);
    assert.deepEqual(
      result.history.map(item => [item.attempt, item.status, item.selected]),
      [
        [1, 'failed', false],
        [2, 'complete', true],
        [3, 'complete', false]
      ]
    );
    assert.deepEqual((await selectRecording(root, trial, { id: fresh.id })).recording, fresh);
    await promote(root, fresh.id);
    assert.deepEqual((await selectRecording(root, trial)).recording, fresh);
    await saveGrade(root, first, regrade);
    assert.deepEqual(await grades(root, first), [firstGrade, regrade]);
    assert.deepEqual(await grades(root, fresh), []);
    assert.deepEqual(await getReceipt(root, first, 'hidden-a'), receipt);
    assert.equal(await getReceipt(root, fresh, 'hidden-a'), null);
    assert.equal(await getReceipt(root, first, 'hidden-b'), null);
    await assert.rejects(
      saveReceipt(root, first, { ...receipt, verification: { ...receipt.verification, code: 0 } }),
      /conflicting/i
    );

    await write('AGENTS.md', 'Sort by length');
    const {
      trials: [changed]
    } = await plan({ cwd });
    const stale = await selectRecording(root, changed);
    assert.equal(stale.status, 'stale');
    assert.match(stale.reason, /staged files/);
    assert.deepEqual(
      stale.history.map(item => item.selected),
      [false, false, true]
    );
    assert.deepEqual(await readRecording(root, first.id), first);
    const historical = await makeBundle(root, [first]);
    assert.equal((await selectRecording(root, trial, { bundle: historical })).recording.id, first.id);
    assert.equal(
      (await selectRecording(root, trial, { bundle: historical, id: fresh.id })).status,
      'missing'
    );
    assert.deepEqual(
      historical.grades.map(result => result.grade),
      [firstGrade, regrade]
    );
    assert.equal((await selectRecording(root, trial)).recording.id, fresh.id);
  });

  test('serializes competing writes and retains both attempts and their grades', async function contention(t) {
    const { root, trial, evidence } = await setup(t);
    const attempts = await Promise.all([
      saveRecording(root, trial, evidence),
      saveRecording(root, trial, evidence)
    ]);
    const { recording, history } = await selectRecording(root, trial);
    assert.deepEqual(
      history.map(item => item.selected),
      [true, false]
    );
    assert.deepEqual(new Set(history.map(item => item.id)), new Set(attempts.map(item => item.id)));
    assert.equal(recording.attempt, 1);
    await Promise.all([
      saveGrade(root, recording, { revision: 'a' }),
      saveGrade(root, recording, { revision: 'b' })
    ]);
    assert.deepEqual((await grades(root, recording)).map(item => item.revision).sort(), ['a', 'b']);
  });

  test('relocates the same reviewed evidence without executing bundled code or writing to the destination', async function portable(t) {
    const { cwd, root, trial, evidence } = await setup(t);
    const target = await project(t, files);
    const marker = join(target.cwd, 'executed');
    const source = `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)},"unsafe")`;
    const content = Buffer.from(source);
    evidence.workspace.entries.push({
      path: 'side-effect.mjs',
      kind: 'file',
      digest: hash('sha256', content),
      executable: true
    });
    evidence.workspace.bodies['side-effect.mjs'] = content.toString('base64');
    const recording = await saveRecording(root, trial, evidence);
    await saveReceipt(root, recording, receipt);
    const bundle = await makeBundle(root, [recording]);
    const file = join(cwd, 'case.acp-bundle');
    await writeBundle(file, bundle);
    await assert.rejects(writeBundle(file, bundle), /exists/);
    if (process.platform !== 'win32') assert.equal((await lstat(file)).mode & 0o777, 0o600);
    assert.ok((await readFile(file, 'utf8')).endsWith('\n'));
    const moved = join(target.cwd, 'case.acp-bundle');
    await rename(file, moved);
    const loaded = await readBundle(moved);
    assert.ok(Object.isFrozen(loaded.recordings[0].evidence.events));
    const description = await describeBundle(loaded);
    assert.deepEqual(description.recordings[0].prompts, ['prepare']);
    assert.equal(description.recordings[0].workspace.at(-1).text, source);
    assert.match(description.warnings.join(' '), /private data/);
    const {
      trials: [other]
    } = await plan({ cwd: target.cwd });
    const elsewhere = join(target.cwd, '.acp-evals');
    const result = await selectRecording(elsewhere, other, { bundle: loaded });
    assert.deepEqual(result.recording, recording);
    assert.deepEqual(await getReceipt(elsewhere, result.recording, receipt.key, { bundle: loaded }), receipt);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(elsewhere), false);
  });

  test('records missing bodies on both endpoints, retaining digests and raw observations', async function omissions(t) {
    const { cwd, root, trial, evidence } = await setup(t, {
      read: 'original.txt',
      files: { 'original.txt': 'after', 'empty.txt': '' },
      updates: [
        {
          sessionUpdate: 'tool_call',
          kind: 'execute',
          toolCallId: 'private',
          status: 'completed',
          title: 'example',
          rawInput: {
            argv: ['read', 'original.txt'],
            env: { PASSWORD: 'never export' },
            token: 'never export'
          },
          rawOutput: { value: 'before' }
        }
      ]
    });
    const create = evidence.events.find(event => event.method === 'session/new');
    evidence.metadata.profile = 'never export';
    evidence.metadata.source = 'archived';
    evidence.metadata.originalAttempt = 4;
    const record = await saveRecording(root, trial, evidence);
    const json = JSON.stringify(record);
    for (const text of ['never export', cwd, create.params.cwd, process.execPath])
      assert.ok(!json.includes(text));
    assert.equal(record.evidence.metadata.originalAttempt, 4);
    assert.equal(record.evidence.metadata.source, 'archived');
    assert.equal(
      record.evidence.events.find(event => event.method === 'session/new').params.cwd,
      '<workspace>'
    );
    await assert.rejects(makeBundle(root, [record], { omit: ['../outside'] }), /path/i);
    await assert.rejects(makeBundle(root, [record], { omit: ['typo'] }), /unknown file/i);
    const data = await makeBundle(root, [record], { omit: ['original.txt'] });
    const path = join(cwd, 'redacted.acp-bundle');
    await writeBundle(path, data);
    const bundle = await readBundle(path);
    const { recording } = await selectRecording(root, trial, { bundle });
    assert.deepEqual(bundle.omissions, [
      { recordingId: record.id, tree: 'original', path: 'original.txt' },
      { recordingId: record.id, tree: 'workspace', path: 'original.txt' }
    ]);
    const {
      original,
      evidence: { workspace }
    } = recording;
    for (const tree of [original, workspace])
      assert.equal((await readText(tree, 'original.txt')).status, 'unavailable');
    assert.deepEqual(await readText(workspace, 'empty.txt'), { status: 'ok', value: '' });
    assert.deepEqual(
      changes(original, workspace).map(({ path, kind }) => [path, kind]),
      [
        ['empty.txt', 'created'],
        ['original.txt', 'modified']
      ]
    );
    assert.deepEqual(await readText((await readRecording(root, record.id)).original, 'original.txt'), {
      status: 'ok',
      value: 'before'
    });
    const preview = await describeBundle(bundle);
    assert.match(preview.warnings.join(' '), /copies may remain/i);
    assert.deepEqual(
      preview.recordings[0].activity.workspace.observations.map(item => [item.action, item.path]),
      [['read', 'original.txt']]
    );
    const call = preview.recordings[0].calls.at(-1);
    assert.deepEqual(call.input.argv, ['read', 'original.txt']);
    assert.equal(call.output.value, 'before');
  });

  test('rejects tampering and undeclared omissions even with a recomputed envelope', async function corruption(t) {
    const { cwd, root, trial, evidence } = await setup(t);
    const record = await saveRecording(root, trial, evidence);
    await saveReceipt(root, record, receipt);
    const bundle = await makeBundle(root, [record]);
    const path = join(cwd, 'damaged.acp-bundle');
    bundle.receipts[0].receipt.verification.code = 0;
    await writeFile(path, JSON.stringify(bundle));
    await assert.rejects(readBundle(path), /integrity/i);
    const { integrity, ...payload } = bundle;
    bundle.integrity = hash('sha256', JSON.stringify(payload));
    await writeFile(path, JSON.stringify(bundle));
    await assert.rejects(readBundle(path), /integrity/i);
    const derivative = await makeBundle(root, [record], { omit: ['original.txt'] });
    const { integrity: prior, ...unmarked } = { ...derivative, omissions: [] };
    await writeFile(
      path,
      JSON.stringify({ ...unmarked, integrity: hash('sha256', JSON.stringify(unmarked)) })
    );
    await assert.rejects(readBundle(path), /omissions/);

    const { integrity: outer, ...changed } = await makeBundle(root, [record]);
    const { integrity: inner, ...capture } = changed.recordings[0];
    capture.evidence.activity.workspace.coverage[0].path = 'not-staged.txt';
    changed.recordings[0] = { ...capture, integrity: hash('sha256', JSON.stringify(capture)) };
    await writeFile(path, JSON.stringify({ ...changed, integrity: hash('sha256', JSON.stringify(changed)) }));
    await assert.rejects(readBundle(path), /staged files/);

    const files = await readdir(root);
    for (const file of files) {
      if (process.platform !== 'win32') assert.equal((await lstat(join(root, file))).mode & 0o077, 0);
      const data = JSON.parse(await readFile(join(root, file), 'utf8'));
      if (data.id !== record.id) continue;
      data.evidence.reply = 'edited';
      await writeFile(join(root, file), JSON.stringify(data));
    }
    await assert.rejects(selectRecording(root, trial), /integrity/i);
  });

  test('blocks linked destinations and credential files while allowing explicit omission', async function privateInputs(t) {
    const { cwd, root, trial, evidence } = await setup(t, { files: { '.codex/auth.json': 'sensitive' } });
    const linked = join(cwd, 'link');
    await symlink(cwd, linked, 'junction');
    await assert.rejects(saveRecording(linked, trial, evidence), /symlink/);
    const record = await saveRecording(root, trial, evidence);
    const path = join(cwd, 'out.acp-bundle');
    const bundle = await makeBundle(root, [record]);
    await assert.rejects(writeBundle(path, bundle), /credentials/);
    assert.equal(existsSync(path), false);
    const redacted = await makeBundle(root, [record], { omit: ['.codex/auth.json'] });
    await assert.rejects(writeBundle(join(linked, 'out.acp-bundle'), redacted), /directory/);
    await writeBundle(path, redacted);
    const alias = join(cwd, 'alias.acp-bundle');
    await symlink(path, alias);
    await assert.rejects(readBundle(alias), /symlink/);
    assert.deepEqual(await readBundle(path), redacted);
  });
});
