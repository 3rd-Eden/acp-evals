import { createHash } from 'node:crypto';
import { cp, lstat, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';
import { withTempWorkspace } from '@openclaw/fs-safe/temp';
import { sessionRoot } from './temp-root.mjs';
import { ignored, reserved, selectedResource, skillResource } from './input-paths.mjs';
import { assertPath, snapshot, validateManifest } from './snapshots.mjs';

/** Reject implicit aliases and evaluator-private files before copying a declared source. */
export async function checkInput(source, { hidden, inState, cwd }) {
  if (hidden.has(source)) throw new Error(`Hidden verifier input cannot be staged: ${source}`);
  if (
    inState(source) ||
    relative(cwd, source)
      .split(sep)
      .some(part => ignored.has(part)) ||
    reserved(basename(source))
  )
    throw new Error(`Cannot stage private state or reserved input: ${source}`);
  if ((await realpath(source)) !== source) throw new Error(`Unexpected symlink in input: ${source}`);

  return lstat(source);
}

/** Snapshot a declared fixture or instruction source separately so links cannot cross source boundaries. */
export async function stage(source, kind, policy) {
  const { hidden, privateInputs, fixtureInputs, inState, resources } = policy;
  const stat = await checkInput(source, policy);
  const skill = kind === 'skill';
  const file = kind === 'instructions' || (kind === 'mapped' && stat.isFile());
  if (!file && !skill && !stat.isDirectory()) throw new Error(`Expected a real directory for ${source}`);
  if ((skill || file) && !stat.isFile()) throw new Error(`Expected an instruction file at ${source}`);
  if (skill && basename(source) !== 'SKILL.md') throw new Error(`Expected SKILL.md at ${source}`);

  const root = skill ? dirname(source) : source;
  const selected = [];
  const generated = [];
  for (const item of resources ?? []) {
    const literal = typeof item === 'string' ? undefined : item;
    const resource = literal ? literal.path : item;
    const target = join(root, resource);
    let missing = false;
    // Check private paths even below missing directories. Never probe through a symlink.
    let path = root;
    for (const part of resource.split('/')) {
      path = join(path, part);
      if (hidden.has(path) || privateInputs.has(path) || fixtureInputs.has(path) || inState(path))
        throw new Error(`Private skill resource: ${resource}`);
      if (missing) continue;
      let entry;
      try {
        entry = await lstat(path);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        missing = true;
        continue;
      }
      if (entry.isSymbolicLink()) throw new Error(`Unexpected skill resource symlink: ${resource}`);
      if (entry.isDirectory() && existsSync(join(path, 'SKILL.md')))
        throw new Error(`Nested skill resource: ${resource}`);
      if (literal && path === target && (!entry.isFile() || entry.nlink !== 1))
        throw new Error(`Expected a regular file for generated skill resource: ${resource}`);
      if (path !== target && !entry.isDirectory())
        throw new Error(`Expected a directory for skill resource: ${path}`);
    }
    if (literal) generated.push({ target: resource, literal });
    else if (!missing) selected.push(resource);
  }

  return withTempWorkspace({ rootDir: sessionRoot(), prefix: 'acp-input-' }, async function copy({ dir }) {
    await cp(root, file ? join(dir, basename(source)) : dir, {
      recursive: true,
      verbatimSymlinks: true,
      async filter(path) {
        const name = basename(path);
        if (hidden.has(path)) {
          if (skill && path !== source) return false;
          throw new Error(`Hidden verifier input cannot be staged: ${path}`);
        }
        if (path !== root && (inState(path) || path === join(policy.cwd, 'plan') || reserved(name)))
          return false;
        if (skill && path !== root && path !== source) {
          if (!skillResource(name) || privateInputs.has(path) || fixtureInputs.has(path)) return false;
          if (resources) {
            const file = relative(root, path).split(sep).join('/');
            if (
              name.startsWith('.') ||
              (!selectedResource(file, selected) && !selected.some(item => item.startsWith(file + '/')))
            )
              return false;
          }
        }
        const stat = await lstat(path);
        if (stat.isFile() && stat.nlink !== 1) throw new Error(`Hard-linked input: ${path}`);
        if (stat.isSymbolicLink() && kind === 'mapped')
          throw new Error(`Unexpected fixture symlink: ${path}`);
        if (stat.isDirectory() && skill && path !== root && existsSync(join(path, 'SKILL.md'))) return false;

        return true;
      }
    });

    const tree = await snapshot(dir);

    return { tree: generated.length ? assemble(generated, tree) : tree, file };
  });
}

/** Mount fixtures or generated skill files at exact paths, never through links. */
export function assemble(fixtures, base = undefined) {
  const entries = [...(base?.entries ?? [])];
  const bodies = Object.assign(Object.create(null), base?.bodies);
  const directories = new Set();
  for (const { target, literal, tree, file } of fixtures) {
    if (!target) return tree;
    const parts = assertPath(target).split('/');
    for (const [index, name] of parts.entries()) {
      if (!reserved(name)) continue;
      if (literal && !literal.executable && index < parts.length - 1 && /^evals?$/i.test(name)) continue;
      throw new Error(`Reserved fixture destination: ${target}`);
    }
    const parent = literal || file ? posix.dirname(target) : target;
    for (let dir = parent; dir !== '.'; dir = posix.dirname(dir)) directories.add(dir);
    if (literal) {
      const bytes = Buffer.from(literal.text);
      const digest = createHash('sha256').update(bytes).digest('hex');
      entries.push({ path: target, kind: 'file', digest, executable: literal.executable ?? false });
      bodies[target] = bytes.toString('base64');
      continue;
    }
    for (const entry of tree.entries) {
      const path = file ? target : posix.join(target, entry.path);
      entries.push({ ...entry, path });
      if (entry.kind === 'file') bodies[path] = tree.bodies[entry.path];
    }
  }
  for (const entry of base?.entries ?? []) {
    if (entry.kind === 'directory') directories.delete(entry.path);
  }
  for (const path of directories) entries.push({ path, kind: 'directory' });
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return validateManifest({ entries, bodies });
}

/** Install only the selected instructions into the fixture's manifest, preserving literal links. */
export function install(fixture, candidate, skillRoot) {
  const entries = [...fixture.entries];
  const bodies = Object.assign(Object.create(null), fixture.bodies);
  const existing = new Map(entries.map(entry => [entry.path, entry.kind]));
  if (skillRoot) {
    for (const path of ['.agents', '.agents/skills', assertPath(skillRoot)]) {
      if (!existing.has(path)) entries.push({ path, kind: 'directory' });
      else if (existing.get(path) !== 'directory' || path === skillRoot) {
        throw new Error(`Staged paths collide at ${path}`);
      }
    }
  }
  for (const entry of candidate.entries) {
    const path = skillRoot ? posix.join(skillRoot, entry.path) : entry.path;
    if (existing.has(path)) throw new Error(`Staged paths collide at ${path}`);
    entries.push({ ...entry, path });
    if (entry.kind === 'file') bodies[path] = candidate.bodies[entry.path];
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return validateManifest({ entries, bodies });
}
