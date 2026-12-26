import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { defineConfig, resolveRules } from './definitions.mjs';
import { grade, scoreContext } from './scores.mjs';
import { assertPath, validateSnapshot } from './snapshots.mjs';

/**
 * Evaluate one score offline with partial evidence. Supply files and originalFiles as complete maps.
 * A condition outside the rule's scope produces no result. References use the active project config.
 * @param {Function | {kind: string, id: string}} rule
 * @param {Record<string, any>} [fixture]
 * @param {{config?: object, cwd?: string}} [options]
 */
export async function evaluate(rule, fixture = {}, { config, cwd = process.cwd() } = {}) {
  if (Array.isArray(rule) || (typeof rule !== 'function' && rule?.kind === 'verifier'))
    throw new TypeError('Evaluate one score with synthetic verification evidence');
  if (typeof rule !== 'function' && rule?.kind === 'score' && config === undefined) {
    const { loadConfig } = await import('./discover.mjs');
    config = await loadConfig(cwd);
  }
  const [resolved] = resolveRules([rule], defineConfig(config), fixture.condition);
  if (!resolved) return undefined;
  const evidence = { ...fixture };
  for (const [field, files] of [
    ['workspace', fixture.files],
    ['original', fixture.originalFiles]
  ]) {
    if (files === undefined) continue;
    const bodies = Object.create(null);
    const entries = new Map();
    for (const [path, content] of Object.entries(files)) {
      assertPath(path);
      for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
        if (!entries.has(parent)) entries.set(parent, { path: parent, kind: 'directory' });
      }
      const bytes = Buffer.from(content);
      bodies[path] = bytes.toString('base64');
      const digest = createHash('sha256').update(bytes).digest('hex');
      entries.set(path, { kind: 'file', path, digest, executable: false });
    }
    evidence[field] = validateSnapshot({
      entries: [...entries.keys()].sort().map(path => entries.get(path)),
      bodies
    });
  }

  return grade(resolved, scoreContext(evidence));
}
