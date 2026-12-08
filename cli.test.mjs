import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createConsoleReporter, evaluateGates, exitStatus, renderTable } from './report.mjs';
import { runSuite } from './suite.mjs';

const checkout = import.meta.dirname;
const suites = join(checkout, 'test-support/suites');
const CLEAR = ['ACP_EVAL_MODE', 'ACP_EVAL_BARRIER', 'ACP_EVAL_BARRIER_COUNT', 'ACP_EVAL_HOLD', 'ACP_EVAL_RELEASE', 'ACP_EVAL_PIDS', 'ACP_EVAL_LAUNCH_LOG'];

test('report compares peak context for two instruction revisions with matching inputs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-context-revisions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const instructions = join(root, 'policy.md');
  const fixture = join(root, 'input.txt');
  const scenario = join(root, 'scenario.json');
  const agentCommand = [process.execPath, join(checkout, 'test-support/local-agent.mjs'), '--scenario=' + scenario].map(JSON.stringify).join(' ');
  const suite = {
    id: 'context', configurations: [{ id: 'local', harness: 'fixture', model: 'fixture', agentCommand }],
    cases: [{ id: 'lookup', prompt: 'Read input.txt and save the answer.', modes: ['present'],
      instructions: { source: instructions, destination: 'AGENTS.md' }, fixtures: { 'input.txt': fixture },
      checks: { answer: ({ workspace }) => assert.equal(readFileSync(join(workspace, 'answer'), 'utf8'), '42') },
    }],
    gates: { efficiency: { metric: 'peak_context_used', maxDelta: -1 } },
  };
  async function record(name, peak) {
    writeFileSync(instructions, name);
    writeFileSync(scenario, JSON.stringify({
      files: { answer: '42' },
      updates: [peak, 19].map(used => ({ sessionUpdate: 'usage_update', used, size: 8000 })),
    }));
    const resultRoot = join(root, name);
    await runSuite(suite, { resultRoot });
    return resultRoot;
  }
  writeFileSync(fixture, '42');
  const current = await record('current', 7000);
  const revised = await record('revised', 4500);
  const report = (path, baseline) => run(process.execPath, [join(checkout, 'cli.mjs'), 'report', path, '--baseline', baseline, '--format', 'json']);
  const result = report(revised, current);
  assert.equal(result.status, 0, result.stderr);
  const { rows, comparisons, gates } = JSON.parse(result.stdout);
  const [pair] = comparisons.pairs;
  assert.equal(pair.baseline.mode, 'present');
  assert.equal(pair.treatment.mode, 'present');
  assert.deepEqual(pair.effort.context_used, { baseline: 19, treatment: 19, delta: 0 });
  assert.deepEqual(pair.effort.peak_context_used, { baseline: 7000, treatment: 4500, delta: -2500 });
  assert.equal(rows[0].attempts[0].peak_context_used, 4500);
  assert.equal(rows[0].effort.peak_context_used.value, 4500);
  assert.equal(gates.met, true);
  assert.equal(report(current, revised).status, 1);
  writeFileSync(fixture, 'changed input');
  const changed = await record('changed', 1000);
  const mismatch = report(changed, current);
  assert.equal(mismatch.status, 2);
  assert.match(mismatch.stderr, /matching trial settings/);
});

function childEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of CLEAR) delete env[key];
  return { ...env, ...extra };
}

function run(bin, args, { env = childEnv(), timeout = 30_000 } = {}) {
  return spawnSync(bin, args, { encoding: 'utf8', env, timeout });
}

test('console progress, exit precedence, and the example report stay explicit', () => {
  const tty = [];
  const ttyStream = { isTTY: true, columns: 80, write(chunk) { tty.push(chunk); return true; } };
  const records = [];
  const reporter = createConsoleReporter(ttyStream, { log(record) { records.push(record); } });
  reporter({ type: 'suite', phase: 'planned', planned: 2, maximum: 3 });
  reporter({ type: 'trial', phase: 'started', id: 'slow', status: 'running' });
  reporter({ type: 'trial', phase: 'finished', id: 'fast', status: 'completed' });
  reporter({ type: 'suite', phase: 'finished', suite_status: 'complete' });
  assert.match(tty.join(''), /planned 2 maximum 3/);
  assert.match(tty.join(''), /started slow running/);
  assert.match(tty.join(''), /finished fast completed/);
  assert.match(tty.join(''), /suite complete/);
  assert.deepEqual(records.map(record => [record.type, record.event.phase]), [
    ['info', 'planned'], ['start', 'started'], ['info', 'finished'], ['info', 'finished'],
  ]);
  assert.equal(records[2].event.id, 'fast');

  const plain = [];
  const plainStream = { isTTY: false, write(chunk) { plain.push(chunk); return true; } };
  const lines = createConsoleReporter(plainStream);
  lines({ type: 'suite', phase: 'planned', planned: 1, maximum: 2 });
  lines({ type: 'trial', phase: 'started', id: 'slow', status: 'running' });
  lines({ type: 'trial', phase: 'finished', id: 'slow', status: 'failed' });
  lines({ type: 'trial', phase: 'finished', id: 'slow', status: 'cancelled' });
  lines({ type: 'trial', phase: 'skipped', id: 'other', status: 'skipped' });
  lines({ type: 'suite', phase: 'finished', suite_status: 'interrupted' });
  assert.doesNotMatch(plain.join(''), /\r|\x1b\[\d*[ABCDGJK]/u);
  assert.match(plain.join(''), /finished slow failed/);
  assert.match(plain.join(''), /finished slow cancelled/);
  assert.match(plain.join(''), /skipped other filter/);
  assert.match(plain.join(''), /suite interrupted/);

  const example = JSON.parse(readFileSync(join(checkout, 'examples/report.example.json'), 'utf8'));
  assert.equal(example.schema_version, 1);
  for (const key of ['planned', 'attempted', 'gradable', 'passed', 'failed_assertions', 'execution_errors', 'cancellations', 'skipped']) {
    assert.equal(typeof example.counts[key].value, 'number');
    assert.equal(typeof example.counts[key].denominator, 'number');
  }
  assert.equal(example.rows[0].effort.tool_calls.value, 0);
  assert.equal(example.rows[0].effort.tool_calls.unit, 'count');
  assert.equal(example.rows[0].effort.duration.unit, 's');
  assert.equal(example.rows[0].effort.input_tokens.unit, 'tokens');
  assert.equal(example.rows[1].effort.tool_calls.value, null);
  assert.equal(example.comparisons.counts.unmatched, example.comparisons.unmatched.length);
  assert.deepEqual(example.gates, evaluateGates(example.rows, example.comparisons.pairs));
  const table = renderTable(example);
  assert.match(table, /calls 0/);
  assert.match(table, /calls unknown/);
  assert.match(table, /evidence: run-example\/unmetered__local__absent__r1\/attempt-1/);
  assert.match(table, /diagnostic: Output did not match the expected text/);

  const interrupted = [{ selected: true, status: 'interrupted' }];
  assert.equal(exitStatus({ signal: true, cells: interrupted, suiteStatus: 'interrupted', gate: { met: false, results: [{ reason: 'assertion_failed' }] }, observerErrors: [{ error: 'x' }] }), 130);
  assert.equal(exitStatus({ cells: [{ selected: true, status: 'completed' }], gate: { met: false, results: [{ reason: 'assertion_failed' }] }, observerErrors: [{ error: 'x' }] }), 2);
  assert.equal(exitStatus({ cells: [{ selected: true, status: 'failed' }], suiteStatus: 'complete', gate: { met: false, results: [{ reason: 'incomplete' }] } }), 2);
  assert.equal(exitStatus({ cells: [{ selected: true, status: 'completed' }], suiteStatus: 'complete', gate: { met: false, results: [{ reason: 'assertion_failed' }] } }), 1);
  assert.equal(exitStatus({ cells: [{ selected: true, status: 'completed' }], suiteStatus: 'complete', gate: { met: false, results: [{ reason: 'missing_metric' }] } }), 1);
  assert.equal(exitStatus({
    cells: [{ selected: true, status: 'completed' }, { selected: false, status: 'planned' }],
    suiteStatus: 'partial',
    gate: { met: true, results: [] },
  }), 0);
});

test('CLI uses command-specific options, typed values, and repeatable filters', () => {
  const cli = (...args) => run(process.execPath, [join(checkout, 'cli.mjs'), ...args]);
  const suite = join(suites, 'finish-order.mjs');
  const help = cli('run', suite, '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--out <dir>/);
  assert.doesNotMatch(help.stdout, /--format/);

  const filtered = cli('plan', suite, '--case', 'slow', '--case=fast', '--repeat', '1', '--repeat=2');
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.match(filtered.stdout, /selected 2/);

  const literalPath = cli('plan', '--', '--suite.mjs');
  assert.equal(literalPath.status, 2);
  assert.match(literalPath.stderr, /Cannot find module .*--suite\.mjs/);

  for (const [args, diagnostic] of [
    [['unknown'], /unknown command 'unknown'/],
    [['plan'], /missing required argument 'suite'/],
    [['plan', ''], /Expected a non-empty path/],
    [['plan', suite, 'extra'], /too many arguments/],
    [['plan', suite, '--repeat', '0'], /Expected a positive integer/],
    [['plan', suite, '--out='], /Expected a non-empty path/],
    [['plan', suite, '--format', 'json'], /unknown option '--format'/],
    [['run', suite], /required option '--out <dir>' not specified/],
    [['run', suite, '--out'], /option '--out <dir>' argument missing/],
    [['run', suite, '--out='], /Expected a non-empty path/],
    [['run', suite, '--out', 'unused', '--concurrency', '1.5'], /Expected a positive integer/],
    [['run', 'missing-suite.mjs', '--out', 'unused', '--reporter='], /Expected a non-empty path/],
    [['grade', suite], /required option '--results <dir>' not specified/],
    [['report', ''], /Expected a non-empty path/],
    [['report', 'results', '--prices='], /Expected a non-empty path/],
    [['report', 'results', '--format', 'unknown'], /Allowed choices are json, text/],
  ]) {
    const result = cli(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, diagnostic);
  }
});

test('CLI identifies bad prices files and explains how to load a suite factory', t => {
  const cli = (...args) => run(process.execPath, [join(checkout, 'cli.mjs'), ...args]);
  const directory = mkdtempSync(join(tmpdir(), 'acp-evals-cli-input-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const prices = join(directory, 'prices.json');
  writeFileSync(prices, '{ broken JSON }');
  const invalidPrices = cli('report', directory, '--prices', prices);
  assert.equal(invalidPrices.status, 2, invalidPrices.stderr);
  assert.equal(invalidPrices.stdout, '');
  assert.ok(invalidPrices.stderr.startsWith(`invalid prices ${prices}: `));

  const factory = cli('plan', join(checkout, 'examples', 'skill.eval.mjs'));
  assert.equal(factory.status, 2, factory.stderr);
  assert.equal(factory.stdout, '');
  assert.match(factory.stderr, /exports a suite factory.*export the returned suite object/);
});

test('the installed CLI plans, runs, grades, and reports', { timeout: 180_000 }, async t => {
  const installDir = mkdtempSync(join(tmpdir(), 'acp-evals-cli-'));
  t.after(() => rmSync(installDir, { recursive: true, force: true }));
  writeFileSync(join(installDir, 'package.json'), JSON.stringify({ name: 'cli-consumer', private: true }));
  const installed = spawnSync('npm', ['install', '--silent', checkout], {
    cwd: installDir, encoding: 'utf8', timeout: 120_000, env: childEnv(),
  });
  assert.equal(installed.status, 0, installed.stderr);
  const bin = join(installDir, 'node_modules', '.bin', 'acp-evals');
  const baseline = join(suites, 'baseline-ok.mjs');
  const strict = join(suites, 'baseline-strict.mjs');
  const usage = join(suites, 'usage-gap.mjs');
  const order = join(suites, 'finish-order.mjs');
  const throwing = join(suites, 'throwing-reporter.mjs');
  const work = mkdtempSync(join(tmpdir(), 'acp-evals-cli-work-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));

  const planned = run(bin, ['plan', order]);
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(planned.stdout, /selected 2/);
  assert.match(planned.stdout, /maximum 2/);
  assert.match(planned.stdout, /slow local fixture absent 1/);
  assert.match(planned.stdout, /fast local fixture absent 1/);
  const filtered = run(bin, ['plan', order, '--case', 'slow']);
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.match(filtered.stdout, /selected 1/);
  assert.match(filtered.stdout, /maximum 2/);
  assert.doesNotMatch(filtered.stdout, /fast local/);

  const out = join(work, 'baseline');
  const live = run(bin, ['run', baseline, '--out', out, '--concurrency', '2']);
  assert.equal(live.status, 0, live.stderr);
  assert.equal(live.stdout, '');
  assert.match(live.stderr, /diagnostic:/);
  const saved = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'));
  assert.equal(saved.schema_version, 1);
  assert.equal(saved.gates.met, true);
  const absent = saved.rows.find(row => row.mode === 'absent');
  const present = saved.rows.find(row => row.mode === 'present');
  assert.equal(absent.failed, 1);
  assert.equal(present.passed, 1);
  assert.equal(absent.evidence.startsWith('/'), false);
  assert.equal(existsSync(join(out, absent.evidence, 'grade.json')), true);
  assert.deepEqual(saved.rows.map(row => row.mode), ['absent', 'present']);

  const gateFile = join(out, 'gates.json');
  writeFileSync(gateFile, '{}\n');
  const manifestGateReplay = run(bin, ['report', out, '--format', 'json']);
  assert.equal(manifestGateReplay.status, 0, manifestGateReplay.stderr);
  assert.deepEqual(JSON.parse(manifestGateReplay.stdout).gates, saved.gates);

  const graded = run(bin, ['grade', baseline, '--results', out]);
  assert.equal(graded.status, 0, graded.stderr);
  assert.equal(graded.stdout, '');
  const reported = run(bin, ['report', out, '--format', 'json']);
  assert.equal(reported.status, 0, reported.stderr);
  assert.equal(reported.stdout, `${JSON.stringify(JSON.parse(reported.stdout))}\n`);
  const replay = JSON.parse(reported.stdout);
  assert.deepEqual(replay, JSON.parse(readFileSync(join(out, 'report.json'), 'utf8')));
  const again = run(bin, ['report', out, '--format', 'json']);
  assert.deepEqual(JSON.parse(again.stdout), replay);

  const firstEvidence = join(out, absent.evidence);
  const savedGrade = readFileSync(join(firstEvidence, 'grade.json'), 'utf8');
  rmSync(join(firstEvidence, 'grade.json'));
  const incompleteReplay = run(bin, ['report', out, '--format', 'json']);
  assert.equal(incompleteReplay.status, 2, incompleteReplay.stderr);
  assert.equal(JSON.parse(incompleteReplay.stdout).gates.results.some(item => item.reason === 'incomplete'), true);
  writeFileSync(join(firstEvidence, 'grade.json'), savedGrade);

  const log = join(work, 'launches.txt');
  for (const args of [
    ['plan', baseline],
    ['grade', baseline, '--results', out],
    ['report', out, '--format', 'json'],
  ]) {
    const result = run(bin, args, { env: childEnv({ ACP_EVAL_LAUNCH_LOG: log }) });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(existsSync(log), false);

  const orderOut = join(work, 'order');
  const ordered = run(bin, ['run', order, '--out', orderOut, '--concurrency', '2'], { env: childEnv({ CI: 'true' }) });
  assert.equal(ordered.status, 0, ordered.stderr);
  assert.equal(ordered.stdout, '');
  const events = ordered.stderr.split('\n');
  const trials = events.filter(line => /^\[(start|info)\] (started|finished) (fast|slow)__/u.test(line));
  assert.equal(trials.length, 4);
  assert.ok(trials.slice(0, 2).every(line => line.includes('started ')));
  assert.match(trials[2], /finished fast__/);
  assert.match(trials[3], /finished slow__/);
  const orderReport = JSON.parse(readFileSync(join(orderOut, 'report.json'), 'utf8'));
  assert.deepEqual(orderReport.rows.map(row => row.case_id), ['slow', 'fast']);

  const strictOut = join(work, 'strict');
  const strictRun = run(bin, ['run', strict, '--out', strictOut, '--concurrency', '2']);
  assert.equal(strictRun.status, 1, strictRun.stderr);
  const strictReport = JSON.parse(readFileSync(join(strictOut, 'report.json'), 'utf8'));
  assert.equal(strictReport.gates.met, false);
  assert.equal(strictReport.gates.results.some(item => item.reason === 'assertion_failed' && item.mode === 'absent'), true);

  const usageOut = join(work, 'usage');
  const usageRun = run(bin, ['run', usage, '--out', usageOut, '--concurrency', '2']);
  assert.equal(usageRun.status, 1, usageRun.stderr);
  assert.match(usageRun.stderr, /calls unknown/);
  assert.doesNotMatch(usageRun.stderr, /calls 0/);
  const usageReport = JSON.parse(readFileSync(join(usageOut, 'report.json'), 'utf8'));
  assert.equal(usageReport.rows.every(row => row.effort.tool_calls.value === null), true);
  assert.equal(usageReport.gates.results.some(item => item.reason === 'missing_metric'), true);

  const invalidLog = join(work, 'invalid-launches.txt');
  const invalid = run(bin, ['run', order, '--out', join(work, 'invalid'), '--case', 'missing'], {
    env: childEnv({ ACP_EVAL_LAUNCH_LOG: invalidLog }),
  });
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /no trials match the filter/);
  assert.equal(existsSync(invalidLog), false);
  const misspelled = run(bin, ['plan', order, '--cases', 'slow'], { env: childEnv({ ACP_EVAL_LAUNCH_LOG: invalidLog }) });
  assert.equal(misspelled.status, 2, misspelled.stderr);
  assert.match(misspelled.stderr, /unknown option '--cases'/);
  assert.equal(existsSync(invalidLog), false);

  const invalidPrices = join(work, 'invalid-prices.json');
  writeFileSync(invalidPrices, '{}\n');
  const badPrices = run(bin, ['run', order, '--out', join(work, 'bad-prices'), '--prices', invalidPrices], {
    env: childEnv({ ACP_EVAL_LAUNCH_LOG: invalidLog }),
  });
  assert.equal(badPrices.status, 2, badPrices.stderr);
  assert.match(badPrices.stderr, /invalid prices/);
  assert.equal(existsSync(invalidLog), false);

  const thrownOut = join(work, 'thrown');
  const thrown = run(bin, ['run', strict, '--out', thrownOut, '--concurrency', '2', '--reporter', throwing]);
  assert.equal(thrown.status, 2, thrown.stderr);
  assert.match(thrown.stderr, /reporter blew up/);
  const thrownReport = JSON.parse(readFileSync(join(thrownOut, 'report.json'), 'utf8'));
  assert.equal(thrownReport.gates.met, false);
  assert.equal(existsSync(join(thrownOut, thrownReport.rows[0].evidence, 'workspace')), true);

  const errorOut = join(work, 'error');
  const errored = run(bin, ['run', strict, '--out', errorOut], { env: childEnv({ ACP_EVAL_MODE: 'error' }) });
  assert.equal(errored.status, 2, errored.stderr);
  const errorReport = JSON.parse(readFileSync(join(errorOut, 'report.json'), 'utf8'));
  assert.ok(errorReport.counts.execution_errors.value > 0);
  assert.equal(errorReport.gates.results.some(item => item.reason === 'incomplete'), true);

  const interruptOut = join(work, 'interrupt');
  const interruptLog = join(work, 'interrupt-launches.txt');
  const child = spawn(bin, ['run', baseline, '--out', interruptOut, '--concurrency', '1'], {
    env: childEnv({
      ACP_EVAL_MODE: 'delay',
      ACP_EVAL_HOLD: '1',
      ACP_EVAL_RELEASE: join(work, 'never'),
      ACP_EVAL_LAUNCH_LOG: interruptLog,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { output.stdout += chunk; });
  child.stderr.on('data', chunk => { output.stderr += chunk; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (existsSync(interruptLog) && readFileSync(interruptLog, 'utf8').trim()) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(interruptLog), true, output.stderr);
  child.kill('SIGINT');
  const exitCode = await new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 20_000);
    child.once('exit', code => { clearTimeout(timer); resolve(code); });
  });
  assert.equal(exitCode, 130, output.stderr);
  assert.equal(existsSync(join(interruptOut, 'suite.json')), true);
});

test('grade persists selected gates and filtered reports use selected rows for exit status', { timeout: 30_000 }, t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-saved-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resultRoot = join(root, 'results');
  const suitePath = join(root, 'suite.mjs');
  const peer = [process.execPath, join(checkout, 'test-support/local-agent.mjs')].map(JSON.stringify).join(' ');
  const policy = join(root, 'policy.txt');
  writeFileSync(policy, 'Framework test policy.');
  const writeSuite = (gates, oneChecks) => writeFileSync(suitePath, `import { SetupError } from ${JSON.stringify(join(checkout, 'index.mjs'))};
    export const suite = {
      id: 'saved', gates: { quality: ${JSON.stringify(gates)} },
      cases: [
        { id: 'one', prompt: 'Run the first trial.', modes: ['absent'], checks: ${oneChecks} },
        { id: 'good', prompt: 'Run the second trial.', modes: ['present'], checks: { expected: () => true },
          instructions: { source: ${JSON.stringify(policy)}, destination: 'AGENTS.md' } },
      ], configurations: [{ id: 'local', harness: 'local', model: 'fixture', agentCommand: ${JSON.stringify(peer)} }],
    };\n`);
  writeSuite({ allowFailure: ['absent'] }, '{ expected: () => true }');
  const executed = run(process.execPath, [join(checkout, 'cli.mjs'), 'run', suitePath, '--out', resultRoot]);
  assert.equal(executed.status, 0, executed.stderr);
  const manifest = JSON.parse(readFileSync(join(resultRoot, 'suite.json'), 'utf8'));
  const one = manifest.cells.find(cell => cell.case_id === 'one');
  writeSuite({ pass: ['absent'] }, `{
    setup: () => { throw new SetupError('grader setup unavailable'); },
    later: () => true,
  }`);

  const graded = run(process.execPath, [join(checkout, 'cli.mjs'), 'grade', suitePath, '--results', resultRoot]);
  assert.equal(graded.status, 2, graded.stderr);
  const setupGrade = JSON.parse(readFileSync(join(resultRoot, one.result, 'grade.json'), 'utf8'));
  assert.deepEqual(setupGrade.assertions.map(assertion => assertion.outcome), ['setup', 'passed']);
  const replay = run(process.execPath, [join(checkout, 'cli.mjs'), 'report', resultRoot, '--format', 'json']);
  assert.equal(replay.status, 2, replay.stderr);
  const replayReport = JSON.parse(replay.stdout);
  assert.equal(replayReport.gates.results.some(item => item.reason === 'incomplete' && item.mode === 'absent'), true);
  assert.equal(replayReport.counts.gradable.value, 1);

  const filtered = run(process.execPath, [join(checkout, 'cli.mjs'), 'report', resultRoot, '--format', 'json', '--case', 'good']);
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.equal(JSON.parse(filtered.stdout).rows.filter(row => row.selected !== false).length, 1);
});

test('a relocated suite replays offline and refuses swapped recordings', { timeout: 30_000 }, t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-moved-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(checkout, 'cli.mjs');
  const suitePath = join(suites, 'finish-order.mjs');
  const original = join(root, 'original');
  const captured = run(process.execPath, [bin, 'run', suitePath, '--out', original, '--concurrency', '2']);
  assert.equal(captured.status, 0, captured.stderr);
  const expected = JSON.parse(readFileSync(join(original, 'report.json'), 'utf8'));

  const moved = join(root, 'relocated');
  renameSync(original, moved);
  const log = join(root, 'launches.txt');
  const env = childEnv({ ACP_EVAL_LAUNCH_LOG: log });
  const replay = run(process.execPath, [bin, 'report', moved, '--format', 'json'], { env });
  assert.equal(replay.status, 0, replay.stderr);
  assert.deepEqual(JSON.parse(replay.stdout), expected);
  const regraded = run(process.execPath, [bin, 'grade', suitePath, '--results', moved], { env });
  assert.equal(regraded.status, 0, regraded.stderr);

  const [first, second] = expected.rows.map(row => join(moved, row.evidence));
  const gradePath = join(first, 'grade.json');
  writeFileSync(gradePath, readFileSync(join(second, 'grade.json')));
  const stale = run(process.execPath, [bin, 'report', moved, '--format', 'json'], { env });
  assert.equal(stale.status, 2, stale.stderr);
  assert.match(stale.stderr + stale.stdout, /stale grade recording ID/);

  const mismatchedGrade = run(process.execPath, [bin, 'grade', suitePath, '--results', moved], { env });
  assert.equal(mismatchedGrade.status, 2, mismatchedGrade.stderr);
  assert.match(mismatchedGrade.stderr, /stale grade recording ID/);

  rmSync(gradePath);
  const repaired = run(process.execPath, [bin, 'grade', suitePath, '--results', moved], { env });
  assert.equal(repaired.status, 0, repaired.stderr);
  const repairedReplay = run(process.execPath, [bin, 'report', moved, '--format', 'json'], { env });
  assert.equal(repairedReplay.status, 0, repairedReplay.stderr);
  assert.deepEqual(JSON.parse(repairedReplay.stdout), expected);

  const intermediate = join(root, 'temporary-attempt');
  renameSync(first, intermediate);
  renameSync(second, first);
  renameSync(intermediate, second);
  for (const command of [
    [bin, 'report', moved, '--format', 'json'],
    [bin, 'grade', suitePath, '--results', moved],
  ]) {
    const swapped = run(process.execPath, command, { env });
    assert.equal(swapped.status, 2, swapped.stderr);
    assert.match(swapped.stderr + swapped.stdout, /recording/i);
  }
  assert.equal(existsSync(log), false);
});
