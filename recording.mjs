import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';
import { decodeTranscript, modelFromConfigOptions, modelFromSessionResult } from 'sumo/transcript/acp';
import { writeJsonFile } from './results.mjs';

const SCHEMA_VERSION = 2;
/** ACP stop reasons accepted for recording a completed turn. */
export const COMPLETE_STOPS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal']);

/**
 * @typedef {object} RecordingContext
 * @property {string} suite_id
 * @property {string} run_id
 * @property {string} cell_id
 * @property {number} attempt
 * @property {string} execution_fingerprint
 * @property {string} replay_fingerprint
 * @property {string} [comparison_fingerprint]
 *
 * @typedef {object} VerifiedRecording
 * @property {string} recordingId SHA-256 digest of the recording manifest.
 * @property {string[]} emptyDirectories Portable relative directory paths, with "." for an empty root.
 * @property {import('./index.mjs').TrialRecord} run Parsed from the same bytes whose digest was verified.
 */

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const validId = value => nonempty(value) || Number.isSafeInteger(value);
const hash = data => createHash('sha256').update(data).digest('hex');
const digest = value => hash(JSON.stringify(value));

function requireRecording(condition, reason) {
  if (!condition) throw new Error(reason);
}

function readRegular(path) {
  requireRecording(lstatSync(path, { throwIfNoEntry: false })?.isFile(), 'missing or non-regular file ' + path);
  return readFileSync(path);
}

function directoryParts(path) {
  requireRecording(typeof path === 'string', 'invalid recorded empty directory');
  if (path === '.') return [];
  const parts = path.split('/');
  requireRecording(parts.every(part => part && part !== '.' && part !== '..' && !part.includes('\0')
    && (sep === '/' || !/[:\\]/.test(part))), 'invalid recorded empty directory ' + path);
  return parts;
}

function workspaceSnapshot(root, recordedEmptyDirectories = []) {
  requireRecording(Array.isArray(recordedEmptyDirectories), 'invalid workspace_empty_directories');
  const virtual = new Map();
  for (const path of recordedEmptyDirectories) {
    let parent = '';
    for (const part of directoryParts(path)) {
      if (!virtual.has(parent)) virtual.set(parent, new Set());
      virtual.get(parent).add(part);
      parent += part + '/';
    }
  }

  const stat = lstatSync(root, { throwIfNoEntry: false });
  requireRecording(stat ? stat.isDirectory() : recordedEmptyDirectories.length > 0, 'missing saved workspace');
  const tree = createHash('sha256');
  const emptyDirectories = [];
  function visit(directory, prefix, exists) {
    const names = new Set(exists ? readdirSync(directory) : []);
    const expected = virtual.get(prefix);
    for (const name of expected ?? []) names.add(name);
    if (!names.size) emptyDirectories.push(prefix ? prefix.slice(0, -1) : '.');
    for (const name of [...names].sort()) {
      const file = join(directory, name);
      const path = prefix + name;
      const stat = exists ? lstatSync(file, { throwIfNoEntry: false }) : undefined;
      if (expected?.has(name)) {
        requireRecording(!stat || stat.isDirectory(), 'recorded directory has a different type: ' + path);
      }
      if (!stat || stat.isDirectory()) {
        tree.update(JSON.stringify([path, 'directory']));
        visit(file, path + '/', Boolean(stat));
      } else if (stat.isSymbolicLink()) {
        tree.update(JSON.stringify([path, 'symlink', readlinkSync(file, { encoding: 'buffer' }).toString('hex')]));
      } else {
        requireRecording(stat.isFile(), 'unsupported saved workspace entry ' + path);
        tree.update(JSON.stringify([path, 'file', Boolean(stat.mode & 0o111), hash(readFileSync(file))]));
      }
    }
  }
  visit(root, '', Boolean(stat));
  return { workspaceHash: tree.digest('hex'), emptyDirectories };
}

/**
 * Recreate empty directories omitted by checkout or packaging in a disposable copy.
 * @param {string} copy Existing disposable workspace directory.
 * @param {string[]} emptyDirectories Relative paths from the verified manifest.
 * @throws {Error} If a recorded path is invalid or conflicts with another entry.
 */
export function restoreEmptyDirectories(copy, emptyDirectories) {
  for (const path of emptyDirectories) {
    let directory = copy;
    for (const part of directoryParts(path)) {
      directory = join(directory, part);
      const stat = lstatSync(directory, { throwIfNoEntry: false });
      if (!stat) mkdirSync(directory);
      else requireRecording(stat.isDirectory(), 'recorded directory has a different type: ' + directory);
    }
  }
}

function exchange(events, method, after = -1) {
  const requests = events.filter(event => event.method === method);
  requireRecording(requests.length === 1 && validId(requests[0].id), 'expected one ' + method + ' request');
  const [request] = requests;
  const start = events.indexOf(request);
  requireRecording(start > after, 'out-of-order ' + method + ' request');
  // Both ACP peers can issue requests with the same JSON-RPC ID. Skip
  // responses to interleaved agent requests before matching this exchange.
  let otherRequests = 0;
  let end = start + 1;
  for (; end < events.length; end += 1) {
    const event = events[end];
    if (event.id !== request.id) continue;
    if (event.method != null) otherRequests += 1;
    else if (otherRequests > 0) otherRequests -= 1;
    else break;
  }
  const response = events[end];
  requireRecording(response?.result && !Object.hasOwn(response, 'error'), 'missing successful ' + method + ' response');
  return { request, result: response.result, start, end };
}

function activeModel(events, session, prompt) {
  let model = modelFromSessionResult(session.result);
  const sessionId = session.result.sessionId;
  const pending = new Map();
  for (const event of events.slice(session.end + 1, prompt.start)) {
    if (['session/set_model', 'session/set_config_option'].includes(event.method) && event.params?.sessionId === sessionId) {
      requireRecording(validId(event.id) && !pending.has(event.id), 'ambiguous model selection request');
      pending.set(event.id, event);
    } else if (event.method == null && pending.has(event.id)) {
      const request = pending.get(event.id);
      pending.delete(event.id);
      if (!Object.hasOwn(event, 'result') || Object.hasOwn(event, 'error')) continue;
      model = modelFromSessionResult(event.result)
        ?? (request.method === 'session/set_model' ? request.params.modelId : null)
        ?? model;
    } else if (event.method === 'session/update' && event.params?.sessionId === sessionId
        && event.params.update?.sessionUpdate === 'config_option_update') {
      model = modelFromConfigOptions(event.params.update.configOptions) ?? model;
    }
  }
  requireRecording(pending.size === 0, 'model selection did not complete before prompting');
  return model;
}

function observedAgent(turn, sessionId) {
  const calls = new Set();
  return turn.some((event, index) => {
    if (event.params?.sessionId !== sessionId) return false;
    if (event.method === 'session/update') {
      const update = event.params.update;
      if (['agent_message_chunk', 'agent_thought_chunk'].includes(update?.sessionUpdate)) {
        const { type, text, data, uri } = update.content ?? {};
        return (type === 'text' && nonempty(text)) || (['image', 'audio'].includes(type) && nonempty(data))
          || (type === 'resource_link' && nonempty(uri));
      }
      if (update?.sessionUpdate === 'tool_call' && validId(update.toolCallId) && nonempty(update.title)) {
        calls.add(update.toolCallId);
      }
      return ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) && calls.has(update.toolCallId)
        && ['in_progress', 'completed', 'failed'].includes(update.status);
    }
    if (!['fs/read_text_file', 'fs/write_text_file', 'terminal/create'].includes(event.method) || !validId(event.id)) return false;
    if (event.method === 'terminal/create' ? !nonempty(event.params.command) : !nonempty(event.params.path)) return false;
    const response = turn.slice(index + 1).find(item => item.method == null && item.id === event.id);
    return response != null && Object.hasOwn(response, 'result') && !Object.hasOwn(response, 'error');
  });
}

function validateTranscript(events, text, run) {
  const init = exchange(events, 'initialize');
  requireRecording(Number.isSafeInteger(init.request.params?.protocolVersion) && init.request.params.protocolVersion > 0
    && Number.isSafeInteger(init.result.protocolVersion) && init.result.protocolVersion > 0
    && init.result.protocolVersion === run.protocol_version, 'invalid negotiated ACP protocol version');
  const session = exchange(events, 'session/new', init.end);
  const sessionId = session.result.sessionId;
  requireRecording(nonempty(sessionId), 'missing ACP session ID');
  if (run.workspace_path != null) {
    requireRecording(session.request.params?.cwd === run.workspace_path, 'session cwd differs from the trial workspace');
  }
  const prompt = exchange(events, 'session/prompt', session.end);
  const payload = prompt.request.params;
  requireRecording(payload?.sessionId === sessionId, 'prompt targets a different ACP session');
  requireRecording(Array.isArray(payload.prompt) && payload.prompt.length === 1
    && payload.prompt[0]?.type === 'text' && payload.prompt[0].text === text, 'ACP prompt differs from prompt.txt');
  requireRecording(COMPLETE_STOPS.has(prompt.result.stopReason) && prompt.result.stopReason === run.stop_reason,
    'invalid ACP prompt stop reason');
  const model = activeModel(events, session, prompt);
  requireRecording(model == null || model === run.model_requested, 'confirmed model differs from requested model');
  requireRecording(model === run.model_confirmed, 'ACP model differs from run.json');
  requireRecording(observedAgent(events.slice(prompt.start + 1, prompt.end), sessionId), 'no agent activity during ACP prompt');
  return sessionId;
}

function completedRun(result) {
  const rawRun = readRegular(join(result, 'run.json'));
  const run = JSON.parse(rawRun.toString('utf8'));
  requireRecording(run && typeof run === 'object' && !Array.isArray(run), 'invalid run.json');
  requireRecording(nonempty(run.terminal_status), 'missing or invalid terminal_status in run.json');
  if (run.terminal_status !== 'completed') {
    const detail = nonempty(run.error) ? ': ' + run.error : '';
    throw new Error('trial did not complete (' + run.terminal_status + ')' + detail);
  }
  for (const field of ['process_exit', 'transport_exit']) {
    requireRecording(Object.hasOwn(run, field), 'missing ' + field + ' in run.json');
    requireRecording(run[field] === 0, 'expected ' + field + ' to be 0 for a completed trial in run.json');
  }
  return { rawRun, run };
}

function buildRecording(result, { rawRun, run }, context, expectedPrompt, recordedEmptyDirectories) {
  requireRecording(nonempty(run.task) && nonempty(run.model_requested) && nonempty(run.harness)
    && ['absent', 'explicit', 'discovery', 'present'].includes(run.mode), 'missing trial identity');
  if (context !== undefined) {
    const saved = run.recording_context;
    requireRecording(saved && Object.keys(saved).length === Object.keys(context).length
      && Object.entries(context).every(([key, value]) => Object.hasOwn(saved, key) && saved[key] === value),
    'trial belongs to a different suite attempt');
  }

  const events = readRegular(join(result, 'events.jsonl'));
  const prompt = readRegular(join(result, 'prompt.txt'));
  requireRecording(expectedPrompt === undefined || prompt.equals(Buffer.from(expectedPrompt)), 'prompt.txt differs from staged prompt');
  const { events: envelopes } = decodeTranscript(events.toString('utf8'));
  const sessionId = validateTranscript(envelopes.map(({ value }) => value), prompt.toString('utf8'), run);
  const { workspaceHash, emptyDirectories } = workspaceSnapshot(join(result, 'workspace'), recordedEmptyDirectories);
  return {
    schema_version: SCHEMA_VERSION,
    session_id: sessionId,
    task: run.task,
    mode: run.mode,
    harness: run.harness,
    model_requested: run.model_requested,
    model_confirmed: run.model_confirmed,
    workspace_empty_directories: emptyDirectories,
    sha256: {
      events: hash(events),
      prompt: hash(prompt),
      run: hash(rawRun),
      workspace: workspaceHash,
    },
  };
}

function withRecordingError(operation) {
  try {
    return operation();
  } catch (error) {
    throw new Error('invalid trial recording: ' + error.message, { cause: error });
  }
}

/**
 * Validate archived evidence from a successful transport and write its manifest.
 * @param {string} result Trial result directory.
 * @param {string} [expectedPrompt] When supplied, require prompt.txt to contain these exact bytes.
 * @returns {string} Recording ID.
 * @throws {Error} If evidence is invalid, an existing manifest is present, or writing fails.
 */
export function sealRecording(result, expectedPrompt) {
  return withRecordingError(() => {
    const path = join(result, 'recording.json');
    requireRecording(!lstatSync(path, { throwIfNoEntry: false }), 'recording.json already exists');
    const recording = buildRecording(result, completedRun(result), undefined, expectedPrompt);
    const id = digest(recording);
    writeJsonFile(path, { ...recording, recording_id: id });
    return id;
  });
}

/**
 * Verify the recording manifest against the archived evidence.
 * @param {string} result Trial result directory.
 * @param {RecordingContext} [context] Require an exact suite attempt identity match.
 * @returns {VerifiedRecording}
 * @throws {Error} If the trial is incomplete, missing evidence, or its evidence does not verify.
 */
export function readVerifiedRecording(result, context) {
  return withRecordingError(() => {
    const completed = completedRun(result);
    const { recording_id: id, ...saved } = JSON.parse(readRegular(join(result, 'recording.json')).toString('utf8'));
    requireRecording(saved.schema_version === SCHEMA_VERSION && id === digest(saved), 'invalid recording.json manifest');
    const current = buildRecording(result, completed, context, undefined, saved.workspace_empty_directories);
    requireRecording(id === digest(current), 'saved evidence has changed');
    return { recordingId: id, emptyDirectories: current.workspace_empty_directories, run: completed.run };
  });
}

/**
 * @param {string} result Trial result directory.
 * @param {RecordingContext} [context] Require an exact suite attempt identity match.
 * @returns {string} Verified recording ID.
 * @throws {Error} If the recording does not verify.
 */
export function verifyRecording(result, context) {
  return readVerifiedRecording(result, context).recordingId;
}
