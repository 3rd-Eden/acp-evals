import { existsSync } from 'node:fs';
import { readBoundGrade, readJson, readSuiteResults } from './results.mjs';
import { selectTrials } from './selection.mjs';
import { join, relative, sep } from 'node:path';
import { createConsola, LogLevels } from 'consola';
import Table from 'cli-table3';
import { compareArms, compareRevisions, readTelemetry } from './evidence.mjs';
import { gatesSchema } from './schema.mjs';

/** @typedef {import('zod').input<typeof import('./schema.mjs').filterSchema>} TrialFilter */
/** @typedef {import('zod').input<typeof gatesSchema>} Gates */
/** @typedef {NonNullable<Parameters<typeof readTelemetry>[1]>['prices']} PriceTable */
/** @typedef {import('./suite.mjs').TrialStatus|'skipped'} TrialStatus */
/** @typedef {import('./suite.mjs').TrialMode} TrialMode */
/** @typedef {{id: string, selected?: boolean, status: TrialStatus, mode: TrialMode, graded: boolean, grader_setup_errors: number, passed: number, failed: number}} GateRow */
/** @typedef {{id: string, met: boolean, reason?: 'incomplete'|'assertion_failed'|'missing_metric'|'over_budget'|null, mode?: TrialMode, expected?: boolean, delta?: number|null}} GateResult */
/** @typedef {{met: boolean, results: GateResult[]}} GateEvaluation */
/** @typedef {ReturnType<typeof compareArms>['pairs'][number]} ComparisonPair */

function ratio(value, denominator) {
  return { value, denominator };
}

function evidencePath(root, result) {
  if (!result) return null;
  return relative(root, result).split(sep).join('/');
}

function telemetryAt(result, prices) {
  return result && existsSync(result) ? readTelemetry(result, { prices }) : null;
}

function rowFor(root, cell, pairs, prices) {
  const attempt = cell.attempts?.at(-1) ?? null;
  const result = cell.result ?? attempt?.result ?? null;
  const grade = cell.selected !== false && attempt?.status === 'completed'
    ? readBoundGrade(result, attempt.recording_id, cell.grader_fingerprint) : null;
  const telemetry = telemetryAt(result, prices);
  const status = cell.selected === false && (cell.status === 'planned' || cell.status == null) ? 'skipped' : cell.status;
  const assertions = grade?.assertions ?? [];
  const setupFailures = assertions.filter(assertion => assertion.outcome === 'setup');
  const qualityAssertions = assertions.filter(assertion => assertion.outcome !== 'setup');
  const failed = qualityAssertions.filter(assertion => assertion.passed === false);
  const pair = pairs.find(item => item.case_id === cell.case_id && item.configuration_id === (cell.configuration_id ?? null) && item.harness === cell.harness
    && item.model === cell.model && item.repeat === cell.repeat && item.mode === cell.mode);
  const comparable = pair?.comparable === true;
  return {
    id: cell.id,
    case_id: cell.case_id,
    configuration_id: cell.configuration_id ?? null,
    harness: cell.harness,
    model: cell.model,
    mode: cell.mode,
    repeat: cell.repeat,
    selected: cell.selected !== false,
    status,
    graded: Boolean(grade),
    passed: qualityAssertions.filter(assertion => assertion.passed === true).length,
    failed: failed.length,
    total: qualityAssertions.length,
    grader_setup_errors: setupFailures.length,
    execution_error: status === 'failed' ? (attempt?.error || cell.error || 'execution failed') : null,
    diagnostics: assertions.filter(assertion => assertion.passed === false).map(assertion => assertion.diagnostic ?? assertion.error).filter(Boolean),
    evidence: evidencePath(root, result),
    attempts: (cell.attempts ?? []).map(item => {
      const observed = item === attempt ? telemetry : telemetryAt(item.result, prices);
      return {
        attempt: item.attempt, status: item.status, evidence: evidencePath(root, item.result),
        peak_context_used: observed?.peak_context_used.value ?? null,
      };
    }),
    effort: {
      duration: { value: telemetry?.duration.value ?? null, unit: 's' },
      tool_calls: { value: telemetry?.tool_calls.value ?? null, unit: 'count' },
      model_calls: { value: telemetry?.model_calls.value ?? null, unit: 'count' },
      input_tokens: { value: telemetry?.input_tokens.value ?? null, unit: 'tokens' },
      output_tokens: { value: telemetry?.output_tokens.value ?? null, unit: 'tokens' },
      cached_tokens: { value: telemetry?.cached_tokens.value ?? null, unit: 'tokens' },
      peak_context_used: { value: telemetry?.peak_context_used.value ?? null, unit: 'tokens' },
      cost: {
        value: telemetry?.cost.value ?? null,
        currency: telemetry?.cost.currency ?? null,
        unit: telemetry?.cost.currency ?? null,
      },
      comparable,
      tool_call_delta: comparable ? pair.effort.tool_calls.delta : null,
      cost_delta: comparable ? pair.effort.cost.delta : null,
      peak_context_delta: comparable ? pair.effort.peak_context_used.delta : null,
    },
  };
}

/**
 * Evaluate selected trials. Incomplete execution or grader setup always fails; quality otherwise
 * requires at least one passing assertion unless the mode is allowed to fail or exempted. An
 * efficiency gate requires comparable evidence for each selected treatment and fails on a missing
 * delta. The threshold is inclusive and uses the metric's native units.
 * @param {GateRow[]} rows Report rows describing the selected trial outcomes.
 * @param {ComparisonPair[]} pairs Treatment and baseline comparisons from `compareArms`.
 * @param {Gates} [gates={}] Quality modes and optional treatment-minus-baseline efficiency budget.
 * @returns {GateEvaluation} The result of each applied requirement and whether all passed.
 * @throws {import('zod').ZodError} Invalid gate configuration.
 */
export function evaluateGates(rows, pairs, gates = {}) {
  const { quality, efficiency } = gatesSchema.parse(gates);
  const allow = new Set(quality?.allowFailure ?? []);
  const required = new Set(quality?.pass ?? []);
  const selected = rows.filter(row => row.selected !== false && row.status !== 'skipped');
  /** @type {GateResult[]} */
  const results = [];
  for (const row of selected) {
    if (row.status !== 'completed' || row.graded !== true || row.grader_setup_errors > 0) {
      results.push({ id: `quality:${row.id}`, met: false, reason: 'incomplete', mode: row.mode });
      continue;
    }
    if (allow.has(row.mode) && !required.has(row.mode)) {
      results.push({ id: `quality:${row.id}`, met: true, expected: row.failed > 0, mode: row.mode });
      continue;
    }
    if (quality?.pass && !required.has(row.mode)) continue;
    const met = row.failed === 0 && row.passed > 0;
    results.push({ id: `quality:${row.id}`, met, reason: met ? null : 'assertion_failed', mode: row.mode });
  }
  if (!selected.length) {
    results.push({ id: 'quality', met: false, reason: 'incomplete' });
  }
  if (efficiency) {
    const pairedAbsent = pairs.some(pair => pair.mode === 'absent');
    const treatments = selected.filter(row => pairedAbsent || row.mode !== 'absent');
    if (!treatments.length) results.push({ id: 'efficiency', met: false, reason: 'missing_metric', delta: null });
    const byId = new Map(pairs.map(pair => [`${pair.case_id}__${pair.configuration_id}__${pair.mode}__r${pair.repeat}`, pair]));
    for (const row of treatments) {
      const pair = byId.get(row.id);
      const delta = pair?.effort[efficiency.metric]?.delta;
      const reason = !pair?.comparable || !Number.isFinite(delta) ? 'missing_metric'
        : delta > efficiency.maxDelta ? 'over_budget' : null;
      results.push({ id: `efficiency:${row.id}`, met: reason === null, reason, delta: reason === 'missing_metric' ? null : delta });
    }
  }
  return { met: results.every(item => item.met), results };
}

function countsOf(rows) {
  const selected = rows.filter(row => row.selected !== false && row.status !== 'skipped');
  const attempted = selected.filter(row => !['planned', 'skipped'].includes(row.status));
  const gradable = selected.filter(row => row.status === 'completed' && row.graded && row.grader_setup_errors === 0);
  const passed = gradable.filter(row => row.failed === 0 && row.passed > 0);
  const failedAssertions = gradable.reduce((sum, row) => sum + row.failed, 0);
  const assertionTotal = gradable.reduce((sum, row) => sum + row.total, 0);
  const executionErrors = selected.filter(row => row.status === 'failed').length;
  const cancellations = selected.filter(row => row.status === 'cancelled').length;
  const skipped = rows.filter(row => row.selected === false || row.status === 'skipped').length;
  return {
    planned: ratio(rows.length, rows.length),
    attempted: ratio(attempted.length, selected.length),
    gradable: ratio(gradable.length, attempted.length),
    passed: ratio(passed.length, gradable.length),
    failed_assertions: ratio(failedAssertions, assertionTotal),
    execution_errors: ratio(executionErrors, selected.length),
    cancellations: ratio(cancellations, selected.length),
    skipped: ratio(skipped, rows.length),
  };
}

/**
 * Verify saved suite results and build a versioned report with trial rows, counts and their
 * denominators, treatment comparisons, and evaluated gates. Evidence paths are relative to the
 * result directory. Durations use seconds, input and context use tokens, and costs retain currency.
 * @param {string} resultRoot Directory containing `suite.json` and trial recordings.
 * @param {{filter?: TrialFilter|null, prices?: PriceTable, gates?: Gates|null, baseline?: string}} [options] Optional
 *   selection and price table. Gates default to the suite manifest, then `gates.json`, then `{}`.
 * @returns {{schema_version: 1, suite_id: string, run_id: string, baseline_run_id?: string, suite_status: string, counts: ReturnType<typeof countsOf>, rows: ReturnType<typeof rowFor>[], comparisons: ReturnType<typeof compareArms>, gates: GateEvaluation, observer_errors: {error: string}[]}} The versioned report.
 * @throws {Error} Results, bound grades, filters, or gate options are invalid, or the filter matches no selected trials.
 */
export function buildReport(resultRoot, options = {}) {
  const manifest = readSuiteResults(resultRoot);
  const all = manifest.cells ?? [];
  const selected = new Set(selectTrials(all.filter(cell => cell.selected !== false), options.filter));
  const cells = all.map(cell => ({ ...cell, selected: selected.has(cell) }));
  const baseline = options.baseline && readSuiteResults(options.baseline);
  if (baseline && baseline.suite_id !== manifest.suite_id) throw new Error('baseline belongs to a different suite');
  const comparisons = baseline ? compareRevisions(baseline, selected, options.prices)
    : compareArms({ result_root: manifest.result_root, cells: [...selected] }, { prices: options.prices });
  const rows = cells.map(cell => rowFor(resultRoot, cell, comparisons.pairs, options.prices));
  const gates = evaluateGates(rows, comparisons.pairs, options.gates ?? manifest.gates ?? readJson(join(resultRoot, 'gates.json')) ?? {});
  return {
    schema_version: 1,
    suite_id: manifest.suite_id,
    run_id: manifest.run_id,
    ...(baseline ? { baseline_run_id: baseline.run_id } : {}),
    suite_status: manifest.suite_status,
    counts: countsOf(rows),
    rows,
    comparisons,
    gates,
    observer_errors: manifest.observer_errors ?? [],
  };
}

function effortText(row) {
  if (row.effort.comparable && row.effort.tool_call_delta != null) return `calls ${row.effort.tool_call_delta}`;
  if (row.effort.tool_calls.value == null) return 'calls unknown';
  return `calls ${row.effort.tool_calls.value}`;
}

/**
 * Render a report's trial rows, evidence paths, and diagnostics as a human-readable table.
 * @param {Pick<ReturnType<typeof buildReport>, 'rows'>} report Built report or its row collection.
 * @returns {string} Table and annotations with a trailing newline.
 */
export function renderTable(report) {
  const table = new Table({
    head: ['case', 'harness', 'model', 'mode', 'passed', 'errors', 'effort', 'peak tokens', 'Δ peak'],
    style: { compact: true },
  });
  for (const row of report.rows) {
    table.push([
      row.case_id,
      row.harness,
      row.model,
      row.mode,
      `${row.passed}/${row.total}`,
      row.execution_error ?? '-',
      effortText(row),
      row.effort.peak_context_used?.value ?? 'unknown',
      row.effort.peak_context_delta ?? '—',
    ]);
  }
  const lines = [table.toString()];
  for (const row of report.rows) {
    if (row.evidence) lines.push(`  evidence: ${row.evidence}`);
    for (const diagnostic of row.diagnostics) lines.push(`  diagnostic: ${diagnostic}`);
  }
  return lines.join('\n') + '\n';
}

/** @typedef {{type: 'trial', phase: 'started'|'finished'|'skipped'|'reused', id: string, status: TrialStatus, reason?: string} | {type: 'suite', phase: 'planned', planned: number, maximum: number} | {type: 'suite', phase: 'finished', suite_status: string}} LifecycleEvent */
/**
 * Create a synchronous suite observer for progress messages. The same lifecycle event is
 * available in the extra Consola reporter's log record as `event`.
 * @param {NodeJS.WriteStream} [stream=process.stderr] Progress output passed to Consola.
 * @param {import('consola').ConsolaReporter} [extraReporter] Additional structured log consumer.
 * @returns {(event: LifecycleEvent) => void} Observer for `runSuite`.
 */
export function createConsoleReporter(stream = process.stderr, extraReporter) {
  // Deliver repeated progress events to plugins synchronously.
  const reporter = createConsola({ stdout: stream, stderr: stream, level: LogLevels.info, throttle: 0 });
  if (extraReporter) reporter.addReporter(extraReporter);
  return event => {
    if (event.type === 'trial') {
      const detail = event.phase === 'skipped' ? event.reason ?? 'filter' : event.status;
      const record = { message: [event.phase, event.id, detail].filter(Boolean).join(' '), event };
      if (event.phase === 'started') reporter.start(record);
      else if (event.status === 'failed') reporter.error(record);
      else if (event.status === 'cancelled') reporter.warn(record);
      else reporter.info(record);
    } else if (event.type === 'suite' && event.phase === 'planned') {
      reporter.info({ message: `planned ${event.planned} maximum ${event.maximum}`, event });
    } else if (event.type === 'suite' && event.phase === 'finished') {
      const level = event.suite_status === 'interrupted' ? 'warn' : 'info';
      reporter[level]({ message: `suite ${event.suite_status}`, event });
    }
  };
}

/**
 * Determine the CLI exit code by priority. A signal wins, infrastructure or observer failures
 * come next, and only completed execution can fail solely on quality or efficiency gates.
 * @param {{signal?: boolean, cells?: {selected?: boolean, status: TrialStatus}[], suiteStatus?: string, gate?: GateEvaluation, observerErrors?: {error: string}[]}} [options] Trial state, gate results, and observer errors. Missing collections default to empty.
 * @returns {0|1|2|130} Success, unmet gate, incomplete execution, or interrupt.
 */
export function exitStatus({ signal, cells = [], suiteStatus, gate, observerErrors = [] } = {}) {
  if (signal) return 130;
  if (observerErrors.length) return 2;
  if (suiteStatus === 'interrupted') return 2;
  const selected = cells.filter(cell => cell.selected !== false);
  if (selected.some(cell => ['planned', 'running', 'interrupted', 'failed', 'cancelled'].includes(cell.status))) return 2;
  if (gate?.results?.some(item => item.reason === 'incomplete')) return 2;
  if (gate && gate.met === false) return 1;
  return 0;
}

