import assert from 'node:assert/strict';
import test from 'node:test';
import { defineScore } from 'acp-evals';
import { exists, toolCalls } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

test('relabeling an async score preserves its identity and calls it once per evaluation', async function scoreIdentity() {
  let calls = 0;
  const named = defineScore(
    'ready',
    async function checkReply({ reply }) {
      calls++;

      return { pass: reply === 'ok', actual: reply, expected: 'ok', message: 'check reply', lines: [3] };
    },
    { id: 'reply.ready' }
  );
  const renamed = defineScore('answers correctly', named);
  assert.equal(calls, 0);
  assert.equal(renamed.id, named.id);
  assert.equal(defineScore('alternate', renamed, { id: 'alternate' }).id, 'alternate');
  assert.equal(defineScore('deliverable', exists('receipt')).id, exists('receipt').id);
  const pending = evaluate(renamed, { reply: '' });
  assert.ok(pending instanceof Promise);
  assert.deepEqual(await pending, {
    id: 'reply.ready',
    label: 'answers correctly',
    policy: { id: 'reply.ready' },
    status: 'failed',
    actual: '',
    expected: 'ok',
    message: 'check reply',
    lines: [3]
  });
  assert.equal(calls, 1);
});

test('measurements preserve boundaries and distinguish zero from missing data', async function thresholds() {
  const policy = { min: 0, max: 1, unit: 'calls' };
  const rules = [
    defineScore('calls', toolCalls(), policy),
    defineScore(
      'custom calls',
      ({ usage }) => usage.toolCalls.value ?? { status: 'unverified', reason: 'No usage' },
      policy
    )
  ];
  for (const rule of rules) {
    const results = await Promise.all(
      [-1, 0, 1, 2, null].map(value => evaluate(rule, { usage: { toolCalls: { value } } }))
    );
    assert.deepEqual(
      results.map(item => item.status),
      ['failed', 'passed', 'passed', 'failed', 'unverified']
    );
    assert.equal(results[1].value, 0);
    assert.equal(results[1].unit, 'calls');
    assert.equal(results[4].value, undefined);
  }
  const metric = defineScore('tokens', () => ({ value: 0, metadata: { cached: true } }), {
    reportOnly: true
  });
  const reported = await evaluate(metric);
  assert.equal(reported.status, 'reported');
  assert.equal(reported.value, 0);
  assert.deepEqual(reported.metadata, { cached: true });
});

test('rejects contradictory declarations and isolates malformed results and exceptions', async function invalidScores() {
  for (const options of [
    { min: 2, max: 1 },
    { max: NaN },
    { unit: 'seconds' },
    { min: 0, reportOnly: true }
  ]) {
    assert.throws(() => defineScore('invalid', () => 1, options));
  }
  assert.throws(() => defineScore('calls', toolCalls()), /reportOnly/);
  assert.throws(() => defineScore('invalid', exists('ok'), { max: 1 }), /requirement/);
  const invalid = [
    undefined,
    0,
    { pass: 1 },
    { pass: true, value: 1 },
    { pass: false, lines: [-1] },
    { pass: true, actual: { count: NaN } },
    { status: 'unverified', reason: ' ' }
  ];
  const results = await Promise.all([
    ...invalid.map(value => evaluate(defineScore('check', () => value))),
    evaluate(defineScore('numeric', () => Infinity, { max: 1 })),
    evaluate(defineScore('numeric', () => true, { min: 0 })),
    evaluate(
      defineScore('broken', async function reject() {
        throw new Error('bad grade');
      })
    ),
    evaluate(defineScore('healthy', () => true))
  ]);
  assert.equal(results.at(-1).status, 'passed');
  assert.equal(results.at(-2).message, 'bad grade');
  for (const result of results.slice(0, -1)) assert.equal(result.status, 'error');
});

test('honors cancellation before and during scoring, preserving completed independent results', async function cancellation() {
  let invoked = false;
  const controller = new AbortController();
  const rule = defineScore('async', async function waitForAbort({ signal }) {
    invoked = true;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));

    return true;
  });
  const skipped = await evaluate(rule, { signal: AbortSignal.abort() });
  assert.equal(skipped.status, 'cancelled');
  assert.equal(invoked, false);
  const pending = evaluate(rule, { signal: controller.signal });
  assert.equal(invoked, true);
  controller.abort();
  assert.equal((await pending).status, 'cancelled');
  assert.equal((await evaluate(exists('out'), { signal: controller.signal })).status, 'cancelled');
});
