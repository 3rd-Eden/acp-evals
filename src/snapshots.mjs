import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, symlink } from 'node:fs/promises';
import { join, posix, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { root } from '@openclaw/fs-safe';
import { z } from 'zod';

const entrySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('file'),
    path: z.string(),
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    executable: z.boolean()
  }),
  z.strictObject({ kind: z.literal('directory'), path: z.string() }),
  z.strictObject({ kind: z.literal('symlink'), path: z.string(), target: z.string().min(1) })
]);

/** Require one unambiguous workspace-relative POSIX path for capture and replay. */
export function assertPath(path) {
  if (
    typeof path !== 'string' ||
    !path.trim() ||
    /[:\\\0]/.test(path) ||
    path.split('/').some(part => !part || part === '.' || part === '..')
  ) {
    throw new Error(`Invalid workspace path: ${path}`);
  }

  return path;
}

/** Decode the canonical body only if it matches the original file digest. */
function verifiedBytes(entry, body) {
  const bytes = Buffer.from(body, 'base64');
  if (
    bytes.toString('base64') !== body ||
    createHash('sha256').update(bytes).digest('hex') !== entry.digest
  ) {
    throw new Error(`Snapshot digest mismatch for ${entry.path}`);
  }

  return bytes;
}

/** Validate untrusted portable evidence before any use. Redacted bodies require explicit opt-in. */
export function validateSnapshot(tree, options = {}) {
  const { entries, bodies } = validateManifest(tree, options);
  for (const entry of entries) {
    if (entry.kind === 'file' && Object.hasOwn(bodies, entry.path)) verifiedBytes(entry, bodies[entry.path]);
  }

  return tree;
}

/** Recheck paths, links and body membership after remounting already verified files. */
export function validateManifest(tree, { allowMissing = false } = {}) {
  const { entries, bodies } = tree ?? {};
  if (!Array.isArray(entries) || !bodies || typeof bodies !== 'object' || Array.isArray(bodies)) {
    throw new Error('Invalid snapshot manifest or bodies');
  }

  const paths = new Map();
  let previous = '';
  for (const entry of entries) {
    entrySchema.parse(entry);
    const path = assertPath(entry.path);
    if (path <= previous) throw new Error(`Duplicate or unsorted snapshot entry: ${path}`);
    const parent = posix.dirname(path);
    if (parent !== '.' && paths.get(parent) !== 'directory')
      throw new Error(`Invalid snapshot parent: ${parent}`);
    paths.set(path, entry.kind);
    previous = path;

    if (entry.kind === 'file' && !allowMissing && !Object.hasOwn(bodies, path))
      throw new Error(`Missing snapshot body for ${path}`);
  }
  for (const path of Object.keys(bodies)) {
    if (paths.get(path) !== 'file') throw new Error(`Unexpected snapshot body for ${path}`);
  }

  // Check literal components before normalization. Traversing a link and then
  // ".." can reach a different directory from the one a lexical check predicts.
  for (const { kind, target, path } of entries) {
    if (kind !== 'symlink') continue;
    const unsafe = new Error(`Unsafe snapshot symlink: ${path}`);
    if (/[:\\\0]/.test(target) || target.startsWith('/')) throw unsafe;
    let current = posix.dirname(path);
    for (const segment of target.split('/')) {
      if (current !== '.' && paths.get(current) !== 'directory') throw unsafe;
      if (segment === '..' && current === '.') throw unsafe;
      current = posix.join(current, segment);
    }
    if (!paths.has(current) || paths.get(current) === 'symlink') throw unsafe;
  }

  return tree;
}

/** Capture a complete workspace without following links or importing hard-linked host files. */
export async function snapshot(dir) {
  if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a real workspace directory');
  const workspace = await root(dir, { hardlinks: 'reject', symlinks: 'reject' });
  const entries = [];
  const bodies = Object.create(null);
  for await (const { relativePath, kind } of workspace.walk('.', {
    symlinkPolicy: 'include',
    limitBehavior: 'throw'
  })) {
    const path = assertPath(relativePath.split(sep).join('/'));
    if (kind === 'file') {
      const { buffer, stat } = await workspace.read('./' + path);
      const digest = createHash('sha256').update(buffer).digest('hex');
      entries.push({ path, kind, digest, executable: (stat.mode & 0o111) !== 0 });
      bodies[path] = buffer.toString('base64');
    } else if (kind === 'directory') entries.push({ path, kind });
    else if (kind === 'symlink') entries.push({ path, kind, target: await readlink(join(dir, path)) });
    else throw new Error(`Unsupported workspace entry: ${path}`);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return validateSnapshot({ entries, bodies });
}

/** Populate a private empty directory. Publish links last so no write ever follows one. */
export async function materialize(tree, dest) {
  const { entries, bodies } = validateSnapshot(tree);
  if (!(await lstat(dest)).isDirectory() || (await readdir(dest)).length) {
    throw new Error('Expected a fresh empty directory for staging');
  }
  const workspace = await root(dest);
  for (const { path, kind, executable } of entries) {
    if (kind === 'directory') await mkdir(join(dest, path));
    if (kind === 'file')
      await workspace.create('./' + path, Buffer.from(bodies[path], 'base64'), {
        mode: executable ? 0o700 : 0o600
      });
  }
  for (const { path, kind, target } of entries) {
    if (kind === 'symlink') await symlink(target, join(dest, path));
  }
}

/** Compare verified endpoints, including metadata and empty directories, independent of body availability. */
export function changes(original, workspace) {
  if (!original || !workspace) return null;
  const before = new Map(original.entries.map(entry => [entry.path, entry]));
  const after = new Map(workspace.entries.map(entry => [entry.path, entry]));
  const result = [];
  for (const path of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    if (isDeepStrictEqual(before.get(path), after.get(path))) continue;
    const kind = !before.has(path) ? 'created' : !after.has(path) ? 'deleted' : 'modified';
    const change = { path, kind };
    if (before.has(path)) change.before = Object.freeze({ ...before.get(path) });
    if (after.has(path)) change.after = Object.freeze({ ...after.get(path) });
    result.push(Object.freeze(change));
  }

  return Object.freeze(result);
}

/**
 * @typedef {{entries: readonly import('zod').infer<typeof entrySchema>[], bodies?: Record<string, string>}} Snapshot
 * @typedef {{ status: 'unavailable' | 'missing' | 'wrong-type', message: string }} ReadFailure
 */

/**
 * Read fresh bytes from a recorded regular file. Missing evidence differs from a missing file.
 * @param {Snapshot | null} tree
 * @param {string} path
 * @returns {Promise<{ status: 'ok', value: Buffer } | ReadFailure>}
 */
export async function readBytes(tree, path) {
  assertPath(path);
  if (!tree) return { status: 'unavailable', message: 'No workspace snapshot' };
  const entry = tree.entries.find(item => item.path === path);
  if (!entry) return { status: 'missing', message: `Missing file: ${path}` };
  if (entry.kind !== 'file') return { status: 'wrong-type', message: `Expected a regular file: ${path}` };
  if (!tree.bodies || !Object.hasOwn(tree.bodies, path)) {
    return { status: 'unavailable', message: `Missing recording body for ${path}` };
  }

  return { status: 'ok', value: verifiedBytes(entry, tree.bodies[path]) };
}

/**
 * Decode a recorded regular file as UTF-8. Empty files return an empty string.
 * @param {Snapshot | null} tree
 * @param {string} path
 * @returns {Promise<{ status: 'ok', value: string } | ReadFailure>}
 */
export async function readText(tree, path) {
  const result = await readBytes(tree, path);
  if (result.status !== 'ok') return result;

  return { status: 'ok', value: result.value.toString('utf8') };
}

/**
 * Read recorded JSON, distinguishing a valid null value from malformed or unavailable input.
 * @param {Snapshot | null} tree
 * @param {string} path
 * @returns {Promise<{ status: 'ok', value: unknown } | ReadFailure | { status: 'invalid', message: string }>}
 */
export async function readJson(tree, path) {
  const result = await readText(tree, path);
  if (result.status !== 'ok') return result;
  try {
    return { status: 'ok', value: JSON.parse(result.value) };
  } catch {
    return { status: 'invalid', message: `Invalid JSON in ${path}` };
  }
}
