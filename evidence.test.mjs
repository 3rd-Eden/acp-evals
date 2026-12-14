import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { decodeTranscript } from 'sumo/transcript/acp';
import fs, { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { suite as agentSuite } from './examples/agent-task.eval.mjs';
import { receiptCase } from './examples/receipt.eval.mjs';
import { suite as releaseSuite } from './examples/release.eval.mjs';
import { nearbyCase, skillCase, suite as skillSuite } from './examples/skill.eval.mjs';
import { suite as recordedReceiptSuite } from './examples/snapshots/grok-4.7/receipt.eval.mjs';
import { buildReport, compareArms, exitStatus, gradeTrial, inspectGrade, planSuite, readTelemetry, readToolCalls, replaySuite, SetupError, skillActivation } from './index.mjs';
import { evaluateGates } from './report.mjs';
import { sealRecording, readVerifiedRecording } from './recording.mjs';
import { SUITE_WRITER_LOCK } from './results.mjs';
import { gradeSuiteResults } from './suite.mjs';
import { captureTrial } from './test-support/capture.mjs';

const fragments = join(import.meta.dirname, 'test-support/protocol-fragments');
const heldOut = join(import.meta.dirname, 'examples/fixtures/held-out.csv');
const receiptSnapshot = join(import.meta.dirname, 'examples/snapshots/grok-4.7/receipt');
const jsonl = events => events.map(event => JSON.stringify({ jsonrpc: '2.0', ...event })).join('\n') + '\n';
const RATES = {
  source: 'fixture-rates',
  date: '2026-12-06',
  currency: 'USD',
  per: 1_000_000,
  models: { cheap: { input: 3, output: 6, cached: 0.5 } },
};

function stage(root, name, fragment, options = {}) {
  const result = join(root, name);
  mkdirSync(join(result, 'workspace'), { recursive: true });
  copyFileSync(join(fragments, fragment), join(result, 'events.jsonl'));
  writeFileSync(join(result, 'run.json'), JSON.stringify({
    process_exit: options.exitCode ?? 0,
    terminal_status: options.terminal ?? 'completed',
    elapsed_seconds: options.elapsed ?? 1,
    model_requested: options.model ?? 'cheap',
    mode: options.mode ?? 'absent',
    harness: join(root, 'missing-adapter'),
  }));
  for (const [path, body] of Object.entries(options.workspace ?? {})) {
    const file = join(result, 'workspace', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
  for (const [path, source] of Object.entries(options.files ?? {})) {
    const file = join(result, 'workspace', path);
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(source, file);
  }
  return result;
}

function cell({ caseId, model, mode, result, repeat = 1, attempts }) {
  return {
    case_id: caseId,
    harness: 'local',
    model,
    mode,
    repeat,
    result,
    attempts: attempts ?? [{ attempt: 1, result }],
  };
}

test('grading a legacy recording recovers the revision comparison settings offline', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-legacy-context-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(receiptSnapshot, root, { recursive: true });
  const filter = { modes: ['present'] };
  const [planned] = planSuite(recordedReceiptSuite, { resultRoot: root, filter }).cells.filter(cell => cell.selected);
  const { cells } = await gradeSuiteResults(recordedReceiptSuite, { resultRoot: root, filter });
  const saved = cells.find(cell => cell.id === planned.id).attempts.at(-1);
  assert.equal(saved.comparison_fingerprint, undefined);
  const historicalSettings = {
    ...recordedReceiptSuite,
    configurations: recordedReceiptSuite.configurations.map(config => ({ ...config, persistSession: true })),
  };
  const historical = planSuite(historicalSettings, { resultRoot: root, filter }).cells.find(cell => cell.id === planned.id);
  assert.equal(saved.grade.comparison_fingerprint, historical.attempts[0].comparison_fingerprint);
  assert.notEqual(saved.grade.comparison_fingerprint, planned.attempts[0].comparison_fingerprint);
  assert.match(saved.grade.comparison_fingerprint, /^[0-9a-f]{64}$/);
});

test('recorded usage matches the hand-calculated totals', t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repeated = readTelemetry(stage(root, 'repeat', 'repeat-tools.jsonl', { elapsed: 2.5 }), { prices: RATES });
  assert.equal(repeated.duration.value, 2.5);
  assert.equal(repeated.duration.unit, 's');
  assert.equal(repeated.duration.provenance.source, 'run.json');
  assert.equal(repeated.user_prompts.value, 1);
  assert.equal(repeated.user_prompts.unit, 'count');
  assert.equal(repeated.tool_calls.value, 2);
  assert.equal(repeated.tool_calls.unit, 'count');
  assert.equal(repeated.tool_calls.provenance.aggregate, 'toolCallId');
  assert.equal(repeated.model_calls.value, 1);
  assert.equal(repeated.model_calls.unit, 'count');
  assert.equal(repeated.input_tokens.value, 20);
  assert.equal(repeated.input_tokens.unit, 'tokens');
  assert.equal(repeated.output_tokens.value, 8);
  assert.equal(repeated.cached_tokens.value, 4);
  assert.equal(repeated.context.used, 120);
  assert.equal(repeated.context.size, 1000);
  assert.equal(repeated.context.unit, 'tokens');
  assert.equal(repeated.context.provenance.aggregate, 'snapshot');
  assert.equal(repeated.cost.value, 1);
  assert.equal(repeated.cost.currency, 'USD');
  assert.equal(repeated.cost.unit, 'USD');
  assert.equal(repeated.cost.provenance.kind, 'reported');

  const missing = readTelemetry(stage(root, 'missing', 'missing-usage.jsonl'));
  assert.equal(missing.input_tokens.value, null);
  assert.equal(missing.output_tokens.value, null);
  assert.equal(missing.cached_tokens.value, null);
  assert.equal(missing.tool_calls.value, null);
  assert.equal(missing.model_calls.value, null);
  assert.equal(missing.cost.value, null);
  assert.equal(missing.context.used, 50);
  assert.equal(missing.context.size, 2000);
  assert.equal(missing.user_prompts.value, 1);

  const zeros = readTelemetry(stage(root, 'zero', 'explicit-zero.jsonl', { elapsed: 0 }));
  for (const key of ['duration', 'tool_calls', 'model_calls', 'input_tokens', 'output_tokens', 'cached_tokens']) {
    assert.equal(zeros[key].value, 0);
    assert.equal(typeof zeros[key].value, 'number');
  }
  assert.equal(zeros.cost.value, 0);
  assert.equal(zeros.context.used, 0);
  assert.equal(zeros.peak_context_used.value, 0);
  assert.equal(zeros.context.size, 8000);

  const cumulative = readTelemetry(stage(root, 'cumulative', 'cumulative.jsonl'));
  assert.equal(cumulative.input_tokens.value, 30);
  assert.equal(cumulative.output_tokens.value, 12);
  assert.equal(cumulative.cached_tokens.value, 5);
  assert.equal(cumulative.model_calls.value, 2);
  assert.equal(cumulative.context.used, 250);
  assert.equal(cumulative.context.size, 4000);
  assert.equal(cumulative.cost.value, 2);
  assert.equal(cumulative.input_tokens.provenance.aggregate, 'final');
  assert.notEqual(cumulative.input_tokens.value, 40);
  assert.notEqual(cumulative.context.used, 350);
  assert.notEqual(cumulative.cost.value, 3);

  const deltas = readTelemetry(stage(root, 'deltas', 'deltas.jsonl'));
  assert.equal(deltas.input_tokens.value, 17);
  assert.equal(deltas.output_tokens.value, 4);
  assert.equal(deltas.cached_tokens.value, 2);
  assert.equal(deltas.model_calls.value, 2);
  assert.equal(deltas.context.used, 90);
  assert.equal(deltas.cost.value, null);
  assert.equal(deltas.input_tokens.provenance.aggregate, 'sum');
  assert.notEqual(deltas.context.used, 170);

  const mixed = readTelemetry(stage(root, 'mixed', 'mixed-currency.jsonl'));
  assert.equal(mixed.cost.value, null);
  assert.deepEqual(mixed.cost.entries, [{ value: 1, currency: 'USD' }, { value: 2, currency: 'EUR' }]);
  assert.equal(mixed.cost.provenance.kind, 'incompatible');

  const unpriced = readTelemetry(stage(root, 'estimate-plain', 'estimate-usage.jsonl'));
  assert.equal(unpriced.cost.value, null);
  assert.equal(unpriced.cached_tokens.value, 0);
  const estimated = readTelemetry(stage(root, 'estimate', 'estimate-usage.jsonl'), { prices: RATES });
  assert.equal(estimated.cost.value, 6);
  assert.deepEqual(estimated.cost.provenance, {
    kind: 'estimate', source: 'fixture-rates', date: '2026-12-06', currency: 'USD', model: 'cheap',
  });
  const other = readTelemetry(stage(root, 'other-model', 'estimate-usage.jsonl', { model: 'other' }), { prices: RATES });
  assert.equal(other.cost.value, null);

  const incompatible = readTelemetry(stage(root, 'incompatible', 'incompatible.jsonl'));
  assert.equal(incompatible.input_tokens.value, null);
  assert.equal(incompatible.input_tokens.provenance.kind, 'incompatible');
  assert.equal(incompatible.cost.value, 1);
});

test('turn completion usage is read when no usage_update is present', t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-turn-usage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = join(root, 'grok');
  mkdirSync(result, { recursive: true });
  writeFileSync(join(result, 'run.json'), JSON.stringify({ elapsed_seconds: 6.69, model_confirmed: 'grok-4.7' }));
  writeFileSync(join(result, 'events.jsonl'), jsonl([
    { id: 3, method: 'session/prompt', params: { sessionId: 's1', prompt: [] } },
    { method: '_x.ai/session_notification', params: { update: { sessionUpdate: 'response_completed', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, reasoning_tokens: 0 } } } },
    { method: '_x.ai/session_notification', params: { update: { sessionUpdate: 'turn_completed', usage: { inputTokens: 18676, outputTokens: 113, cachedReadTokens: 2560, modelCalls: 1 } } } },
    { id: 3, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 18676, outputTokens: 113, cachedReadTokens: 2560, modelCalls: 1 } } } },
  ]));
  const usage = readTelemetry(result);
  assert.equal(usage.input_tokens.value, 18676);
  assert.equal(usage.output_tokens.value, 113);
  assert.equal(usage.cached_tokens.value, 2560);
  assert.equal(usage.model_calls.value, 1);
  assert.equal(usage.model_calls.provenance.source, 'result._meta.usage');
  assert.equal(usage.cost.value, null);
  assert.equal(usage.cost.provenance.kind, 'unavailable');
});

test('ACP prompt result usage is paired to its prompt request', t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-prompt-result-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = join(root, 'trial');
  mkdirSync(result, { recursive: true });
  writeFileSync(join(result, 'events.jsonl'), jsonl([
    { id: 8, method: 'session/prompt', params: { sessionId: 's1', prompt: [] } },
    { id: 9, method: 'session/cancel', params: { sessionId: 's1' } },
    { id: 9, result: { usage: { inputTokens: 999 } } },
    { id: 8, result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 3, cachedReadTokens: 4 } } },
  ]));
  const usage = readTelemetry(result);
  assert.equal(usage.input_tokens.value, 12);
  assert.equal(usage.output_tokens.value, 3);
  assert.equal(usage.cached_tokens.value, 4);
  assert.equal(usage.input_tokens.provenance.source, 'result.usage');
});

test('peak context keeps the largest occupancy observed before compaction', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-evals-peak-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const save = snapshots => writeFileSync(join(dir, 'events.jsonl'), jsonl(snapshots.map(snapshot => ({
    method: 'session/update', params: { update: { sessionUpdate: 'usage_update', ...snapshot } },
  }))));
  save([{ size: 8000, inputTokens: 14000 }]);
  assert.equal(readTelemetry(dir).peak_context_used.value, null);
  save([{ used: 4000 }, { used: 7200 }, { size: 8000 }, { used: 1900 }]);
  const telemetry = readTelemetry(dir);
  assert.equal(telemetry.context.used, 1900);
  assert.equal(telemetry.peak_context_used.value, 7200);
  assert.equal(telemetry.peak_context_used.unit, 'tokens');
  assert.equal(telemetry.peak_context_used.provenance.aggregate, 'max');
});

test('skill activation follows tool reads and ignores the prompt and the artifact', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-activation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const observed = skillActivation(stage(root, 'observed', 'repeat-tools.jsonl'), { skill: '.agents/skills/summarize' });
  assert.equal(observed.status, 'observed');
  assert.equal(observed.event.line, 2);
  assert.equal(observed.event.tool_call_id, 'call-1');
  assert.match(observed.event.path, /SKILL\.md$/);

  const ruledOut = skillActivation(stage(root, 'ruled', 'baseline-effort.jsonl'), { skill: '.agents/skills/summarize/SKILL.md', completeReadCoverage: true });
  assert.equal(ruledOut.status, 'ruled_out');
  assert.equal(ruledOut.event, null);

  const requested = stage(root, 'requested', 'explicit-prompt.jsonl', {
    mode: 'explicit',
    files: { 'input.csv': heldOut },
    workspace: { 'summary.txt': 'total 42\n' },
  });
  await assert.rejects(gradeTrial(requested, skillCase.checks), /invalid trial recording/);
  assert.equal(skillActivation(requested, { skill: '.agents/skills/summarize' }).status, 'unknown');
});

test('skill activation ignores failed reads and isolates duplicate tool IDs by session', t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-activation-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = join(root, 'trial');
  mkdirSync(join(result, 'workspace', '.agents', 'skills', 'summarize'), { recursive: true });
  writeFileSync(join(result, 'events.jsonl'), jsonl([
    { method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'same', kind: 'read', status: 'pending', rawInput: { path: '.agents/skills/summarize/SKILL.md' } } } },
    { method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call', toolCallId: 'same', kind: 'read', status: 'completed', rawInput: { path: '.agents/skills/summarize/SKILL.md' }, rawOutput: { error: 'read failed' } } } },
    { method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'same', status: 'failed' } } },
  ]));
  assert.equal(skillActivation(result, { skill: '.agents/skills/summarize' }).status, 'unknown');
});

const updateFor = (sessionId, update) => ({ method: 'session/update', params: { sessionId, update } });
const messageFor = (sessionId, text) => updateFor(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const skillRead = { sessionUpdate: 'tool_call', toolCallId: 'read', kind: 'read', title: 'read', rawInput: { path: 'skill/SKILL.md' } };
const coverage = { skill: 'skill', completeReadCoverage: true };
const directRead = { id: 8, method: 'fs/read_text_file', params: { sessionId: 'a', path: skillRead.rawInput.path } };
const directReply = { id: 8, result: { content: 'instructions' } };

function recordedTurn(t, { before = [], during, after = [], completion = {} }) {
  const result = mkdtempSync(join(tmpdir(), 'acp-evals-turn-'));
  t.after(() => rmSync(result, { recursive: true, force: true }));
  const cwd = join(result, 'workspace');
  mkdirSync(cwd);
  const text = receiptCase.prompt;
  writeFileSync(join(result, 'prompt.txt'), text);
  writeFileSync(join(result, 'run.json'), JSON.stringify({
    task: receiptCase.id, mode: 'present', model_requested: 'fixture', model_confirmed: null,
    harness: 'fixture', workspace_path: cwd, protocol_version: 1, stop_reason: 'end_turn',
    terminal_status: 'completed', transport_exit: 0, process_exit: 0,
  }));
  writeFileSync(join(result, 'events.jsonl'), '\n' + jsonl([
    { id: 0, method: 'initialize', params: { protocolVersion: 1 } }, { id: 0, result: { protocolVersion: 1 } },
    { id: 1, method: 'session/new', params: { cwd } }, { id: 1, result: { sessionId: 'a' } },
    ...before,
    { id: 2, method: 'session/prompt', params: { sessionId: 'a', prompt: [{ type: 'text', text }] } },
    updateFor('a', { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking.' } }),
    ...during,
    { id: 2, result: { stopReason: 'end_turn', ...completion } },
    ...after,
  ]));
  sealRecording(result);
  return result;
}

test('foreign events cannot supply a receipt, a skill read or usage to a verified trial', async t => {
  const result = recordedTurn(t, { during: [
    messageFor('b', 'cedar-8417 | ready'),
    updateFor('b', { ...skillRead, status: 'completed' }),
    updateFor('b', { sessionUpdate: 'usage_update', used: 901, size: 1000, modelCalls: 9, cost: { amount: 9, currency: 'EUR' } }),
    updateFor('b', { sessionUpdate: 'turn_completed', usage: { inputTokens: 901, outputTokens: 9, cachedTokens: 17 } }),
    { ...updateFor('a', { sessionUpdate: 'usage_update', used: 800, usage: { toolCalls: 7 } }), method: 'other/notification' },
    { ...directRead, params: { ...directRead.params, sessionId: 'b' } },
    directReply,
  ] });
  const path = join(result, 'events.jsonl');
  const original = readFileSync(path, 'utf8');
  const grade = await gradeTrial(result, receiptCase.checks);
  assert.equal(grade.assertions[0].outcome, 'failed');
  assert.deepEqual(readToolCalls(result), []);
  assert.equal(skillActivation(result, { skill: coverage.skill }).status, 'unknown');
  assert.equal(skillActivation(result, coverage).status, 'ruled_out');
  const usage = readTelemetry(result);
  for (const field of ['tool_calls', 'peak_context_used', 'model_calls', 'cost', 'input_tokens', 'output_tokens', 'cached_tokens']) {
    assert.equal(usage[field].value, null, field);
  }
  assert.equal(readFileSync(path, 'utf8'), original);
  writeFileSync(path, original.replace('"used":901', '"used":902'));
  assert.throws(() => readVerifiedRecording(result), /saved evidence has changed/);
});

test('only the prompted turn supplies receipt text, source lines, tool counts and usage', async t => {
  const outside = [
    messageFor('a', 'extra text'), updateFor('a', { ...skillRead, status: 'pending' }),
    updateFor('a', { sessionUpdate: 'usage_update', used: 800, cost: { amount: 9, currency: 'EUR' } }),
  ];
  const result = recordedTurn(t, {
    before: outside,
    during: [
      updateFor('a', { ...skillRead, sessionUpdate: 'tool_call_update', status: 'completed' }),
      messageFor('a', 'cedar-8417'), messageFor('b', 'extra text'), messageFor('a', ' | ready'),
      { ...messageFor('a', 'extra text'), method: 'other/notification' },
      updateFor('a', { ...skillRead, toolCallId: 'new', status: 'pending' }),
      updateFor('b', { ...skillRead, toolCallId: 'new', status: 'failed' }),
      updateFor('a', { sessionUpdate: 'tool_call_update', toolCallId: 'new', status: 'completed' }),
      directRead, directReply,
      updateFor('a', { sessionUpdate: 'usage_update', used: 50, size: 300, cost: { amount: 1, currency: 'USD' } }),
      updateFor('a', { sessionUpdate: 'usage_update', used: 35 }),
      updateFor('b', { sessionUpdate: 'usage_update', used: 901, modelCalls: 9, cost: { amount: 9, currency: 'EUR' } }),
    ],
    completion: { usage: { inputTokens: 15, outputTokens: 3 }, _meta: { usage: { cachedTokens: 4, modelCalls: 1 } } },
    after: outside,
  });
  assert.equal((await gradeTrial(result, receiptCase.checks)).passed, true);
  assert.deepEqual(readToolCalls(result).map(({ id, status, lines }) => [id, status, lines]), [
    ['new', 'completed', [16, 18]], [8, 'completed', [19, 20]],
  ]);
  assert.deepEqual(skillActivation(result, coverage).event, { line: 16, tool_call_id: 'new', path: skillRead.rawInput.path });
  const usage = readTelemetry(result);
  assert.equal(usage.tool_calls.value, 1);
  assert.equal(usage.user_prompts.value, 1);
  assert.equal(usage.peak_context_used.value, 50);
  assert.equal(usage.context.used, 35);
  assert.equal(usage.context.size, 300);
  assert.equal(usage.cost.value, 1);
  assert.equal(usage.cost.currency, 'USD');
  assert.equal(usage.input_tokens.value, 15);
  assert.equal(usage.output_tokens.value, 3);
  assert.equal(usage.cached_tokens.value, 4);
  assert.equal(usage.model_calls.value, 1);
});

test('a shared RPC ID cannot prove prompt completion without direction data', t => {
  assert.throws(() => recordedTurn(t, {
    during: [{ ...directRead, id: 2 }, { ...directReply, id: 2 }],
  }), /missing successful session\/prompt response/);
});

test('Sumo usage aliases and explicit deltas stay within the prompted session', t => {
  const update = (session, count) => updateFor(session, {
    sessionUpdate: 'usage_update', cumulative: false, prompt_tokens: count, context_used: count,
  });
  const result = recordedTurn(t, {
    during: [update('a', 2), update('b', 500), update('a', 3)],
    completion: { usage: { completion_tokens: 4, cached_read_tokens: 0 } },
  });
  const telemetry = readTelemetry(result);
  assert.equal(telemetry.input_tokens.value, 5);
  assert.equal(telemetry.input_tokens.provenance.aggregate, 'sum');
  assert.equal(telemetry.output_tokens.value, 4);
  assert.equal(telemetry.cached_tokens.value, 0);
  assert.equal(telemetry.context.used, 3);
});

test('an unresolved skill read stays unknown at end_turn even with full coverage', t => {
  const completed = updateFor('a', { sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' });
  for (const status of ['pending', 'in_progress', undefined]) {
    const result = recordedTurn(t, { during: [updateFor('a', { ...skillRead, status })], after: [completed] });
    assert.equal(skillActivation(result, coverage).status, 'unknown');
    assert.equal(readToolCalls(result)[0].status, status ?? 'pending');
  }
  const late = recordedTurn(t, { during: [directRead], after: [directReply] });
  const foreign = { ...directRead, params: { ...directRead.params, sessionId: 'b' } };
  const ambiguous = recordedTurn(t, { during: [foreign, directRead, directReply, directReply] });
  for (const [result, status] of [[late, 'pending'], [ambiguous, 'ambiguous']]) {
    assert.equal(skillActivation(result, coverage).status, 'unknown');
    assert.deepEqual(readToolCalls(result).map(call => call.status), [status]);
  }
  const observed = recordedTurn(t, { during: [updateFor('a', skillRead), directRead, directReply] });
  assert.equal(skillActivation(observed, coverage).event.tool_call_id, directRead.id);
  const other = recordedTurn(t, { during: [updateFor('a', { ...skillRead, rawInput: { path: 'README.md' } })] });
  assert.equal(skillActivation(other, coverage).status, 'ruled_out');
});

test('a partial or cancelled turn keeps its own observations without ruling out a skill read', t => {
  const result = mkdtempSync(join(tmpdir(), 'acp-evals-cancelled-turn-'));
  t.after(() => rmSync(result, { recursive: true, force: true }));
  writeFileSync(join(result, 'run.json'), JSON.stringify({ terminal_status: 'cancelled', elapsed_seconds: 4 }));
  const events = [
    updateFor('a', { ...skillRead, status: 'completed' }),
    { id: 2, method: 'session/prompt', params: { sessionId: 'a', prompt: [] } },
    updateFor('a', { ...skillRead, rawInput: { path: 'README.md' }, status: 'completed' }),
    updateFor('a', { sessionUpdate: 'usage_update', used: 21, usage: { outputTokens: 7 } }),
    updateFor('b', { sessionUpdate: 'usage_update', used: 80, usage: { outputTokens: 17 } }),
  ];
  const cancelled = jsonl([
    { id: 2, result: { stopReason: 'cancelled' } },
    updateFor('a', { ...skillRead, status: 'completed' }),
  ]);
  for (const tail of ['', cancelled]) {
    writeFileSync(join(result, 'events.jsonl'), jsonl(events) + tail);
    assert.equal(skillActivation(result, coverage).status, 'unknown');
    assert.deepEqual(readToolCalls(result).map(call => call.lines), [[3]]);
    const usage = readTelemetry(result);
    assert.equal(usage.peak_context_used.value, 21);
    assert.equal(usage.output_tokens.value, 7);
    assert.equal(usage.duration.value, 4);
  }
});

test('grades keep setup failures, stale revisions, and the saved artifact apart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-grades-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await captureTrial({ root, name: 'saved', files: { answer: '42' } });
  const checks = { answer: ({ workspace }) => assert.equal(readFileSync(join(workspace, 'answer'), 'utf8'), '42') };
  await gradeTrial(result, checks, { revision: 'v1' });
  const saved = readFileSync(join(result, 'grade.json'));
  assert.equal(inspectGrade(result, checks, { revision: 'v1' }).stale, false);
  assert.equal(inspectGrade(result, checks, { revision: 'v2' }).stale, true);
  const changed = { answer: ({ workspace }) => assert.equal(readFileSync(join(workspace, 'answer'), 'utf8'), '41') };
  assert.equal(inspectGrade(result, changed, { revision: 'v1' }).stale, true);
  assert.equal(readFileSync(join(result, 'grade.json')).equals(saved), true);

  let ran = false;
  const mixed = await gradeTrial(result, {
    prepare: () => { throw new SetupError('fixture was not staged'); },
    artifact: () => assert.fail('bad artifact'),
    after: () => { ran = true; },
  });
  assert.equal(ran, true);
  assert.equal(mixed.assertions[0].outcome, 'setup');
  assert.equal(mixed.assertions[0].diagnostic, 'fixture was not staged');
  assert.equal(mixed.assertions[1].outcome, 'failed');
  assert.equal(mixed.assertions[2].outcome, 'passed');
  assert.equal(mixed.passed, false);

  const original = readFileSync(join(result, 'workspace', 'answer'));
  const mutate = ({ workspace }) => {
    assert.equal(readFileSync(join(workspace, 'answer'), 'utf8'), '42');
    writeFileSync(join(workspace, 'answer'), 'scratch');
  };

  assert.equal((await gradeTrial(result, { mutate })).passed, true);
  assert.equal(readFileSync(join(result, 'workspace', 'answer')).equals(original), true);

  const failed = stage(root, 'failed', 'missing-usage.jsonl', { terminal: 'failed', exitCode: 1 });
  await assert.rejects(gradeTrial(failed, { fine: () => true }), /did not complete \(failed\)/);
  assert.equal(existsSync(join(failed, 'grade.json')), false);
  const cancelled = stage(root, 'cancelled', 'missing-usage.jsonl', { terminal: 'cancelled', exitCode: 130 });
  await assert.rejects(gradeTrial(cancelled, { fine: () => true }), /did not complete \(cancelled\)/);

  const probe = spawnSync(join(root, 'missing-adapter'), { encoding: 'utf8' });
  assert.equal(probe.error.code, 'ENOENT');
  const replay = await captureTrial({ root, name: 'replay', files: { answer: '42' } });
  const artifact = readFileSync(join(replay, 'workspace', 'answer'));
  const first = await gradeTrial(replay, { mutate });
  const second = await gradeTrial(replay, { mutate });
  assert.deepEqual(first, second);
  assert.equal(first.passed, true);
  assert.equal(readFileSync(join(replay, 'workspace', 'answer')).equals(artifact), true);
});

test('example suites plan independent cases and treatment arms', t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-examples-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configurations = [{ id: 'local', harness: 'local', model: 'cheap' }];
  assert.equal(planSuite(agentSuite(configurations), { resultRoot: join(root, 'agent-plan') }).cells.length, 1);
  const skillPlan = planSuite(skillSuite(configurations), { resultRoot: join(root, 'skill-plan') });
  assert.equal(skillPlan.cells.length, 4);
  assert.deepEqual(nearbyCase.modes, ['discovery']);
  assert.equal(nearbyCase.instructions.destination, '.agents/skills/summarize');
  assert.equal(nearbyCase.prompt.includes('skill'), false);
  assert.equal(skillCase.prompt.includes('42'), false);
  assert.deepEqual(
    planSuite(releaseSuite(configurations), { resultRoot: join(root, 'release-plan') }).cells.map(item => item.mode),
    ['absent', 'present'],
  );
});

test('pairs separate cheap and premium results and account for failed attempts', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-pairs-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const passing = { 'status.txt': 'ready\n' };
  const failing = { 'status.txt': 'incomplete\n' };
  const checks = { 'artifact is ready': ({ workspace }) => {
    assert.equal(readFileSync(join(workspace, 'status.txt'), 'utf8'), passing['status.txt']);
  } };

  async function graded(name, fragment, options) {
    const { events } = decodeTranscript(readFileSync(join(fragments, fragment), 'utf8'));
    const updates = events.map(({ value }) => value.params?.update).filter(Boolean);
    const result = await captureTrial({ root, name, model: options.model ?? 'cheap', mode: options.mode,
      updates, files: options.files ?? passing });
    await gradeTrial(result, checks);
    return result;
  }

  const qualityAbsent = await graded('quality-absent', 'missing-usage.jsonl', { files: failing });
  const qualityPresent = await graded('quality-present', 'repeat-tools.jsonl', { mode: 'explicit' });
  const fewerAbsent = await graded('fewer-absent', 'baseline-effort.jsonl', { model: 'mid' });
  const fewerPresent = await graded('fewer-present', 'repeat-tools.jsonl', { model: 'mid', mode: 'explicit' });
  const costAbsent = await graded('cost-absent', 'explicit-zero.jsonl', { model: 'budget' });
  const costPresent = await graded('cost-present', 'cumulative.jsonl', { model: 'budget', mode: 'present' });
  const tieAbsent = await graded('tie-absent', 'repeat-tools.jsonl', { model: 'premium' });
  const tiePresent = await graded('tie-present', 'repeat-tools.jsonl', { model: 'premium', mode: 'explicit' });
  const retryFail = await graded('retry-fail', 'cumulative.jsonl', { files: failing });
  const retrySuccess = await graded('retry-ok', 'repeat-tools.jsonl', { mode: 'explicit' });
  const retryBaseline = await graded('retry-base', 'repeat-tools.jsonl', {});
  const gapMissing = stage(root, 'gap-missing', 'missing-usage.jsonl', { terminal: 'failed', exitCode: 1 });
  const gapSuccess = await graded('gap-ok', 'repeat-tools.jsonl', { mode: 'explicit' });
  const gapBaseline = await graded('gap-base', 'repeat-tools.jsonl', {});
  const noneA = await graded('none-a', 'repeat-tools.jsonl', { files: failing });
  const noneB = await graded('none-b', 'cumulative.jsonl', { mode: 'explicit', files: failing });
  const noneBase = await graded('none-base', 'explicit-zero.jsonl', {});
  const unmeteredAbsent = await graded('unmetered-absent', 'missing-usage.jsonl', { model: 'meter' });
  const unmeteredPresent = await graded('unmetered-present', 'missing-usage.jsonl', { model: 'meter', mode: 'explicit' });
  const solo = await graded('solo', 'repeat-tools.jsonl', { mode: 'explicit' });
  const lonely = await graded('lonely', 'repeat-tools.jsonl', { model: 'premium' });

  const report = compareArms({
    cells: [
      cell({ caseId: 'quality-change', model: 'cheap', mode: 'absent', result: qualityAbsent }),
      cell({ caseId: 'quality-change', model: 'cheap', mode: 'explicit', result: qualityPresent }),
      cell({ caseId: 'fewer-calls', model: 'mid', mode: 'absent', result: fewerAbsent }),
      cell({ caseId: 'fewer-calls', model: 'mid', mode: 'explicit', result: fewerPresent }),
      cell({ caseId: 'extra-cost', model: 'budget', mode: 'absent', result: costAbsent }),
      cell({ caseId: 'extra-cost', model: 'budget', mode: 'present', result: costPresent }),
      cell({ caseId: 'tie', model: 'premium', mode: 'absent', result: tieAbsent }),
      cell({ caseId: 'tie', model: 'premium', mode: 'explicit', result: tiePresent }),
      cell({ caseId: 'retries', model: 'cheap', mode: 'absent', result: retryBaseline }),
      cell({ caseId: 'retries', model: 'cheap', mode: 'explicit', result: retrySuccess, attempts: [{ result: retryFail }, { result: retrySuccess }] }),
      cell({ caseId: 'changed-retries', model: 'cheap', mode: 'absent', result: costAbsent }),
      cell({ caseId: 'changed-retries', model: 'cheap', mode: 'explicit', result: retrySuccess, attempts: [
        { result: costAbsent, execution_fingerprint: 'old-revision' },
        { result: retrySuccess, execution_fingerprint: 'new-revision' },
      ] }),
      cell({ caseId: 'legacy-retries', model: 'cheap', mode: 'absent', result: costAbsent }),
      cell({ caseId: 'legacy-retries', model: 'cheap', mode: 'explicit', result: retrySuccess, attempts: [
        { result: costAbsent }, { result: retrySuccess },
      ] }),
      cell({ caseId: 'gaps', model: 'cheap', mode: 'absent', result: gapBaseline }),
      cell({ caseId: 'gaps', model: 'cheap', mode: 'explicit', result: gapSuccess, attempts: [{ result: gapMissing }, { result: gapSuccess }] }),
      cell({ caseId: 'none', model: 'cheap', mode: 'absent', result: noneBase }),
      cell({ caseId: 'none', model: 'cheap', mode: 'explicit', result: noneB, attempts: [{ result: noneA }, { result: noneB }] }),
      cell({ caseId: 'unmetered', model: 'meter', mode: 'absent', result: unmeteredAbsent }),
      cell({ caseId: 'unmetered', model: 'meter', mode: 'explicit', result: unmeteredPresent }),
      cell({ caseId: 'solo', model: 'cheap', mode: 'explicit', result: solo }),
      cell({ caseId: 'lonely', model: 'premium', mode: 'absent', result: lonely, repeat: 2 }),
    ],
  });
  const find = (caseId, model) => report.pairs.find(pair => pair.case_id === caseId && pair.model === model);
  const quality = find('quality-change', 'cheap');
  assert.equal(quality.comparable, false);
  assert.equal(quality.baseline.passed, 0);
  assert.equal(quality.treatment.passed, 1);
  assert.deepEqual(quality.improvements, ['artifact is ready']);
  assert.deepEqual(quality.regressions, []);
  assert.equal(quality.effort.tool_calls.delta, null);

  const fewer = find('fewer-calls', 'mid');
  assert.equal(fewer.comparable, true);
  assert.equal(fewer.baseline.passed, 1);
  assert.equal(fewer.treatment.passed, 1);
  assert.equal(fewer.effort.tool_calls.baseline, 4);
  assert.equal(fewer.effort.tool_calls.treatment, 2);
  assert.equal(fewer.effort.tool_calls.delta, -2);
  assert.equal(fewer.effort.cost.delta, -3);
  assert.equal(fewer.improvements.length, 0);

  const extra = find('extra-cost', 'budget');
  assert.equal(extra.comparable, true);
  assert.equal(extra.effort.cost.baseline, 0);
  assert.equal(extra.effort.cost.treatment, 2);
  assert.equal(extra.effort.cost.delta, 2);
  assert.deepEqual(extra.improvements, []);
  assert.deepEqual(extra.regressions, []);

  const tie = find('tie', 'premium');
  assert.equal(tie.comparable, true);
  assert.equal(tie.effort.tool_calls.delta, 0);
  assert.equal(tie.effort.cost.delta, 0);
  assert.equal(tie.improvements.length, 0);
  assert.notEqual(quality.model, tie.model);
  assert.equal(report.by_model.premium.pairs, 1);
  assert.equal(report.by_model.cheap.pairs, 6);

  assert.equal(find('retries', 'cheap').treatment_cost_per_success.value, 3);
  assert.equal(find('retries', 'cheap').treatment_cost_per_success.reason, null);
  assert.equal(find('changed-retries', 'cheap').treatment_cost_per_success.value, 1);
  assert.equal(find('legacy-retries', 'cheap').treatment_cost_per_success.value, 0.5);
  assert.equal(find('gaps', 'cheap').treatment_cost_per_success.value, null);
  assert.equal(find('gaps', 'cheap').treatment_cost_per_success.reason, 'missing_cost');
  assert.equal(find('none', 'cheap').treatment_cost_per_success.value, null);
  assert.equal(find('none', 'cheap').treatment_cost_per_success.reason, 'no_success');

  const unmetered = find('unmetered', 'meter');
  assert.equal(unmetered.comparable, true);
  assert.equal(unmetered.effort.input_tokens.baseline, null);
  assert.equal(unmetered.effort.input_tokens.delta, null);
  assert.equal(unmetered.effort.tool_calls.baseline, null);

  assert.equal(report.unmatched.some(item => item.case_id === 'solo' && item.reason === 'no_baseline'), true);
  assert.equal(report.unmatched.some(item => item.case_id === 'lonely' && item.reason === 'no_treatment'), true);
  assert.equal(report.counts.unmatched, report.unmatched.length);
  assert.equal(report.counts.pairs, report.pairs.length);

  const single = compareArms({
    cells: [
      cell({ caseId: 'tie', model: 'premium', mode: 'absent', result: tieAbsent }),
      cell({ caseId: 'tie', model: 'premium', mode: 'explicit', result: tiePresent }),
    ],
  });
  assert.equal(single.counts.pairs, 1);
  assert.equal(single.pairs[0].observation, true);
});

test('only a completed read of the exact skill path proves activation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-read-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skill = '.agents/skills/target/SKILL.md';
  const update = fields => ({ method: 'session/update', params: { update: fields } });
  const began = { sessionUpdate: 'tool_call', toolCallId: '1', kind: 'read', rawInput: { path: skill } };
  const ended = { sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed' };
  const status = (...events) => {
    writeFileSync(join(dir, 'events.jsonl'), jsonl(events));
    return skillActivation(dir, { skill }).status;
  };
  assert.equal(status(update(began), update(ended)), 'observed');
  assert.equal(status(update(began)), 'unknown');
  assert.equal(status(update(began), update({ ...ended, status: 'failed' })), 'unknown');
  assert.equal(status(update({ ...began, kind: 'edit' }), update(ended)), 'unknown');
  assert.equal(status(update({ ...began, rawInput: { path: skill + '.bak' } }), update(ended)), 'unknown');
  const request = { id: 2, method: 'fs/read_text_file', params: { path: skill } };
  assert.equal(status(request, { id: 2, result: { content: 'instructions' } }), 'observed');
  assert.equal(status(request, { id: 2, error: { code: -1, message: 'denied' } }), 'unknown');
});

test('tool evidence preserves filesystem replies, contributing lines, and unresolved calls', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-evals-tool-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const read = { method: 'fs/read_text_file', params: { sessionId: 's1', path: '/workspace/SKILL.md' } };
  const failure = { code: -32000, message: 'denied' };
  writeFileSync(join(dir, 'events.jsonl'), '\n' + jsonl([
    { ...read, id: 1 },
    { id: 1, result: { content: 'instructions' } },
    { ...read, id: 1 },
    { id: 1, error: failure },
    { ...read, id: 2 },
  ]));
  const calls = readToolCalls(dir);
  assert.deepEqual(calls.map(({ line, lines, status, output }) => [line, lines, status, output]), [
    [2, [2, 3], 'completed', { content: 'instructions' }],
    [4, [4, 5], 'failed', failure],
    [6, [6], 'pending', undefined],
  ]);
  assert.ok(calls.every(call => call.source === 'fs/read_text_file' && call.sessionId === 's1'));
  assert.equal(readTelemetry(dir).tool_calls.value, null);
});

test('partial telemetry tolerates a final incomplete line while strict tool evidence rejects it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-evals-partial-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'events.jsonl');
  const prefix = readFileSync(join(fragments, 'baseline-effort.jsonl'), 'utf8').trimEnd() + '\n';
  const skill = { skill: 'SKILL.md', completeReadCoverage: true };
  writeFileSync(path, prefix + '{"jsonrpc":\n\n');
  assert.equal(readTelemetry(dir).user_prompts.value, 1);
  assert.equal(skillActivation(dir, skill).status, 'unknown');
  assert.throws(() => readToolCalls(dir), /missing or incomplete ACP transcript/);
  writeFileSync(path, prefix + '{"jsonrpc":"2.0","id":1}\n');
  assert.throws(() => readTelemetry(dir), /invalid JSON-RPC envelope at line 9/);
  writeFileSync(path, '{\n' + prefix);
  assert.throws(() => readTelemetry(dir), /invalid events.jsonl at line 1/);
});

test('overlapping prompt IDs cannot attribute telemetry or establish negative skill evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-evals-prompt-ambiguity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'events.jsonl');
  const prompt = { method: 'session/prompt', id: 1, params: { sessionId: 'native', prompt: [] } };
  const known = { id: 1, result: { usage: { inputTokens: 7 }, stopReason: 'end_turn' } };
  const skill = { skill: 'SKILL.md', completeReadCoverage: true };
  const ambiguous = jsonl([
    prompt,
    { method: 'fs/read_text_file', id: 1, params: { path: '/workspace/notes.md' } },
    { id: 1, result: { usage: { inputTokens: 100 }, stopReason: 'end_turn' } },
    { id: 1, error: { code: -32000, message: 'denied' } },
  ]);
  writeFileSync(path, ambiguous);
  assert.equal(readTelemetry(dir).input_tokens.value, null);
  assert.equal(skillActivation(dir, skill).status, 'unknown');
  writeFileSync(path, ambiguous + jsonl([prompt, known]));
  assert.equal(readTelemetry(dir).input_tokens.value, 7);
  assert.equal(skillActivation(dir, skill).status, 'ruled_out');
  writeFileSync(path, ambiguous + jsonl([prompt, known, prompt]));
  assert.equal(skillActivation(dir, skill).status, 'unknown');
});

test('telemetry keeps provenance on the chosen counter and rejects nonfinite measures', t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-evals-provenance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'events.jsonl'), jsonl([
    { method: 'session/prompt', id: 1, params: { prompt: [] } },
    { id: 1, result: { usage: { inputTokens: 7, toolCalls: 2 } } },
    { method: 'session/update', params: { update: {
      sessionUpdate: 'usage_update', outputTokens: 'NONFINITE', used: 'NONFINITE',
      cost: { amount: 'NONFINITE', currency: 'USD' }, deltas: { inputTokens: 1 },
    } } },
  ]).replaceAll('"NONFINITE"', '1e999'));
  const telemetry = readTelemetry(dir);
  assert.equal(telemetry.input_tokens.value, 7);
  assert.equal(telemetry.input_tokens.provenance.source, 'result.usage');
  assert.equal(telemetry.tool_calls.provenance.source, 'result.usage');
  assert.equal(telemetry.output_tokens.value, null);
  assert.equal(telemetry.output_tokens.provenance.kind, 'incompatible');
  assert.equal(telemetry.context.used, null);
  assert.equal(telemetry.peak_context_used.provenance.kind, 'incompatible');
  assert.equal(telemetry.cost.value, null);
});

test('comparison model counts support arbitrary names and ignore deselected cells', () => {
  const cells = ['__proto__', 'constructor', 'toString'].flatMap(model => [
    { case_id: 'pair', harness: 'fixture', model, repeat: 1, mode: 'absent' },
    { case_id: 'pair', harness: 'fixture', model, repeat: 1, mode: 'present' },
    { case_id: 'pair', harness: 'fixture', model, repeat: 1, mode: 'present', selected: false },
  ]);
  const { counts, by_model: byModel } = compareArms(cells);
  assert.deepEqual(counts, { pairs: 3, unmatched: 0 });
  assert.ok(Object.hasOwn(byModel, '__proto__'));
  assert.deepEqual(byModel.__proto__, { pairs: 1 });
  assert.deepEqual(byModel.constructor, { pairs: 1 });
  assert.deepEqual(byModel.toString, { pairs: 1 });
  assert.equal(Object.hasOwn(Object.prototype, 'pairs'), false);
});

test('compareArms checks bound grader revisions even without manifest fingerprints', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-mixed-graders-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checks = { answer: () => true };
  const updates = [{
    sessionUpdate: 'usage_update', inputTokens: 20, outputTokens: 8, cachedTokens: 4, used: 120, size: 1000,
    modelCalls: 1, toolCalls: 2, cost: { amount: 1, currency: 'USD' },
  }];
  const cells = [];
  for (const repeat of [1, 2]) {
    for (const mode of ['absent', 'present']) {
      const result = await captureTrial({ root, name: `${mode}-${repeat}`, mode, updates });
      await gradeTrial(result, checks, { revision: repeat === 1 && mode === 'present' ? 'v2' : 'v1' });
      cells.push(cell({ caseId: 'mixed', model: 'fixture', mode, repeat, result }));
    }
  }
  const [mixed, valid] = compareArms(cells).pairs;
  assert.equal(mixed.reason, 'grader_mismatch');
  assert.equal(mixed.comparable, false);
  assert.equal(mixed.baseline.passed, 1);
  assert.equal(mixed.treatment.passed, 1);
  assert.deepEqual(mixed.effort.tool_calls, { baseline: 2, treatment: 2, delta: null });
  assert.ok(Object.values(mixed.effort).every(metric => metric.delta === null));
  assert.equal(valid.comparable, true);
  assert.equal(valid.effort.cost.delta, 0);

  await gradeTrial(cells[1].result, { answer: () => false, extra: () => true });
  const [changed] = compareArms(cells).pairs;
  assert.deepEqual(changed.regressions, []);
  assert.deepEqual(changed.unmatched_checks, []);
  assert.throws(() => compareArms([cells[0], { ...cells[1], grader_fingerprint: 'stale' }]), /stale grader revision/);
});

test('grader setup failures do not count as behavioral regressions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-setup-comparison-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(receiptSnapshot, root, { recursive: true });
  const saved = JSON.parse(readFileSync(join(root, 'suite.json'), 'utf8'));
  const staged = saved.cells.map(cell => ({ ...cell, result: join(root, cell.result) }));
  const baseline = staged.find(cell => cell.mode === 'absent');
  const treatment = staged.find(cell => cell.mode === 'present');
  const checks = { assertion({ run }) {
    if (run.mode === 'present') throw new SetupError('missing grader fixture');
  } };
  await gradeTrial(baseline.result, checks);
  await gradeTrial(treatment.result, checks);
  const comparisonCells = [baseline, treatment].map(item => ({
    case_id: item.case_id, configuration_id: item.configuration_id, harness: item.harness,
    model: item.model, repeat: item.repeat, mode: item.mode, result: item.result,
  }));
  const [pair] = compareArms(comparisonCells).pairs;
  assert.equal(pair.comparable, false);
  assert.deepEqual(pair.treatment, { mode: 'present', passed: 0, failed: 0, total: 0, graded: true });
  assert.deepEqual(pair.regressions, []);
  assert.deepEqual(pair.unmatched_checks, ['assertion']);
});

test('efficiency gates identify every selected treatment and explicit pass wins over allowFailure', () => {
  const rows = [1, 2, 3].map(repeat => ({
    id: `test__config__present__r${repeat}`, mode: 'present', status: 'completed', graded: true,
    grader_setup_errors: 0, failed: repeat === 3 ? 1 : 0, passed: repeat === 3 ? 0 : 1,
  }));
  const pairs = [1, 2].map(repeat => ({
    case_id: 'test', configuration_id: 'config', mode: 'present', repeat, comparable: true,
    effort: { duration: { delta: repeat } },
  }));
  const gate = evaluateGates(rows, pairs, {
    quality: { pass: ['present'], allowFailure: ['present'] },
    efficiency: { metric: 'duration', maxDelta: 1 },
  });
  assert.equal(gate.met, false);
  assert.equal(gate.results.find(result => result.id === `quality:${rows[2].id}`).reason, 'assertion_failed');
  assert.deepEqual(gate.results.filter(result => result.id.startsWith('efficiency:')), [
    { id: `efficiency:${rows[0].id}`, met: true, reason: null, delta: 1 },
    { id: `efficiency:${rows[1].id}`, met: false, reason: 'over_budget', delta: 2 },
    { id: `efficiency:${rows[2].id}`, met: false, reason: 'missing_metric', delta: null },
  ]);
  assert.equal(exitStatus({ cells: [{ status: 'failed' }] }), 2);
  assert.equal(exitStatus({ cells: [{ status: 'cancelled' }] }), 2);
});

test('a report reads each verified file once and checks the files again for the next report', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-report-reads-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(receiptSnapshot, root, { recursive: true });
  const { cells } = await gradeSuiteResults(recordedReceiptSuite, { resultRoot: root });
  const read = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    const report = buildReport(root);
    assert.equal(report.rows.length, 2);
    assert.equal(report.comparisons.counts.pairs, 1);
    const files = read.mock.calls.map(call => call.arguments[0]);
    for (const cell of cells) {
      for (const name of ['run.json', 'prompt.txt', 'events.jsonl', 'recording.json', 'grade.json']) {
        const path = join(cell.result, name);
        assert.equal(files.filter(file => file === path).length, 1, path);
      }
    }
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
  const events = join(cells[0].result, 'events.jsonl');
  writeFileSync(events, '\n', { flag: 'a' });
  assert.throws(() => buildReport(root), /saved evidence has changed/);
});

test('a malformed failed capture still produces a report with an incomplete gate', t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-malformed-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(receiptSnapshot, root, { recursive: true });
  const manifestPath = join(root, 'suite.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const baseline = manifest.cells.find(cell => cell.mode === 'absent');
  baseline.status = 'failed';
  Object.assign(baseline.attempts.at(-1), { status: 'failed', error: 'invalid ACP envelope' });
  delete baseline.attempts.at(-1).recording_id;
  manifest.counts.completed -= 1;
  manifest.counts.failed += 1;
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const result = join(root, baseline.result);
  rmSync(join(result, 'recording.json'));
  const runPath = join(result, 'run.json');
  const run = JSON.parse(readFileSync(runPath, 'utf8'));
  writeFileSync(runPath, JSON.stringify({ ...run, terminal_status: 'failed' }));
  writeFileSync(join(result, 'events.jsonl'), '{"jsonrpc":"2.0","id":1}\n');
  const report = buildReport(root);
  const row = report.rows.find(row => row.mode === 'absent');
  assert.equal(row.execution_error, 'invalid ACP envelope');
  assert.equal(row.effort.duration.value, run.elapsed_seconds);
  assert.equal(row.effort.tool_calls.value, null);
  assert.equal(report.gates.results.find(result => result.id === `quality:${row.id}`).reason, 'incomplete');
});

test('replay rejects a busy source and leaves a relocated archive intact', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-replay-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'recordings');
  cpSync(receiptSnapshot, source, { recursive: true });
  const manifestPath = join(source, 'suite.json');
  const before = readFileSync(manifestPath);
  const lock = join(source, SUITE_WRITER_LOCK);
  writeFileSync(lock, `${process.pid}\n`);
  await assert.rejects(replaySuite(recordedReceiptSuite, { recordings: source }), /already have a writer/);
  assert.equal(existsSync(lock), true);
  rmSync(lock);
  const linked = join(root, 'linked-recordings');
  symlinkSync(source, linked, 'dir');
  const report = await replaySuite(recordedReceiptSuite, { recordings: linked });
  assert.equal(report.gates.met, true);
  assert.deepEqual(readFileSync(manifestPath), before);
  for (const cell of JSON.parse(before).cells) assert.equal(existsSync(join(source, cell.result, 'grade.json')), false);
});
