import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { callsFromEvents, readAcpTranscript } from 'sumo/transcript/acp';
import { cost as estimateCost } from 'agent-models/rates';
import { readVerifiedRecording } from './recording.mjs';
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
 * @property {Metric} user_prompts Prompt requests in the measured turn.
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

function loadTranscript(eventsPath) {
  if (!statSync(eventsPath, { throwIfNoEntry: false })?.isFile()) return null;
  return readAcpTranscript(readFileSync(eventsPath, 'utf8'), { allowTruncatedTail: true });
}

function completeTranscript(result) {
  const loaded = loadTranscript(join(resolve(result), 'events.jsonl'));
  if (!loaded || loaded.truncated) throw new Error('missing or incomplete ACP transcript');
  return loaded;
}

function turnEvidence(transcript, turn = transcript?.turns.at(-1)) {
  // Protocol fragments without a session have no turn scope.
  if (!turn?.sessionId) return transcript ?? { events: [], calls: [], usage: [] };
  const end = turn.exchange?.responseLine ?? Infinity;
  // Sumo follows calls to their final reply. A grade uses only evidence available at the prompt reply.
  const events = turn.events.filter(event => event.line <= end);
  let calls = turn.calls;
  if (calls.some(call => call.lines.some(line => line > end) || call.ambiguousLines?.some(line => line > end))) {
    const starts = new Set(calls.map(call => call.line));
    calls = callsFromEvents(transcript.events.filter(event => event.line <= end)).filter(call => starts.has(call.line));
  }
  return { events, calls, usage: turn.usage };
}

export function conversationEvidence(transcript) {
  return transcript.turns.map(turn => {
    const { events, calls } = turnEvidence(transcript, turn);
    const updates = events.filter(({ value }) => value.method === 'session/update').map(({ value }) => value.params.update);
    const reply = updates.filter(update => update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text')
      .map(update => update.content.text).join('');
    return { prompt: turn.exchange.request.params.prompt[0].text, reply, updates, calls, stopReason: turn.exchange.result.stopReason };
  });
}

/** Read the updates for the prompted session and turn, in transcript order. */
export function readTurnUpdates(result) {
  return turnEvidence(completeTranscript(result)).events
    .filter(({ value }) => value.method === 'session/update')
    .map(({ value }) => value.params?.update);
}

/**
 * Read the prompted turn's ACP tool observations in first-source-line order. Agent notifications and direct
 * filesystem RPCs are distinct observations. Calls can be unresolved, and output is native ACP data.
 * @param {string} result Trial directory containing `events.jsonl`.
 * @returns {ReturnType<typeof callsFromEvents>} Calls with one-based `line` and contributing `lines`.
 * @throws {Error} The transcript is missing, incomplete, unreadable, or has an invalid envelope.
 */
export function readToolCalls(result) {
  return turnEvidence(completeTranscript(result)).calls;
}

/**
 * Find a completed read of the staged `SKILL.md` in an ACP capture. A partial capture can prove a
 * read. A `ruled_out` result requires a complete turn, a matched `end_turn` response and no unresolved read of the skill.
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
  const loaded = loadTranscript(join(result, 'events.jsonl'));
  const calls = run?.followups && loaded ? loaded.turns.flatMap(turn => turnEvidence(loaded, turn).calls) : turnEvidence(loaded).calls;
  let unresolved = false;
  for (const call of calls) {
    const read = call.kind === 'read' || (!call.kind && call.title?.toLowerCase() === 'read');
    if (!read) continue;
    const path = call.paths.find(path => typeof path === 'string' && targets.has(resolve(workspace, path)));
    if (!path && call.paths.length) continue;
    if (call.status !== 'completed' && call.status !== 'failed') unresolved = true;
    if (path && call.status === 'completed' && call.output?.error == null && call.output?.rejected !== true) {
      return { status: 'observed', event: { line: call.line, tool_call_id: call.id, path } };
    }
  }
  if (options.completeReadCoverage === true && loaded && !loaded.truncated && !unresolved
    && (run?.followups ? loaded.turns.length === run.followups.length + 1 && loaded.turns.every(turn => turn.stopReason === 'end_turn')
      : loaded.turns.at(-1)?.stopReason === 'end_turn')) {
    return { status: 'ruled_out', event: null };
  }
  return { status: 'unknown', event: null };
}

const USAGE_SOURCE = Symbol('usageSource');

function usageUpdates(events, usage) {
  const updates = [];
  for (const { source, raw, line, counters, context, tools, cumulative } of usage) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const counts = {
      inputTokens: counters.inputTokens.value,
      outputTokens: counters.outputTokens.value,
      cachedTokens: raw.cachedTokens ?? counters.cachedReadTokens.value,
      modelCalls: raw.modelCalls ?? raw.model_calls,
      toolCalls: raw.toolCalls ?? raw.tool_calls ?? (typeof tools.value === 'number' ? tools.value : undefined),
    };
    if (source === 'session/update.params.update') {
      const values = cumulative === 'delta' ? { deltas: { ...counts, ...raw.deltas } } : { ...counts, deltas: raw.deltas };
      updates.push({ line, value: { ...values, used: context.used.value, size: context.size.value, cost: raw.cost } });
    } else {
      const label = source.replace('session/prompt.', '').replace('session/update.params.update.', 'usage_update.');
      updates.push({ line, value: markUsage(counts, label) });
    }
  }
  // Some agents also report counters on nonstandard session updates.
  for (const { line, value } of events) {
    const update = value.method === 'session/update' ? value.params?.update : null;
    if (update?.sessionUpdate === 'usage_update') continue;
    const nested = normalizeUsage(update?.usage);
    if (nested) updates.push({ line, value: markUsage(nested, `${update.sessionUpdate}.usage`) });
  }
  return updates.sort((a, b) => a.line - b.line).map(item => item.value);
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
        if (!Number.isSafeInteger(update[field]) || update[field] < 0) incompatibleSource = source;
        else {
          cumulative = update[field];
          sawCumulative = true;
          cumulativeSource = source;
        }
      }
      const delta = update.deltas?.[field];
      if (delta != null) {
        if (!Number.isSafeInteger(delta) || delta < 0) incompatibleSource = source;
        else {
          deltaSum += delta;
          sawDelta = true;
          deltaSource = source;
        }
      }
    }
    if (incompatibleSource) picked[field] = { value: null, aggregate: 'incompatible', source: incompatibleSource };
    else if (sawCumulative) picked[field] = { value: cumulative, aggregate: 'final', source: cumulativeSource };
    else if (sawDelta && Number.isSafeInteger(deltaSum)) picked[field] = { value: deltaSum, aggregate: 'sum', source: deltaSource };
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
 * Read telemetry for the prompted turn. Missing values are null. A measured zero stays zero.
 * Counts use tool notifications or reported usage. Use `readToolCalls` for direct filesystem RPCs.
 * Duration covers the full attempt. It can still come from `run.json` if a failed or cancelled
 * capture has an invalid transcript.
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
    loaded = loadTranscript(join(result, 'events.jsonl'));
  } catch (error) {
    if (!(error instanceof SyntaxError) || !['failed', 'cancelled', 'interrupted'].includes(run.terminal_status)) throw error;
  }
  return turnTelemetry(run, loaded, options.prices);
}

/** @returns {Telemetry} */
function turnTelemetry(run, transcript, prices) {
  const parts = run.followups && transcript?.turns.length
    ? transcript.turns.map(turn => turnEvidence(transcript, turn)) : [turnEvidence(transcript)];
  const events = parts.flatMap(part => part.events);
  const calls = parts.flatMap(part => part.calls);
  const batches = parts.map(part => usageUpdates(part.events, part.usage));
  const updates = batches.flat();
  const fields = numericField(updates);
  if (parts.length > 1) {
    // A prompt response reports one turn. Session snapshots already include earlier turns.
    const responseCounts = batches.map(batch => numericField(batch.filter(update => update[USAGE_SOURCE]?.startsWith('result.'))));
    for (const field of TOKEN_FIELDS) {
      const counts = responseCounts.map(count => count[field].value);
      if (counts.some(value => value != null)) {
        const sources = new Set(responseCounts.map(count => count[field].source));
        const source = sources.size === 1 ? responseCounts[0][field].source : 'session/prompt.result';
        const total = counts.reduce((sum, value) => sum + value, 0);
        fields[field] = counts.every(value => value != null) && Number.isSafeInteger(total)
          ? { value: total, aggregate: 'sum', source }
          : { value: null, aggregate: null, source };
      }
    }
  }
  const context = contextSnapshot(updates);
  const duration = Number.isFinite(run.elapsed_seconds) ? run.elapsed_seconds : null;
  const prompts = transcript ? events.filter(event => event.value?.method === 'session/prompt' && Object.hasOwn(event.value, 'id')).length : null;
  const toolCalls = calls.filter(call => call.source === 'tool_call').length;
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
  }, prices, model) ?? {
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

/**
 * Reuse evidence within one synchronous report or comparison. Only a verified
 * recording can supply a grade. Discard each transcript after measuring it.
 */
export function attemptEvidence(prices) {
  const observations = new WeakMap();

  function onVerified(attempt, { recordingId, run, transcript }) {
    const observation = { recordingId, telemetry: turnTelemetry(run, transcript, prices) };
    observations.set(attempt, observation);
    return observation;
  }

  function grade(attempt, revision = undefined) {
    const { result, status, recording_id } = attempt;
    if (status === 'completed' && !result) throw new Error('missing result for completed attempt');
    if (!result || (status != null && status !== 'completed')) return null;
    let observation = observations.get(attempt);
    if (!observation?.recordingId) {
      if (status !== 'completed' && !statSync(join(result, 'grade.json'), { throwIfNoEntry: false })) return null;
      observation = onVerified(attempt, readVerifiedRecording(result));
    }
    const { recordingId } = observation;
    if (recording_id != null && recordingId !== recording_id) throw new Error(`recording ID mismatch for ${result}`);
    if (observation.grade === undefined || observation.revision !== revision) {
      observation.grade = readBoundGrade(result, recordingId, revision);
      observation.revision = revision;
    }
    return observation.grade;
  }

  function telemetry(attempt) {
    if (!attempt?.result) return null;
    if (!observations.has(attempt)) {
      const exists = statSync(attempt.result, { throwIfNoEntry: false })?.isDirectory();
      observations.set(attempt, { telemetry: exists ? readTelemetry(attempt.result, { prices }) : null });
    }
    return observations.get(attempt).telemetry;
  }
  return { onVerified, grade, telemetry };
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

function costPerSuccess(attempts, evidence, latestGrade) {
  let total = 0;
  let currency = null;
  let successes = 0;
  let missing = false;
  for (const attempt of attempts) {
    const grade = attempt === attempts.at(-1) ? latestGrade : evidence.grade(attempt);
    if (grade?.passed) successes += 1;
    const cost = evidence.telemetry(attempt)?.cost;
    if (cost?.value == null || cost.entries) missing = true;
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

function pairOf(baseline, treatment, evidence) {
  const baselineAttempts = attemptsOf(baseline);
  const treatmentAttempts = attemptsOf(treatment);
  const baselineLatest = baselineAttempts.at(-1);
  const treatmentLatest = treatmentAttempts.at(-1);
  const baselineGrade = baselineLatest && evidence.grade(baselineLatest, baseline.grader_fingerprint);
  const treatmentGrade = treatmentLatest && evidence.grade(treatmentLatest, treatment.grader_fingerprint);
  const baselineTelemetry = evidence.telemetry(baselineLatest);
  const treatmentTelemetry = evidence.telemetry(treatmentLatest);
  const graderMismatch = baselineGrade != null && treatmentGrade != null
    && baselineGrade.grader_revision !== treatmentGrade.grader_revision;
  const comparable = !graderMismatch && baselineGrade?.passed === true && treatmentGrade?.passed === true;
  const regressions = [];
  const improvements = [];
  const unmatchedChecks = [];
  if (!graderMismatch) {
    const baseChecks = checkMap(baselineGrade);
    const treatChecks = checkMap(treatmentGrade);
    for (const id of new Set([...baseChecks.keys(), ...treatChecks.keys()])) {
      if (!baseChecks.has(id) || !treatChecks.has(id)) unmatchedChecks.push(id);
      else if (baseChecks.get(id) && !treatChecks.get(id)) regressions.push(id);
      else if (!baseChecks.get(id) && treatChecks.get(id)) improvements.push(id);
    }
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
    ...identity(treatment, { observation: !graderMismatch, comparable }),
    ...(graderMismatch ? { reason: 'grader_mismatch' } : {}),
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
    baseline_cost_per_success: costPerSuccess(baselineAttempts, evidence, baselineGrade),
    treatment_cost_per_success: costPerSuccess(treatmentAttempts, evidence, treatmentGrade),
  };
}

/** @typedef {import('./suite.mjs').TrialMode} TrialMode */
/** @typedef {{result?: string|null, status?: import('./suite.mjs').TrialStatus, recording_id?: string, execution_fingerprint?: string}} Attempt */
/** @typedef {Attempt & {case_id: string, configuration_id?: string|null, harness: string, model: string, repeat: number, mode: TrialMode, selected?: boolean, attempts?: Attempt[], grader_fingerprint?: string}} ComparisonCell */
/**
 * Pair selected treatment cells with their absent baseline for the same case, configuration,
 * harness, model, and repeat. Quality counts exclude grader setup errors. Different grader
 * revisions yield a grader_mismatch pair with individual results only. Effort deltas are treatment
 * minus baseline and require both current recordings to pass the same grader. Historical attempts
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
  const selected = cells.filter(cell => cell.selected !== false);
  const resolved = resultRoot == null ? selected : selected.map(cell => ({
    ...cell,
    result: localResultPath(resultRoot, cell.result),
    attempts: cell.attempts?.map(attempt => ({ ...attempt, result: localResultPath(resultRoot, attempt.result) })),
  }));
  return compareSelected(resolved, attemptEvidence(options.prices));
}

/** Compare selected cells after the caller has resolved and checked result paths. */
export function compareSelected(cells, evidence) {
  const groups = new Map();
  for (const cell of cells) {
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
    for (const treatment of treatments) pairs.push(pairOf(absent, treatment, evidence));
  }
  return comparisonSummary(pairs, unmatched);
}

function comparisonSettings(cell, evidence) {
  const attempt = cell.attempts.at(-1);
  if (attempt?.comparison_fingerprint) return attempt.comparison_fingerprint;
  if (attempt?.status !== 'completed') return null;
  return evidence.grade(attempt, cell.grader_fingerprint)?.comparison_fingerprint;
}

/**
 * Compare the same selected trials from two verified suite manifests.
 * @param {import('./suite.mjs').SuiteManifest} baseline Earlier revision.
 * @param {Iterable<import('./suite.mjs').SuiteCell>} cells Selected cells from the revised run.
 * @param {ReturnType<typeof attemptEvidence>} evidence Verified measurements for this report.
 */
export function compareRevisions(baseline, cells, evidence) {
  const previous = new Map(baseline.cells.filter(cell => cell.selected).map(cell => [cell.id, cell]));
  const pairs = [];
  for (const cell of cells) {
    const original = previous.get(cell.id);
    if (!original) throw new Error(`no baseline recording for ${cell.id}`);
    if (cell.execution_fingerprint !== original.execution_fingerprint) {
      const settings = comparisonSettings(cell, evidence);
      if (!settings || settings !== comparisonSettings(original, evidence)) {
        throw new Error(`cannot verify matching trial settings for ${cell.id}. For older recordings, grade each revision with its original suite inputs.`);
      }
    }
    if (cell.grader_fingerprint !== original.grader_fingerprint) throw new Error(`different graders for ${cell.id}`);
    pairs.push(pairOf(original, cell, evidence));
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
