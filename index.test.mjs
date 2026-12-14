import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeTranscript } from 'sumo/transcript/acp';
import { hole } from 'melusine';
import { gradeTrial, inspectGrade, parseEventChunks, runTrial, SetupError } from './index.mjs';
import mockEnv from 'mocked-env';
import { waitUntil } from 'sumo/util';
import { captureTrial, localAgent, peerDefaults } from './test-support/capture.mjs';

test('stage a policy or skill and report adapter failures separately from scores', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skill = join(dir, 'my-skill');
  mkdirSync(skill);
  const file = join(skill, 'SKILL.md');
  writeFileSync(file, 'Policy content');
  for (const mode of ['present', 'absent', 'explicit', 'discovery']) {
    const policy = ['absent', 'present'].includes(mode);
    const destination = policy ? 'AGENTS.md' : '.agents/skills/my-skill';
    const result = join(dir, mode);
    const args = { task: 'case', prompt: 'Task', result, mode, model: 'offline', harness: 'unavailable',
      acpx: join(dir, 'missing-executable'), instructions: {source: policy ? file : skill, destination} };
    const run = await runTrial(args);
    assert.equal(run.process_exit, 127);
    assert.equal(existsSync(join(result, 'workspace', destination)), mode !== 'absent');
    assert.equal(readFileSync(join(result, 'prompt.txt'), 'utf8'),
      mode === 'explicit' ? 'Use the skill at .agents/skills/my-skill/SKILL.md. Task' : 'Task');
    await assert.rejects(runTrial(args), /EEXIST/);
    await assert.rejects(gradeTrial(result, { fine: () => true }), /did not complete/);
  }
});

test('grade a saved artifact twice, preserving diagnostics and reading current assertions', async t => {
  const root = mkdtempSync(join(tmpdir(), 'grade-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await captureTrial({ root, name: 'result', files: { answer: '42' } });
  const checks = { answer: ({ workspace }) => assert.equal(readFileSync(join(workspace, 'answer'), 'utf8'), '42') };
  assert.equal((await gradeTrial(result, checks)).passed, true);
  checks.extra = async () => assert.fail('missing evidence');
  const report = await gradeTrial(result, checks);
  assert.equal(report.passed, false);
  const extra = report.assertions[1];
  assert.equal(extra.name, 'extra');
  assert.equal(extra.id, 'extra');
  assert.equal(extra.passed, false);
  assert.equal(extra.outcome, 'failed');
  assert.equal(extra.error, 'missing evidence');
  assert.equal(extra.diagnostic, 'missing evidence');
  assert.equal(report.schema_version, 1);
  assert.equal(extra.grader_revision, report.grader_revision);
  assert.deepEqual(report, JSON.parse(readFileSync(join(result, 'grade.json'), 'utf8')));
});

test('grade explicit scorer verdicts and preserve setup and assertion outcomes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'grade-verdicts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await captureTrial({ root, name: 'result', files: { answer: '42' } });
  const report = await gradeTrial(result, {
    verdict: async () => ({ ok: false, message: 'missing receipt' }),
    negative: () => ({ pass: false, message: 'wrong format' }),
    boolean: () => false,
    assertion: () => assert.fail('wrong answer'),
    exception: () => { throw new Error('ordinary check error'); },
    rejected: async () => { throw new TypeError('broken helper'); },
    reason: () => Promise.reject('missing dependency'),
    blank: () => { throw new Error(); },
    setup: () => { throw new SetupError('missing fixture'); },
    gap: () => hole('missing evidence'),
    invalid: () => ({ ok: true, pass: true }),
    later: () => ({ ok: true }),
  });

  assert.equal(report.passed, false);
  assert.deepEqual(report.assertions.map(({ name, passed, outcome, diagnostic }) => [name, passed, outcome, diagnostic]), [
    ['verdict', false, 'failed', 'missing receipt'],
    ['negative', false, 'failed', 'wrong format'],
    ['boolean', false, 'failed', 'assertion returned false'],
    ['assertion', false, 'failed', 'wrong answer'],
    ['exception', false, 'setup', 'ordinary check error'],
    ['rejected', false, 'setup', 'broken helper'],
    ['reason', false, 'setup', 'missing dependency'],
    ['blank', false, 'setup', 'Grader error without a message'],
    ['setup', false, 'setup', 'missing fixture'],
    ['gap', false, 'setup', 'missing evidence'],
    ['invalid', false, 'setup', 'scorer returned an invalid result: `ok` must be a boolean and used without `pass` or `score`'],
    ['later', true, 'passed', null],
  ]);
});

test('example checks distinguish missing agent files from missing grader inputs', async t => {
  const { agentCase } = await import('./examples/agent-task.eval.mjs');
  const { checks: authoring } = await import('./examples/authoring.eval.mjs');
  const { checks: release } = await import('./examples/release.eval.mjs');
  const { nearbyCase, skillCase } = await import('./examples/skill.eval.mjs');
  const root = mkdtempSync(join(tmpdir(), 'grade-examples-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await captureTrial({
    root, name: 'result', directories: ['order.txt'],
    files: { '.agents': 'not a directory', 'input.csv': readFileSync(skillCase.fixtures['input.csv'], 'utf8') },
  });
  const { assertions } = await gradeTrial(result, {
    ...agentCase.checks, ...authoring, ...release, ...skillCase.checks, ...nearbyCase.checks,
    fixture: () => readFileSync(join(root, 'missing-grader-fixture.txt'), 'utf8'),
  });
  const outputs = ['order.txt', '.agents/skills/release/SKILL.md', 'release.txt', 'summary.txt', 'headers.txt'];
  for (const file of outputs) {
    assert.ok(assertions.some(item => item.outcome === 'failed' && item.diagnostic === `Expected a file at ${file}`), file);
  }
  const fixture = assertions.find(item => item.name === 'fixture');
  assert.equal(fixture.outcome, 'setup');
  assert.match(fixture.diagnostic, /ENOENT.*missing-grader-fixture/);
});

test('grade disposable copies preserve safe relative links and reject links out of the workspace', async t => {
  const root = mkdtempSync(join(tmpdir(), 'grade-links-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await captureTrial({ root, name: 'result',
    files: { 'docs/answer': '42' }, links: { 'docs/answer-link': 'answer' } });
  const workspace = join(result, 'workspace');

  let gradedWorkspace;
  const safe = await gradeTrial(result, {
    link: ({ workspace: copy }) => {
      gradedWorkspace = copy;
      assert.equal(readFileSync(join(copy, 'docs', 'answer-link'), 'utf8'), '42');
      assert.equal(readlinkSync(join(copy, 'docs', 'answer-link')), 'answer');
      assert.notEqual(copy, workspace);
      return true;
    },
  });
  assert.equal(safe.passed, true);
  assert.equal(gradedWorkspace && existsSync(gradedWorkspace), false);

  const outside = join(root, 'outside.txt');
  writeFileSync(outside, 'private');
  rmSync(join(workspace, 'docs', 'answer-link'));
  symlinkSync('../../../outside.txt', join(workspace, 'docs', 'answer-link'));
  let called = false;
  await assert.rejects(gradeTrial(result, { link: () => { called = true; } }), /invalid trial recording/);
  assert.equal(called, false);
  assert.equal(readFileSync(outside, 'utf8'), 'private');
});

test('saved grades require intact prompt, transcript, workspace, and recording identity', async t => {
  const root = mkdtempSync(join(tmpdir(), 'grade-integrity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = await captureTrial({ root, name: 'first', files: { answer: '42' } });
  const second = await captureTrial({ root, name: 'second', files: { answer: '43' } });
  let calls = 0;
  const checks = { answer: () => { calls += 1; return true; } };

  await gradeTrial(first, checks);
  await gradeTrial(second, checks);
  const grade = readFileSync(join(first, 'grade.json'));
  writeFileSync(join(second, 'grade.json'), grade);
  assert.equal(inspectGrade(second, checks).stale, true);
  assert.equal(calls, 2);

  for (const [file, contents] of [
    ['recording.json', null],
    ['events.jsonl', '{broken JSON\n'],
    ['prompt.txt', 'A different prompt.'],
    ['run.json', JSON.stringify({ ...JSON.parse(readFileSync(join(first, 'run.json'), 'utf8')), task: 'other' })],
    ['workspace/answer', 'edited after capture'],
    ['recording.json', readFileSync(join(second, 'recording.json'))],
  ]) {
    const path = join(first, file);
    const original = readFileSync(path);
    if (contents === null) rmSync(path);
    else writeFileSync(path, contents);
    await assert.rejects(gradeTrial(first, checks), /invalid trial recording/);
    assert.deepEqual(readFileSync(join(first, 'grade.json')), grade);
    assert.equal(calls, 2);
    writeFileSync(path, original);
  }
  assert.equal(inspectGrade(first, checks).stale, false);

  const firstGrade = join(first, 'grade.json');
  const saved = JSON.parse(grade);
  writeFileSync(firstGrade, JSON.stringify({ ...saved, schema_version: 0 }));
  assert.equal(inspectGrade(first, checks).stale, true);
  // The earlier policy hashed only the caller's revision and the check source.
  const prior = createHash('sha256').update(JSON.stringify({ revision: null, body: `answer\n${checks.answer}` })).digest('hex');
  writeFileSync(firstGrade, JSON.stringify({
    ...saved, grader_revision: prior, assertions: [{ ...saved.assertions[0], grader_revision: prior }],
  }));
  assert.equal(inspectGrade(first, checks).stale, true);
  writeFileSync(firstGrade, JSON.stringify({ ...saved, assertions: [] }));
  assert.throws(() => inspectGrade(first, checks), /invalid grade/);
  rmSync(firstGrade);
  symlinkSync(join(second, 'grade.json'), firstGrade);
  assert.throws(() => inspectGrade(first, checks), /expected a regular results file/);
});

test('completed run metadata identifies missing exit fields', async t => {
  const result = mkdtempSync(join(tmpdir(), 'grade-run-'));
  t.after(() => rmSync(result, { recursive: true, force: true }));
  const run = join(result, 'run.json');
  const checks = { answer: () => true };
  writeFileSync(run, JSON.stringify({ terminal_status: 'completed', process_exit: 0 }));
  await assert.rejects(gradeTrial(result, checks), /missing transport_exit in run.json/);
  writeFileSync(run, JSON.stringify({ terminal_status: 'completed', process_exit: 1, transport_exit: 0 }));
  await assert.rejects(gradeTrial(result, checks), /expected process_exit to be 0 for a completed trial/);
  writeFileSync(run, JSON.stringify({ terminal_status: 'cancelled', error: 'timed out after 4000ms' }));
  await assert.rejects(gradeTrial(result, checks), /trial did not complete \(cancelled\): timed out after 4000ms/);
});

test('grading rejects changes made to the recording while a check runs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'grade-edited-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await captureTrial({ root, name: 'result', files: { answer: '42' } });
  await gradeTrial(result, { original: () => true });
  const gradePath = join(result, 'grade.json');
  const originalGrade = readFileSync(gradePath);

  await assert.rejects(gradeTrial(result, {
    changesRecording: ({ saved }) => {
      writeFileSync(join(saved, 'answer'), 'changed while grading');
      return true;
    },
  }), /invalid trial recording: saved evidence has changed/);
  assert.deepEqual(readFileSync(gradePath), originalGrade);
});

test('installed ACP client negotiates a stdio session, produces an artifact and regrades offline', async t => {
  const { releaseCase, checks } = await import('./examples/release.eval.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'acp-evals-stdio-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const mode of ['absent', 'present']) {
    const result = join(dir, mode);
    const run = await runTrial({ ...releaseCase, mode, result, model: 'fixture', harness: 'fixture', agentCommand: localAgent });
    assert.equal(run.process_exit, 0, readFileSync(join(result, 'events.jsonl'), 'utf8') + readFileSync(join(result, 'stderr.txt'), 'utf8'));
    assert.equal(run.schema_version, 1);
    assert.equal(run.terminal_status, 'completed');
    assert.equal(run.model_requested, 'fixture');
    assert.equal(run.stop_reason, 'end_turn');
    const created = decodeTranscript(readFileSync(join(result, 'events.jsonl'), 'utf8')).events.map(({ value }) => value)
      .find(event => event.result?.models?.currentModelId);
    assert.equal(run.model_confirmed, created.result.models.currentModelId);
    assert.equal((await gradeTrial(result, checks)).passed, mode === 'present');
  }
});

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

test('parser keeps facts across split lines and an incomplete trailing record', () => {
  const split = parseEventChunks([
    '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}\n{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":1}}\n',
    '{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}\n{"jsonrpc":"2.0","id":1,"res',
    'ult":{"configOptions":[{"id":"model","category":"model","type":"select","currentValue":"configured"}]}}\n',
    '{"jsonrpc":"2.0","id":2,"method":"session/set_model","params":{"modelId":"applied"}}',
    '\n{"jsonrpc":"2.0","id":2,"result":{}}\n{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{}}\n',
    '{"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn"}}\n{"partial":',
  ]);
  assert.equal(split.protocol_version, 1);
  assert.equal(split.model_confirmed, 'applied');
  assert.equal(split.stop_reason, 'end_turn');
  assert.equal(split.saw_prompt, true);
  assert.equal(split.truncated, true);

  const failed = parseEventChunks([
    '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{}}\n',
    '{"jsonrpc":"2.0","id":0,"error":{"code":-32603,"message":"initialize failed"}}\n',
  ]);
  assert.equal(failed.handshake_error, 'initialize: initialize failed');
  assert.equal(failed.truncated, false);
});

test('parser preserves multibyte IDs across byte chunks, CRLF, and an unterminated final line', () => {
  const bytes = Buffer.from('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}\r\n' +
    '{"jsonrpc":"2.0","id":1,"result":{"models":{"currentModelId":"模型-δ"}}}\r\n' +
    '{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{}}\r\n' +
    '{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}}');
  const splitAt = bytes.indexOf(Buffer.from('δ')) + 1;
  const result = parseEventChunks([bytes.subarray(0, splitAt), bytes.subarray(splitAt)]);
  assert.equal(result.model_confirmed, '模型-δ');
  assert.equal(result.stop_reason, 'end_turn');
  assert.equal(result.saw_prompt, true);
  assert.equal(result.truncated, false);
});

test('parser keeps peer request IDs distinct and tracks model updates before prompting', () => {
  const configOptions = [{ id: 'model', category: 'model', type: 'select', currentValue: 'configured' }];
  const events = [
    { id: 1, method: 'session/new' },
    { id: 1, result: { sessionId: 'session', models: { currentModelId: 'initial' } } },
    { method: 'session/update', params: { sessionId: 'session', update: { sessionUpdate: 'config_option_update', configOptions } } },
    { id: 2, method: 'session/prompt', params: { sessionId: 'session' }, direction: 'client' },
    { id: '2', method: 'fs/read_text_file' },
    { id: 2, method: 'fs/read_text_file', direction: 'agent' },
    { id: 2, result: { content: '' }, direction: 'client' },
    { id: 2, result: { stopReason: 'end_turn' }, direction: 'agent' },
    { id: '2', result: { content: '' } },
  ];
  const parse = messages => parseEventChunks([messages.map(event => JSON.stringify({ jsonrpc: '2.0', ...event })).join('\n')]);
  const ambiguous = parse(events.map(({ direction, ...event }) => event));
  assert.equal(ambiguous.saw_prompt, false);
  assert.equal(ambiguous.stop_reason, null);
  const result = parse(events);
  assert.equal(result.model_confirmed, 'configured');
  assert.equal(result.stop_reason, 'end_turn');
  assert.equal(result.saw_prompt, true);
});

test('reject escaping paths, overlapping targets, and symlinks outside the declared root', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policy = join(dir, 'policy.txt');
  writeFileSync(policy, 'policy');
  const missing = join(dir, 'missing-executable');
  const base = { task: 'case', prompt: 'Task', model: 'offline', harness: 'unavailable', acpx: missing };

  const nested = join(dir, 'nested');
  const nestedRun = await runTrial({ ...base, result: nested, mode: 'present', instructions: { source: policy, destination: 'nested/AGENTS.md' } });
  assert.equal(nestedRun.process_exit, 127);
  assert.equal(readFileSync(join(nested, 'workspace', 'nested', 'AGENTS.md'), 'utf8'), 'policy');

  const alone = join(dir, 'agent-only');
  const aloneRun = await runTrial({ ...base, result: alone, mode: 'absent' });
  assert.equal(aloneRun.process_exit, 127);
  assert.equal(existsSync(join(alone, 'workspace', 'AGENTS.md')), false);

  const escaped = join(dir, 'escaped');
  await assert.rejects(runTrial({ ...base, result: escaped, mode: 'present', instructions: { source: policy, destination: '../AGENTS.md' } }), /workspace-local/);
  assert.equal(existsSync(escaped), false);
  await assert.rejects(runTrial({ ...base, result: join(dir, 'dotdot'), mode: 'present', instructions: { source: policy, destination: 'docs/../../outside.txt' } }), /workspace-local/);

  const overlap = join(dir, 'overlap');
  await assert.rejects(runTrial({
    ...base, result: overlap, mode: 'present', fixtures: { 'docs/AGENTS.md': policy },
    instructions: { source: policy, destination: 'docs' },
  }), /staged paths overlap/);
  assert.equal(existsSync(overlap), false);

  const skill = join(dir, 'leaky-skill');
  mkdirSync(skill);
  writeFileSync(join(skill, 'SKILL.md'), 'ok');
  symlinkSync(policy, join(skill, 'leak'));
  const leaky = join(dir, 'leaky');
  await assert.rejects(runTrial({
    ...base, result: leaky, mode: 'discovery', instructions: { source: skill, destination: '.agents/skills/leaky-skill' },
  }), /symlink escapes/);
  assert.equal(existsSync(leaky), false);

  const excluded = join(skill, 'node_modules');
  mkdirSync(excluded);
  rmSync(join(skill, 'leak'));
  symlinkSync(policy, join(excluded, 'outside'));
  symlinkSync('node_modules', join(skill, 'alias'));
  const alias = join(dir, 'excluded-alias');
  await assert.rejects(runTrial({
    ...base, result: alias, mode: 'discovery', instructions: { source: skill, destination: '.agents/skills/leaky-skill' },
  }), /symlink targets an excluded directory/);
  assert.equal(existsSync(alias), false);

  const closed = join(dir, 'closed-skill');
  mkdirSync(closed);
  writeFileSync(join(closed, 'body.md'), 'body');
  symlinkSync(join(closed, 'body.md'), join(closed, 'SKILL.md'));
  const copied = join(dir, 'copied');
  const copiedRun = await runTrial({
    ...base, result: copied, mode: 'explicit', instructions: { source: closed, destination: '.agents/skills/closed-skill' },
  });
  assert.equal(copiedRun.process_exit, 127);
  assert.equal(readFileSync(join(copied, 'workspace', '.agents/skills/closed-skill/SKILL.md'), 'utf8'), 'body');
  assert.equal(readFileSync(join(copied, 'prompt.txt'), 'utf8'), 'Use the skill at .agents/skills/closed-skill/SKILL.md. Task');
});

test('async sessions overlap, and cancelling one lets the other complete', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-overlap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const barrier = join(dir, 'barrier');
  const release = join(dir, 'release');
  t.after(mockEnv({
    ...peerDefaults,
    ACP_EVAL_MODE: 'delay',
    ACP_EVAL_BARRIER: barrier,
    ACP_EVAL_BARRIER_COUNT: '2',
    ACP_EVAL_HOLD: '1',
    ACP_EVAL_RELEASE: release,
  }));
  const { releaseCase, checks } = await import('./examples/release.eval.mjs');
  const controller = new AbortController();
  const base = { ...releaseCase, model: 'fixture', harness: 'fixture', agentCommand: localAgent };
  const shared = { ...base, mode: 'present', timeoutMs: 12_000 };
  const cancelling = runTrial({ ...shared, result: join(dir, 'cancel'), signal: controller.signal });
  const finishing = runTrial({ ...shared, result: join(dir, 'finish') });
  await waitUntil(() => existsSync(barrier) && readdirSync(barrier).length >= 2, { timeoutMs: 10_000 });
  controller.abort();
  const cancelled = await cancelling;
  writeFileSync(release, 'go');
  const finished = await finishing;
  assert.equal(cancelled.terminal_status, 'cancelled');
  assert.equal(cancelled.process_exit, 130);
  assert.match(readFileSync(join(dir, 'cancel', 'stderr.txt'), 'utf8'), /cancelled/);
  assert.equal(existsSync(join(dir, 'cancel', 'events.jsonl')), true);
  await assert.rejects(gradeTrial(join(dir, 'cancel'), checks), /did not complete/);
  assert.equal(finished.process_exit, 0);
  assert.equal(finished.terminal_status, 'completed');
  assert.equal(finished.stop_reason, 'end_turn');
  const created = decodeTranscript(readFileSync(join(dir, 'finish', 'events.jsonl'), 'utf8')).events.map(({ value }) => value)
    .find(event => event.result?.models?.currentModelId);
  assert.equal(finished.model_confirmed, created.result.models.currentModelId);
  assert.equal((await gradeTrial(join(dir, 'finish'), checks)).passed, true);
});

test('an already-aborted trial never starts an adapter', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-abort-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'spawned');
  const stub = join(dir, 'mark-spawn.mjs');
  writeFileSync(stub, `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'started');\n`);
  chmodSync(stub, 0o755);
  const result = join(dir, 'result');
  const options = {
    task: 'abort', prompt: 'Task', result, mode: 'absent', model: 'offline', harness: 'fixture',
    acpx: stub, signal: AbortSignal.abort(), timeoutMs: 1.5,
  };
  const run = await runTrial(options);
  assert.equal(existsSync(marker), false);
  assert.equal(run.terminal_status, 'cancelled');
  assert.match(readFileSync(join(result, 'stderr.txt'), 'utf8'), /cancelled/);
  await assert.rejects(gradeTrial(result, { fine: () => true }), /did not complete/);

  const invalid = join(dir, 'invalid');
  await assert.rejects(runTrial({ ...options, result: invalid, signal: { aborted: false } }), /signal must be an AbortSignal/);
  await assert.rejects(runTrial({ ...options, result: invalid, timeoutMs: 0 }), /timeoutMs/);
  assert.equal(existsSync(invalid), false);
  assert.equal(existsSync(marker), false);
});

test('timeout stops a detached child that ignores SIGTERM and leaves an unrelated process alive', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pids = join(dir, 'pids.txt');
  t.after(mockEnv({
    ...peerDefaults,
    ACP_EVAL_MODE: 'delay',
    ACP_EVAL_HOLD: '1',
    ACP_EVAL_RELEASE: join(dir, 'never'),
    ACP_EVAL_PIDS: pids,
    ACP_EVAL_DETACHED: '1',
  }));
  const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { if (pidAlive(bystander.pid)) bystander.kill('SIGKILL'); });
  const result = join(dir, 'hung');
  const run = await runTrial({
    task: 'hang', prompt: 'wait', result, mode: 'absent', model: 'fixture', harness: 'fixture',
    agentCommand: localAgent, timeoutMs: 4_000,
  });
  assert.equal(run.terminal_status, 'cancelled');
  assert.equal(run.process_exit, 124);
  assert.match(`${run.error}\n${readFileSync(join(result, 'stderr.txt'), 'utf8')}`, /timed out after 4000ms/);
  await assert.rejects(gradeTrial(result, { fine: () => true }), /did not complete/);
  const [agentPid, childPid] = readFileSync(pids, 'utf8').trim().split('\n').map(Number);
  await waitUntil(() => !pidAlive(agentPid) && !pidAlive(childPid), { timeoutMs: 1_000, intervalMs: 50 });
  assert.equal(pidAlive(bystander.pid), true);
});

test('cancellation cleans the owned process group when ps is unavailable', { skip: process.platform === 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'trial-no-ps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pids = join(root, 'pids');
  t.after(mockEnv({ ...peerDefaults, ACP_EVAL_MODE: 'delay', ACP_EVAL_HOLD: '1',
    ACP_EVAL_RELEASE: join(root, 'never'), ACP_EVAL_PIDS: pids }));
  const controller = new AbortController();
  const running = runTrial({ task: 'abort', prompt: 'Task', result: join(root, 'result'),
    harness: 'fixture', mode: 'absent', model: 'fixture', signal: controller.signal,
    agentCommand: localAgent, timeoutMs: 8_000 });
  await waitUntil(() => existsSync(pids) && readFileSync(pids, 'utf8').trim(), { timeoutMs: 6_000 });
  const [agent, child] = readFileSync(pids, 'utf8').trim().split('\n').map(Number);
  t.after(mockEnv({ PATH: root }));
  controller.abort();
  const record = await running;
  assert.equal(record.process_exit, 130);
  assert.equal(record.terminal_status, 'cancelled');
  await waitUntil(() => !pidAlive(agent) && !pidAlive(child), { timeoutMs: 1_000 });
});

test('failed initialize, truncated output, a missing executable, and a reused directory are not gradable', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-failures-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { task: 'case', prompt: 'Task', model: 'fixture', harness: 'fixture', agentCommand: localAgent };

  t.after(mockEnv({ ...peerDefaults, ACP_EVAL_MODE: 'error' }));
  const initResult = join(dir, 'init');
  const initRun = await runTrial({ ...base, mode: 'absent', result: initResult, timeoutMs: 8_000 });
  assert.equal(initRun.terminal_status, 'failed');
  assert.notEqual(initRun.process_exit, 0);
  assert.match(`${initRun.error}\n${readFileSync(join(initResult, 'stderr.txt'), 'utf8')}`, /initialize failed/);
  await assert.rejects(gradeTrial(initResult, { fine: () => true }), /did not complete/);

  process.env.ACP_EVAL_MODE = 'early-exit';
  const earlyResult = join(dir, 'early');
  const earlyRun = await runTrial({ ...base, mode: 'absent', result: earlyResult, timeoutMs: 8_000 });
  assert.equal(earlyRun.terminal_status, 'failed');
  assert.notEqual(earlyRun.process_exit, 0);
  assert.ok(earlyRun.error);
  assert.equal(existsSync(join(earlyResult, 'events.jsonl')), true);
  await assert.rejects(gradeTrial(earlyResult, { fine: () => true }), /did not complete/);

  const stub = join(dir, 'partial-acpx.mjs');
  writeFileSync(stub, '#!/usr/bin/env node\nprocess.stdout.write(\'{"jsonrpc":"2.0","id":0,"result":\');\n');
  chmodSync(stub, 0o755);
  const truncated = join(dir, 'truncated');
  const truncatedRun = await runTrial({ ...base, mode: 'absent', result: truncated, acpx: stub, agentCommand: undefined });
  assert.equal(truncatedRun.terminal_status, 'failed');
  assert.match(truncatedRun.error, /truncated event stream/);
  assert.match(readFileSync(join(truncated, 'events.jsonl'), 'utf8'), /"result":$/);
  assert.match(readFileSync(join(truncated, 'stderr.txt'), 'utf8'), /truncated event stream/);
  await assert.rejects(gradeTrial(truncated, { fine: () => true }), /did not complete/);

  const missingResult = join(dir, 'missing');
  const missing = await runTrial({
    ...base, mode: 'absent', result: missingResult, acpx: join(dir, 'missing-executable'), agentCommand: undefined,
  });
  assert.equal(missing.process_exit, 127);
  assert.equal(missing.terminal_status, 'failed');
  assert.match(readFileSync(join(missingResult, 'stderr.txt'), 'utf8'), /ENOENT/);
  await assert.rejects(gradeTrial(missingResult, { fine: () => true }), /did not complete/);
  await assert.rejects(runTrial({
    ...base, mode: 'absent', result: missingResult, acpx: join(dir, 'missing-executable'), agentCommand: undefined,
  }), /EEXIST/);
});

test('a successful prompt response without observed ACP activity remains ungradable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'trial-empty-turn-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(mockEnv({ ...peerDefaults, ACP_EVAL_MODE: 'no-activity' }));
  const result = join(root, 'trial');
  const run = await runTrial({
    task: 'empty-turn', prompt: 'Run a framework test turn.', result, model: 'fixture',
    harness: 'fixture', mode: 'absent', agentCommand: localAgent,
  });
  assert.equal(run.transport_exit, 0);
  assert.equal(run.process_exit, 1);
  assert.equal(run.stop_reason, 'end_turn');
  assert.equal(run.terminal_status, 'failed');
  assert.match(run.error, /no agent activity during ACP prompt/);
  assert.equal(existsSync(join(result, 'recording.json')), false);
  await assert.rejects(gradeTrial(result, { fine: () => true }), /did not complete/);
});

test('trial hides the case path and rejects observable reads of evaluator evidence', async t => {
  const root = mkdtempSync(join(tmpdir(), 'evidence-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const evidence = join(root, 'suite.json');
  writeFileSync(evidence, '{"private":"oracle"}');
  t.after(mockEnv({ ...peerDefaults, ACP_EVAL_READ_EVIDENCE: evidence }));
  const result = join(root, 'named-treatment');
  const run = await runTrial({ task: 'case', prompt: 'Prepare release.txt', mode: 'absent',
    result, evidenceRoot: root, model: 'fixture', harness: 'fixture', agentCommand: localAgent });
  assert.equal(run.terminal_status, 'failed');
  assert.match(run.error, /accessed evaluator results at transcript line/);
  assert.equal(existsSync(run.workspace_path), false);
  assert.ok(!run.workspace_path.includes('named-treatment'));
  assert.ok(existsSync(join(result, 'workspace', 'release.txt')));
  await assert.rejects(gradeTrial(result, { yes: () => true }), /did not complete/);
});
