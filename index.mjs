import { stagePath, treeEntries, workspacePath, workspacePathsOverlap } from './workspace.mjs';
import { checksSchema, validateAllowedTools } from './schema.mjs';
import { readGrade, validateGrade, writeJsonFile } from './results.mjs';
import { readToolCalls } from './evidence.mjs';
import { graderRevision } from './suite.mjs';
import { COMPLETE_STOPS, readVerifiedRecording, restoreEmptyDirectories, sealRecording, verifyRecording } from './recording.mjs';
import { withSessionEnv, sessionStrategy } from './session/persistence.mjs';
import { runScorer } from 'melusine';
import { modelFromConfigOptions, modelFromSessionResult } from 'sumo/transcript/acp';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { createReadStream } from 'node:fs';
import pidtree from 'pidtree';
import { setTimeout as delay } from 'node:timers/promises';
import split2 from 'split2';
import {
  appendFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SCHEMA_VERSION = 1;
const TERM_GRACE_MS = 400;

/**
 * @typedef {'absent' | 'present' | 'explicit' | 'discovery'} TrialMode
 * @typedef {import('./recording.mjs').RecordingContext} RecordingContext
 *
 * @typedef {object} TrialOptions
 * @property {string} task Trial identity.
 * @property {string} prompt User prompt.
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

function isInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function realpathOrThrow(path) {
  try {
    return realpathSync(path);
  } catch {
    throw new Error(`symlink escapes the declared input: ${path}`);
  }
}

function assertClosedTree(root) {
  for (const { path } of treeEntries(root, { staged: true, linksOnly: true })) {
    const target = realpathOrThrow(path);
    if (!isInside(root, target)) throw new Error(`symlink escapes the declared input: ${path}`);
    // Copy dereferences links after applying the filter to their displayed
    // paths. Reject aliases into subtrees that the closure check skipped.
    if (relative(root, target).split(sep).some(part => !stagePath(part))) {
      throw new Error(`symlink targets an excluded directory in the declared input: ${path}`);
    }
  }
}

function assertDeclaredInput(source) {
  const listed = lstatSync(source);
  if (listed.isDirectory()) {
    assertClosedTree(realpathOrThrow(source));
    return;
  }
  if (!listed.isSymbolicLink()) return;
  const target = realpathOrThrow(source);
  if (statSync(source).isDirectory()) {
    assertClosedTree(target);
    return;
  }
  if (!isInside(realpathOrThrow(dirname(source)), target)) {
    throw new Error(`symlink escapes the declared input: ${source}`);
  }
}

function validateOptions(options) {
  const { task, prompt, fixtures = {}, instructions, mode, result, model, harness, acpx, agentCommand, allowedTools, signal, timeoutMs } = options;
  if (![task, prompt, result, model, harness].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('task, prompt, result, model, and harness are required');
  }
  if (!['absent', 'explicit', 'discovery', 'present'].includes(mode)) throw new Error('unknown trial mode');
  if (!instructions && mode !== 'absent') throw new Error('missing instructions');
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1)) {
    throw new Error('timeoutMs must be a positive number');
  }
  validateAllowedTools(allowedTools);
  if (signal !== undefined && (signal === null || typeof signal !== 'object' || typeof signal.aborted !== 'boolean'
    || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw new Error('signal must be an AbortSignal');
  }
  const { persistCodexSession = false, persistSession = harness === 'codex' && persistCodexSession } = options;
  if (typeof persistSession !== 'boolean') throw new Error('persistSession must be a boolean');
  if (typeof persistCodexSession !== 'boolean') throw new Error('persistCodexSession must be a boolean');
  return { task, prompt, fixtures, instructions, mode, result: resolve(result), model, harness, acpx, agentCommand, allowedTools, signal, timeoutMs, persistSession, recordingContext: options.recordingContext, evidenceRoot: options.evidenceRoot };
}

// Resolve every input before creating the result directory or starting a process.
function prepareTrial(config) {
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
    if (config.result === source || config.result.startsWith(source + sep)) {
      throw new Error('result inside the candidate package');
    }
    instruction = { path, source, destination: config.instructions.destination };
  }
  const targets = [...staged.map(item => item.path), ...(instruction ? [instruction.path] : [])];
  for (let i = 0; i < targets.length; i += 1) {
    for (let j = i + 1; j < targets.length; j += 1) {
      if (workspacePathsOverlap(targets[i], targets[j])) throw new Error('staged paths overlap');
    }
  }

  let entry = null;
  let prompt = config.prompt;
  if (instruction && config.mode !== 'absent') {
    assertDeclaredInput(instruction.source);
    const directory = statSync(instruction.source).isDirectory();
    const canonical = realpathOrThrow(instruction.source);
    if (config.result === canonical || config.result.startsWith(canonical + sep)) {
      throw new Error('result inside the candidate package');
    }
    entry = directory ? join(instruction.path, 'SKILL.md') : instruction.path;
    if (directory && !statSync(join(instruction.source, 'SKILL.md')).isFile()) throw new Error('missing candidate SKILL.md');
    if (!directory && (config.mode === 'discovery' || config.mode === 'explicit')) {
      throw new Error('use present for an instruction file');
    }
  }

  mkdirSync(dirname(config.result), { recursive: true });
  mkdirSync(config.result);
  const liveWorkspace = realpathSync(mkdtempSync(join(tmpdir(), 'project-')));
  try {
    for (const item of staged) {
      const dest = join(liveWorkspace, relative(workspace, item.path));
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(item.source, dest, { dereference: true });
    }
    if (entry) {
      const dest = join(liveWorkspace, instruction.destination);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(instruction.source, dest, {
        recursive: true, dereference: true,
        filter: stagePath,
      });
      if (config.mode === 'explicit') prompt = `Use the skill at ${relative(workspace, entry)}. ${prompt}`;
    }
    writeFileSync(join(config.result, 'prompt.txt'), prompt);
    const timeoutSeconds = config.timeoutMs == null ? 300 : config.timeoutMs / 1000 + 30;
    const args = ['--model', config.model, '--cwd', liveWorkspace, '--format', 'json', '--timeout', String(timeoutSeconds)];
    if (config.allowedTools !== undefined) args.push('--allowed-tools', config.allowedTools.join(','));
    if (config.agentCommand) args.push('--agent', config.agentCommand);
    else args.push(config.harness);
    args.push('exec', prompt);
    const command = config.acpx ?? process.execPath;
    if (!config.acpx) args.unshift(fileURLToPath(import.meta.resolve('acpx')));
    return {
      ...config,
      workspace: liveWorkspace,
      evidenceRoot: realpathSync(config.evidenceRoot ?? config.result),
      prompt,
      command,
      args,
      eventsPath: join(config.result, 'events.jsonl'),
      stderrPath: join(config.result, 'stderr.txt'),
    };
  } catch (error) {
    rmSync(liveWorkspace, { recursive: true, force: true });
    throw error;
  }
}

function createLineParser() {
  const requests = new Map();
  let sessionId;
  let promptStarted = false;
  const facts = {
    truncated: false,
    modelConfirmed: null,
    stopReason: null,
    protocolVersion: null,
    handshakeError: null,
    promptError: null,
    sawPrompt: false,
  };
  const lines = split2(line => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      facts.truncated = true;
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.method) {
      if (message.method === 'session/prompt') promptStarted = true;
      if (message.method === 'session/update' && !promptStarted && sessionId != null
          && message.params?.sessionId === sessionId && message.params.update?.sessionUpdate === 'config_option_update') {
        facts.modelConfirmed = modelFromConfigOptions(message.params.update.configOptions) ?? facts.modelConfirmed;
      }
      if (message.id !== undefined) {
        // The stream merges both ACP peers. Keep an overlapping agent request
        // from replacing the client request while its response is pending.
        const pending = requests.get(message.id) ?? [];
        pending.push(message);
        requests.set(message.id, pending);
      }
      return;
    }
    if (message.id === undefined || (!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error'))) return;
    const pending = requests.get(message.id);
    const request = pending?.pop();
    if (pending?.length === 0) requests.delete(message.id);
    const method = request?.method;
    if (message.error) {
      const text = message.error?.message ?? 'ACP request failed';
      if (method === 'initialize' || method === 'session/new' || method === 'session/load' || method === 'session/resume') {
        facts.handshakeError = facts.handshakeError ?? `${method}: ${text}`;
      } else if (method === 'session/prompt') facts.promptError = text;
      return;
    }
    const result = message.result;
    if (method === 'initialize' && Number.isInteger(result?.protocolVersion)) facts.protocolVersion = result.protocolVersion;
    if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
      sessionId = result?.sessionId;
      const model = modelFromSessionResult(result);
      if (model) facts.modelConfirmed = model;
    } else if (method === 'session/set_model') {
      facts.modelConfirmed = modelFromSessionResult(result) ?? request.params?.modelId ?? facts.modelConfirmed;
    } else if (method === 'session/set_config_option') {
      const model = modelFromConfigOptions(result?.configOptions);
      if (model) facts.modelConfirmed = model;
    } else if (method === 'session/prompt') {
      facts.sawPrompt = true;
      facts.stopReason = typeof result?.stopReason === 'string' ? result.stopReason : null;
    }
  }, { decodeStrings: false });
  return {
    push: chunk => lines.write(chunk),
    finish() {
      lines.end();
      return facts;
    },
  };
}

/**
 * Extract trial diagnostics from a streamed ACP transcript. This tolerant
 * parser accepts a valid last line without a newline and marks malformed JSON.
 * @param {Iterable<string | Uint8Array>} chunks Ordered fragments of the ACP JSON Lines stream.
 * @returns {EventFacts}
 */
export function parseEventChunks(chunks) {
  const parser = createLineParser();
  for (const chunk of chunks) parser.push(chunk);
  const facts = parser.finish();
  return {
    truncated: facts.truncated,
    model_confirmed: facts.modelConfirmed,
    stop_reason: facts.stopReason,
    protocol_version: facts.protocolVersion,
    handshake_error: facts.handshakeError,
    prompt_error: facts.promptError,
    saw_prompt: facts.sawPrompt,
  };
}

function emptyFacts() {
  return createLineParser().finish();
}

async function descendantPids(root) {
  // Process enumeration can be unavailable in a sandbox. The owned POSIX group is still signalled.
  return pidtree(root).catch(() => []);
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') return;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function terminateOwned(root) {
  if (!root) return;
  const group = process.platform !== 'win32' ? -root : null;
  const owned = new Set([root, ...await descendantPids(root)]);
  const deliver = signal => {
    if (group) signalPid(group, signal);
    for (const pid of owned) if (pid !== root) signalPid(pid, signal);
    signalPid(root, signal);
  };
  deliver('SIGTERM');
  await delay(TERM_GRACE_MS);
  for (const pid of [...owned]) {
    if (pidAlive(pid)) for (const child of await descendantPids(pid)) owned.add(child);
  }
  if (group && pidAlive(group)) signalPid(group, 'SIGKILL');
  for (const pid of owned) if (pidAlive(pid)) signalPid(pid, 'SIGKILL');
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
  } else if (facts.handshakeError || facts.promptError) {
    terminal = 'failed';
    error = facts.handshakeError || facts.promptError;
    processExit = transport.code > 0 ? transport.code : 1;
  } else if (facts.truncated || !facts.sawPrompt || !COMPLETE_STOPS.has(facts.stopReason)) {
    terminal = 'failed';
    if (facts.truncated) error = 'truncated event stream';
    else if (facts.stopReason === 'cancelled') error = 'prompt cancelled';
    else if (facts.sawPrompt) error = `unexpected stop reason: ${facts.stopReason}`;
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
    mode: prepared.mode,
    model_requested: prepared.model,
    model_confirmed: facts.modelConfirmed,
    harness: prepared.harness,
    session_storage_request: sessionStrategy(prepared.harness, prepared.persistSession),
    allowed_tools: prepared.allowedTools ?? null,
    protocol_version: facts.protocolVersion,
    stop_reason: facts.stopReason,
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

function writeRecord(prepared, record) {
  const { result, workspace, evidenceRoot } = prepared;
  if (record.terminal_status === 'completed') {
    const access = readToolCalls(result).find(call => call.status === 'completed' && call.paths.some(path => {
      if (typeof path !== 'string') return false;
      const target = resolve(workspace, path);
      let canonical;
      try { canonical = realpathSync(target); } catch { canonical = target; }
      return isInside(evidenceRoot, canonical);
    }));
    if (access) {
      record.terminal_status = 'failed';
      record.process_exit = 1;
      record.error = 'tool accessed evaluator results at transcript line ' + access.line;
      rememberDiagnostic(prepared.stderrPath, record.error);
    }
  }
  const archive = join(result, 'workspace');
  try {
    renameSync(workspace, archive);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    cpSync(workspace, archive, { recursive: true, verbatimSymlinks: true });
    rmSync(workspace, { recursive: true });
  }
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
  const config = validateOptions(options);
  return withSessionEnv(config.harness, config.persistSession || config.signal?.aborted, env => runPreparedTrial(config, env));
}

async function runPreparedTrial(config, sessionSettings) {
  const prepared = prepareTrial(config);
  const startedHr = performance.now();
  const startedAt = new Date().toISOString();
  if (prepared.signal?.aborted) {
    writeFileSync(prepared.eventsPath, '');
    writeFileSync(prepared.stderrPath, 'cancelled\n');
    const record = buildRecord({
      prepared, startedAt, startedHr, facts: emptyFacts(),
      transport: { code: null, signal: null }, spawnError: null, streamError: null,
      cancelled: true, timedOut: false,
    });
    writeRecord(prepared, record);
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
    killDone = terminateOwned(child.pid);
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
  const parser = createLineParser();
  try {
    for await (const chunk of createReadStream(prepared.eventsPath)) parser.push(chunk);
  } catch (error) {
    streamError ??= error;
  }
  const record = buildRecord({
    prepared, startedAt, startedHr, facts: parser.finish(),
    transport: { code: result.exitCode, signal: result.signal },
    spawnError, streamError, cancelled, timedOut,
  });
  rememberDiagnostic(prepared.stderrPath, record.terminal_status === 'completed' ? null : record.error);
  writeRecord(prepared, record);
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

/** @param {unknown} error */
function isSetupError(error) {
  return error != null && typeof error === 'object'
    && (('name' in error && error.name === 'SetupError') || ('code' in error && error.code === 'EVAL_SETUP'));
}

function assertSafeWorkspaceLinks(root) {
  const canonicalRoot = realpathSync(root);
  for (const { path } of treeEntries(root, { linksOnly: true })) {
    if (isAbsolute(readlinkSync(path))) throw new SetupError(`absolute symlink is unsupported in saved workspace: ${path}`);
    if (!isInside(canonicalRoot, realpathSync(path))) throw new SetupError(`symlink escapes saved workspace: ${path}`);
  }
}

async function invokeAssertion(check, ctx, emptyDirectories) {
  let copy;
  try {
    copy = mkdtempSync(join(tmpdir(), 'acp-evals-grade-'));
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
  } finally {
    if (copy) rmSync(copy, { recursive: true, force: true });
  }
}

/**
 * Grade a completed recording offline and write its bound grade report.
 * Each named check runs in its own copy. Gaps and malformed scorer results
 * count as setup failures, and later checks still run.
 * @param {string} result Trial result directory.
 * @param {TrialChecks} checks Nonempty map of stable check names to functions.
 * @param {GradeOptions} [options]
 * @returns {Promise<TrialGrade>}
 * @throws {Error} Rejects if evidence is invalid or changed, checks are misconfigured, or the report cannot be saved.
 */
export async function gradeTrial(result, checks, options = {}) {
  result = resolve(result);
  const { recordingId, emptyDirectories, run } = readVerifiedRecording(result, options.recordingContext);
  checksSchema.parse(checks);
  const workspace = join(result, 'workspace');
  const revision = graderRevision(checks, options.revision);
  /** @type {GradeAssertion[]} */
  const assertions = [];
  for (const [name, check] of Object.entries(checks)) {
    // runScorer returns thrown check errors and rejects malformed check results.
    const score = await runScorer(() => invokeAssertion(check, { workspace, result, run }, emptyDirectories))
      .catch((/** @type {unknown} */ error) => ({
        outcome: /** @type {const} */ ('invalid_result'),
        diagnostic: error instanceof Error ? error.message : String(error),
      }));
    if (score.outcome === 'passed') {
      assertions.push({ name, id: name, passed: true, outcome: 'passed', diagnostic: null, grader_revision: revision });
      continue;
    }
    const setup = score.outcome === 'gap' || score.outcome === 'invalid_result'
      || (score.outcome === 'execution_error' && isSetupError(score.error));
    const diagnostic = score.outcome === 'gap' ? score.gap.reason : score.diagnostic;
    assertions.push({
      name, id: name, passed: false, outcome: setup ? 'setup' : 'failed',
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
  if (verifyRecording(result, options.recordingContext) !== recordingId) throw new Error('trial recording changed during grading');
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
  const recordingId = verifyRecording(result, options.recordingContext);
  const grade = readGrade(result);
  if (!grade) throw new Error(`missing grade for ${result}`);
  const current = graderRevision(checks, options.revision);
  const stale = grade.schema_version !== 1 || grade.recording_id !== recordingId || grade.grader_revision !== current;
  if (!stale) validateGrade(grade, result);
  return { ...grade, stale };
}

export { graderRevision, planSuite, runSuite } from './suite.mjs';
export { readToolCalls, skillActivation, readTelemetry, compareArms } from './evidence.mjs';
export { buildReport, createConsoleReporter, renderTable, exitStatus } from './report.mjs';
export { replaySuite } from './replay.mjs';
