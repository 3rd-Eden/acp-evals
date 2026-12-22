import { assertDeclaredInput, assertDisjointTargets, copyInstructions, explicitPrompt, treeEntries, workspacePath } from './workspace.mjs';
import { checksSchema, trialSchema } from './schema.mjs';
import { readGrade, validateGrade, writeJsonFile } from './results.mjs';
import { conversationEvidence } from './evidence.mjs';
import { graderRevision } from './suite.mjs';
import { COMPLETE_STOPS, readVerifiedRecording, restoreEmptyDirectories, sealRecording } from './recording.mjs';
import { withSessionEnv, sessionStrategy } from './session/persistence.mjs';
import { runScorer } from 'melusine';
import { modelFromConfigOptions, modelFromSessionResult, readAcpTranscript, readAcpTranscriptChunks } from 'sumo/transcript/acp';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { terminateTree } from '@a5omic/kill-tree';
import killProcessGroup from 'kill-process-group';
import { movePathWithCopyFallback } from '@openclaw/fs-safe/atomic';
import { isPathInside } from '@openclaw/fs-safe/path';
import { withTempWorkspace } from '@openclaw/fs-safe/temp';
import {
  appendFileSync, cpSync, createReadStream, lstatSync, mkdirSync, readlinkSync,
  realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const SCHEMA_VERSION = 1;
const TERM_GRACE_MS = 400;

/**
 * @typedef {'absent' | 'present' | 'explicit' | 'discovery'} TrialMode
 * @typedef {import('./recording.mjs').RecordingContext} RecordingContext
 *
 * @typedef {object} TrialOptions
 * @property {string} task Trial identity.
 * @property {string} [prompt] User prompt.
 * @property {Array<{prompt:string}>} [turns] Ordered conversation prompts.
 * @property {string} result Path to a new result directory.
 * @property {string} model Requested model identifier.
 * @property {string} harness ACP harness identifier.
 * @property {TrialMode} mode Instruction staging and activation mode.
 * @property {Record<string, string>} [fixtures] Map of workspace-relative destinations to source files.
 * @property {{ source: string, destination: string }} [instructions] Candidate file or skill directory and workspace-relative destination. Required outside absent mode.
 * @property {string} [acpx] Client executable override. Defaults to the bundled acpx client running under Node.
 * @property {string} [agentCommand] Custom adapter command passed to acpx.
 * @property {boolean} [persistSession] Use the adapter’s own session storage settings. Defaults to false.
 * @property {boolean} [persistCodexSession] Legacy Codex-only alias.
 * @property {string[]} [allowedTools] Unique tool names. Omit to use the harness default.
 * @property {number} [timeoutMs=330000] Positive transport deadline in milliseconds.
 * @property {AbortSignal} [signal] Cancels the transport and archives the attempted trial.
 * @property {string} [evidenceRoot] Existing directory to check recorded tool access against. Defaults to the result directory.
 * @property {RecordingContext} [recordingContext] Identity of the owning suite attempt.
 *
 * @typedef {object} TrialRecord
 * @property {1} schema_version
 * @property {string} workspace_path Live workspace path used for ACP, before archival.
 * @property {RecordingContext | null} recording_context
 * @property {string} task
 * @property {string[]} [followups]
 * @property {TrialMode} mode
 * @property {string} model_requested
 * @property {string | null} model_confirmed
 * @property {string} harness
 * @property {string} [session_storage_request]
 * @property {string[] | null} allowed_tools
 * @property {number | null} protocol_version
 * @property {string | null} stop_reason
 * @property {string} started_at
 * @property {string} ended_at
 * @property {number} elapsed_seconds
 * @property {number | null} transport_exit
 * @property {string | null} transport_signal
 * @property {number} process_exit Evaluator exit status, including failures detected after transport exit.
 * @property {'completed' | 'failed' | 'cancelled'} terminal_status
 * @property {string | null} error
 *
 * @typedef {object} EventFacts
 * @property {boolean} truncated At least one nonblank line failed JSON parsing.
 * @property {string | null} model_confirmed
 * @property {string | null} stop_reason
 * @property {number | null} protocol_version
 * @property {string | null} handshake_error
 * @property {string | null} prompt_error
 * @property {boolean} saw_prompt A successful prompt response was observed.
 *
 * @typedef {object} CheckContext
 * @property {string} workspace Disposable workspace created for this check.
 * @property {string} saved Path of the original evidence workspace.
 * @property {string} result Path of the result directory.
 * @property {ReturnType<typeof conversationEvidence>} turns Ordered responses.
 * @property {TrialRecord} run Verified run metadata.
 *
 * @typedef {import('melusine').ScorerReturn} CheckReturn
 * @typedef {(context: CheckContext) => CheckReturn | Promise<CheckReturn>} TrialCheck
 * @typedef {Record<string, TrialCheck>} TrialChecks
 *
 * @typedef {object} GradeOptions
 * @property {string | null} [revision] Caller revision for changes to check inputs outside function source.
 * @property {RecordingContext} [recordingContext] Require a matching suite attempt.
 * @property {string} [comparisonFingerprint] Verified settings for a recording made before revision comparisons.
 *
 * @typedef {object} GradeAssertion
 * @property {string} name
 * @property {string} id
 * @property {boolean} passed
 * @property {'passed' | 'failed' | 'setup'} outcome
 * @property {string | null} diagnostic
 * @property {string} [error] Diagnostic alias for a failed or setup outcome.
 * @property {string} grader_revision
 *
 * @typedef {object} TrialGrade
 * @property {string} [comparison_fingerprint] Settings recovered by grading the original suite inputs.
 * @property {1} schema_version
 * @property {string} recording_id
 * @property {string} grader_revision
 * @property {boolean} passed
 * @property {GradeAssertion[]} assertions
 */

// Resolve every input before creating the result directory or starting a process.
function prepareTrial(config, liveWorkspace) {
  const workspace = join(config.result, 'workspace');
  const staged = [];
  for (const [destination, source] of Object.entries(config.fixtures)) {
    const path = workspacePath(workspace, destination);
    const resolved = resolve(source);
    if (!statSync(resolved).isFile()) throw new Error(`expected a fixture file: ${source}`);
    assertDeclaredInput(resolved);
    staged.push({ path, source: resolved });
  }

  let instruction = null;
  if (config.instructions) {
    const path = workspacePath(workspace, config.instructions.destination);
    const source = resolve(config.instructions.source);
    if (isPathInside(source, config.result)) {
      throw new Error('result inside the candidate package');
    }
    instruction = { path, source, destination: config.instructions.destination };
  }
  assertDisjointTargets([...staged.map(item => item.path), ...(instruction ? [instruction.path] : [])]);

  if (config.turns && config.acpx) throw new Error('Custom acpx executables do not support conversations');
  let prompt = config.prompt ?? config.turns[0].prompt;
  if (instruction && config.mode !== 'absent') {
    assertDeclaredInput(instruction.source);
    const directory = statSync(instruction.source).isDirectory();
    const canonical = realpathSync(instruction.source);
    if (isPathInside(canonical, config.result)) {
      throw new Error('result inside the candidate package');
    }
    if (directory && !statSync(join(instruction.source, 'SKILL.md')).isFile()) throw new Error('missing candidate SKILL.md');
    if (!directory && (config.mode === 'discovery' || config.mode === 'explicit')) {
      throw new Error('use present for an instruction file');
    }
  }

  mkdirSync(dirname(config.result), { recursive: true });
  mkdirSync(config.result);
  for (const item of staged) {
    const dest = join(liveWorkspace, relative(workspace, item.path));
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(item.source, dest, { dereference: true });
  }
  if (instruction && config.mode !== 'absent') {
    const dest = join(liveWorkspace, instruction.destination);
    mkdirSync(dirname(dest), { recursive: true });
    copyInstructions(instruction.source, dest);
    if (config.mode === 'explicit') prompt = explicitPrompt(prompt, workspace, instruction.destination);
  }
  writeFileSync(join(config.result, 'prompt.txt'), prompt);
  const timeoutSeconds = config.timeoutMs == null ? 300 : config.timeoutMs / 1000 + 30;
  const args = ['--model', config.model, '--cwd', liveWorkspace, '--format', 'json', '--timeout', String(timeoutSeconds)];
  if (config.allowedTools !== undefined) args.push('--allowed-tools', config.allowedTools.join(','));
  if (config.agentCommand) args.push('--agent', config.agentCommand);
  else args.push(config.harness);
  args.push('exec', prompt);
  const command = config.acpx ?? process.execPath;
  const followups = config.turns?.slice(1).map(turn => turn.prompt);
  if (followups) {
    const { harness, agentCommand, model, allowedTools } = config;
    args.splice(0, args.length, fileURLToPath(new URL('./session/conversation.mjs', import.meta.url)),
      JSON.stringify({ harness, agentCommand, model, allowedTools, prompts: [prompt, ...followups] }));
  } else if (!config.acpx) args.unshift(fileURLToPath(import.meta.resolve('acpx')));
  return {
    ...config, followups,
    workspace: liveWorkspace,
    evidenceRoot: realpathSync(config.evidenceRoot ?? config.result),
    prompt,
    command,
    args,
    eventsPath: join(config.result, 'events.jsonl'),
    stderrPath: join(config.result, 'stderr.txt'),
  };
}

// Some diagnostic fragments omit session IDs. Only these need a model fallback.
function fragmentModel(transcript, before) {
  let model = null;
  let session;
  for (const exchange of transcript.exchanges) {
    if ((exchange.responseLine ?? exchange.requestLine) >= before) continue;
    const { method, request, result, status } = exchange;
    if (method === 'session/update' && session && session === exchange.sessionId) {
      model = modelFromConfigOptions(request.params?.update?.configOptions) ?? model;
    } else if (status === 'completed' && ['session/new', 'session/load', 'session/resume'].includes(method)) {
      session = exchange.sessionId;
      model = modelFromSessionResult(result);
    } else if (status === 'completed' && method === 'session/set_model') {
      model = modelFromSessionResult(result) ?? request.params?.modelId ?? model;
    }
  }
  return model;
}

/** @returns {EventFacts} */
function eventFacts(transcript) {
  const turn = transcript.turns.at(-1);
  const failed = transcript.exchanges.find(exchange => exchange.status === 'failed'
    && ['initialize', 'session/new', 'session/load', 'session/resume'].includes(exchange.method));
  const version = transcript.handshake?.protocolVersion;
  return {
    truncated: transcript.truncated,
    model_confirmed: turn?.sessionId ? turn.model : fragmentModel(transcript, turn?.line ?? Infinity),
    stop_reason: turn?.stopReason ?? null,
    protocol_version: Number.isInteger(version) ? version : null,
    handshake_error: failed ? `${failed.method}: ${failed.error?.message ?? 'ACP request failed'}` : null,
    prompt_error: turn?.status === 'ambiguous' ? 'ambiguous session/prompt response'
      : turn?.status === 'failed' ? turn.error?.message ?? 'ACP request failed' : null,
    saw_prompt: turn?.status === 'completed',
  };
}

/**
 * Read diagnostics synchronously. The trial runner uses Sumo's async stream reader.
 * @param {Iterable<string | Uint8Array>} chunks Ordered fragments of the ACP JSON Lines stream.
 * @returns {EventFacts}
 */
export function parseEventChunks(chunks) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  try {
    for (const chunk of chunks) {
      text += typeof chunk === 'string' ? decoder.decode() + chunk : decoder.decode(chunk, { stream: true });
    }
    text += decoder.decode();
    return eventFacts(readAcpTranscript(text, { allowTruncatedTail: true }));
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    return { ...eventFacts(readAcpTranscript('')), truncated: true };
  }
}

/** @returns {TrialRecord} */
function buildRecord({ prepared, startedAt, startedHr, facts, transport, spawnError, streamError, cancelled, timedOut }) {
  /** @type {TrialRecord['terminal_status']} */
  let terminal = 'completed';
  let error = null;
  let processExit = transport.code ?? 1;
  if (cancelled) {
    terminal = 'cancelled';
    error = timedOut ? `timed out after ${prepared.timeoutMs ?? 330_000}ms` : 'cancelled';
    processExit = timedOut ? 124 : 130;
  } else if (spawnError) {
    terminal = 'failed';
    error = spawnError.message;
    processExit = spawnError.code === 'ETIMEDOUT' ? 124 : 127;
  } else if (streamError) {
    terminal = 'failed';
    error = streamError.message;
    processExit = transport.code > 0 ? transport.code : 1;
  } else if (facts.handshake_error || facts.prompt_error) {
    terminal = 'failed';
    error = facts.handshake_error || facts.prompt_error;
    processExit = transport.code > 0 ? transport.code : 1;
  } else if (facts.truncated || !facts.saw_prompt || !COMPLETE_STOPS.has(facts.stop_reason)) {
    terminal = 'failed';
    if (facts.truncated) error = 'truncated event stream';
    else if (facts.stop_reason === 'cancelled') error = 'prompt cancelled';
    else if (facts.saw_prompt) error = `unexpected stop reason: ${facts.stop_reason}`;
    else error = 'missing session completion';
    processExit = transport.code > 0 ? transport.code : 1;
  } else if ((transport.code ?? 1) !== 0) {
    terminal = 'failed';
    error = transport.signal ? `transport exited on ${transport.signal}` : `transport exited ${transport.code}`;
    processExit = transport.code ?? 1;
  }
  return {
    schema_version: SCHEMA_VERSION,
    workspace_path: prepared.workspace,
    recording_context: prepared.recordingContext ?? null,
    task: prepared.task,
    ...(prepared.followups && { followups: prepared.followups }),
    mode: prepared.mode,
    model_requested: prepared.model,
    model_confirmed: facts.model_confirmed,
    harness: prepared.harness,
    session_storage_request: sessionStrategy(prepared.harness, prepared.persistSession),
    allowed_tools: prepared.allowedTools ?? null,
    protocol_version: facts.protocol_version,
    stop_reason: facts.stop_reason,
    started_at: startedAt,
    ended_at: new Date().toISOString(),
    elapsed_seconds: Math.round((performance.now() - startedHr) / 10) / 100,
    transport_exit: cancelled || spawnError ? null : transport.code ?? null,
    transport_signal: transport.signal ?? null,
    process_exit: processExit,
    terminal_status: terminal,
    error,
  };
}

async function writeRecord(prepared, record, calls) {
  const { result, workspace, evidenceRoot } = prepared;
  if (record.terminal_status === 'completed') {
    const access = calls.find(call => call.status === 'completed' && call.paths.some(path => {
      if (typeof path !== 'string') return false;
      const target = resolve(workspace, path);
      let canonical;
      try { canonical = realpathSync(target); } catch { canonical = target; }
      return isPathInside(evidenceRoot, canonical);
    }));
    if (access) {
      record.terminal_status = 'failed';
      record.process_exit = 1;
      record.error = 'tool accessed evaluator results at transcript line ' + access.line;
      rememberDiagnostic(prepared.stderrPath, record.error);
    }
  }
  await movePathWithCopyFallback({ from: workspace, to: join(result, 'workspace') });
  writeJsonFile(join(result, 'run.json'), record);
  if (record.terminal_status !== 'completed') return;
  try {
    sealRecording(result, prepared.prompt);
  } catch (error) {
    record.terminal_status = 'failed';
    record.process_exit = 1;
    record.error = error.message;
    rememberDiagnostic(prepared.stderrPath, record.error);
    writeJsonFile(join(result, 'run.json'), record);
  }
}

function rememberDiagnostic(stderrPath, error) {
  if (!error) return;
  try {
    appendFileSync(stderrPath, `${error}\n`);
  } catch {
    // run.json also records the diagnostic when stderr could not be saved.
  }
}

/**
 * Stage and execute one ACP trial, then archive the transport and workspace.
 * @param {TrialOptions} options
 * @returns {Promise<TrialRecord>} Transport failures and cancellations resolve to a terminal record.
 * @throws {Error} Rejects for invalid options, staging failures, or an unwritable archive.
 */
export async function runTrial(options) {
  const config = trialSchema.parse(options);
  config.persistSession ??= config.harness === 'codex' && !!config.persistCodexSession;
  return withSessionEnv(config.harness, config.persistSession || config.signal?.aborted, env =>
    withTempWorkspace({ rootDir: tmpdir(), prefix: 'project-' }, async ({ dir }) =>
      runPreparedTrial(prepareTrial(config, realpathSync(dir)), env)));
}

async function runPreparedTrial(prepared, sessionSettings) {
  const startedHr = performance.now();
  const startedAt = new Date().toISOString();
  let transcript = readAcpTranscript('');
  if (prepared.signal?.aborted) {
    writeFileSync(prepared.eventsPath, '');
    writeFileSync(prepared.stderrPath, 'cancelled\n');
    const record = buildRecord({
      prepared, startedAt, startedHr, facts: eventFacts(transcript),
      transport: { code: null, signal: null }, spawnError: null, streamError: null,
      cancelled: true, timedOut: false,
    });
    await writeRecord(prepared, record, transcript.calls);
    return record;
  }

  const env = { ...sessionSettings, PWD: prepared.workspace, INIT_CWD: prepared.workspace };
  const child = execa(prepared.command, prepared.args, {
    cwd: prepared.workspace,
    env,
    stdin: 'ignore',
    stdout: { file: prepared.eventsPath },
    stderr: { file: prepared.stderrPath },
    buffer: false,
    reject: false,
    detached: process.platform !== 'win32',
  });
  let cancelled = false;
  let timedOut = false;
  let killDone;
  const cancel = timeout => {
    if (cancelled) return;
    cancelled = true;
    timedOut = timeout;
    if (!child.pid) return;
    // Keep the trial's process group covered if enumeration fails or a launcher exits first.
    killDone = terminateTree(child.pid, { gracePeriodMs: TERM_GRACE_MS })
      .catch(() => null)
      .then(report => {
        if (process.platform !== 'win32' || !report || report.survivors.length) return killProcessGroup(child);
      });
  };
  const onAbort = () => cancel(false);
  const timer = setTimeout(() => cancel(true), prepared.timeoutMs ?? 330_000);
  prepared.signal?.addEventListener('abort', onAbort, { once: true });
  const result = await child.finally(() => {
    clearTimeout(timer);
    prepared.signal?.removeEventListener('abort', onAbort);
  });
  await killDone;

  const transportError = result.originalMessage
    ? { message: result.originalMessage, code: result.code }
    : null;
  const spawnError = child.pid ? null : transportError;
  let streamError = child.pid ? transportError : null;
  try {
    transcript = await readAcpTranscriptChunks(createReadStream(prepared.eventsPath), { allowTruncatedTail: true });
  } catch (error) {
    streamError ??= error;
  }
  const record = buildRecord({
    prepared, startedAt, startedHr, facts: eventFacts(transcript),
    transport: { code: result.exitCode, signal: result.signal },
    spawnError, streamError, cancelled, timedOut,
  });
  rememberDiagnostic(prepared.stderrPath, record.terminal_status === 'completed' ? null : record.error);
  await writeRecord(prepared, record, transcript.calls);
  return record;
}

/** A check can throw this error to report unavailable setup or evidence. */
export class SetupError extends Error {
  /** @param {string} message Diagnostic explaining the setup failure. */
  constructor(message) {
    super(message);
    this.name = 'SetupError';
    this.code = 'EVAL_SETUP';
  }
}

function assertSafeWorkspaceLinks(root) {
  const canonicalRoot = realpathSync(root);
  for (const { path } of treeEntries(root, { linksOnly: true })) {
    if (isAbsolute(readlinkSync(path))) throw new SetupError(`absolute symlink is unsupported in saved workspace: ${path}`);
    if (!isPathInside(canonicalRoot, realpathSync(path))) throw new SetupError(`symlink escapes saved workspace: ${path}`);
  }
}

async function invokeAssertion(check, ctx, emptyDirectories) {
  return withTempWorkspace({ rootDir: tmpdir(), prefix: 'acp-evals-grade-' }, async ({ dir: copy }) => {
    try {
      const source = lstatSync(ctx.workspace, { throwIfNoEntry: false });
      if (source) {
        if (!source.isDirectory()) throw new SetupError('expected saved workspace directory');
        cpSync(ctx.workspace, copy, { recursive: true, verbatimSymlinks: true });
      }
      restoreEmptyDirectories(copy, emptyDirectories);
      assertSafeWorkspaceLinks(copy);
    } catch (error) {
      throw new SetupError(error.message ?? String(error));
    }
    return await check({ ...ctx, workspace: copy, saved: ctx.workspace });
  });
}

/**
 * Grade a completed recording offline and write its bound grade report.
 * Each named check runs in its own copy. Only a failed Node assertion or a
 * negative verdict counts as a quality failure. Other errors, gaps and invalid
 * results count as setup failures. Later checks still run.
 * @param {string} result Trial result directory.
 * @param {TrialChecks} checks Nonempty map of stable check names to functions.
 * @param {GradeOptions} [options]
 * @returns {Promise<TrialGrade>}
 * @throws {Error} Rejects if evidence is invalid or changed, checks are misconfigured, or the report cannot be saved.
 */
export async function gradeTrial(result, checks, options = {}) {
  result = resolve(result);
  const { recordingId, emptyDirectories, run, transcript } = readVerifiedRecording(result, options.recordingContext);
  checksSchema.parse(checks);
  const workspace = join(result, 'workspace');
  const revision = graderRevision(checks, options.revision);
  /** @type {GradeAssertion[]} */
  const assertions = [];
  for (const [name, check] of Object.entries(checks)) {
    // runScorer returns thrown check errors and rejects malformed check results.
    const score = await runScorer(() => invokeAssertion(check, { workspace, result, run, turns: conversationEvidence(transcript) }, emptyDirectories))
      .catch((/** @type {unknown} */ error) => ({
        outcome: /** @type {const} */ ('invalid_result'),
        diagnostic: error instanceof Error ? error.message : String(error),
      }));
    if (score.outcome === 'passed') {
      assertions.push({ name, id: name, passed: true, outcome: 'passed', diagnostic: null, grader_revision: revision });
      continue;
    }
    const outcome = score.outcome === 'assertion_failure' ? 'failed' : 'setup';
    const diagnostic = (score.outcome === 'gap' ? score.gap.reason : score.diagnostic)
      || (outcome === 'setup' ? 'Grader error without a message' : 'Assertion failed');
    assertions.push({
      name, id: name, passed: false, outcome,
      diagnostic, error: diagnostic, grader_revision: revision,
    });
  }
  /** @type {TrialGrade} */
  const report = {
    schema_version: 1,
    recording_id: recordingId,
    grader_revision: revision,
    ...(options.comparisonFingerprint ? { comparison_fingerprint: options.comparisonFingerprint } : {}),
    passed: assertions.every(assertion => assertion.outcome === 'passed'),
    assertions,
  };
  if (readVerifiedRecording(result, options.recordingContext).recordingId !== recordingId) throw new Error('trial recording changed during grading');
  writeJsonFile(join(result, 'grade.json'), report);
  return report;
}

/**
 * Read the grade and compare its schema, recording ID, and revision with
 * the current evidence and checks.
 * @param {string} result Trial result directory.
 * @param {TrialChecks} checks Current named check functions.
 * @param {GradeOptions} [options]
 * @returns {TrialGrade & { stale: boolean }}
 * @throws {Error} If evidence cannot be verified, grade.json cannot be read, or a current grade is malformed.
 */
export function inspectGrade(result, checks, options = {}) {
  result = resolve(result);
  const { recordingId } = readVerifiedRecording(result, options.recordingContext);
  const grade = readGrade(result);
  if (!grade) throw new Error(`missing grade for ${result}`);
  const current = graderRevision(checks, options.revision);
  const stale = grade.schema_version !== 1 || grade.recording_id !== recordingId || grade.grader_revision !== current;
  if (!stale) validateGrade(grade, result);
  return { ...grade, stale };
}

export { iterateSuite } from './iteration.mjs';
export { graderRevision, planIncremental, planSuite, runSuite } from './suite.mjs';
export { readToolCalls, skillActivation, readTelemetry, compareArms } from './evidence.mjs';
export { buildReport, createConsoleReporter, renderTable, exitStatus } from './report.mjs';
export { replaySuite } from './replay.mjs';
