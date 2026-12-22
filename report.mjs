import { existsSync } from 'node:fs';
import { cellId, readJson, readSuiteResults } from './results.mjs';
import { selectTrials } from './selection.mjs';
import { join, relative, sep } from 'node:path';
import { createConsola, LogLevels } from 'consola';
import Table from 'cli-table3';
import { attemptEvidence, compareArms, compareRevisions, compareSelected, readTelemetry } from './evidence.mjs';
import { gatesSchema, validateQualityModes } from './schema.mjs';

/** @typedef {import('zod').input<typeof import('./schema.mjs').filterSchema>} TrialFilter */
/** @typedef {import('zod').input<typeof gatesSchema>} Gates */
/** @typedef {NonNullable<Parameters<typeof readTelemetry>[1]>['prices']} PriceTable */
/** @typedef {import('./suite.mjs').TrialStatus|'skipped'} TrialStatus */
/** @typedef {import('./suite.mjs').TrialMode} TrialMode */
/** @typedef {{id: string, selected?: boolean, status: TrialStatus, mode: TrialMode, graded: boolean, grader_setup_errors: number, passed: number, failed: number}} GateRow */
/** @typedef {{id: string, met: boolean, reason?: 'incomplete'|'missing_modes'|'grader_mismatch'|'assertion_failed'|'missing_metric'|'over_budget'|null, mode?: TrialMode, expected?: boolean, delta?: number|null}} GateResult */
/** @typedef {{met: boolean, results: GateResult[], skipped_modes?: TrialMode[]}} GateEvaluation */
/** @typedef {ReturnType<typeof compareArms>['pairs'][number]} ComparisonPair */

function ratio(value, denominator) {
  return { value, denominator };
}

function evidencePath(root, result) {
  if (!result) return null;
  return relative(root, result).split(sep).join('/');
}

/** @param {{status: import('./suite.mjs').TrialStatus, cost: import('./evidence.mjs').Cost|null}[]} attempts */
function totalCostOf(attempts) {
  /** @type {Map<string, number>} */
  const amounts = new Map();
  let attemptsWithoutCost = 0;
  for (const { status, cost } of attempts) {
    if (status === 'planned') continue;
    const entries = cost?.entries ?? (cost?.value == null ? [] : [cost]);
    if (!entries.length) attemptsWithoutCost += 1;
    for (const { currency, value } of entries) {
      amounts.set(currency, (amounts.get(currency) ?? 0) + value);
    }
  }
  const entries = Array.from(amounts, ([currency, amount]) => ({
    value: Number.isFinite(amount) ? amount : null, currency,
  }));
  const total = attemptsWithoutCost === 0 && entries.length === 1 ? entries[0] : null;
  const currency = total?.value == null ? null : total.currency;
  return { value: total?.value ?? null, currency, unit: currency, entries, attempts_without_cost: attemptsWithoutCost };
}

function rowFor(root, cell, pairs, evidence) {
  const attempt = cell.attempts?.at(-1) ?? null;
  const result = cell.result ?? attempt?.result ?? null;
  const selected = cell.selected !== false;
  const grade = selected && attempt?.status === 'completed'
    ? evidence.grade(attempt, cell.grader_fingerprint) : null;
  const telemetry = evidence.telemetry(attempt);
  const status = cell.selected === false && (cell.status === 'planned' || cell.status == null) ? 'skipped' : cell.status;
  const assertions = grade?.assertions ?? [];
  const setupFailures = assertions.filter(assertion => assertion.outcome === 'setup');
  const qualityAssertions = assertions.filter(assertion => assertion.outcome !== 'setup');
  const failed = qualityAssertions.filter(assertion => assertion.passed === false);
  const pair = pairs.find(item => item.case_id === cell.case_id && item.configuration_id === (cell.configuration_id ?? null) && item.harness === cell.harness
    && item.model === cell.model && item.repeat === cell.repeat && item.mode === cell.mode);
  const comparable = pair?.comparable === true;
  const diagnostics = assertions.filter(assertion => assertion.passed === false)
    .map(assertion => assertion.outcome === 'setup'
      ? `Grader error in "${assertion.name}". ${assertion.diagnostic}`
      : assertion.diagnostic ?? assertion.error).filter(Boolean);
  if (pair?.reason === 'grader_mismatch') {
    diagnostics.push(`Cannot compare ${cell.id} with ${pair.baseline.mode} because the grader versions differ. Regrade both modes with the same suite.`);
  }
  const attempts = (cell.attempts ?? []).map(item => {
    const observed = evidence.telemetry(item);
    let gradePassed = item === attempt ? grade?.passed ?? null : null;
    if (selected && item !== attempt) {
      try {
        gradePassed = evidence.grade(item)?.passed ?? null;
      } catch {
        // A historical grade can fail validation. The recording still supplies its cost.
      }
    }
    return {
      attempt: item.attempt, status: item.status, evidence: evidencePath(root, item.result),
      grade_passed: gradePassed,
      peak_context_used: observed?.peak_context_used.value ?? null,
      cost: observed?.cost ?? null,
    };
  });
  return {
    id: cell.id,
    case_id: cell.case_id,
    configuration_id: cell.configuration_id ?? null,
    harness: cell.harness,
    model: cell.model,
    mode: cell.mode,
    repeat: cell.repeat,
    selected,
    status,
    graded: Boolean(grade),
    grader_revision: grade?.grader_revision ?? null,
    checks: qualityAssertions.map(({ id, passed }) => ({ id, passed })),
    passed: qualityAssertions.filter(assertion => assertion.passed === true).length,
    failed: failed.length,
    total: qualityAssertions.length,
    grader_setup_errors: setupFailures.length,
    execution_error: status === 'failed' ? (attempt?.error || cell.error || 'execution failed') : null,
    diagnostics,
    evidence: evidencePath(root, result),
    attempts,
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
      total_cost: totalCostOf(attempts),
      comparable,
      tool_call_delta: comparable ? pair.effort.tool_calls.delta : null,
      cost_delta: comparable ? pair.effort.cost.delta : null,
      peak_context_delta: comparable ? pair.effort.peak_context_used.delta : null,
    },
  };
}

/**
 * Evaluate selected trials. Incomplete execution, grader setup errors and incompatible graders
 * always fail the report. Quality otherwise requires at least one passing assertion unless
 * the mode is allowed to fail or exempted. An explicit pass list requires at least one selected
 * mode from the list, or every listed mode with requireAllModes. An efficiency gate requires comparable evidence
 * for each selected treatment and fails on a missing delta. The threshold is inclusive and
 * uses the metric's native units.
 * @param {GateRow[]} rows All trial rows, including those excluded by the selection.
 * @param {ComparisonPair[]} pairs Treatment and baseline comparisons from `compareArms`.
 * @param {Gates} [gates={}] Quality modes and optional treatment-minus-baseline efficiency budget.
 * @returns {GateEvaluation} The result of each applied requirement and whether all passed.
 * @throws {Error} Invalid gate configuration or a required mode missing from the suite.
 */
export function evaluateGates(rows, pairs, gates = {}) {
  const { quality, efficiency } = gatesSchema.parse(gates);
  validateQualityModes(quality, rows);
  const allow = new Set(quality?.allowFailure ?? []);
  const required = new Set(quality?.pass ?? []);
  const skipped = new Set(required);
  const selected = rows.filter(row => row.selected !== false && row.status !== 'skipped');
  const byId = new Map(pairs.map(pair => [cellId(pair.case_id, pair.configuration_id, pair.mode, pair.repeat), pair]));
  /** @type {GateResult[]} */
  const results = [];
  for (const row of selected) {
    skipped.delete(row.mode);
    if (byId.get(row.id)?.reason === 'grader_mismatch') {
      results.push({ id: `comparison:${row.id}`, met: false, reason: 'grader_mismatch', mode: row.mode });
    }
    if (row.status !== 'completed' || row.graded !== true || row.grader_setup_errors > 0) {
      results.push({ id: `quality:${row.id}`, met: false, reason: 'incomplete', mode: row.mode });
      continue;
    }
    if (allow.has(row.mode) && !required.has(row.mode)) {
      results.push({ id: `quality:${row.id}`, met: true, expected: row.failed > 0, mode: row.mode });
      continue;
    }
    if (quality?.pass && !required.has(row.mode)) continue;
    const met = passedAll(row);
    results.push({ id: `quality:${row.id}`, met, reason: met ? null : 'assertion_failed', mode: row.mode });
  }
  if (skipped.size && (skipped.size === required.size || quality.requireAllModes)) {
    results.push({ id: 'quality:coverage', met: false, reason: 'missing_modes' });
  } else if (!selected.length) {
    results.push({ id: 'quality', met: false, reason: 'incomplete' });
  }
  if (efficiency) {
    const pairedAbsent = pairs.some(pair => pair.mode === 'absent');
    const treatments = selected.filter(row => pairedAbsent || row.mode !== 'absent');
    if (!treatments.length) results.push({ id: 'efficiency', met: false, reason: 'missing_metric', delta: null });
    for (const row of treatments) {
      const pair = byId.get(row.id);
      const delta = pair?.effort[efficiency.metric]?.delta;
      const reason = !pair?.comparable || !Number.isFinite(delta) ? 'missing_metric'
        : delta > efficiency.maxDelta ? 'over_budget' : null;
      results.push({ id: `efficiency:${row.id}`, met: reason === null, reason, delta: reason === 'missing_metric' ? null : delta });
    }
  }
  return { met: results.every(item => item.met), results, ...(quality?.pass && { skipped_modes: [...skipped] }) };
}

function isGradable(row) {
  return row.status === 'completed' && row.graded && row.grader_setup_errors === 0;
}

function passedAll(row) {
  return row.failed === 0 && row.passed > 0;
}

/** @param {ReturnType<typeof rowFor>[]} rows */
function summarizeQuality(rows) {
  const valid = rows.filter(row => row.selected && isGradable(row));
  const groups = Map.groupBy(valid, row => JSON.stringify([
    row.case_id, row.configuration_id, row.harness, row.model, row.mode, row.grader_revision,
  ]));
  return Array.from(groups.values(), trials => {
    const { case_id, configuration_id, harness, model, mode, grader_revision } = trials[0];
    const observations = trials.flatMap(row => row.checks.map(check => ({ ...check, trial: row.id })));
    const checks = Map.groupBy(observations, check => check.id);
    return {
      case_id, configuration_id, harness, model, mode, grader_revision,
      passed: ratio(trials.filter(passedAll).length, trials.length),
      checks: Array.from(checks, ([id, results]) => {
        const failed_trials = results.filter(result => !result.passed).map(result => result.trial);
        return { id, passed: ratio(results.length - failed_trials.length, results.length), failed_trials };
      }),
    };
  });
}

function countsOf(rows) {
  const selected = rows.filter(row => row.selected !== false && row.status !== 'skipped');
  const attempted = selected.filter(row => !['planned', 'skipped'].includes(row.status));
  const gradable = selected.filter(isGradable);
  const passed = gradable.filter(passedAll);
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
 * denominators, treatment comparisons, and evaluated gates. The total cost includes the attempt
 * history of selected trials. Evidence paths are relative to the result directory. Durations use
 * seconds, input and context use tokens, and costs retain currency.
 * @param {string} resultRoot Directory containing `suite.json` and trial recordings.
 * @param {{filter?: TrialFilter|null, prices?: PriceTable, gates?: Gates|null, baseline?: string}} [options] Optional
 *   selection and price table. Gates default to the suite manifest, then `gates.json`, then `{}`.
 * @returns {{schema_version: 1, purpose?: string, suite_id: string, run_id: string, baseline_run_id?: string, suite_status: string, counts: ReturnType<typeof countsOf>, total_cost: ReturnType<typeof totalCostOf>, quality: ReturnType<typeof summarizeQuality>, rows: ReturnType<typeof rowFor>[], comparisons: ReturnType<typeof compareArms>, gates: GateEvaluation, observer_errors: {error: string}[]}} The versioned report.
 * @throws {Error} Results, bound grades, filters, or gate options are invalid, or the filter matches no selected trials.
 */
export function buildReport(resultRoot, options = {}) {
  const evidence = attemptEvidence(options.prices);
  const manifest = readSuiteResults(resultRoot, evidence.onVerified);
  const all = manifest.cells ?? [];
  const selected = new Set(selectTrials(all.filter(cell => cell.selected !== false), options.filter));
  const cells = all.map(cell => ({ ...cell, selected: selected.has(cell) }));
  const baseline = options.baseline && readSuiteResults(options.baseline, evidence.onVerified);
  if (baseline && baseline.suite_id !== manifest.suite_id) throw new Error('baseline belongs to a different suite');
  const comparisons = baseline ? compareRevisions(baseline, selected, evidence)
    : compareSelected(selected, evidence);
  const rows = cells.map(cell => rowFor(resultRoot, cell, comparisons.pairs, evidence));
  const gates = evaluateGates(rows, comparisons.pairs, options.gates ?? manifest.gates ?? readJson(join(resultRoot, 'gates.json')) ?? {});
  return {
    schema_version: 1,
    ...(existsSync(join(resultRoot, 'iteration.json')) ? { purpose: 'development' } : {}),
    suite_id: manifest.suite_id,
    run_id: manifest.run_id,
    ...(baseline ? { baseline_run_id: baseline.run_id } : {}),
    suite_status: manifest.suite_status,
    counts: countsOf(rows),
    total_cost: totalCostOf(rows.filter(row => row.selected).flatMap(row => row.attempts)),
    quality: summarizeQuality(rows),
    rows,
    comparisons,
    gates,
    observer_errors: manifest.observer_errors ?? [],
  };
}

function callDeltaText(effort) {
  const delta = effort.tool_call_delta;
  if (!effort.comparable || delta == null) return '—';
  return delta > 0 ? `+${delta}` : String(delta);
}

/** @param {ReturnType<typeof totalCostOf>} [cost] */
function totalCostText(cost) {
  const amounts = (cost?.entries ?? []).map(({ value, currency }) => `${value ?? 'unknown'} ${currency}`);
  const missing = cost?.attempts_without_cost;
  if (missing) amounts.push(`unknown for ${missing} ${missing === 1 ? 'attempt' : 'attempts'}`);
  return amounts.join(', ') || '—';
}

/**
 * Render a report's trial rows, costs, evidence paths, and diagnostics as a human-readable table.
 * @param {{purpose?: string, rows: ReturnType<typeof rowFor>[], gates?: GateEvaluation, counts?: ReturnType<typeof countsOf>, quality?: ReturnType<typeof summarizeQuality>, total_cost?: ReturnType<typeof totalCostOf>}} report Built report or its row collection.
 * @returns {string} Table and annotations with a trailing newline.
 */
export function renderTable(report) {
  const table = new Table({
    head: ['case', 'harness', 'model', 'mode', 'passed', 'errors', 'calls', 'Δ calls', 'peak tokens', 'Δ peak', 'total cost'],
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
      row.effort.tool_calls.value ?? 'unknown',
      callDeltaText(row.effort),
      row.effort.peak_context_used?.value ?? 'unknown',
      row.effort.peak_context_delta ?? '—',
      totalCostText(row.effort.total_cost),
    ]);
  }
  const lines = [];
  if (report.purpose === 'development') lines.push('Development trial. Exclude from acceptance results.');
  if (report.counts) {
    const { passed, attempted } = report.counts;
    lines.push(passed.denominator
      ? `${passed.value}/${passed.denominator} graded trials passed all checks.`
      : 'No selected trials have a complete grade.');
    const incomplete = attempted.denominator - passed.denominator;
    if (incomplete) lines.push(`Selected trials without a complete grade: ${incomplete}`);
  }
  const cost = report.total_cost;
  if (cost?.entries.length || cost?.attempts_without_cost) {
    lines.push(`Total cost for selected trials (${totalCostText(cost)})`);
  }
  lines.push(table.toString());
  for (const group of report.quality ?? []) {
    const { value, denominator } = group.passed;
    if (value === denominator && denominator === 1) continue;
    const label = [group.case_id, group.configuration_id, group.mode].join('/');
    lines.push(`  ${label} (grader ${group.grader_revision.slice(0, 10)}) passed all checks in ${value}/${denominator} trials`);
    for (const check of group.checks) {
      if (check.failed_trials.length) {
        lines.push(`    ${check.id} failed in ${check.failed_trials.length}/${check.passed.denominator} trials (${check.failed_trials.join(', ')})`);
      }
    }
  }
  if (report.gates?.skipped_modes?.length) {
    const incomplete = report.gates.results.some(item => item.reason === 'missing_modes');
    lines.push(`  ${incomplete ? 'Incomplete quality coverage. ' : ''}Skipped required quality modes: ${report.gates.skipped_modes.join(', ')}`);
  }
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
  if (gate?.results?.some(item => ['incomplete', 'missing_modes', 'grader_mismatch'].includes(item.reason))) return 2;
  if (gate && gate.met === false) return 1;
  return 0;
}

