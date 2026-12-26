import assert from 'node:assert/strict';
import test from 'node:test';
import { defineScore } from 'acp-evals';
import {
  exits,
  exists,
  onlyChanges,
  ranScript,
  readFixture,
  readReference,
  skillUsed,
  unchanged
} from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

test('an empty regular file exists, a complete empty tree fails, and missing evidence remains unverified', async function regularFiles() {
  const ordinary = defineScore(
    'deliverable',
    ({ workspace }) =>
      workspace?.entries.some(entry => entry.kind === 'file' && entry.path === 'out') ?? {
        status: 'unverified',
        reason: 'Missing final workspace'
      }
  );
  for (const rule of [ordinary, exists('out')]) {
    const results = await Promise.all(
      [{}, { files: {} }, { files: { out: '' } }, { files: { 'out/file': '' } }].map(fixture =>
        evaluate(rule, fixture)
      )
    );
    assert.deepEqual(
      results.map(item => item.status),
      ['unverified', 'failed', 'passed', 'failed']
    );
  }
  assert.throws(() => exists('/tmp/out'), /path/);
  assert.throws(() => onlyChanges(['../out']), /path/);
});

test('onlyChanges limits exact paths and permits deletion, while unchanged protects individual inputs', async function allowedChanges() {
  const originalFiles = { output: '', input: 'original' };
  const fixture = { originalFiles, files: { input: 'original' } };
  const changed = { ...fixture, files: { input: 'modified', extra: 'oops' } };
  const allowed = onlyChanges(['output']);
  assert.equal(onlyChanges(['a', 'b', 'a']).id, onlyChanges(['b', 'a']).id);
  const results = await Promise.all([
    evaluate(allowed, fixture),
    evaluate(onlyChanges([]), fixture),
    evaluate(unchanged('input'), fixture),
    evaluate(unchanged('output'), fixture),
    evaluate(unchanged('input'), changed),
    evaluate(allowed, changed),
    evaluate(allowed, { files: {} })
  ]);
  assert.deepEqual(
    results.map(item => item.status),
    ['passed', 'failed', 'passed', 'failed', 'failed', 'failed', 'unverified']
  );
  assert.deepEqual(results[5].actual, ['extra', 'input']);
});

test('an applicable bypass needs positive coverage, and a filtered rule contributes no result', async function skillRouting() {
  const bypass = skillUsed(false, { when: ['discovery'] });
  const results = await Promise.all(
    ['unknown', 'ruled_out', 'observed'].map(activation =>
      evaluate(bypass, { activation, condition: 'discovery' })
    )
  );
  assert.deepEqual(
    results.map(item => item.status),
    ['unverified', 'passed', 'failed']
  );
  assert.equal(await evaluate(bypass, { condition: 'absent' }), undefined);
});

test('reads require matching skill paths, observed success or complete coverage for every turn', async function referenceCoverage() {
  const path = 'references/release.md';
  const required = readReference(path);
  const read = { action: 'read', path, outcome: 'succeeded', lines: [3, 5], turn: 1 };
  const coverage = [1, 2].map(turn => ({ action: 'read', path, turn, complete: true }));
  const partial = { observations: [{ ...read, path: 'other/release.md' }], coverage: [coverage[0]] };
  const results = await Promise.all(
    [
      partial,
      { ...partial, coverage },
      { observations: [{ ...read, outcome: 'rejected' }], coverage },
      { observations: [{ ...read, outcome: 'started' }], coverage },
      { observations: [read] }
    ].map(activity => evaluate(required, { activity, turns: [{ prompt: 'Prepare' }, { prompt: 'Finish' }] }))
  );
  assert.deepEqual(
    results.map(item => item.status),
    ['unverified', 'failed', 'failed', 'unverified', 'passed']
  );
  assert.deepEqual(results[4].lines, [3, 5]);
});

test('fixture and skill read rules use separate evidence, even for the same path', async function fixtureReads() {
  const path = 'references/release.md';
  const observed = { action: 'read', path, outcome: 'succeeded', lines: [3, 5], turn: 1 };
  const coverage = [1, 2].map(turn => ({ action: 'read', path, turn, complete: true }));
  const read = { observations: [observed] };
  const denied = { observations: [{ ...observed, outcome: 'rejected' }], coverage };
  const rules = [
    readFixture(path),
    readFixture(path, { expected: false }),
    readReference(path),
    readReference(path, { expected: false })
  ];
  assert.equal(rules[2].id, 'readReference:' + path);
  assert.equal(new Set(rules.map(rule => rule.id)).size, 4);
  const unknown = Array(4).fill('unverified');
  for (const [activity, expected] of [
    [{ ...read, workspace: denied }, ['failed', 'passed', 'passed', 'failed']],
    [{ ...denied, workspace: read }, ['passed', 'failed', 'failed', 'passed']],
    [{ ...denied }, ['unverified', 'unverified', 'failed', 'passed']],
    [{ workspace: { coverage: [coverage[0], { ...coverage[1], path: 'release.md' }] } }, unknown],
    [{ workspace: { observations: [{ ...observed, outcome: 'unknown' }], coverage } }, unknown],
    [{ workspace: { coverage: [coverage[0], { ...coverage[1], complete: false }] } }, unknown]
  ]) {
    const results = await Promise.all(rules.map(rule => evaluate(rule, { activity, turns: [{}, {}] })));
    assert.deepEqual(
      results.map(item => item.status),
      expected
    );
    for (const result of results) if (result.status === 'failed') assert.deepEqual(result.lines, [3, 5]);
  }
  const scoped = readFixture(path, { expected: false, when: ['absent'] });
  assert.equal(await evaluate(scoped, { condition: 'present' }), undefined);
  assert.equal((await evaluate(scoped, { condition: 'absent' })).status, 'unverified');
  assert.throws(() => readFixture('../notes.txt'), /path/);
  assert.throws(() => readReference(path, { expected: 'false' }), /boolean/);
});

test('confirmed launch, observed script exit and verifier exit are separate facts', async function scriptEvidence() {
  const path = 'scripts/check.mjs';
  const launch = ranScript(path);
  const success = ranScript(path, { exitCode: 0 });
  const attempt = { action: 'execute', path, turn: 1, lines: [8], outcome: 'failed', exitCode: 1 };
  const coverage = [{ action: 'execute', path, turn: 1, complete: true }];
  const verification = { code: 0, stdout: '', stderr: '' };
  const fixture = { activity: { observations: [attempt], coverage }, verification };
  const results = await Promise.all([
    evaluate(launch, fixture),
    evaluate(success, fixture),
    evaluate(success, { activity: { observations: [{ ...attempt, exitCode: null }], coverage } }),
    evaluate(success, {
      activity: { observations: [attempt, { ...attempt, outcome: 'succeeded', exitCode: 0 }] }
    }),
    evaluate(launch, { verification }),
    evaluate(exits(0), fixture),
    evaluate(exits(1), fixture),
    evaluate(exits(0), {})
  ]);
  assert.deepEqual(
    results.map(item => item.status),
    ['passed', 'failed', 'unverified', 'passed', 'unverified', 'passed', 'failed', 'unverified']
  );
});
