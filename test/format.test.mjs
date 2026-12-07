import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gradeTrial } from '../index.mjs';
import { captureTrial } from '../test-support/capture.mjs';

test('grading restores an omitted empty workspace without adding any files', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-empty-workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await captureTrial({ root, name: 'empty' });
  const workspace = join(result, 'workspace');
  rmSync(workspace, { recursive: true });
  const grade = await gradeTrial(result, {
    empty: ({ workspace }) => assert.deepEqual(readdirSync(workspace), []),
  });
  assert.equal(grade.passed, true);
  assert.equal(existsSync(workspace), false);
});

test('missing empty directory chains restore in the grader copy without masking altered files or symlink parents', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-empty-workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await captureTrial({
    root, name: 'nested', directories: ['output/empty'], files: { answer: '42' },
    links: { 'empty-link': 'output/empty' },
  });
  const workspace = join(result, 'workspace');
  const output = join(workspace, 'output');
  rmSync(output, { recursive: true });
  const checks = {
    restored: ({ workspace }) => {
      assert.deepEqual(readdirSync(join(workspace, 'output', 'empty')), []);
      assert.deepEqual(readdirSync(join(workspace, 'empty-link')), []);
      assert.equal(readFileSync(join(workspace, 'answer'), 'utf8'), '42');
    },
  };
  assert.equal((await gradeTrial(result, checks)).passed, true);
  assert.equal(existsSync(output), false);

  symlinkSync(root, output);
  await assert.rejects(gradeTrial(result, checks), /recorded directory has a different type/);
  assert.equal(existsSync(join(root, 'empty')), false);
  unlinkSync(output);
  rmSync(join(workspace, 'answer'));
  await assert.rejects(gradeTrial(result, checks), /saved evidence has changed/);
});
