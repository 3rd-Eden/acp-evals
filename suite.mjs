import { readTelemetry } from './evidence.mjs';
import { sessionStrategy } from './session/persistence.mjs';
import { suiteOptionsSchema, suiteSchema, validateQualityModes } from './schema.mjs';
import pLimit from 'p-limit';
import {
  cellId, readBoundGrade, readJson, readSuiteResults, recordingContext, SUITE_WRITER_LOCK, suiteCounts,
  verifyAttempt, writeSuiteResults,
} from './results.mjs';
import { selectTrials } from './selection.mjs';
import { withFileLock } from '@openclaw/fs-safe/file-lock';
import { withTempWorkspaceSync } from '@openclaw/fs-safe/temp';
import { createHash, hash, randomBytes } from 'node:crypto';
import client from 'acpx/package.json' with { type: 'json' };
import { assertDeclaredInput, assertDisjointTargets, copyInstructions, explicitPrompt, treeEntries, workspacePath } from './workspace.mjs';
import { fingerprint, readVerifiedRecording, workspaceSnapshot } from './recording.mjs';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** @typedef {import('zod').input<typeof suiteSchema>} SuiteDefinition */
/** @typedef {import('zod').input<typeof suiteOptionsSchema>} SuiteOptions */
/** @typedef {import('zod').input<typeof import('./schema.mjs').checksSchema>} SuiteChecks */

/** @typedef {'planned' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'} TrialStatus */
/** @typedef {NonNullable<SuiteDefinition['cases'][number]['modes']>[number]} TrialMode */

/**
 * @typedef {object} SuiteAttempt
 * @property {number} attempt 1-based attempt number.
 * @property {TrialStatus} status
 * @property {string} result Absolute attempt directory.
 * @property {string} execution_fingerprint
 * @property {string} replay_fingerprint
 * @property {string} [comparison_fingerprint] Same trial settings across instruction revisions.
 * @property {string | null} terminal_status ACP run outcome, when available.
 * @property {string | null} error
 * @property {string | null} [recording_id] Seal ID for a saved recording.
 * @property {Awaited<ReturnType<typeof import('./index.mjs').gradeTrial>> | null} grade
 */

/**
 * @typedef {object} SuiteCell
 * @property {string} id
 * @property {string} case_id
 * @property {string} configuration_id
 * @property {string} harness
 * @property {string} model
 * @property {TrialMode} mode
 * @property {number} repeat 1-based repeat number.
 * @property {boolean} selected Whether the trial matches the active filter.
 * @property {Array<{prompt:string}>} [turns]
 * @property {string} base_prompt
 * @property {string} prompt Prompt sent to the agent, including explicit instructions for explicit mode.
 * @property {string[] | null} allowed_tools
 * @property {string} execution_fingerprint
 * @property {string} replay_fingerprint
 * @property {string} grader_fingerprint
 * @property {string | null} grader_revision
 * @property {TrialStatus} status Latest attempt status.
 * @property {number | null} attempt Latest attempt number.
 * @property {string | null} result Absolute path of the latest attempt.
 * @property {SuiteAttempt[]} attempts
 */

/**
 * @typedef {object} SuiteManifest
 * @property {number} schema_version
 * @property {string} suite_id
 * @property {string} run_id
 * @property {'dry-run' | 'running' | 'complete' | 'partial' | 'interrupted'} suite_status
 * @property {string} result_root Absolute path of the suite directory.
 * @property {string} client_version
 * @property {ReturnType<typeof suiteCounts>} counts
 * @property {SuiteCell[]} cells
 * @property {{ phase: string, id: string | null, error: string }[]} observer_errors
 * @property {NonNullable<SuiteDefinition['gates']>} gates
 */

const SCHEMA_VERSION = 1;
const GRADING_POLICY_VERSION = 2;
const INPUT_FINGERPRINT_VERSION = 2;
const APPLICABLE = {
  agent: ['absent'],
  'agents-md': ['absent', 'present'],
  skill: ['absent', 'explicit', 'discovery'],
};
const CLIENT_VERSION = client.version;
const PLAN_WORKSPACE = resolve('/suite-workspace');

function legacyHashTree(root) {
  const hash = createHash('sha256');
  const siblings = Map.groupBy(treeEntries(root, { staged: true }), entry => dirname(entry.path));
  // Existing results fingerprint siblings in locale-sorted, depth-first order.
  function digest(directory) {
    for (const { name, path, dirent } of (siblings.get(directory) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      if (dirent.isDirectory()) digest(join(directory, name));
      else if (dirent.isFile() || dirent.isSymbolicLink()) {
        const link = dirent.isSymbolicLink();
        hash.update(link ? 'link\0' : 'file\0').update(relative(root, path).replaceAll('\\', '/') + '\0');
        hash.update(link ? readlinkSync(path) : readFileSync(path)).update('\0');
      }
    }
  }
  digest(root);
  return hash.digest('hex');
}

function fileInput(path) {
  return { sha256: hash('sha256', readFileSync(path)), executable: Boolean(statSync(path).mode & 0o111) };
}

function inputFingerprint(source, kind = 'file', legacy = false) {
  const skill = kind === 'skill';
  if (legacy) return { sha256: skill ? legacyHashTree(source) : hash('sha256', readFileSync(source)) };
  assertDeclaredInput(source);
  return {
    version: INPUT_FINGERPRINT_VERSION,
    ...(skill ? { sha256: workspaceSnapshot(realpathSync(source), [], { staged: true }).workspaceHash } : fileInput(source)),
    ...(lstatSync(source).isSymbolicLink() ? { link: readlinkSync(source) } : {}),
  };
}

/**
 * Fingerprint the grading policy, check names and function source. Supply a
 * revision when captured values, imported helpers, or other grader inputs change.
 *
 * @param {SuiteChecks} checks Named checks for one case.
 * @param {string | null} [revision] Caller-supplied grader revision.
 * @returns {string} SHA-256 fingerprint, independent of check insertion order.
 */
export function graderRevision(checks, revision) {
  const body = Object.entries(checks)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, check]) => `${name}\n${check.toString()}`)
    .join('\n---\n');
  return fingerprint({ policy: GRADING_POLICY_VERSION, revision: revision ?? null, body });
}

function resolveKind(instructions, caseId) {
  if (!instructions) return { kind: 'agent', source: null, destination: null };
  const source = resolve(instructions.source);
  if (!existsSync(source)) throw new Error(`missing instruction source: ${instructions.source}`);
  const directory = statSync(source).isDirectory();
  const resolved = instructions.kind ?? (directory ? 'skill' : 'agents-md');
  if (resolved === 'skill' && !directory) throw new Error(`case ${caseId} skill source must be a directory`);
  if (resolved === 'skill' && !statSync(join(source, 'SKILL.md'), { throwIfNoEntry: false })?.isFile()) throw new Error(`missing candidate SKILL.md: ${instructions.source}`);
  if (resolved === 'agents-md' && !statSync(source).isFile()) throw new Error(`case ${caseId} AGENTS.md source must be a file`);
  return { kind: resolved, source, destination: instructions.destination };
}

function fixtureRecords(fixtures) {
  return Object.entries(fixtures ?? {}).map(([destination, source]) => {
    const path = resolve(source);
    if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`missing fixture file: ${source}`);
    return { destination, source: path, ...inputFingerprint(path) };
  }).sort((left, right) => left.destination.localeCompare(right.destination));
}

function validateDestinations(fixtures, destination, modes) {
  const targets = fixtures.map(fixture => workspacePath(PLAN_WORKSPACE, fixture.destination));
  if (destination !== null) {
    const target = workspacePath(PLAN_WORKSPACE, destination);
    if (modes.some(mode => mode !== 'absent')) targets.push(target);
  }
  assertDisjointTargets(targets);
}

function prepareSuite(input) {
  const suite = suiteSchema.parse(input);
  const cases = suite.cases.map(item => {
    if (item.turns && suite.configurations.some(config => config.acpx)) throw new Error('Custom acpx executables do not support conversations');
    const instruction = resolveKind(item.instructions, item.id);
    const applicable = APPLICABLE[instruction.kind];
    const invalidMode = item.modes?.find(mode => !applicable.includes(mode));
    if (invalidMode) throw new Error(`invalid mode ${invalidMode} for ${instruction.kind} case ${item.id}`);
    const fixtures = fixtureRecords(item.fixtures);
    const modes = applicable.filter(mode => !item.modes || item.modes.includes(mode));
    validateDestinations(fixtures, instruction.destination, modes);
    return {
      ...item,
      ...instruction,
      prompt: item.prompt ?? item.turns[0].prompt,
      fixtures,
      modes,
      repeats: item.repeats ?? suite.repeats,
    };
  });
  return { ...suite, cases };
}

function expand(suite, legacy = false) {
  const cells = [];
  for (const item of suite.cases) {
    const fixtures = item.fixtures.map(({ source, ...input }) => input);
    const executionFixtures = legacy ? fixtures.map(({ destination, sha256 }) => ({ destination, sha256 })) : fixtures;
    const instructions = item.kind === 'agent' ? null : {
      destination: item.destination, kind: item.kind,
      ...inputFingerprint(item.source, item.kind, legacy),
    };
    const grader = graderRevision(item.checks, suite.graderRevision);
    for (const config of suite.configurations) {
      for (const mode of item.modes) {
        for (let repeat = 1; repeat <= item.repeats; repeat += 1) {
          const execution = {
            workspace_layout: 'opaque-v1',
            case_id: item.id,
            prompt: item.prompt,
            ...(item.turns && { turns: item.turns }),
            mode,
            fixtures: executionFixtures,
            instructions,
            model: config.model,
            harness: config.harness,
            agent_command: config.agentCommand ?? null,
            acpx: config.acpx ?? null,
            ...(config.allowedTools === undefined ? {} : { allowed_tools: config.allowedTools }),
            timeout_ms: config.timeoutMs,
            client_version: CLIENT_VERSION,
          };
          const persistSession = config.persistSession ?? (config.harness === 'codex' && !!config.persistCodexSession);
          const strategy = sessionStrategy(config.harness, persistSession);
          const persistence = strategy === 'codex-ephemeral' ? { ephemeral_codex_session: true }
            : strategy === 'adapter-default' ? {} : { session_storage_request: strategy };
          // Keep the verified fixture permissions when a legacy grade needs a comparison key.
          const comparison = { ...execution, fixtures, instructions: instructions && { kind: instructions.kind, destination: instructions.destination } };
          cells.push({
            id: cellId(item.id, config.id, mode, repeat),
            case_id: item.id,
            configuration_id: config.id,
            harness: config.harness,
            model: config.model,
            agentCommand: config.agentCommand,
            persistSession,
            acpx: config.acpx,
            allowedTools: config.allowedTools,
            timeoutMs: config.timeoutMs,
            mode,
            repeat,
            kind: item.kind,
            source: item.source,
            destination: item.destination,
            base_prompt: item.prompt,
            ...(item.turns && { turns: item.turns }),
            prompt: mode === 'explicit' ? explicitPrompt(item.prompt, PLAN_WORKSPACE, item.destination) : item.prompt,
            fixtures: Object.fromEntries(item.fixtures.map(entry => [entry.destination, entry.source])),
            checks: item.checks,
            inputs: { instructions: fingerprint(instructions), fixtures: fingerprint(executionFixtures) },
            execution_fingerprint: fingerprint({ ...execution, ...persistence }),
            replay_fingerprint: fingerprint({ ...execution, client_version: null }),
            comparison_fingerprint: fingerprint({ ...comparison, ...persistence }),
            // Older recordings can still acquire their original comparison key during offline grading.
            legacySessionSettings: strategy !== 'adapter-default' ? { execution: fingerprint(execution), comparison: fingerprint(comparison) } : null,
            grader_fingerprint: grader,
            grader_revision: suite.graderRevision,
            attempts: [],
          });
        }
      }
    }
  }
  return cells;
}

function harnessCap(cell, options, configurations) {
  if (options.harnessConcurrency && Object.hasOwn(options.harnessConcurrency, cell.harness)) {
    return options.harnessConcurrency[cell.harness];
  }
  const caps = configurations.filter(config => config.harness === cell.harness && config.concurrency != null).map(config => config.concurrency);
  return caps.length ? Math.min(...caps) : Number.POSITIVE_INFINITY;
}

function newRunId() {
  return `run-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`;
}

function makeAttempt(resultRoot, runId, cell, attempt) {
  return {
    attempt,
    status: 'planned',
    result: join(resultRoot, runId, cell.id, `attempt-${attempt}`),
    execution_fingerprint: cell.execution_fingerprint,
    replay_fingerprint: cell.replay_fingerprint,
    comparison_fingerprint: cell.comparison_fingerprint,
    terminal_status: null,
    error: null,
    grade: null,
  };
}

function classify(record, suiteInterrupted) {
  if (record.terminal_status === 'completed') return 'completed';
  if (record.terminal_status === 'failed') return 'failed';
  if (record.terminal_status === 'cancelled') {
    const timedOut = String(record.error ?? '').startsWith('timed out');
    return suiteInterrupted && !timedOut ? 'interrupted' : 'cancelled';
  }
  return 'failed';
}

function reconcile(cell, suiteInterrupted, resultRoot, runId, suiteId) {
  const current = cell.attempts.at(-1);
  if (!current) {
    cell.attempts.push(makeAttempt(resultRoot, runId, cell, 1));
    return;
  }
  const record = readJson(join(current.result, 'run.json'));
  if (!record) {
    if (current.status === 'running') current.status = 'interrupted';
  } else {
    current.terminal_status = record.terminal_status ?? null;
    current.error = record.error ?? null;
    current.status = classify(record, suiteInterrupted || current.status === 'interrupted');
    if (current.status === 'completed') {
      current.recording_id = verifyAttempt({ suite_id: suiteId, run_id: runId }, cell, current,
        current.execution_fingerprint === cell.execution_fingerprint).recordingId;
    }
  }
  if (current.execution_fingerprint !== cell.execution_fingerprint && current.status !== 'planned') {
    cell.attempts.push(makeAttempt(resultRoot, runId, cell, current.attempt + 1));
    return;
  }
  if (current.status === 'interrupted' || current.status === 'running') {
    cell.attempts.push(makeAttempt(resultRoot, runId, cell, current.attempt + 1));
    return;
  }
  if (current.status === 'planned') {
    current.execution_fingerprint = cell.execution_fingerprint;
    current.replay_fingerprint = cell.replay_fingerprint;
    current.comparison_fingerprint = cell.comparison_fingerprint;
  }
}

/** @returns {SuiteManifest} */
function publish(manifest) {
  return {
    schema_version: manifest.schema_version,
    suite_id: manifest.suite_id,
    run_id: manifest.run_id,
    suite_status: manifest.suite_status,
    result_root: manifest.result_root,
    client_version: manifest.client_version,
    counts: suiteCounts(manifest.cells, manifest.skipped),
    cells: manifest.cells.map(cell => {
      const current = cell.attempts.at(-1);
      return {
        id: cell.id,
        case_id: cell.case_id,
        configuration_id: cell.configuration_id,
        harness: cell.harness,
        model: cell.model,
        mode: cell.mode,
        repeat: cell.repeat,
        attempt: current?.attempt ?? null,
        status: current?.status ?? 'planned',
        selected: cell.selected !== false,
        result: current?.result ?? null,
        allowed_tools: cell.allowedTools ?? null,
        inputs: cell.inputs,
        base_prompt: cell.base_prompt,
        ...(cell.turns && { turns: cell.turns }),
        prompt: cell.prompt,
        execution_fingerprint: cell.execution_fingerprint,
        replay_fingerprint: cell.replay_fingerprint,
        grader_fingerprint: cell.grader_fingerprint,
        grader_revision: cell.grader_revision,
        attempts: cell.attempts.map(attempt => ({ ...attempt })),
      };
    }),
    observer_errors: manifest.observer_errors,
    gates: manifest.gates,
  };
}

function writeManifest(manifest) {
  const saved = publish(manifest);
  writeSuiteResults(manifest.result_root, saved);
  return saved;
}

/**
 * @template Result, Final
 * @param {string} root
 * @param {() => Promise<Result>} write
 * @param {(result: Result) => Final | Promise<Final>} [finalize]
 * @returns {Promise<Result | Final>}
 */
async function withResultsWriter(root, write, finalize) {
  if (!existsSync(root)) throw new Error(`missing suite results ${root}`);
  const lockPath = join(root, SUITE_WRITER_LOCK);
  try {
    return await withFileLock(join(root, 'suite.json'), {
      lockPath, payload: () => ({ pid: process.pid }), retry: { retries: 0 }, staleRecovery: 'fail-closed',
    }, async () => {
      const result = await write();
      return finalize ? finalize(result) : result;
    });
  } catch (error) {
    if (error?.code !== 'file_lock_timeout') throw error;
    throw new Error(`suite results already have a writer at ${root}. If that process exited, remove ${lockPath} after checking its PID.`, { cause: error });
  }
}

function loadManifest(resultRoot, suiteId) {
  if (!existsSync(join(resultRoot, 'suite.json'))) return null;
  const saved = readSuiteResults(resultRoot);
  if (saved.suite_id !== suiteId) throw new Error(`result root belongs to suite ${saved.suite_id}`);
  return saved;
}

function emit(manifest, observer, event) {
  if (typeof observer !== 'function') return false;
  try {
    observer(Object.freeze({ ...event }));
    return false;
  } catch (error) {
    manifest.observer_errors.push({ phase: event.phase ?? event.type, id: event.id ?? null, error: String(error?.message ?? error) });
    return true;
  }
}

function finishSuite(manifest, options, status) {
  manifest.suite_status = status;
  const saved = writeManifest(manifest);
  if (emit(manifest, options.observer, {
    type: 'suite', phase: 'finished', suite_status: status, counts: { ...saved.counts },
  })) return writeManifest(manifest);
  return saved;
}

function build(suite, options) {
  const validated = prepareSuite(suite);
  const cells = expand(validated);
  validateQualityModes(validated.gates.quality, cells);
  const selected = selectTrials(cells, options.filter);
  return { validated, cells, selected, skipped: cells.length - selected.length };
}

/**
 * Validate and expand a suite into selected trials in case, configuration,
 * mode, and repeat order. Reads declared inputs to fingerprint the plan.
 *
 * @param {SuiteDefinition} suite Cases, adapter configurations, and suite defaults.
 * @param {SuiteOptions} options Required result root and optional trial filter.
 * @returns {SuiteManifest} Dry-run manifest with absolute trial paths.
 * @throws {Error} Invalid definition, options, or declared inputs, or an empty filter match.
 */
export function planSuite(suite, options) {
  const resolved = suiteOptionsSchema.parse(options);
  const { validated, selected, skipped } = build(suite, resolved);
  const manifest = {
    schema_version: SCHEMA_VERSION,
    suite_id: validated.id,
    run_id: 'dry-run',
    suite_status: 'dry-run',
    result_root: resolved.resultRoot,
    client_version: CLIENT_VERSION,
    skipped,
    observer_errors: [],
    gates: validated.gates,
    cells: selected.map(cell => ({ ...cell, attempts: [makeAttempt(resolved.resultRoot, 'dry-run', cell, 1)] })),
  };
  return publish(manifest);
}

/**
 * Preview the record queue without writing results or starting adapters.
 * @param {SuiteDefinition} suite
 * @param {{resultRoot:string, filter?:SuiteOptions['filter'], prices?:import('./evidence.mjs').PriceTable}} options
 */
export function planIncremental(suite, { resultRoot, filter, prices }) {
  const resolved = suiteOptionsSchema.parse({ resultRoot, filter });
  const { validated, selected, skipped } = build(suite, resolved);
  if (lstatSync(join(resolved.resultRoot, SUITE_WRITER_LOCK), { throwIfNoEntry: false })) throw new Error('suite results already have a writer');
  const saved = loadManifest(resolved.resultRoot, validated.id);
  const prior = new Map(saved?.cells.map(cell => [cell.id, cell]));
  const cells = selected.map(cell => {
    const old = prior.get(cell.id);
    restoreAttempts(cell, old);
    reconcile(cell, saved?.suite_status === 'interrupted', resolved.resultRoot, saved?.run_id ?? 'dry-run', validated.id);
    const current = cell.attempts.at(-1);
    const previous = cell.attempts.findLast(attempt => attempt.recording_id);
    const grade = previous && readBoundGrade(previous.result, previous.recording_id);
    const refresh = current.status === 'planned';
    const state = current.status === 'completed' ? 'reusable' : !refresh ? 'blocked' : previous ? 'stale' : 'missing';
    const changes = [];
    const before = old?.turns?.map(turn => turn.prompt) ?? [old?.base_prompt];
    const after = cell.turns?.map(turn => turn.prompt) ?? [cell.base_prompt];
    const changed_turns = [];
    if (old) {
      for (let index = 0; index < Math.max(before.length, after.length); index++) {
        if (before[index] !== after[index]) changed_turns.push(index + 1);
      }
      if (old.prompt !== cell.prompt || !isDeepStrictEqual(old.turns, cell.turns)) changes.push('prompt');
      if (old.model !== cell.model || old.harness !== cell.harness) changes.push('adapter or model');
      for (const key of ['instructions', 'fixtures']) {
        if (old.inputs && old.inputs[key] !== cell.inputs[key]) changes.push(key);
      }
    }
    const reason = state === 'reusable' ? (grade?.grader_revision === cell.grader_fingerprint ? 'inputs match' : 'regrade offline')
      : state === 'blocked' ? current.status + ' attempt, no automatic retry'
      : state === 'missing' ? (old ? 'no completed attempt' : 'no recording')
      : changes.length ? changes.join(', ') + ' changed' : 'execution settings or inputs changed';
    const cost = previous && old.model === cell.model && old.harness === cell.harness
      ? readTelemetry(previous.result, { prices }).cost : null;
    return { id: cell.id, case_id: cell.case_id, configuration_id: cell.configuration_id, harness: cell.harness,
      model: cell.model, mode: cell.mode, repeat: cell.repeat, prompts: cell.turns?.length ?? 1, state, reason, changed_turns, refresh,
      historical_cost: cost?.value == null ? null : { value: cost.value, currency: cost.currency },
      baseline: old ? { status: old.status, error: old.attempts.at(-1)?.error ?? null,
        recording_id: previous?.recording_id ?? null, evidence: previous && relative(resolved.resultRoot, previous.result),
        grader_revision: grade?.grader_revision ?? null,
        checks: grade?.assertions.map(({ id, outcome, diagnostic }) => ({ id, outcome, diagnostic })) ?? [] } : null };
  });
  const queue = cells.filter(cell => cell.refresh);
  const totals = new Map();
  for (const { historical_cost: cost } of queue) {
    if (cost) totals.set(cost.currency, (totals.get(cost.currency) ?? 0) + cost.value);
  }
  return { suite_id: validated.id, selected: cells.length, maximum: cells.length + skipped,
    sessions: queue.length, prompts: queue.reduce((sum, cell) => sum + cell.prompts, 0),
    estimate: { currencies: Object.fromEntries(totals), unknown: queue.filter(cell => !cell.historical_cost).length }, cells };
}

function restoreAttempts(cell, prior) {
  cell.attempts = (prior?.attempts ?? []).map(attempt => ({
    attempt: attempt.attempt,
    status: attempt.status,
    result: attempt.result,
    execution_fingerprint: attempt.execution_fingerprint,
    replay_fingerprint: attempt.replay_fingerprint,
    comparison_fingerprint: attempt.comparison_fingerprint,
    terminal_status: attempt.terminal_status ?? null,
    error: attempt.error ?? null,
    grade: attempt.grade ?? null,
    recording_id: attempt.recording_id ?? null,
  }));
}

function trialEvent(cell, phase, extra = {}) {
  const current = cell.attempts.at(-1);
  const failed = (current?.grade?.assertions ?? []).filter(assertion => assertion.outcome && assertion.outcome !== 'passed');
  return {
    type: 'trial',
    phase,
    id: cell.id,
    case_id: cell.case_id,
    configuration_id: cell.configuration_id,
    harness: cell.harness,
    model: cell.model,
    mode: cell.mode,
    repeat: cell.repeat,
    attempt: current?.attempt ?? null,
    result: current?.result ?? null,
    status: extra.status ?? current?.status ?? null,
    grade_passed: current?.grade?.passed ?? null,
    diagnostics: failed.map(assertion => assertion.diagnostic).filter(Boolean),
    ...extra,
  };
}

async function gradeAttempt(manifest, attempt, planned) {
  const { gradeTrial } = await import('./index.mjs');
  let comparisonFingerprint;
  if (!attempt.comparison_fingerprint) {
    if (attempt.execution_fingerprint === planned.execution_fingerprint) comparisonFingerprint = planned.comparison_fingerprint;
    else if (attempt.execution_fingerprint === planned.legacySessionSettings?.execution) comparisonFingerprint = planned.legacySessionSettings.comparison;
  }
  return gradeTrial(attempt.result, planned.checks, {
    revision: planned.grader_revision,
    recordingContext: recordingContext(manifest, planned, attempt),
    comparisonFingerprint,
  });
}

async function gradeCompleted(manifest, cell, observer) {
  const current = cell.attempts.at(-1);
  if (current.status === 'completed') current.grade = await gradeAttempt(manifest, current, cell);
  emit(manifest, observer, trialEvent(cell, 'reused'));
}

async function runCell(manifest, cell, options) {
  const current = cell.attempts.at(-1);
  current.status = 'running';
  writeManifest(manifest);
  emit(manifest, options.observer, trialEvent(cell, 'started', { status: 'running' }));
  const { runTrial } = await import('./index.mjs');
  try {
    const instructions = cell.mode === 'absent' || cell.kind === 'agent' ? undefined : { source: cell.source, destination: cell.destination };
    const record = await runTrial({
      task: cell.case_id,
      ...(cell.turns ? { turns: cell.turns } : { prompt: cell.base_prompt }),
      fixtures: cell.fixtures,
      instructions,
      mode: cell.mode,
      result: current.result,
      evidenceRoot: manifest.result_root,
      recordingContext: recordingContext(manifest, cell, current),
      model: cell.model,
      harness: cell.harness,
      acpx: cell.acpx,
      agentCommand: cell.agentCommand,
      persistSession: cell.persistSession,
      allowedTools: cell.allowedTools,
      timeoutMs: cell.timeoutMs ?? undefined,
      signal: options.signal,
    });
    current.terminal_status = record.terminal_status;
    current.error = record.error;
    current.status = classify(record, options.signal?.aborted);
    if (current.status === 'completed') {
      current.recording_id = verifyAttempt(manifest, cell, current).recordingId;
      current.grade = await gradeAttempt(manifest, current, cell);
    }
  } catch (error) {
    current.status = 'failed';
    current.error = String(error?.message ?? error);
  }
  writeManifest(manifest);
  emit(manifest, options.observer, trialEvent(cell, 'finished', { status: current.status, error: current.error ?? null }));
}

async function schedule(manifest, queue, options) {
  const globalLimit = pLimit(options.concurrency);
  const harnessLimits = new Map();
  let failure;
  await Promise.all(queue.map(cell => {
    if (!harnessLimits.has(cell.harness)) harnessLimits.set(cell.harness, pLimit(cell.harness_cap));
    const harnessLimit = harnessLimits.get(cell.harness);
    // Acquire the harness slot first so a busy harness cannot occupy other harnesses' global slots.
    return harnessLimit(() => globalLimit(async () => {
      if (failure || options.signal?.aborted) return;
      try {
        await runCell(manifest, cell, options);
      } catch (error) {
        failure ??= error;
      }
    }));
  }));
  if (failure) throw failure;
}

/**
 * Persist the trial matrix, run selected trials, and grade completed recordings.
 * Reuse settled attempts with matching execution fingerprints. An interrupted
 * or changed trial gets a new attempt directory. An aborted signal stops new
 * trials and cancels active ones. Dry runs return a plan without writing results.
 *
 * @param {SuiteDefinition} suite Cases, adapter configurations, and suite defaults.
 * @param {SuiteOptions} options Required result root, optional filter, concurrency caps,
 * abort signal, synchronous event observer, and dry-run setting.
 * @returns {Promise<SuiteManifest>} Suite manifest including trial
 * statuses, attempt history, counts, and observer errors.
 * @throws {Error} Rejects for invalid inputs, incompatible saved results,
 * another writer at the result root, or manifest I/O failures. Individual trial
 * failures appear in the manifest.
 */
export async function runSuite(suite, options) {
  if (options?.dryRun === true) return planSuite(suite, options);
  return runSuiteWithFinalizer(suite, options);
}

/** @internal Run with the writer lock held through publication of a derived CLI report. */
export async function runSuiteWithFinalizer(suite, options, finalize) {
  const resolved = suiteOptionsSchema.parse(options);
  const planned = build(suite, resolved);
  mkdirSync(resolved.resultRoot, { recursive: true });
  return withResultsWriter(resolved.resultRoot, () => runPlannedSuite(planned, resolved), finalize);
}

async function runPlannedSuite({ validated, cells, selected, skipped }, resolved) {
  if (existsSync(join(resolved.resultRoot, 'iteration.json')) && existsSync(join(resolved.resultRoot, 'suite.json'))) {
    throw new Error('Keep development trials separate. Use a new result directory.');
  }
  const saved = loadManifest(resolved.resultRoot, validated.id);
  const runId = saved?.run_id ?? newRunId();
  const suiteInterrupted = saved?.suite_status === 'interrupted';
  const selectedIds = new Set(selected.map(cell => cell.id));
  const priorCells = new Map(saved?.cells.map(cell => [cell.id, cell]));
  for (const cell of cells) {
    cell.selected = selectedIds.has(cell.id);
    restoreAttempts(cell, priorCells.get(cell.id));
    reconcile(cell, suiteInterrupted, resolved.resultRoot, runId, validated.id);
    cell.harness_cap = harnessCap(cell, resolved, validated.configurations);
  }
  const manifest = {
    schema_version: SCHEMA_VERSION,
    suite_id: validated.id,
    run_id: runId,
    suite_status: 'running',
    result_root: resolved.resultRoot,
    client_version: CLIENT_VERSION,
    skipped,
    observer_errors: [],
    gates: validated.gates,
    cells,
  };
  writeManifest(manifest);
  emit(manifest, resolved.observer, { type: 'suite', phase: 'planned', run_id: runId, planned: selected.length, maximum: cells.length, skipped });
  for (const cell of cells) {
    if (!cell.selected) emit(manifest, resolved.observer, trialEvent(cell, 'skipped', { status: 'skipped', reason: 'filter' }));
  }
  if (resolved.signal?.aborted) {
    return finishSuite(manifest, resolved, 'interrupted');
  }
  const queue = [];
  for (const cell of cells) {
    if (!selectedIds.has(cell.id)) continue;
    if (cell.attempts.at(-1).status === 'planned') queue.push(cell);
    else await gradeCompleted(manifest, cell, resolved.observer);
  }
  writeManifest(manifest);
  await schedule(manifest, queue, resolved);
  const selectedUnfinished = selected.some(cell => ['planned', 'running'].includes(cell.attempts.at(-1).status));
  const settled = new Set(['completed', 'failed', 'cancelled']);
  const allSettled = cells.every(cell => settled.has(cell.attempts.at(-1).status));
  const status = resolved.signal?.aborted || selectedUnfinished ? 'interrupted' : allSettled ? 'complete' : 'partial';
  return finishSuite(manifest, resolved, status);
}

/**
 * Grade matching saved trials while holding the suite writer lock.
 *
 * @template Final
 * @param {SuiteDefinition} suite Current suite definition and checks.
 * @param {Pick<SuiteOptions, 'resultRoot' | 'filter'>} options Saved result root and optional trial filter.
 * @param {(manifest: Awaited<ReturnType<typeof gradePlannedSuite>>) => Final | Promise<Final>} [finalize]
 * Optional report writer invoked before releasing the lock.
 */
export async function gradeSuiteResults(suite, { resultRoot, filter }, finalize) {
  const resolved = suiteOptionsSchema.parse({ resultRoot, filter });
  const planned = build(suite, resolved);
  return withResultsWriter(resolved.resultRoot, () => gradePlannedSuite(planned, resolved), finalize);
}

// A legacy digest omits execute bits and directories. Check the final copy of
// each staged input. Never follow a link at or above a saved destination.
function verifyLegacyInputs(manifest, cell, planned) {
  const attempt = cell.attempts.at(-1);
  const mismatch = destination => {
    throw new Error(`Cannot verify legacy input ${destination} for ${cell.id}. Restore the original inputs or record a new attempt.`);
  };
  if (attempt.status !== 'completed') mismatch('workspace');
  const { recordingId, emptyDirectories } = readVerifiedRecording(attempt.result, recordingContext(manifest, cell, attempt));
  if (recordingId !== attempt.recording_id) throw new Error(`recording ID mismatch for ${cell.id}`);
  const workspace = join(attempt.result, 'workspace');
  function check(destination, source, skill = false) {
    const target = workspacePath(workspace, destination);
    const parts = relative(workspace, target).split(sep);
    let path = workspace;
    for (const part of parts) {
      path = join(path, part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      const directory = path !== target || skill;
      if (directory ? !stat?.isDirectory() : !stat?.isFile()) mismatch(destination);
    }
    if (!skill) {
      if (!isDeepStrictEqual(fileInput(source), fileInput(target))) mismatch(destination);
      return;
    }
    // Checkout can omit empty directories. The recording still covers them.
    const prefix = parts.join('/') + '/';
    const empty = emptyDirectories.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length));
    const saved = workspaceSnapshot(target, empty).workspaceHash;
    withTempWorkspaceSync({ rootDir: tmpdir(), prefix: 'acp-legacy-' }, ({ dir }) => {
      const copy = join(dir, 'skill');
      copyInstructions(source, copy);
      if (workspaceSnapshot(copy).workspaceHash !== saved) mismatch(destination);
    });
  }
  for (const [destination, source] of Object.entries(planned.fixtures)) check(destination, source);
  if (planned.mode !== 'absent') check(planned.destination, planned.source, planned.kind === 'skill');
}

async function gradePlannedSuite({ validated, selected }, resolved) {
  const manifest = readSuiteResults(resolved.resultRoot);
  if (manifest.suite_id !== validated.id) throw new Error(`result root belongs to suite ${manifest.suite_id}`);
  validateQualityModes(validated.gates.quality, manifest.cells);
  const saved = new Map(manifest.cells.map(cell => [cell.id, cell]));
  const chosen = selectTrials(manifest.cells, resolved.filter);
  const expected = new Set(selected.map(cell => cell.id));
  for (const cell of chosen) {
    if (!expected.has(cell.id)) throw new Error(`unexpected recorded cell ${cell.id}`);
  }
  let legacy;
  const grades = [];
  for (const plan of selected) {
    const cell = saved.get(plan.id);
    // A later filtered recording may have deselected this completed trial.
    // An explicit replay filter can still name the original evidence.
    if (cell && resolved.filter && cell.status === 'completed') cell.selected = true;
    if (!cell || !cell.selected) throw new Error(`missing selected recording for ${plan.id}`);
    const useLegacy = cell.replay_fingerprint !== plan.replay_fingerprint;
    if (useLegacy) legacy ??= new Map(expand(validated, true).map(item => [item.id, item]));
    const planned = useLegacy ? legacy.get(cell.id) : plan;
    if (['case_id', 'configuration_id', 'mode', 'repeat', 'harness', 'model', 'prompt', 'base_prompt', 'replay_fingerprint']
      .some(key => cell[key] !== planned[key]) || !isDeepStrictEqual(cell.allowed_tools, planned.allowedTools ?? null)) {
      throw new Error(`recording does not match the current suite plan for ${planned.id}. Restore the original inputs or record a new attempt.`);
    }
    if (useLegacy) verifyLegacyInputs(manifest, cell, planned);
    const current = cell.attempts.at(-1);
    if (current.status === 'completed') {
      readBoundGrade(current.result, current.recording_id);
      grades.push({ cell, current, planned });
    }
  }
  for (const { cell, current, planned } of grades) {
    current.grade = await gradeAttempt(manifest, current, planned);
    cell.grader_revision = planned.grader_revision;
    cell.grader_fingerprint = planned.grader_fingerprint;
  }
  manifest.gates = validated.gates;
  writeSuiteResults(resolved.resultRoot, manifest);
  return manifest;
}
