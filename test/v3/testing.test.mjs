import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defineConfig, defineScore, readBytes, readJson, readText, score } from 'acp-evals';
import { evaluate } from 'acp-evals/testing';

test('evaluates a reference against the active project, without sharing registration across projects', async function activeConfig(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'acp-evals-score-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(
    join(cwd, 'acp-evals.config.mjs'),
    `
    import { defineConfig, defineScore, readText } from '${import.meta.resolve('acp-evals')}'
    const parser = defineScore('uses the platform', async ({ workspace }) => {
      const file = await readText(workspace, 'tags.mjs')
      if (file.status === 'unavailable') return { status: 'unverified', reason: file.message }
      return file.status === 'ok' && file.value.includes('URLSearchParams')
    }, { id: 'parser.platform' })
    export default defineConfig({ scores: [parser] })
  `
  );
  const ref = score('parser.platform');
  const other = defineConfig({ scores: [defineScore('parser.platform', () => false)] });
  const good = { files: { 'tags.mjs': 'new URLSearchParams(query)' } };
  const results = await Promise.all([
    evaluate(ref, good, { cwd }),
    evaluate(ref, { files: { 'tags.mjs': 'query.split("&")' } }, { cwd }),
    evaluate(ref, {}, { cwd }),
    evaluate(ref, good, { config: other })
  ]);
  assert.deepEqual(
    results.map(item => item.status),
    ['passed', 'failed', 'unverified', 'failed']
  );
  await assert.rejects(evaluate(ref, {}, { config: {} }), /Unknown score.*parser.platform/);
});

test('file maps supply nested directories and byte-accurate contents through public helpers', async function fileMaps() {
  const rule = defineScore('file types', async function inspectFiles({ original, workspace, changes }) {
    const [before, after, data, bytes] = await Promise.all([
      readText(original, 'out/file'),
      readText(workspace, 'out/file'),
      readJson(workspace, 'data.json'),
      readBytes(workspace, 'other')
    ]);

    return (
      before.value === '' &&
      after.value === 'π' &&
      data.status === 'ok' &&
      data.value === null &&
      bytes.value[0] === 255 &&
      changes.find(item => item.path === 'out/file')?.kind === 'modified'
    );
  });
  const result = await evaluate(rule, {
    originalFiles: { 'out/file': '' },
    files: { 'out/file': 'π', 'data.json': 'null', other: Uint8Array.of(255) }
  });
  assert.equal(result.status, 'passed');
  await assert.rejects(evaluate(rule, { files: { '../escape': '' } }), /path/);
});

test('partial fixtures keep unavailable evidence explicit and isolate the context from mutations', async function isolatedContext() {
  const fixture = {
    agent: { id: 'luna', command: 'secret', model: 'requested' },
    turns: [{ reply: '' }],
    events: [{ nested: ['ok'] }],
    verification: { code: 0, stdout: 'verified', stderr: '' }
  };
  const inspect = defineScore(
    'evidence',
    context =>
      context.agent.confirmedModel === null &&
      !('command' in context.agent) &&
      context.reply === '' &&
      context.original === null &&
      context.workspace === null &&
      context.changes === null &&
      context.usage.cost.value === null &&
      context.activity.observations.length === 0 &&
      context.activity.workspace.observations.length === 0 &&
      Object.isFrozen(context.activity.workspace.coverage) &&
      context.activation === 'unknown' &&
      context.verification.stdout === 'verified' &&
      context.events[0].nested[0] === 'ok'
  );
  const write = defineScore('write', function modifyEvents({ events }) {
    events[0].nested[0] = 'mutated';

    return true;
  });
  const results = await Promise.all([evaluate(write, fixture), evaluate(inspect, fixture)]);
  assert.deepEqual(
    results.map(item => item.status),
    ['error', 'passed']
  );
  fixture.events[0].nested.push('still writable');
  assert.deepEqual(fixture.events[0].nested, ['ok', 'still writable']);
});
