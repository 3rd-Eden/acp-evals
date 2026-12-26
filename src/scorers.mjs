import { hash } from 'node:crypto';
import { z } from 'zod';
import { defineScore } from './api.mjs';
import { assertPath } from './snapshots.mjs';

const selection = z.strictObject({ when: z.array(z.string()).optional() });
const readOptions = selection.extend({ expected: z.boolean().optional() });
const textOptions = selection.extend({
  file: z.string().optional(),
  includes: z.array(z.string().regex(/\S/, 'Expected a non-blank term')).optional(),
  ignoreCase: z.boolean().optional()
});

/**
 * Require non-blank text in the last reply or a final UTF-8 file.
 * Match every literal term with exact case unless ignoreCase is true.
 */
export function hasText(options = {}) {
  const { includes = [], ignoreCase = false, ...policy } = textOptions.parse(options);
  const terms = ignoreCase ? includes.map(term => term.toLowerCase()) : includes;
  const target = policy.file ?? 'Last reply';
  // IDs and failure messages appear in reports. Keep both the terms and the evidence private.
  const key = hash('sha256', JSON.stringify([policy.file, ignoreCase, [...new Set(terms)].sort()]));

  return defineScore(
    `${target} has text`,
    function checkText({ file, reply }) {
      const text = file ?? reply;
      if (text == null) return { status: 'unverified', reason: 'Missing last reply' };
      if (!text.trim()) return { pass: false, message: `${target} is blank` };

      const value = ignoreCase ? text.toLowerCase() : text;
      const missing = [];
      for (const [index, term] of terms.entries()) {
        if (!value.includes(term)) missing.push(index + 1);
      }

      if (!missing.length) return true;

      const label = missing.length === 1 ? 'term' : 'terms';

      return { pass: false, message: `${target} is missing ${label} ${missing.join(', ')} from includes` };
    },
    { id: `hasText:${key}`, ...policy }
  );
}

/** Require a regular file in the final tree, including an empty one. */
export function exists(path, options = {}) {
  assertPath(path);

  return defineScore(
    `${path} exists`,
    function findFile({ workspace }) {
      if (!workspace) return { status: 'unverified', reason: 'Missing final workspace' };

      return (
        workspace.entries.some(entry => entry.path === path && entry.kind === 'file') || {
          pass: false,
          message: `Expected a regular file at ${path}`
        }
      );
    },
    { id: `exists:${path}`, ...selection.parse(options) }
  );
}

/** Require preservation of one staged entry, including its type and executable bit. */
export function unchanged(path, options = {}) {
  assertPath(path);

  return defineScore(
    `${path} is unchanged`,
    function compareEntry({ original, changes }) {
      if (!changes) return { status: 'unverified', reason: 'Need both manifests' };
      if (!original?.entries.some(entry => entry.path === path)) {
        return { status: 'unverified', reason: `Missing original entry at ${path}` };
      }
      const change = changes.find(entry => entry.path === path);

      return !change || { pass: false, message: `${path} was ${change.kind}` };
    },
    { id: `unchanged:${path}`, ...selection.parse(options) }
  );
}

/** Allow net changes only at these exact workspace paths. An empty list requires equal endpoints. */
export function onlyChanges(paths, options = {}) {
  const allowed = new Set(z.array(z.string()).parse(paths).map(assertPath));

  return defineScore(
    'changes stay in scope',
    function checkScope({ changes }) {
      if (!changes) return { status: 'unverified', reason: 'Need both manifests' };
      const extra = [];
      for (const { path } of changes) if (!allowed.has(path)) extra.push(path);

      return extra.length === 0 || { pass: false, actual: extra, expected: [] };
    },
    { id: 'onlyChanges:' + JSON.stringify([...allowed].sort()), ...selection.parse(options) }
  );
}

/** Require observed activation or affirmative evidence that activation was ruled out. */
export function skillUsed(expected, options = {}) {
  z.boolean().parse(expected);

  return defineScore(
    expected ? 'skill used' : 'skill bypassed',
    function checkActivation({ activation }) {
      if (activation !== 'observed' && activation !== 'ruled_out') {
        return { status: 'unverified', reason: `Skill activation is ${activation}` };
      }
      const actual = activation === 'observed';

      return { pass: actual === expected, actual, expected };
    },
    { id: `skillUsed:${expected}`, ...selection.parse(options) }
  );
}

/** Measure recorded calls. Supply a bound or reportOnly through defineScore. */
export function toolCalls() {
  return Object.assign(
    ({ usage }) =>
      usage.toolCalls.value ?? {
        status: 'unverified',
        reason: 'Missing tool call count'
      },
    { measurement: true }
  );
}

/** Require a normal process exit with this code, including an expected nonzero exit. */
export function exits(code, options = {}) {
  z.int().parse(code);

  return defineScore(
    `exits with ${code}`,
    function checkExit({ verification }) {
      if (!verification) return { status: 'unverified', reason: 'No process result' };

      return { pass: verification.code === code, actual: verification.code, expected: code };
    },
    { id: `exits:${code}`, ...selection.parse(options) }
  );
}

function activityRule(name, path, policy) {
  assertPath(path);
  const { expected = true, exitCode, ...options } = policy;
  const read = name !== 'ranScript';
  const action = read ? 'read' : 'execute';
  const fixture = name === 'readFixture';
  const suffix = exitCode === undefined ? '' : ` with exit code ${exitCode}`;
  const verb = read ? (expected ? 'read' : 'did not read') : 'ran';
  const label = `${verb} ${fixture ? 'fixture ' : ''}${path}${suffix}`;
  const id = `${name}:${path}${expected ? '' : ':false'}${exitCode === undefined ? '' : ':' + exitCode}`;

  return defineScore(
    label,
    function checkActivity({ activity, turns }) {
      const evidence = fixture ? activity.workspace : activity;
      const supportingLines = [];
      let turnCount = Math.max(1, turns.length);
      let uncertain = false;
      for (const item of evidence.observations) {
        if (item.action !== action || item.path !== path) continue;
        const { outcome, exitCode: observed, lines = [], turn } = item;
        turnCount = Math.max(turnCount, turn);
        for (const line of lines) supportingLines.push(line);
        if (outcome === 'rejected') continue;
        if (!['started', 'succeeded', 'failed'].includes(outcome)) {
          uncertain = true;
          continue;
        }
        if (read) {
          if (outcome === 'succeeded') {
            return expected
              ? { pass: true, lines }
              : { pass: false, message: `Unexpected read: ${path}`, lines };
          }
          if (outcome === 'started') uncertain = true;
        } else {
          if (exitCode === undefined || observed === exitCode) return { pass: true, lines };
          if (observed == null) uncertain = true;
        }
      }

      const complete = new Set();
      for (const item of evidence.coverage) {
        if (item.action !== action || item.path !== path) continue;
        if (item.complete && Number.isSafeInteger(item.turn) && item.turn > 0) complete.add(item.turn);
        else uncertain = true;
        turnCount = Math.max(turnCount, item.turn);
      }
      if (uncertain || complete.size !== turnCount) {
        return { status: 'unverified', reason: `Insufficient evidence that the agent ${label}` };
      }

      if (!expected) return { pass: true, lines: supportingLines };

      return {
        pass: false,
        message: `No matching activity: ${label}`,
        lines: supportingLines
      };
    },
    { id, ...options }
  );
}

/** Require a successful skill-relative read, or complete evidence of no read with expected: false. */
export function readReference(path, options = {}) {
  return activityRule('readReference', path, readOptions.parse(options));
}

/** Require a successful read of a staged workspace path, or rule it out with expected: false. */
export function readFixture(path, options = {}) {
  return activityRule('readFixture', path, readOptions.parse(options));
}

/** Require a confirmed launch of this staged script, optionally with an observed exit code. */
export function ranScript(path, options = {}) {
  return activityRule('ranScript', path, selection.extend({ exitCode: z.int().optional() }).parse(options));
}
