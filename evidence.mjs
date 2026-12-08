import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { callsFromEvents, decodeTranscript } from 'sumo/transcript/acp';
import { cost as estimateCost } from 'agent-models/rates';
import { verifyRecording } from './recording.mjs';
import { localResultPath, readBoundGrade } from './results.mjs';

const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cachedTokens', 'modelCalls', 'toolCalls'];

/** @typedef {Parameters<typeof estimateCost>[1]} PriceTable */
/** @typedef {{kind: 'reported'|'unavailable'|'incompatible'|'estimate', source: string, field?: string, aggregate?: string, date?: string, currency?: string, model?: string}} Provenance */
/** @typedef {{value: number|null, unit: 's'|'count'|'tokens', provenance: Provenance}} Metric */
/** @typedef {{value: number|null, currency: string|null, unit: string|null, entries: {value: number, currency: string}[]|null, provenance: Provenance}} Cost */
/**
 * @typedef {object} Telemetry
 * @property {1} schema_version
 * @property {Metric} duration Wall-clock seconds.
 * @property {Metric} user_prompts Prompt requests in the capture.
 * @property {Metric} tool_calls Deduplicated agent tool calls or a reported count.
 * @property {Metric} model_calls Reported model calls.
 * @property {Metric} input_tokens Reported input tokens.
 * @property {Metric} output_tokens Reported output tokens.
 * @property {Metric} cached_tokens Reported cached read tokens.
 * @property {Metric} peak_context_used Largest observed context occupancy in tokens.
 * @property {{used: number|null, size: number|null, unit: 'tokens', provenance: Provenance}} context Latest reported token occupancy and limit.
 * @property {Cost} cost Reported or estimated cost, or separate entries for multiple reported currencies.
 */

function metric(value, unit, provenance) {
  return { value: value == null ? null : value, unit, provenance };
}

/** @returns {Provenance} */
function unavailable(source, field) {
  return { kind: 'unavailable', source, field };
}

function loadEvents(eventsPath) {
  if (!statSync(eventsPath, { throwIfNoEntry: false })?.isFile()) return null;
  return decodeTranscript(readFileSync(eventsPath, 'utf8'), { allowTruncatedTail: true });
}

/**
 * Read the ACP tool observations in first-source-line order. Agent notifications and direct
 * filesystem RPCs are distinct observations. Calls can be unresolved, and output is native ACP data.
 * @param {string} result Trial directory containing `events.jsonl`.
 * @returns {ReturnType<typeof callsFromEvents>} Calls with one-based `line` and contributing `lines`.
 * @throws {Error} The transcript is missing, incomplete, unreadable, or has an invalid envelope.
 */
export function readToolCalls(result) {
  const loaded = loadEvents(join(resolve(result), 'events.jsonl'));
  if (!loaded || loaded.truncated) throw new Error('missing or incomplete ACP transcript');
  return callsFromEvents(loaded.events);
}

/**
 * Find a completed read of the staged `SKILL.md` in an ACP capture. A partial capture can prove a
 * read, while `ruled_out` requires a complete transcript with a matched `end_turn` response to its last prompt.
 * @param {string} result Trial directory, which may contain a relocated `workspace` snapshot.
 * @param {{skill: string, completeReadCoverage?: boolean}} options Skill directory or `SKILL.md`
 *   path, relative to the workspace or absolute. `completeReadCoverage` defaults to false.
 * @returns {{status: 'observed', event: {line: number, tool_call_id: string|number, path: string}} | {status: 'unknown'|'ruled_out', event: null}} Read evidence with its first physical transcript line and native path, or its absence.
 * @throws {Error} The skill path is blank or trial metadata or transcript evidence is unreadable or malformed.
 */
export function skillActivation(result, options) {
  if (typeof options?.skill !== 'string' || !options.skill.trim()) throw new Error('skill path is required');
  const workspace = resolve(result, 'workspace');
  const skill = options.skill.endsWith('/SKILL.md') || options.skill === 'SKILL.md' ? options.skill : join(options.skill, 'SKILL.md');
  const targets = new Set([resolve(workspace, skill)]);
  const runPath = join(result, 'run.json');
  const run = statSync(runPath, { throwIfNoEntry: false })?.isFile() ? JSON.parse(readFileSync(runPath, 'utf8')) : null;
  if (run?.workspace_path) targets.add(resolve(run.workspace_path, skill));
  if (statSync(workspace, { throwIfNoEntry: false })) targets.add(resolve(realpathSync(workspace), skill));
  const loaded = loadEvents(join(result, 'events.jsonl'));
  for (const call of callsFromEvents(loaded?.events ?? [])) {
    const read = call.kind === 'read' || (!call.kind && call.title?.toLowerCase() === 'read');
    if (!read || call.status !== 'completed' || call.output?.error != null || call.output?.rejected === true) continue;
    const path = call.paths.find(path => typeof path === 'string' && targets.has(resolve(workspace, path)));
    if (path) return { status: 'observed', event: { line: call.line, tool_call_id: call.id, path } };
  }
  if (options.completeReadCoverage === true && loaded && !loaded.truncated
    && promptResults(loaded.events).at(-1)?.result?.stopReason === 'end_turn') {
    return { status: 'ruled_out', event: null };
  }
  return { status: 'unknown', event: null };
}

const USAGE_SOURCE = Symbol('usageSource');

function promptResults(events) {
  const pending = new Map();
  const results = [];
  for (const { value } of events) {
    if (value.id == null) continue;
    const exchange = pending.get(value.id);
    if (value.method !== undefined) {
      const prompt = value.method === 'session/prompt' ? results.push(null) - 1 : -1;
      // The capture has no direction marker to disambiguate overlapping requests.
      if (exchange) {
        exchange.count += 1;
        exchange.prompt = -1;
      } else {
        pending.set(value.id, { count: 1, prompt });
      }
    } else if (exchange) {
      if (exchange.prompt >= 0 && Object.hasOwn(value, 'result')) results[exchange.prompt] = value;
      if (--exchange.count === 0) pending.delete(value.id);
    }
  }
  return results;
}

function usageUpdates(events) {
  const updates = [];
  const results = new Set(promptResults(events));
  for (const { value } of events) {
    const update = value.params?.update;
    if (update?.sessionUpdate === 'usage_update') updates.push(update);
    const nested = normalizeUsage(update?.usage);
    if (nested) updates.push(markUsage(nested, `${update.sessionUpdate}.usage`));
    if (results.has(value)) {
      const result = normalizeUsage(value.result?.usage);
      if (result) updates.push(markUsage(result, 'result.usage'));
      const meta = normalizeUsage(value.result?._meta?.usage);
      if (meta) updates.push(markUsage(meta, 'result._meta.usage'));
    }
  }
  return updates;
}

function markUsage(usage, source) {
  return { ...usage, [USAGE_SOURCE]: source };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const usage = {
    inputTokens: raw.inputTokens ?? raw.input_tokens,
    outputTokens: raw.outputTokens ?? raw.output_tokens,
    cachedTokens: raw.cachedTokens ?? raw.cachedReadTokens ?? raw.cache_read_input_tokens,
    modelCalls: raw.modelCalls ?? raw.model_calls,
    toolCalls: raw.toolCalls ?? raw.tool_calls,
  };
  if (Object.values(usage).every(value => value == null)) return null;
  return usage;
}

function numericField(updates) {
  const picked = {};
  for (const field of TOKEN_FIELDS) {
    let cumulative;
    let sawCumulative = false;
    let deltaSum = 0;
    let sawDelta = false;
    let incompatibleSource;
    let cumulativeSource = 'usage_update';
    let deltaSource = 'usage_update';
    for (const update of updates) {
      const source = update[USAGE_SOURCE] ?? 'usage_update';
      if (update[field] != null) {
        if (!Number.isFinite(update[field])) incompatibleSource = source;
        else {
          cumulative = update[field];
          sawCumulative = true;
          cumulativeSource = source;
        }
      }
      const delta = update.deltas?.[field];
      if (delta != null) {
        if (!Number.isFinite(delta)) incompatibleSource = source;
        else {
          deltaSum += delta;
          sawDelta = true;
          deltaSource = source;
        }
      }
    }
    if (incompatibleSource) picked[field] = { value: null, aggregate: 'incompatible', source: incompatibleSource };
    else if (sawCumulative) picked[field] = { value: cumulative, aggregate: 'final', source: cumulativeSource };
    else if (sawDelta && Number.isFinite(deltaSum)) picked[field] = { value: deltaSum, aggregate: 'sum', source: deltaSource };
    else if (sawDelta) picked[field] = { value: null, aggregate: 'incompatible', source: deltaSource };
    else picked[field] = { value: null, aggregate: null, source: 'usage_update' };
  }
  return picked;
}

/** @returns {Omit<Telemetry['context'], 'unit'>} */
function contextSnapshot(updates) {
  let used = null;
  let size = null;
  let saw = false;
  let incompatible = false;
  for (const update of updates) {
    if (update.used != null) {
      if (!Number.isFinite(update.used)) incompatible = true;
      else {
        used = update.used;
        saw = true;
      }
    }
    if (update.size != null) {
      if (!Number.isFinite(update.size)) incompatible = true;
      else {
        size = update.size;
        saw = true;
      }
    }
  }
  if (incompatible) return { used: null, size: null, provenance: { kind: 'incompatible', source: 'usage_update', aggregate: 'snapshot' } };
  if (!saw) return { used: null, size: null, provenance: unavailable('usage_update', 'used') };
  return { used, size, provenance: { kind: 'reported', source: 'usage_update', aggregate: 'snapshot' } };
}

function peakContextUsed(updates) {
  let peak = null;
  for (const { used } of updates) {
    if (used == null) continue;
    if (!Number.isSafeInteger(used) || used < 0) {
      return metric(null, 'tokens', { kind: 'incompatible', source: 'usage_update', field: 'used', aggregate: 'max' });
    }
    peak = peak === null ? used : Math.max(peak, used);
  }
  return metric(peak, 'tokens', peak === null ? unavailable('usage_update', 'used')
    : { kind: 'reported', source: 'usage_update', field: 'used', aggregate: 'max' });
}

/** @returns {Omit<Cost, 'unit'>|null} */
function reportedCost(updates) {
  const finalByCurrency = new Map();
  let incompatible = false;
  for (const update of updates) {
    if (update.cost == null) continue;
    const { amount, currency } = update.cost;
    if (!Number.isFinite(amount) || typeof currency !== 'string' || !currency.trim()) incompatible = true;
    else finalByCurrency.set(currency, amount);
  }
  if (incompatible) {
    return { value: null, currency: null, entries: null, provenance: { kind: 'incompatible', source: 'usage_update.cost' } };
  }
  if (!finalByCurrency.size) return null;
  const entries = [...finalByCurrency].map(([currency, value]) => ({ value, currency }));
  if (entries.length > 1) {
    return { value: null, currency: null, entries, provenance: { kind: 'incompatible', source: 'usage_update.cost' } };
  }
  return {
    value: entries[0].value,
    currency: entries[0].currency,
    entries: null,
    provenance: { kind: 'reported', source: 'usage_update.cost', currency: entries[0].currency, aggregate: 'final' },
  };
}

/** @returns {Provenance} */
function tokenProvenance(field, picked) {
  const source = picked.source ?? 'usage_update';
  if (picked.aggregate === 'incompatible') return { kind: 'incompatible', source, field };
  if (picked.aggregate == null) return unavailable(source, field);
  return { kind: 'reported', source, field, aggregate: picked.aggregate };
}

/**
 * Read the available telemetry for a trial. Missing values are null and a measured zero is
 * preserved. Tool notifications use session-scoped IDs, while direct filesystem RPCs remain
 * available through `readToolCalls`. A malformed failed or cancelled capture has unavailable
 * transcript metrics, but can still report wall-clock duration from `run.json`.
 * @param {string} result Trial result directory.
 * @param {{prices?: PriceTable}} [options] Supply rate data to estimate cost if the transcript did
 *   not report it. The default is no estimate. An incomplete final JSON line is tolerated.
 * @returns {Telemetry} Versioned counts, token metrics, context, and cost with provenance.
 * @throws {Error} The result directory is missing, metadata is invalid, or usable transcript evidence is unreadable or malformed.
 */
export function readTelemetry(result, options = {}) {
  result = resolve(result);
  if (!statSync(result, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`missing result ${result}`);
  const runPath = join(result, 'run.json');
  const run = statSync(runPath, { throwIfNoEntry: false })?.isFile() ? JSON.parse(readFileSync(runPath, 'utf8')) : {};
  let loaded;
  try {
    loaded = loadEvents(join(result, 'events.jsonl'));
  } catch (error) {
    if (!(error instanceof SyntaxError) || !['failed', 'cancelled', 'interrupted'].includes(run.terminal_status)) throw error;
  }
  const events = loaded?.events ?? [];
  const updates = usageUpdates(events);
  const fields = numericField(updates);
  const context = contextSnapshot(updates);
  const duration = Number.isFinite(run.elapsed_seconds) ? run.elapsed_seconds : null;
  const prompts = loaded ? events.filter(event => event.value?.method === 'session/prompt' && Object.hasOwn(event.value, 'id')).length : null;
  const toolCalls = callsFromEvents(events).filter(call => call.source === 'tool_call').length;
  const toolCount = fields.toolCalls;
  const toolProvenance = toolCount.aggregate == null ? unavailable('tool_call', 'toolCallId')
    : tokenProvenance('toolCalls', { ...toolCount, source: toolCount.source === 'usage_update' ? 'usage_update.toolCalls' : toolCount.source });
  const tools = toolCalls
    ? metric(toolCalls, 'count', { kind: 'reported', source: 'tool_call', aggregate: 'toolCallId' })
    : metric(toolCount.value, 'count', toolProvenance);
  const reported = reportedCost(updates);
  const model = run.model_confirmed ?? run.model_requested ?? null;
  const cost = reported ?? estimateCost({
    input: fields.inputTokens.value,
    output: fields.outputTokens.value,
    cached: fields.cachedTokens.value,
  }, options.prices, model) ?? {
    value: null, currency: null, entries: null, provenance: unavailable('usage_update.cost', 'amount'),
  };
  return {
    schema_version: 1,
    duration: metric(duration, 's', duration == null ? unavailable('run.json', 'elapsed_seconds') : { kind: 'reported', source: 'run.json', field: 'elapsed_seconds' }),
    user_prompts: metric(prompts, 'count', prompts == null ? unavailable('events.jsonl', 'session/prompt') : { kind: 'reported', source: 'events.jsonl', field: 'session/prompt' }),
    tool_calls: tools,
    model_calls: metric(fields.modelCalls.value, 'count', tokenProvenance('modelCalls', fields.modelCalls)),
    input_tokens: metric(fields.inputTokens.value, 'tokens', tokenProvenance('inputTokens', fields.inputTokens)),
    output_tokens: metric(fields.outputTokens.value, 'tokens', tokenProvenance('outputTokens', fields.outputTokens)),
    cached_tokens: metric(fields.cachedTokens.value, 'tokens', tokenProvenance('cachedTokens', fields.cachedTokens)),
    context: { used: context.used, size: context.size, unit: 'tokens', provenance: context.provenance },
    peak_context_used: peakContextUsed(updates),
    cost: { value: cost.value, currency: cost.currency, unit: cost.currency, entries: cost.entries, provenance: cost.provenance },
  };
}

function resultReady(result) {
  return Boolean(result && statSync(result, { throwIfNoEntry: false })?.isDirectory());
}

function readGrade({ result, status, recording_id }, revision) {
  if (status === 'completed' && !result) throw new Error('missing result for completed attempt');
  if (!result || (status != null && status !== 'completed')) return null;
  const path = join(result, 'grade.json');
  if (status !== 'completed' && !statSync(path, { throwIfNoEntry: false })) return null;
  const id = verifyRecording(result);
  if (recording_id != null && id !== recording_id) throw new Error(`recording ID mismatch for ${result}`);
  return readBoundGrade(result, id, revision);
}

function passCounts(grade) {
  if (!grade) return { passed: 0, failed: 0, total: 0, graded: false };
  let passed = 0;
  let failed = 0;
  for (const assertion of grade.assertions ?? []) {
    if (assertion.outcome === 'setup') continue;
    if (assertion.passed) passed += 1;
    else failed += 1;
  }
  return { passed, failed, total: passed + failed, graded: true };
}

function checkMap(grade) {
  const map = new Map();
  for (const assertion of grade?.assertions ?? []) {
    if (assertion.outcome !== 'setup') map.set(assertion.id ?? assertion.name, assertion.passed === true);
  }
  return map;
}

function attemptsOf(cell) {
  if (Array.isArray(cell.attempts) && cell.attempts.length) {
    const latest = cell.attempts.at(-1);
    const currentFingerprint = latest?.execution_fingerprint ?? cell.execution_fingerprint;
    if ((cell.status != null && latest.status != null && cell.status !== latest.status)
      || (cell.result != null && cell.result !== latest.result)) throw new Error('cell does not match its latest attempt');
    return cell.attempts.filter((attempt, index) => index === cell.attempts.length - 1
      || !currentFingerprint
      || !attempt.execution_fingerprint
      || attempt.execution_fingerprint === currentFingerprint);
  }
  return cell.result || cell.status === 'completed' ? [cell] : [];
}

function numberField(baseline, treatment, comparable) {
  const left = baseline == null ? null : baseline;
  const right = treatment == null ? null : treatment;
  const delta = comparable && left != null && right != null ? right - left : null;
  return { baseline: left, treatment: right, delta: Number.isFinite(delta) ? delta : null };
}

function costPerSuccess(attempts, prices, latestGrade) {
  let total = 0;
  let currency = null;
  let successes = 0;
  let missing = false;
  for (const attempt of attempts) {
    const { result } = attempt;
    const grade = attempt === attempts.at(-1) ? latestGrade : readGrade(attempt);
    if (grade?.passed) successes += 1;
    if (!resultReady(result)) {
      missing = true;
      continue;
    }
    const cost = readTelemetry(result, { prices }).cost;
    if (cost.value == null || cost.entries) missing = true;
    else if (currency && currency !== cost.currency) missing = true;
    else {
      currency = cost.currency;
      total += cost.value;
    }
  }
  if (!attempts.length || successes === 0) return { value: null, currency: currency ?? null, reason: 'no_success' };
  if (missing || !Number.isFinite(total)) return { value: null, currency: null, reason: 'missing_cost' };
  return { value: total / successes, currency, reason: null };
}

function identity(cell, extra) {
  return {
    case_id: cell.case_id,
    configuration_id: cell.configuration_id ?? null,
    harness: cell.harness,
    model: cell.model,
    repeat: cell.repeat,
    mode: cell.mode,
    ...extra,
  };
}

function pairOf(baseline, treatment, prices) {
  const baselineAttempts = attemptsOf(baseline);
  const treatmentAttempts = attemptsOf(treatment);
  const baselineLatest = baselineAttempts.at(-1);
  const treatmentLatest = treatmentAttempts.at(-1);
  const baselineGrade = baselineLatest && readGrade(baselineLatest, baseline.grader_fingerprint);
  const treatmentGrade = treatmentLatest && readGrade(treatmentLatest, treatment.grader_fingerprint);
  const baselineTelemetry = resultReady(baselineLatest?.result) ? readTelemetry(baselineLatest.result, { prices }) : null;
  const treatmentTelemetry = resultReady(treatmentLatest?.result) ? readTelemetry(treatmentLatest.result, { prices }) : null;
  const comparable = baselineGrade?.passed === true && treatmentGrade?.passed === true;
  const baseChecks = checkMap(baselineGrade);
  const treatChecks = checkMap(treatmentGrade);
  const regressions = [];
  const improvements = [];
  const unmatchedChecks = [];
  for (const id of new Set([...baseChecks.keys(), ...treatChecks.keys()])) {
    if (!baseChecks.has(id) || !treatChecks.has(id)) unmatchedChecks.push(id);
    else if (baseChecks.get(id) && !treatChecks.get(id)) regressions.push(id);
    else if (!baseChecks.get(id) && treatChecks.get(id)) improvements.push(id);
  }
  const value = key => ({
    baseline: baselineTelemetry ? baselineTelemetry[key].value : null,
    treatment: treatmentTelemetry ? treatmentTelemetry[key].value : null,
  });
  const cost = {
    baseline: baselineTelemetry?.cost.value ?? null,
    treatment: treatmentTelemetry?.cost.value ?? null,
    currency: baselineTelemetry?.cost.currency && baselineTelemetry.cost.currency === treatmentTelemetry?.cost.currency
      ? baselineTelemetry.cost.currency : null,
    baseline_provenance: baselineTelemetry?.cost.provenance ?? null,
    treatment_provenance: treatmentTelemetry?.cost.provenance ?? null,
  };
  return {
    ...identity(treatment, { observation: true, comparable }),
    baseline: { mode: baseline.mode, ...passCounts(baselineGrade) },
    treatment: { mode: treatment.mode, ...passCounts(treatmentGrade) },
    regressions,
    improvements,
    unmatched_checks: unmatchedChecks,
    effort: {
      duration: numberField(value('duration').baseline, value('duration').treatment, comparable),
      user_prompts: numberField(value('user_prompts').baseline, value('user_prompts').treatment, comparable),
      tool_calls: numberField(value('tool_calls').baseline, value('tool_calls').treatment, comparable),
      model_calls: numberField(value('model_calls').baseline, value('model_calls').treatment, comparable),
      input_tokens: numberField(value('input_tokens').baseline, value('input_tokens').treatment, comparable),
      output_tokens: numberField(value('output_tokens').baseline, value('output_tokens').treatment, comparable),
      cached_tokens: numberField(value('cached_tokens').baseline, value('cached_tokens').treatment, comparable),
      context_used: numberField(baselineTelemetry?.context.used ?? null, treatmentTelemetry?.context.used ?? null, comparable),
      peak_context_used: numberField(baselineTelemetry?.peak_context_used.value, treatmentTelemetry?.peak_context_used.value, comparable),
      cost: {
        ...numberField(cost.baseline, cost.treatment, comparable && cost.currency != null),
        currency: cost.currency,
        baseline_provenance: cost.baseline_provenance,
        treatment_provenance: cost.treatment_provenance,
      },
    },
    baseline_cost_per_success: costPerSuccess(baselineAttempts, prices, baselineGrade),
    treatment_cost_per_success: costPerSuccess(treatmentAttempts, prices, treatmentGrade),
  };
}

/** @typedef {import('./suite.mjs').TrialMode} TrialMode */
/** @typedef {{result?: string|null, status?: import('./suite.mjs').TrialStatus, recording_id?: string, execution_fingerprint?: string}} Attempt */
/** @typedef {Attempt & {case_id: string, configuration_id?: string|null, harness: string, model: string, repeat: number, mode: TrialMode, selected?: boolean, attempts?: Attempt[], grader_fingerprint?: string}} ComparisonCell */
/**
 * Pair selected treatment cells with their absent baseline for the same case, configuration,
 * harness, model, and repeat. Quality counts exclude grader setup errors. Deltas are treatment
 * minus baseline and are available only when both current recordings pass. Historical attempts
 * contribute to cost per success, with costs combined only in the same currency.
 * @param {ComparisonCell[] | {cells: ComparisonCell[], result_root?: string}} manifest Cells with
 *   filesystem paths, or a manifest with paths scoped to `result_root`.
 * @param {{prices?: PriceTable}} [options] Rate table used only when estimating unreported costs.
 * @returns {{schema_version: 1, counts: {pairs: number, unmatched: number}, by_model: Record<string, {pairs: number}>, pairs: ReturnType<typeof pairOf>[], unmatched: ({case_id: string, configuration_id: string|null, harness: string, model: string, repeat: number, mode: TrialMode, reason: 'duplicate_mode'|'no_baseline'|'no_treatment'})[]}} Paired observations and unmatched cell reasons.
 * @throws {Error} Cells, result paths, recordings, or bound grade files are invalid or inconsistent.
 */
export function compareArms(manifest, options = {}) {
  const cells = Array.isArray(manifest) ? manifest : manifest?.cells;
  if (!Array.isArray(cells)) throw new Error('comparisons need a cell list');
  const resultRoot = Array.isArray(manifest) ? null : manifest?.result_root;
  const groups = new Map();
  for (const source of cells) {
    if (source.selected === false) continue;
    const cell = resultRoot == null ? source : {
      ...source,
      result: localResultPath(resultRoot, source.result),
      attempts: source.attempts?.map(attempt => ({ ...attempt, result: localResultPath(resultRoot, attempt.result) })),
    };
    const key = JSON.stringify([cell.case_id, cell.configuration_id ?? null, cell.harness, cell.model, cell.repeat]);
    const group = groups.get(key) ?? [];
    group.push(cell);
    groups.set(key, group);
  }
  const pairs = [];
  const unmatched = [];
  for (const group of groups.values()) {
    const byMode = new Map();
    let duplicate = false;
    for (const cell of group) {
      if (byMode.has(cell.mode)) duplicate = true;
      byMode.set(cell.mode, cell);
    }
    if (duplicate) {
      for (const cell of group) unmatched.push(identity(cell, { reason: 'duplicate_mode' }));
      continue;
    }
    const absent = byMode.get('absent');
    const treatments = [...byMode.values()].filter(cell => cell.mode !== 'absent');
    if (!absent) {
      for (const cell of treatments) unmatched.push(identity(cell, { reason: 'no_baseline' }));
      continue;
    }
    if (!treatments.length) {
      unmatched.push(identity(absent, { reason: 'no_treatment' }));
      continue;
    }
    for (const treatment of treatments) pairs.push(pairOf(absent, treatment, options.prices));
  }
  return comparisonSummary(pairs, unmatched);
}

function comparisonSettings(cell) {
  const attempt = cell.attempts.at(-1);
  if (attempt?.comparison_fingerprint) return attempt.comparison_fingerprint;
  if (attempt?.status !== 'completed') return null;
  return readBoundGrade(attempt.result, attempt.recording_id, cell.grader_fingerprint)?.comparison_fingerprint;
}

/**
 * Compare the same selected trials from two verified suite manifests.
 * @param {import('./suite.mjs').SuiteManifest} baseline Earlier revision.
 * @param {Iterable<import('./suite.mjs').SuiteCell>} cells Selected cells from the revised run.
 * @param {PriceTable} [prices] Rates for unreported costs.
 */
export function compareRevisions(baseline, cells, prices) {
  const previous = new Map(baseline.cells.filter(cell => cell.selected).map(cell => [cell.id, cell]));
  const pairs = [];
  for (const cell of cells) {
    const original = previous.get(cell.id);
    if (!original) throw new Error(`no baseline recording for ${cell.id}`);
    if (cell.execution_fingerprint !== original.execution_fingerprint) {
      const settings = comparisonSettings(cell);
      if (!settings || settings !== comparisonSettings(original)) {
        throw new Error(`cannot verify matching trial settings for ${cell.id}. For older recordings, grade each revision with its original suite inputs.`);
      }
    }
    if (cell.grader_fingerprint !== original.grader_fingerprint) throw new Error(`different graders for ${cell.id}`);
    pairs.push(pairOf(original, cell, prices));
  }
  return comparisonSummary(pairs, []);
}

/** @returns {ReturnType<typeof compareArms>} */
function comparisonSummary(pairs, unmatched) {
  const byModel = new Map();
  for (const pair of pairs) {
    const bucket = byModel.get(pair.model) ?? { pairs: 0 };
    bucket.pairs += 1;
    byModel.set(pair.model, bucket);
  }
  return {
    schema_version: 1,
    counts: { pairs: pairs.length, unmatched: unmatched.length },
    by_model: Object.fromEntries(byModel),
    pairs,
    unmatched,
  };
}
