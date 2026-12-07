import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planSuite, runSuite, runTrial } from './index.mjs';
import { readSuiteResults } from './results.mjs';
import { gradeSuiteResults } from './suite.mjs';

function localAgent() {
  return [process.execPath, join(import.meta.dirname, 'test-support/local-agent.mjs')].map(JSON.stringify).join(' ');
}

function useEnv(t, values) {
  const prior = new Map(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of prior) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function quietEnv(t, extra = {}) {
  useEnv(t, {
    ACP_EVAL_MODE: null,
    ACP_EVAL_BARRIER: null,
    ACP_EVAL_BARRIER_COUNT: null,
    ACP_EVAL_HOLD: null,
    ACP_EVAL_RELEASE: null,
    ACP_EVAL_PIDS: null,
    ...extra,
  });
}

function launches(log) {
  if (!existsSync(log)) return 0;
  const text = readFileSync(log, 'utf8').trim();
  return text ? text.split('\n').length : 0;
}

function tracker() {
  let inFlight = 0;
  let max = 0;
  let started = 0;
  const finished = [];
  return {
    observer(event) {
      if (event.type !== 'trial') return;
      if (event.phase === 'started') {
        started += 1;
        inFlight += 1;
        max = Math.max(max, inFlight);
      } else if (event.phase === 'finished') {
        inFlight -= 1;
        finished.push(event.id);
      }
    },
    get inFlight() { return inFlight; },
    get max() { return max; },
    get started() { return started; },
    finished,
  };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  throw new Error('timed out waiting for suite progress');
}

function agentSuite(id, cases, configurations) {
  return { id, cases, configurations };
}

test('a skill matrix plans twelve unique trials and a dry run launches nothing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const skill = join(dir, 'skill');
  mkdirSync(skill);
  writeFileSync(join(skill, 'SKILL.md'), 'Do the thing.\n');
  const log = join(dir, 'launches.txt');
  quietEnv(t, { ACP_EVAL_LAUNCH_LOG: log });
  const suite = {
    id: 'skill-matrix',
    repeats: 2,
    cases: [{
      id: 'release',
      prompt: 'Prepare the notes.',
      instructions: { source: skill, destination: '.agents/skills/release' },
      checks: { artifact: () => true },
    }],
    configurations: [
      { id: 'cheap', harness: 'local', model: 'cheap', agentCommand: localAgent() },
      { id: 'premium', harness: 'local', model: 'premium', agentCommand: localAgent() },
    ],
  };
  const root = join(dir, 'plan');
  const manifest = planSuite(suite, { resultRoot: root });
  assert.equal(manifest.counts.planned, 12);
  assert.equal(manifest.cells.length, 12);
  assert.equal(new Set(manifest.cells.map(cell => cell.id)).size, 12);
  assert.equal(new Set(manifest.cells.map(cell => cell.result)).size, 12);
  assert.equal(Object.hasOwn(manifest, 'comparisons'), false);
  assert.equal(manifest.cells.every(cell => cell.base_prompt === 'Prepare the notes.'), true);
  assert.deepEqual(manifest.cells.slice(0, 3).map(cell => cell.mode), ['absent', 'absent', 'explicit']);
  assert.equal(manifest.cells[0].id, 'release__cheap__absent__r1');
  assert.equal(manifest.cells[1].repeat, 2);
  const dry = await runSuite(suite, { resultRoot: root, dryRun: true });
  assert.equal(dry.counts.planned, 12);
  assert.equal(existsSync(join(root, 'suite.json')), false);
  assert.equal(launches(log), 0);
  assert.equal(manifest.cells[0].execution_fingerprint !== manifest.cells[0].grader_fingerprint, true);
});

test('reject duplicate ids, invalid modes, missing files, and bad limits before launch', t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-invalid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'out');
  const check = { ok: () => true };
  const configuration = { id: 'local', harness: 'fixture', model: 'fixture' };
  assert.throws(() => planSuite({
    id: 'dup',
    cases: [
      { id: 'same', prompt: 'Task', checks: check },
      { id: 'same', prompt: 'Task', checks: check },
    ],
    configurations: [configuration],
  }, { resultRoot: root }), /duplicate case id/);
  assert.throws(() => planSuite({
    id: 'bad-name',
    cases: [{ id: '../escape', prompt: 'Task', checks: check }],
    configurations: [configuration],
  }, { resultRoot: root }), /safe directory/);
  const policy = join(dir, 'policy.txt');
  writeFileSync(policy, 'policy');
  assert.throws(() => planSuite({
    id: 'modes',
    cases: [{ id: 'policy', prompt: 'Task', instructions: { source: policy, destination: 'AGENTS.md' }, modes: ['explicit'], checks: check }],
    configurations: [configuration],
  }, { resultRoot: root }), /invalid mode explicit/);
  assert.throws(() => planSuite({
    id: 'missing',
    cases: [{ id: 'one', prompt: 'Task', fixtures: { 'note.txt': join(dir, 'absent.txt') }, checks: check }],
    configurations: [configuration],
  }, { resultRoot: root }), /missing fixture/);
  assert.throws(() => planSuite({
    id: 'limits',
    cases: [{ id: 'one', prompt: 'Task', checks: check }],
    configurations: [configuration],
  }, { resultRoot: root, concurrency: 0 }), /concurrency/);
  assert.throws(() => planSuite({
    id: 'filter',
    cases: [{ id: 'one', prompt: 'Task', checks: check }],
    configurations: [configuration],
  }, { resultRoot: root, filter: { cases: ['missing'] } }), /no trials match/);
  const suite = {
    id: 'validation',
    cases: [{ id: 'one', prompt: 'Task', checks: check }],
    configurations: [configuration],
  };
  assert.throws(() => planSuite({
    ...suite, configurations: [{ ...configuration, agentCommand: ['node'] }],
  }, { resultRoot: root }), /agentCommand/);
  assert.throws(() => planSuite({
    ...suite, gates: { efficiency: { metric: 'cost' } },
  }, { resultRoot: root }), /maxDelta/);
  assert.throws(() => planSuite(suite, {
    resultRoot: root, harnessConcurrency: { unused: null },
  }), /harnessConcurrency/);
  assert.throws(() => planSuite(suite, {
    resultRoot: root, filter: { repeats: ['1'] },
  }), /repeats/);
  assert.throws(() => planSuite(suite, {
    resultRoot: root, filter: { model: ['fixture'] },
  }), /Unrecognized key.*model/);
  assert.throws(() => planSuite({
    ...suite, cases: [{ ...suite.cases[0], fixtures: { '../outside.txt': policy } }],
  }, { resultRoot: root }), /workspace-local path/);
  assert.throws(() => planSuite({
    ...suite, cases: [{
      ...suite.cases[0], fixtures: { './AGENTS.md': policy },
      instructions: { source: policy, destination: 'AGENTS.md' },
    }],
  }, { resultRoot: root }), /staged paths overlap/);
  assert.equal(existsSync(root), false);
});

test('allowedTools are validated, forwarded to acpx, recorded, and fingerprinted', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const check = { ok: () => true };
  const stub = join(dir, 'acpx-stub.mjs');
  const argsFile = join(dir, 'args.txt');
  writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argsFile}'\nexit 1\n`);
  chmodSync(stub, 0o755);
  const suite = agentSuite('tools', [
    { id: 'task', prompt: 'Task', checks: check },
  ], [
    { id: 'local', harness: 'fixture', model: 'fixture', acpx: stub, allowedTools: ['read_file', 'search'] },
  ]);
  assert.throws(() => planSuite({ ...suite, configurations: [{ ...suite.configurations[0], allowedTools: ['read_file', 'read_file'] }] }, { resultRoot: join(dir, 'invalid') }), /allowedTools/);
  const root = join(dir, 'out');
  const first = await runSuite(suite, { resultRoot: root });
  assert.equal(first.cells[0].status, 'failed');
  assert.deepEqual(first.cells[0].allowed_tools, ['read_file', 'search']);
  const argRuns = readFileSync(argsFile, 'utf8').trim().split('\n');
  assert.match(argRuns[0], /--allowed-tools read_file,search/);
  const firstFingerprint = first.cells[0].execution_fingerprint;
  suite.configurations[0].allowedTools = ['read_file'];
  const second = await runSuite(suite, { resultRoot: root });
  assert.notEqual(second.cells[0].execution_fingerprint, firstFingerprint);
  assert.equal(second.cells[0].attempts.length, 2);
  assert.match(readFileSync(argsFile, 'utf8').trim().split('\n').at(-1), /--allowed-tools read_file(?: |$)/);
  const directResult = join(dir, 'direct');
  await assert.rejects(runTrial({ task: 'direct', prompt: 'Task', mode: 'absent', result: directResult, model: 'fixture', harness: 'fixture', acpx: stub, allowedTools: ['bad,tool'] }), /allowedTools/);
  const direct = await runTrial({ task: 'direct', prompt: 'Task', mode: 'absent', result: directResult, model: 'fixture', harness: 'fixture', acpx: stub, allowedTools: ['direct_tool'] });
  assert.equal(direct.allowed_tools[0], 'direct_tool');
  assert.match(readFileSync(argsFile, 'utf8').trim().split('\n').at(-1), /--allowed-tools direct_tool/);
});

test('concurrency stays within the global and per-harness caps', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-cap-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = join(dir, 'release');
  const barrier = join(dir, 'barrier');
  quietEnv(t, {
    ACP_EVAL_MODE: 'delay',
    ACP_EVAL_HOLD: '1',
    ACP_EVAL_RELEASE: release,
    ACP_EVAL_BARRIER: barrier,
    ACP_EVAL_BARRIER_COUNT: '2',
  });
  const suite = agentSuite('caps', [
    { id: 'one', prompt: 'Task', checks: { ok: () => true } },
    { id: 'two', prompt: 'Task', checks: { ok: () => true } },
  ], [
    { id: 'local', harness: 'fixture', model: 'fixture', agentCommand: localAgent() },
  ]);
  const wide = tracker();
  const wideRun = runSuite(suite, { resultRoot: join(dir, 'wide'), concurrency: 2, observer: wide.observer });
  await waitFor(() => existsSync(barrier) && readdirSync(barrier).length >= 2);
  assert.equal(wide.max, 2);
  assert.equal(wide.inFlight, 2);
  writeFileSync(release, 'go');
  const wideManifest = await wideRun;
  assert.deepEqual(wideManifest.cells.map(cell => cell.case_id), ['one', 'two']);
  assert.equal(wideManifest.counts.completed, 2);

  delete process.env.ACP_EVAL_BARRIER;
  delete process.env.ACP_EVAL_BARRIER_COUNT;
  const serialRelease = join(dir, 'serial-release');
  process.env.ACP_EVAL_RELEASE = serialRelease;
  const serial = tracker();
  const serialRun = runSuite(suite, { resultRoot: join(dir, 'serial'), concurrency: 1, observer: serial.observer });
  await waitFor(() => serial.inFlight === 1);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(serial.max, 1);
  assert.equal(serial.inFlight, 1);
  writeFileSync(serialRelease, 'go');
  const serialManifest = await serialRun;
  assert.equal(serialManifest.counts.completed, 2);

  const cappedRelease = join(dir, 'capped-release');
  process.env.ACP_EVAL_RELEASE = cappedRelease;
  const capped = tracker();
  const cappedRun = runSuite(suite, {
    resultRoot: join(dir, 'capped'), concurrency: 2, harnessConcurrency: { fixture: 1 }, observer: capped.observer,
  });
  await waitFor(() => capped.inFlight === 1);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(capped.max, 1);
  writeFileSync(cappedRelease, 'go');
  const cappedManifest = await cappedRun;
  assert.equal(cappedManifest.counts.completed, 2);
});

test('one failed cell still lets the other finish, and a rerun does not retry it', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-fail-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'launches.txt');
  quietEnv(t, { ACP_EVAL_LAUNCH_LOG: log });
  const suite = agentSuite('failures', [
    { id: 'task', prompt: 'Task', checks: { ok: () => true } },
  ], [
    { id: 'good', harness: 'fixture', model: 'fixture', agentCommand: localAgent() },
    { id: 'bad', harness: 'other', model: 'fixture', acpx: join(dir, 'missing-executable') },
  ]);
  const root = join(dir, 'out');
  const manifest = await runSuite(suite, { resultRoot: root, concurrency: 2 });
  assert.equal(manifest.counts.completed, 1);
  assert.equal(manifest.counts.failed, 1);
  assert.equal(manifest.suite_status, 'complete');
  assert.equal(launches(log), 1);
  await runSuite(suite, { resultRoot: root, concurrency: 2 });
  assert.equal(launches(log), 1);
  assert.equal(existsSync(join(root, 'suite.json')), true);
});

test('interruption marks the running attempt and resume continues in a new directory', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'launches.txt');
  const release = join(dir, 'release');
  quietEnv(t, { ACP_EVAL_MODE: 'delay', ACP_EVAL_HOLD: '1', ACP_EVAL_RELEASE: release, ACP_EVAL_LAUNCH_LOG: log });
  const suite = agentSuite('resume', [
    { id: 'one', prompt: 'Task', checks: { ok: () => true } },
    { id: 'two', prompt: 'Task', checks: { ok: () => true } },
  ], [
    { id: 'local', harness: 'fixture', model: 'fixture', agentCommand: localAgent() },
  ]);
  const root = join(dir, 'out');
  const controller = new AbortController();
  const watch = tracker();
  const interrupted = runSuite(suite, { resultRoot: root, concurrency: 1, signal: controller.signal, observer: watch.observer });
  await waitFor(() => launches(log) === 1 && watch.inFlight === 1);
  controller.abort();
  const stopped = await interrupted;
  assert.equal(stopped.suite_status, 'interrupted');
  assert.equal(stopped.cells[0].attempts[0].status, 'interrupted');
  assert.equal(stopped.cells[1].status, 'planned');
  assert.equal(launches(log), 1);
  assert.equal(existsSync(join(root, 'suite.json')), true);
  assert.equal(existsSync(join(root, '.suite.lock')), false);
  writeFileSync(release, 'go');
  const resumed = await runSuite(suite, { resultRoot: root, concurrency: 1 });
  assert.equal(resumed.suite_status, 'complete');
  assert.equal(resumed.counts.completed, 2);
  assert.equal(resumed.cells[0].attempts[0].status, 'interrupted');
  assert.equal(resumed.cells[0].attempts[1].status, 'completed');
  assert.notEqual(resumed.cells[0].attempts[0].result, resumed.cells[0].attempts[1].result);
  assert.equal(existsSync(resumed.cells[0].attempts[0].result), true);
  assert.equal(launches(log), 3);
});

test('regrading reuses execution evidence until a fixture changes', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-regrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'launches.txt');
  quietEnv(t, { ACP_EVAL_LAUNCH_LOG: log });
  const fixture = join(dir, 'note.txt');
  writeFileSync(fixture, 'v1');
  const suite = agentSuite('notes', [
    { id: 'first', prompt: 'Task', fixtures: { 'note.txt': fixture }, checks: { ok: () => true } },
    { id: 'second', prompt: 'Other', checks: { ok: () => true } },
  ], [
    { id: 'local', harness: 'fixture', model: 'fixture', agentCommand: localAgent() },
  ]);
  suite.graderRevision = 'grade-v1';
  suite.gates = { quality: { pass: ['absent', 'present'] } };
  const root = join(dir, 'out');
  const first = await runSuite(suite, { resultRoot: root, concurrency: 2 });
  assert.equal(first.counts.completed, 2);
  assert.equal(launches(log), 2);
  assert.deepEqual(first.cells.map(cell => cell.case_id), ['first', 'second']);
  const manifestPath = join(root, 'suite.json');
  const saved = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.deepEqual(saved.gates, suite.gates);
  assert.equal(Object.hasOwn(first, 'comparisons'), false);
  assert.equal(Object.hasOwn(saved, 'comparisons'), false);
  assert.deepEqual(readSuiteResults(root).cells, first.cells);

  const missing = structuredClone(saved);
  missing.cells.pop();
  writeFileSync(manifestPath, JSON.stringify(missing));
  assert.throws(() => readSuiteResults(root), /invalid suite result counts/);

  const invalid = structuredClone(saved);
  invalid.cells[0].attempts[0].status = 'unknown';
  writeFileSync(manifestPath, JSON.stringify(invalid));
  assert.throws(() => readSuiteResults(root), /invalid suite attempt/);

  const tampered = structuredClone(saved);
  tampered.cells[0].execution_fingerprint = tampered.cells[0].attempts[0].execution_fingerprint = 'wrong';
  writeFileSync(manifestPath, JSON.stringify(tampered));
  assert.throws(() => readSuiteResults(root), /recording/);
  tampered.cells[0].status = tampered.cells[0].attempts[0].status = 'failed';
  tampered.counts.completed -= 1;
  tampered.counts.failed += 1;
  writeFileSync(manifestPath, JSON.stringify(tampered));
  assert.throws(() => readSuiteResults(root), /recording/);
  writeFileSync(manifestPath, JSON.stringify(saved));
  assert.equal(JSON.parse(readFileSync(join(first.cells[0].result, 'grade.json'), 'utf8')).grader_revision,
    (await import('./index.mjs')).graderRevision(suite.cases[0].checks, 'grade-v1'));
  const regrade = await runSuite(suite, { resultRoot: root, filter: { cases: ['first'] } });
  assert.equal(launches(log), 2);
  assert.equal(regrade.counts.skipped, 1);
  assert.equal(regrade.cells.find(cell => cell.case_id === 'first').attempts.length, 1);
  suite.graderRevision = 'grade-v2';
  const revised = await runSuite(suite, { resultRoot: root, filter: { cases: ['first'] } });
  assert.equal(launches(log), 2);
  assert.equal(revised.cells.find(cell => cell.case_id === 'first').attempts.length, 1);
  assert.equal(JSON.parse(readFileSync(revised.cells.find(cell => cell.case_id === 'first').result + '/grade.json', 'utf8')).grader_revision,
    (await import('./index.mjs')).graderRevision(suite.cases[0].checks, 'grade-v2'));
  writeFileSync(fixture, 'v2');
  const changed = await runSuite(suite, { resultRoot: root, filter: { cases: ['first'] } });
  assert.equal(launches(log), 3);
  const updated = changed.cells.find(cell => cell.case_id === 'first');
  assert.equal(updated.attempts.length, 2);
  assert.notEqual(updated.attempts[0].execution_fingerprint, updated.attempts[1].execution_fingerprint);
  assert.equal(changed.cells.find(cell => cell.case_id === 'second').attempts.length, 1);
});

test('a queued trial on a busy harness leaves capacity for another harness', async t => {
  const root = mkdtempSync(join(tmpdir(), 'harness-admission-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  quietEnv(t, { ACP_EVAL_MODE: 'delay', ACP_EVAL_BARRIER: join(root, 'barrier'), ACP_EVAL_BARRIER_COUNT: '2' });
  const starts = [];
  const suite = agentSuite('admission', [{ id: 'task', repeats: 2, prompt: 'Task', checks: { ok: () => true } }],
    ['alpha', 'beta'].map(harness => ({ id: harness, harness, model: 'fixture', concurrency: 1, agentCommand: localAgent() })));
  const result = await runSuite(suite, { resultRoot: root, concurrency: 2, observer(event) {
    if (event.phase === 'started') starts.push(event.harness);
  } });
  assert.equal(result.counts.completed, 4);
  assert.deepEqual(new Set(starts.slice(0, 2)), new Set(['alpha', 'beta']));
});

test('a manifest write failure stops admission of queued trials', async t => {
  const root = mkdtempSync(join(tmpdir(), 'manifest-write-error-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, 'launches');
  quietEnv(t, { ACP_EVAL_LAUNCH_LOG: log });
  const suite = agentSuite('write-error', [{ id: 'task', repeats: 3, prompt: 'Task', checks: { ok: () => true } }],
    [{ id: 'local', harness: 'fixture', model: 'fixture', agentCommand: localAgent() }]);
  await assert.rejects(runSuite(suite, { resultRoot: root, concurrency: 1, observer(event) {
    if (event.phase === 'started') {
      const path = join(root, 'suite.json');
      rmSync(path);
      mkdirSync(path);
    }
  } }), /suite\.json/);
  assert.equal(launches(log), 1);
});

test('one result root admits only one suite writer', { timeout: 20_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'suite-writer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = join(dir, 'release');
  const log = join(dir, 'launches');
  quietEnv(t, { ACP_EVAL_MODE: 'delay', ACP_EVAL_HOLD: '1', ACP_EVAL_RELEASE: release, ACP_EVAL_LAUNCH_LOG: log });
  const suite = agentSuite('one-writer', [{ id: 'task', prompt: 'Task', checks: { ok: () => true } }],
    [{ id: 'local', harness: 'fixture', model: 'fixture', agentCommand: localAgent() }]);
  const resultRoot = join(dir, 'results');
  const running = runSuite(suite, { resultRoot });
  try {
    await waitFor(() => launches(log) === 1);
    await assert.rejects(runSuite(suite, { resultRoot }), /already have a writer/);
    await assert.rejects(gradeSuiteResults(suite, { resultRoot }), /already have a writer/);
  } finally {
    writeFileSync(release, 'go');
    await running;
  }
  assert.equal((await gradeSuiteResults(suite, { resultRoot })).counts.completed, 1);
  assert.equal(launches(log), 1);
  assert.equal(existsSync(join(resultRoot, '.suite.lock')), false);
});

test('suite completion observer errors are included in saved results', async t => {
  const root = mkdtempSync(join(tmpdir(), 'suite-observer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const suite = agentSuite('observer', [{ id: 'task', prompt: 'Task', checks: { ok: () => true } }],
    [{ id: 'local', harness: 'fixture', model: 'fixture', agentCommand: localAgent() }]);
  const controller = new AbortController();
  controller.abort();
  const manifest = await runSuite(suite, { resultRoot: root, signal: controller.signal, observer(event) {
    if (event.type === 'suite' && event.phase === 'finished') throw null;
  } });
  assert.deepEqual(manifest.observer_errors, [{ phase: 'finished', id: null, error: 'null' }]);
  assert.deepEqual(readSuiteResults(root).observer_errors, manifest.observer_errors);
});
