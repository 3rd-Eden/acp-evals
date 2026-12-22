import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { waitUntil } from 'sumo/util';
import { once } from 'node:events';
import { localAgent, localConfiguration, peerDefaults } from './test-support/capture.mjs';
import { stripVTControlCharacters } from 'node:util';
import { buildReport, createConsoleReporter, evaluateGates, exitStatus, renderTable } from './report.mjs';
import { gradeSuiteResults, runSuite } from './suite.mjs';
import { suite as recordedSkillSuite } from './examples/snapshots/grok-4.7/skill.eval.mjs';

const checkout = import.meta.dirname;
const suites = join(checkout, 'test-support/suites');

function tableColumns(text, ...names) {
  const [header, ...rows] = stripVTControlCharacters(text).split('\n')
    .filter(line => line.startsWith('│'))
    .map(line => line.split('│').map(cell => cell.trim()));
  return rows.map(row => names.map(name => row[header.indexOf(name)]));
}

test('report compares peak context for two instruction revisions with matching inputs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-context-revisions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const instructions = join(root, 'policy.md');
  const fixture = join(root, 'input.txt');
  const scenario = join(root, 'scenario.json');
  const agentCommand = localAgent + ' ' + JSON.stringify('--scenario=' + scenario);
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
  assert.deepEqual(tableColumns(renderTable({ rows }), 'peak tokens', 'Δ peak'), [['4500', '-2500']]);
  assert.equal(gates.met, true);
  assert.equal(report(current, revised).status, 1);
  await gradeSuiteResults({ ...suite, graderRevision: 'v2' }, { resultRoot: revised });
  const differentGraders = report(revised, current);
  assert.equal(differentGraders.status, 2);
  assert.match(differentGraders.stderr, /different graders/);
  writeFileSync(fixture, 'changed input');
  const changed = await record('changed', 1000);
  const mismatch = report(changed, current);
  assert.equal(mismatch.status, 2);
  assert.match(mismatch.stderr, /matching trial settings/);
});

function run(bin, args, { env = { ...process.env, ...peerDefaults }, timeout = 30_000 } = {}) {
  return spawnSync(bin, args, { encoding: 'utf8', env, timeout });
}

test('reports itemize failed attempts and the passing attempt', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-retry-cost-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resultRoot = join(root, 'results');
  const scenario = join(root, 'scenario.json');
  const suite = {
    id: 'retry-cost',
    configurations: [{ ...localConfiguration, agentCommand: localAgent + ' ' + JSON.stringify('--scenario=' + scenario) }],
    cases: [{ id: 'answer', modes: ['absent'], prompt: 'Answer the question.',
      checks: { answer: ({ workspace }) => readFileSync(join(workspace, 'answer.txt'), 'utf8') === '42' } }],
  };
  function record(amounts, answer, stopReason) {
    const updates = amounts.map(amount => ({ sessionUpdate: 'usage_update', used: 10, cost: { amount, currency: 'USD' } }));
    writeFileSync(scenario, JSON.stringify({ updates, stopReason, files: { 'answer.txt': answer } }));
    return runSuite(suite, { resultRoot });
  }

  const first = await record([1, 2], '41', 'cancelled');
  assert.equal(first.cells[0].status, 'failed');
  assert.equal(buildReport(resultRoot).rows[0].effort.cost.value, 2);
  suite.cases[0].prompt = 'Try to answer the question again.';
  await record([3], '41');
  suite.cases[0].prompt = 'Check the answer before you submit it.';
  await record([4], '42');

  const report = (...args) => run(process.execPath, [join(checkout, 'cli.mjs'), 'report', resultRoot, ...args]);
  const result = report('--format', 'json');
  assert.equal(result.status, 0, result.stderr);
  const { rows: [row], total_cost } = JSON.parse(result.stdout);
  assert.equal(row.effort.cost.value, 4);
  assert.deepEqual(row.attempts.map(({ attempt, status, grade_passed, cost }) => [attempt, status, grade_passed, cost?.value]), [
    [1, 'failed', null, 2],
    [2, 'completed', false, 3],
    [3, 'completed', true, 4],
  ]);
  assert.deepEqual(row.effort.total_cost, {
    value: 9, currency: 'USD', unit: 'USD', entries: [{ value: 9, currency: 'USD' }], attempts_without_cost: 0,
  });
  assert.deepEqual(total_cost, row.effort.total_cost);
  const table = report();
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /Total cost for selected trials \(9 USD\)/);
  assert.deepEqual(tableColumns(table.stdout, 'total cost'), [['9 USD']]);

  writeFileSync(join(resultRoot, row.attempts[1].evidence, 'grade.json'), '{}\n');
  const rebuilt = buildReport(resultRoot);
  assert.equal(rebuilt.rows[0].attempts[1].grade_passed, null);
  assert.equal(rebuilt.total_cost.value, 9);
});

test('report cost totals preserve currencies, unknown costs, and the active selection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-cost-coverage-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resultRoot = join(root, 'results');
  const usage = (amount, currency) => ({ sessionUpdate: 'usage_update', used: 10, cost: { amount, currency } });
  const scenarios = {
    free: [usage(0, 'USD')],
    mixed: [usage(2, 'USD'), usage(3, 'EUR')],
    unmetered: [{ sessionUpdate: 'usage_update', used: 10, inputTokens: 2, outputTokens: 1, cachedTokens: 0 }],
  };
  const configurations = Object.entries(scenarios).map(([id, updates]) => {
    const path = join(root, `${id}.json`);
    writeFileSync(path, JSON.stringify({ updates }));
    return { ...localConfiguration, id, agentCommand: localAgent + ' ' + JSON.stringify('--scenario=' + path) };
  });
  const suite = {
    id: 'cost-coverage',
    configurations: [...configurations, { ...localConfiguration, id: 'planned' }],
    cases: [{ id: 'answer', modes: ['absent'], prompt: 'Answer the question.', checks: { answer: () => true } }],
  };
  await runSuite(suite, { resultRoot, filter: { configurations: Object.keys(scenarios) }, concurrency: 3 });

  const report = buildReport(resultRoot);
  assert.deepEqual(report.total_cost, {
    value: null, currency: null, unit: null, entries: [{ value: 2, currency: 'USD' }, { value: 3, currency: 'EUR' }],
    attempts_without_cost: 1,
  });
  assert.deepEqual(report.rows.find(row => row.configuration_id === 'planned').effort.total_cost.entries, []);
  assert.match(renderTable(report), /Total cost for selected trials \(2 USD, 3 EUR, unknown for 1 attempt\)/);

  const partial = buildReport(resultRoot, { filter: { configurations: ['free', 'unmetered'] } });
  assert.deepEqual(partial.total_cost, {
    value: null, currency: null, unit: null, entries: [{ value: 0, currency: 'USD' }], attempts_without_cost: 1,
  });
  const free = buildReport(resultRoot, { filter: { configurations: ['free'] } });
  assert.equal(free.total_cost.value, 0);

  const prices = { source: 'framework test', date: '2026-12-01', currency: 'USD', per: 1,
    models: { fixture: { input: 1, output: 2, cached: 0 } } };
  const estimated = buildReport(resultRoot, { filter: { configurations: ['free', 'unmetered'] }, prices });
  assert.equal(estimated.total_cost.value, 4);
  assert.equal(estimated.rows.find(row => row.configuration_id === 'unmetered').attempts[0].cost.provenance.kind, 'estimate');
});

test('quality counts repeats once per trial and links each failure to its evidence', async t => {
  const resultRoot = mkdtempSync(join(tmpdir(), 'acp-evals-quality-'));
  t.after(() => rmSync(resultRoot, { recursive: true, force: true }));
  const suite = {
    id: 'quality', configurations: [localConfiguration], repeats: 2,
    cases: [{ id: 'answer', modes: ['absent'], prompt: 'Answer the question.',
      checks: { format: () => false, content: () => false, source: () => true } }],
  };
  await runSuite(suite, { resultRoot });
  const report = buildReport(resultRoot);
  assert.equal(report.quality.length, 1);
  const [group] = report.quality;
  assert.deepEqual(group.passed, { value: 0, denominator: 2 });
  assert.deepEqual(group.checks.map(check => check.passed.value), [0, 0, 2]);
  assert.deepEqual(group.checks[0].failed_trials, report.rows.map(row => row.id));
  assert.deepEqual(group.checks[2].failed_trials, []);
  assert.match(renderTable(report), /format failed in 2\/2 trials/);
  const filtered = buildReport(resultRoot, { filter: { repeats: [2] } });
  assert.deepEqual(filtered.quality[0].checks[0].failed_trials, [report.rows[1].id]);
  assert.equal(filtered.quality[0].passed.denominator, 1);
  await gradeSuiteResults({ ...suite, graderRevision: 'v2' }, { resultRoot, filter: { repeats: [2] } });
  const revised = buildReport(resultRoot);
  assert.deepEqual(revised.quality.map(group => group.passed.denominator), [1, 1]);
  assert.notEqual(revised.quality[0].grader_revision, revised.quality[1].grader_revision);
});

test('the table separates tool call counts from signed differences when both modes pass', async t => {
  const resultRoot = mkdtempSync(join(tmpdir(), 'acp-evals-call-counts-'));
  t.after(() => rmSync(resultRoot, { recursive: true, force: true }));
  cpSync(join(checkout, 'examples/snapshots/grok-4.7/skill'), resultRoot, { recursive: true });
  const suite = { ...recordedSkillSuite, cases: [{ ...recordedSkillSuite.cases[0], checks: { example: () => true } }] };
  await gradeSuiteResults(suite, { resultRoot });
  const report = buildReport(resultRoot);
  assert.deepEqual(tableColumns(renderTable(report), 'mode', 'passed', 'calls', 'Δ calls'), [
    ['absent', '1/1', '3', '—'],
    ['discovery', '1/1', '5', '+2'],
  ]);

  const treatment = report.rows[1];
  const rows = [1, 3].map(value => ({
    ...treatment, effort: { ...treatment.effort, tool_calls: { value, unit: 'count' }, tool_call_delta: value - 3 },
  }));
  assert.deepEqual(tableColumns(renderTable({ rows }), 'calls', 'Δ calls'), [['1', '-2'], ['3', '0']]);
});

test('report blocks a mixed-grader comparison until both modes are regraded together', async t => {
  const resultRoot = mkdtempSync(join(tmpdir(), 'acp-evals-partial-grade-'));
  t.after(() => rmSync(resultRoot, { recursive: true, force: true }));
  cpSync(join(checkout, 'examples/snapshots/grok-4.7/skill'), resultRoot, { recursive: true });
  const withCheck = example => ({
    ...recordedSkillSuite, cases: [{ ...recordedSkillSuite.cases[0], checks: { example } }],
  });
  const report = (...args) => run(process.execPath, [join(checkout, 'cli.mjs'), 'report', resultRoot, ...args]);
  const passing = withCheck(() => true);
  await gradeSuiteResults(withCheck(() => false), { resultRoot });
  await gradeSuiteResults(passing, { resultRoot, filter: { modes: ['discovery'] } });

  const single = report('--mode', 'discovery', '--format', 'json');
  assert.equal(single.status, 0, single.stderr);
  assert.deepEqual(JSON.parse(single.stdout).comparisons.pairs, []);

  const mixed = report('--format', 'json');
  assert.equal(mixed.status, 2, mixed.stderr);
  const { rows, comparisons, gates } = JSON.parse(mixed.stdout);
  const [pair] = comparisons.pairs;
  assert.deepEqual(rows.map(row => [row.mode, row.passed, row.failed]), [['absent', 0, 1], ['discovery', 1, 0]]);
  assert.ok(rows[0].diagnostics.length);
  assert.equal(pair.reason, 'grader_mismatch');
  assert.equal(pair.observation, false);
  assert.deepEqual(pair.improvements, []);
  assert.equal(gates.met, false);
  assert.ok(gates.results.some(item => item.id === `comparison:${rows[1].id}` && !item.met && item.reason === pair.reason));
  const text = report();
  assert.equal(text.status, 2, text.stderr);
  assert.match(text.stdout, /summarize__target__discovery__r1.*absent.*grader.*[Rr]egrade both/);

  await gradeSuiteResults({ ...passing, graderRevision: 'v2' }, { resultRoot, filter: { modes: ['absent'] } });
  const bothPassed = report('--format', 'json');
  assert.equal(bothPassed.status, 2, bothPassed.stderr);
  const passingRows = JSON.parse(bothPassed.stdout).rows;
  assert.deepEqual(passingRows.map(row => row.passed), [1, 1]);
  assert.deepEqual(passingRows.map(row => row.effort.tool_calls.value), [3, 5]);
  assert.equal(passingRows[1].effort.tool_call_delta, null);
  assert.deepEqual(tableColumns(renderTable({ rows: passingRows }), 'calls', 'Δ calls'), [['3', '—'], ['5', '—']]);

  await gradeSuiteResults(withCheck(({ run }) => run.mode === 'discovery'), { resultRoot });
  const restored = report('--format', 'json');
  assert.equal(restored.status, 0, restored.stderr);
  const [valid] = JSON.parse(restored.stdout).comparisons.pairs;
  assert.equal(valid.observation, true);
  assert.deepEqual(valid.improvements, ['example']);
});

test('a grader exception in an allowed baseline blocks the report and cannot show an improvement', async t => {
  const resultRoot = mkdtempSync(join(tmpdir(), 'acp-evals-grader-error-'));
  t.after(() => rmSync(resultRoot, { recursive: true, force: true }));
  cpSync(join(checkout, 'examples/snapshots/grok-4.7/skill'), resultRoot, { recursive: true });
  const checks = {
    format: ({ run }) => {
      if (run.mode === 'absent') throw new TypeError('broken format helper');
      return true;
    },
    later: () => true,
  };
  const suite = { ...recordedSkillSuite, cases: [{ ...recordedSkillSuite.cases[0], checks }] };
  await gradeSuiteResults(suite, { resultRoot });
  const report = () => run(process.execPath, [join(checkout, 'cli.mjs'), 'report', resultRoot, '--format', 'json']);
  const broken = report();
  assert.equal(broken.status, 2, broken.stderr);
  const { rows, counts, gates, comparisons, quality } = JSON.parse(broken.stdout);
  assert.deepEqual(quality.map(group => group.mode), ['discovery']);
  const baseline = rows.find(row => row.mode === 'absent');
  assert.equal(baseline.grader_setup_errors, 1);
  assert.equal(baseline.failed, 0);
  assert.equal(baseline.passed, 1);
  assert.match(baseline.diagnostics[0], /Grader error in "format".*broken format helper/);
  assert.equal(counts.failed_assertions.value, 0);
  assert.ok(gates.results.some(item => item.mode === 'absent' && !item.met && item.reason === 'incomplete'));
  const [pair] = comparisons.pairs;
  assert.equal(pair.comparable, false);
  assert.deepEqual(pair.improvements, []);
  assert.deepEqual(pair.regressions, []);
  assert.deepEqual(pair.unmatched_checks, ['format']);

  checks.format = ({ run }) => run.mode !== 'absent';
  await gradeSuiteResults(suite, { resultRoot });
  const corrected = report();
  assert.equal(corrected.status, 0, corrected.stderr);
  assert.deepEqual(JSON.parse(corrected.stdout).comparisons.pairs[0].improvements, ['format']);
});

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
  assert.deepEqual(tableColumns(table, 'calls', 'Δ calls'), [['0', '—'], ['unknown', '—']]);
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
  const help = cli('record', suite, '--help');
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
    [['plan', suite, '--format', 'bad'], /Allowed choices are json, text/],
    [['record', suite], /required option '--out <dir>' not specified/],
    [['record', suite, '--out'], /option '--out <dir>' argument missing/],
    [['record', suite, '--out='], /Expected a non-empty path/],
    [['record', suite, '--out', 'unused', '--concurrency', '1.5'], /Expected a positive integer/],
    [['record', 'missing-suite.mjs', '--out', 'unused', '--reporter='], /Expected a non-empty path/],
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
    cwd: installDir, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...peerDefaults },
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
  const live = run(bin, ['record', baseline, '--out', out, '--concurrency', '2']);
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
    const result = run(bin, args, { env: { ...process.env, ...peerDefaults, ACP_EVAL_LAUNCH_LOG: log } });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(existsSync(log), false);

  const orderOut = join(work, 'order');
  const ordered = run(bin, ['record', order, '--out', orderOut, '--concurrency', '2'], { env: { ...process.env, ...peerDefaults, CI: 'true' } });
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
  const strictRun = run(bin, ['record', strict, '--out', strictOut, '--concurrency', '2']);
  assert.equal(strictRun.status, 1, strictRun.stderr);
  const strictReport = JSON.parse(readFileSync(join(strictOut, 'report.json'), 'utf8'));
  assert.equal(strictReport.gates.met, false);
  assert.equal(strictReport.gates.results.some(item => item.reason === 'assertion_failed' && item.mode === 'absent'), true);

  const usageOut = join(work, 'usage');
  const usageRun = run(bin, ['record', usage, '--out', usageOut, '--concurrency', '2']);
  assert.equal(usageRun.status, 1, usageRun.stderr);
  assert.deepEqual(tableColumns(usageRun.stderr, 'calls', 'Δ calls'), [['unknown', '—'], ['unknown', '—']]);
  const usageReport = JSON.parse(readFileSync(join(usageOut, 'report.json'), 'utf8'));
  assert.equal(usageReport.rows.every(row => row.effort.tool_calls.value === null), true);
  assert.equal(usageReport.gates.results.some(item => item.reason === 'missing_metric'), true);

  const invalidLog = join(work, 'invalid-launches.txt');
  const invalid = run(bin, ['record', order, '--out', join(work, 'invalid'), '--case', 'missing'], {
    env: { ...process.env, ...peerDefaults, ACP_EVAL_LAUNCH_LOG: invalidLog },
  });
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /no trials match the filter/);
  assert.equal(existsSync(invalidLog), false);
  const misspelled = run(bin, ['plan', order, '--cases', 'slow'], { env: { ...process.env, ...peerDefaults, ACP_EVAL_LAUNCH_LOG: invalidLog } });
  assert.equal(misspelled.status, 2, misspelled.stderr);
  assert.match(misspelled.stderr, /unknown option '--cases'/);
  assert.equal(existsSync(invalidLog), false);

  const invalidPrices = join(work, 'invalid-prices.json');
  writeFileSync(invalidPrices, '{}\n');
  const badPrices = run(bin, ['record', order, '--out', join(work, 'bad-prices'), '--prices', invalidPrices], {
    env: { ...process.env, ...peerDefaults, ACP_EVAL_LAUNCH_LOG: invalidLog },
  });
  assert.equal(badPrices.status, 2, badPrices.stderr);
  assert.match(badPrices.stderr, /invalid prices/);
  assert.equal(existsSync(invalidLog), false);

  const thrownOut = join(work, 'thrown');
  const thrown = run(bin, ['record', strict, '--out', thrownOut, '--concurrency', '2', '--reporter', throwing]);
  assert.equal(thrown.status, 2, thrown.stderr);
  assert.match(thrown.stderr, /reporter blew up/);
  const thrownReport = JSON.parse(readFileSync(join(thrownOut, 'report.json'), 'utf8'));
  assert.equal(thrownReport.gates.met, false);
  assert.equal(existsSync(join(thrownOut, thrownReport.rows[0].evidence, 'workspace')), true);

  const errorOut = join(work, 'error');
  const errored = run(bin, ['record', strict, '--out', errorOut], { env: { ...process.env, ...peerDefaults, ACP_EVAL_MODE: 'error' } });
  assert.equal(errored.status, 2, errored.stderr);
  const errorReport = JSON.parse(readFileSync(join(errorOut, 'report.json'), 'utf8'));
  assert.ok(errorReport.counts.execution_errors.value > 0);
  assert.equal(errorReport.gates.results.some(item => item.reason === 'incomplete'), true);

  const interruptOut = join(work, 'interrupt');
  const interruptLog = join(work, 'interrupt-launches.txt');
  const child = spawn(bin, ['record', baseline, '--out', interruptOut, '--concurrency', '1'], {
    env: { ...process.env, ...peerDefaults,
      ACP_EVAL_MODE: 'delay',
      ACP_EVAL_HOLD: '1',
      ACP_EVAL_RELEASE: join(work, 'never'),
      ACP_EVAL_LAUNCH_LOG: interruptLog,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { output.stdout += chunk; });
  child.stderr.on('data', chunk => { output.stderr += chunk; });
  t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); });
  await waitUntil(() => existsSync(interruptLog) && readFileSync(interruptLog, 'utf8').trim(),
    { timeoutMs: 15_000, intervalMs: 20 });
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(20_000) });
  child.kill('SIGINT');
  const [exitCode] = await exited;
  assert.equal(exitCode, 130, output.stderr);
  assert.equal(existsSync(join(interruptOut, 'suite.json')), true);
});

test('reports reject impossible quality requirements in saved gates and overrides', async t => {
  const resultRoot = mkdtempSync(join(tmpdir(), 'acp-evals-invalid-gates-'));
  t.after(() => rmSync(resultRoot, { recursive: true, force: true }));
  cpSync(join(checkout, 'examples/snapshots/grok-4.7/skill'), resultRoot, { recursive: true });
  const path = join(resultRoot, 'suite.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  const filter = { modes: ['discovery'] };
  const gates = { quality: { pass: ['discovery', 'present'] } };
  assert.throws(() => buildReport(resultRoot, { gates, filter }), /quality\.pass.*present/);
  assert.throws(() => buildReport(resultRoot, { gates: { quality: { pass: [] } } }), /quality\.pass/);

  // A filtered regrade cannot introduce a requirement only the new suite can produce.
  await assert.rejects(gradeSuiteResults({
    ...recordedSkillSuite, cases: [{ ...recordedSkillSuite.cases[0], modes: ['absent', 'discovery', 'explicit'] }],
    gates: { quality: { pass: ['discovery', 'explicit'] } },
  }, { resultRoot, filter }), /quality\.pass.*explicit/);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), manifest);

  writeFileSync(path, JSON.stringify({ ...manifest, gates }));
  const report = run(process.execPath, [join(checkout, 'cli.mjs'), 'report', resultRoot, '--mode', 'discovery']);
  assert.equal(report.status, 2, report.stderr);
  assert.match(report.stderr, /quality\.pass.*present/);
});

test('a filtered quality gate needs a required mode even when the baseline may fail', async t => {
  const resultRoot = mkdtempSync(join(tmpdir(), 'acp-evals-required-modes-'));
  t.after(() => rmSync(resultRoot, { recursive: true, force: true }));
  cpSync(join(checkout, 'examples/snapshots/grok-4.7/skill'), resultRoot, { recursive: true });
  const report = (...args) => run(process.execPath, [join(checkout, 'cli.mjs'), 'report', resultRoot, ...args]);
  await gradeSuiteResults(recordedSkillSuite, { resultRoot });
  const baseline = report('--mode', 'absent', '--format', 'json');
  assert.equal(baseline.status, 2, baseline.stderr);
  const { rows, gates } = JSON.parse(baseline.stdout);
  assert.equal(rows.find(row => row.mode === 'absent').failed, 1);
  assert.equal(gates.met, false);
  assert.deepEqual(gates.skipped_modes, ['discovery']);
  assert.ok(gates.results.some(item => item.mode === 'absent' && item.met && item.expected));
  assert.ok(gates.results.some(item => item.reason === 'missing_modes' && !item.met));

  const quality = { pass: ['discovery'] };
  const filter = { modes: ['absent'] };
  const uncovered = buildReport(resultRoot, { filter, gates: { quality } });
  assert.equal(exitStatus({ cells: uncovered.rows, gate: uncovered.gates }), 2);
  const exempt = buildReport(resultRoot, { filter, gates: { quality: { allowFailure: ['absent'] } } });
  assert.equal(exitStatus({ cells: exempt.rows, gate: exempt.gates }), 0);

  const strict = { pass: ['absent', 'discovery'], requireAllModes: true };
  await gradeSuiteResults({ ...recordedSkillSuite, gates: { quality: strict } }, { resultRoot });
  const partial = report('--mode', 'discovery');
  assert.equal(partial.status, 2, partial.stderr);
  assert.match(partial.stdout, /Incomplete quality coverage.*Skipped required quality modes: absent/);
  const complete = report('--format', 'json');
  assert.equal(complete.status, 1, complete.stderr);
  assert.deepEqual(JSON.parse(complete.stdout).gates.skipped_modes, []);
});

test('grade persists selected gates and filtered reports use selected rows for exit status', { timeout: 30_000 }, t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-saved-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resultRoot = join(root, 'results');
  const suitePath = join(root, 'suite.mjs');
  const policy = join(root, 'policy.txt');
  writeFileSync(policy, 'Framework test policy.');
  const writeSuite = (gates, oneChecks) => writeFileSync(suitePath, `import { SetupError } from ${JSON.stringify(join(checkout, 'index.mjs'))};
    export const suite = {
      id: 'saved', gates: { quality: ${JSON.stringify(gates)} },
      cases: [
        { id: 'one', prompt: 'Run the first trial.', modes: ['absent'], checks: ${oneChecks} },
        { id: 'good', prompt: 'Run the second trial.', modes: ['present'], checks: { expected: () => true },
          instructions: { source: ${JSON.stringify(policy)}, destination: 'AGENTS.md' } },
      ], configurations: [{ id: 'local', harness: 'local', model: 'fixture', agentCommand: ${JSON.stringify(localAgent)} }],
    };\n`);
  writeSuite({ allowFailure: ['absent'] }, '{ expected: () => true }');
  const executed = run(process.execPath, [join(checkout, 'cli.mjs'), 'record', suitePath, '--out', resultRoot]);
  assert.equal(executed.status, 0, executed.stderr);
  const manifest = JSON.parse(readFileSync(join(resultRoot, 'suite.json'), 'utf8'));
  const one = manifest.cells.find(cell => cell.case_id === 'one');
  writeSuite({ pass: ['absent', 'present'] }, `{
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
  const { rows, gates } = JSON.parse(filtered.stdout);
  assert.equal(rows.filter(row => row.selected !== false).length, 1);
  assert.deepEqual(gates.skipped_modes, ['absent']);
  assert.deepEqual(gates.results.map(item => item.mode), ['present']);
  assert.match(renderTable({ rows, gates }), /Skipped required quality modes: absent/);
});

test('a relocated suite replays offline and refuses swapped recordings', { timeout: 30_000 }, t => {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-moved-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(checkout, 'cli.mjs');
  const suitePath = join(suites, 'finish-order.mjs');
  const original = join(root, 'original');
  const captured = run(process.execPath, [bin, 'record', suitePath, '--out', original, '--concurrency', '2']);
  assert.equal(captured.status, 0, captured.stderr);
  const expected = JSON.parse(readFileSync(join(original, 'report.json'), 'utf8'));

  const moved = join(root, 'relocated');
  renameSync(original, moved);
  const log = join(root, 'launches.txt');
  const env = { ...process.env, ...peerDefaults, ACP_EVAL_LAUNCH_LOG: log };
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
