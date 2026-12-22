import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReport, iterateSuite, planIncremental, readTelemetry, replaySuite, runSuite } from './index.mjs';
import { localConfiguration, peerDefaults } from './test-support/capture.mjs';

const filter = { cases: ['edit'], models: ['fixture'] };
const turns = [{ prompt: 'Draft a note.' }, { prompt: 'Correct the date.' }];
const suite = {
  id: 'notes', configurations: [localConfiguration], repeats: 2,
  cases: [{ id: 'edit', turns, checks: { responds: ({ turns }) => {
    assert.equal(turns.length, 2);
    assert.equal(turns[0].prompt, 'Draft a note.');
    assert.ok(turns.every(turn => turn.reply.includes('Framework') && turn.stopReason === 'end_turn'));
  } } }, { id: 'other', prompt: 'List files.', checks: { ok: () => true } }],
};

test('a preview never launches a peer and ambiguous selections fail closed', async t => {
  const root = mkdtempSync(join(tmpdir(), 'preview-'));
  t.after(() => rmSync(root, { recursive: true }));
  const baseline = join(root, 'missing');
  const preview = planIncremental(suite, { resultRoot: baseline });
  assert.equal(preview.sessions, 4);
  assert.equal(preview.prompts, 6);
  assert.equal(preview.estimate.unknown, 4);
  assert.equal((await iterateSuite(suite, { baseline, filter })).action, 'preview');
  assert.equal(existsSync(baseline), false);
  for (const options of [{ filter: {} }, { filter, record: true }, { filter, resultRoot: root },
    { filter: { ...filter, repeats: [1, 2] }, record: true, resultRoot: root }]) {
    await assert.rejects(iterateSuite(suite, { baseline, ...options }), /Select|--record/);
  }
  for (const invalid of [{ turns: [] }, { turns, prompt: 'Also' }, { turns: [{ prompt: ' ' }, ...turns] }]) {
    assert.throws(() => planIncremental({ ...suite, cases: [{ ...suite.cases[0], ...invalid }] }, { resultRoot: baseline }));
  }
  const cli = (...args) => spawnSync(process.execPath, ['cli.mjs', ...args], { encoding: 'utf8' });
  assert.equal(cli('run', 'missing.mjs', '--out', root).status, 2);
  const module = join(root, 'suite.mjs');
  writeFileSync(module, 'const suite = ' + JSON.stringify(suite) + '; for (const c of suite.cases) c.checks={ok:()=>true}; export default suite;');
  const args = [module, '--baseline', baseline, '--case', 'edit', '--model', 'fixture', '--format', 'json'];
  assert.equal(JSON.parse(cli('plan', ...args).stdout).sessions, 2);
  assert.equal(JSON.parse(cli('iterate', ...args).stdout).action, 'preview');
});

test('one session covers both turns, preserves the baseline and scopes the experiment', async t => {
  const root = mkdtempSync(join(tmpdir(), 'conversation-'));
  t.after(() => rmSync(root, { recursive: true }));
  for (const key of Object.keys(peerDefaults)) delete process.env[key];
  const log = process.env.ACP_EVAL_LAUNCH_LOG = join(root, 'launches');
  t.after(() => { delete process.env.ACP_EVAL_LAUNCH_LOG; });
  const scenario = join(root, 'peer.json');
  writeFileSync(scenario, JSON.stringify({ usage: { inputTokens: 10, outputTokens: 3, modelCalls: 1 }, updates: [{ sessionUpdate: 'usage_update', size: 100, used: 20,
    cost: { amount: 2, currency: 'USD' } }] }));
  const original = { ...suite, configurations: [{ ...localConfiguration,
    agentCommand: localConfiguration.agentCommand + ' ' + JSON.stringify('--scenario=' + scenario) }] };
  const baseline = join(root, 'baseline');
  const first = await runSuite(original, { resultRoot: baseline, filter: { ...filter, repeats: [1] } });
  const result = first.cells[0].result;
  assert.equal(first.cells[0].attempts[0].grade?.passed, true, JSON.stringify(first.cells[0]));
  const snapshot = () => [join(baseline, 'suite.json'), join(result, 'grade.json'), join(result, 'events.jsonl')].map(path => readFileSync(path, 'utf8'));
  const saved = snapshot();
  assert.equal(saved[2].match(/"method":"session\/new"/g).length, 1);
  assert.equal(readTelemetry(result).user_prompts.value, 2);
  assert.equal(readTelemetry(result).input_tokens.value, 20);
  assert.equal(readTelemetry(result).model_calls.value, 2);
  const plan = planIncremental(original, { resultRoot: baseline });
  assert.equal(plan.sessions, 3);
  assert.equal(plan.cells[0].state, 'reusable');
  const regrade = { ...original, graderRevision: 'second' };
  const replay = await iterateSuite(regrade, { baseline, filter });
  assert.equal(replay.action, 'replay');
  assert.equal(replay.current.passed, true);
  assert.equal(replay.same_grader, false);
  assert.equal(replay.trial.reason, 'regrade offline');
  const revised = { ...original, cases: [{ ...suite.cases[0], turns: [turns[0], { prompt: 'Fix the date.' }] }, suite.cases[1]] };
  const preview = await iterateSuite(revised, { baseline, filter });
  assert.equal(preview.trial.state, 'stale');
  assert.equal(preview.trial.reason, 'prompt changed');
  assert.deepEqual(preview.trial.changed_turns, [2]);
  const estimate = planIncremental(revised, { resultRoot: baseline, filter });
  assert.equal(estimate.estimate.currencies.USD, 2);
  assert.equal(estimate.estimate.unknown, 1);
  assert.equal(preview.estimate.value, 2);
  await assert.rejects(replaySuite(revised, { recordings: baseline, filter: { ...filter, repeats: [1] } }), /does not match/);
  const record = { baseline, filter, record: true, resultRoot: join(root, 'experiment') };
  await assert.rejects(iterateSuite(revised, { ...record, resultRoot: join(baseline, 'unsafe') }), /outside/);
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
  const experiment = await iterateSuite(revised, record);
  assert.equal(experiment.current.passed, true);
  assert.equal(buildReport(record.resultRoot).purpose, 'development');
  await assert.rejects(runSuite(revised, { resultRoot: record.resultRoot }), /development/);
  assert.equal(experiment.changes[0].before, 'passed');
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2);
  assert.deepEqual(snapshot(), saved);
  await assert.rejects(iterateSuite(revised, record), /EEXIST/);
  writeFileSync(join(result, 'events.jsonl'), saved[2].replace('Correct the date.', 'Tampered.'));
  assert.throws(() => planIncremental(original, { resultRoot: baseline }), /follow-up/);
});
