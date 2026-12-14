import { isPathInside } from '@openclaw/fs-safe/path';
import { walkSync } from '@nodelib/fs.walk';
import { cpSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const excluded = new Set(['.git', 'node_modules', 'evals']);

/**
 * Resolve a destination strictly inside a workspace.
 * @param {string} root Workspace root.
 * @param {string} destination Relative file or directory path.
 * @returns {string} Absolute normalized path.
 * @throws {Error} If the destination is blank, absolute, or outside or equal to the root.
 */
export function workspacePath(root, destination) {
  if (typeof destination !== 'string' || !destination.trim() || isAbsolute(destination)) {
    throw new Error(`expected a workspace-local path: ${destination}`);
  }
  const path = resolve(root, destination);
  if (!relative(root, path) || !isPathInside(root, path)) {
    throw new Error(`expected a workspace-local path: ${destination}`);
  }
  return path;
}

/** No two staged files or instruction directories can occupy overlapping paths. */
export function assertDisjointTargets(targets) {
  for (const [index, target] of targets.entries()) {
    for (let other = 0; other < index; other++) {
      if (isPathInside(target, targets[other]) || isPathInside(targets[other], target)) {
        throw new Error('staged paths overlap');
      }
    }
  }
}

/** The plan and the recorded prompt must name the same workspace-relative skill. */
export function explicitPrompt(prompt, root, destination) {
  return `Use the skill at ${relative(root, join(root, destination, 'SKILL.md'))}. ${prompt}`;
}

/**
 * @param {string} path Candidate package entry.
 * @returns {boolean} Whether the entry should be staged.
 */
export const stagePath = path => !excluded.has(basename(path));

/**
 * Walk a tree without following symbolic links.
 * @param {string} root Directory to walk.
 * @param {{ staged?: boolean, linksOnly?: boolean }} [options]
 * @returns {ReturnType<typeof walkSync>} Entries after applying the selected filters.
 */
export function treeEntries(root, { staged = false, linksOnly = false } = {}) {
  const included = entry => !staged || stagePath(entry.name);
  return walkSync(root, {
    followSymbolicLinks: false,
    deepFilter: included,
    entryFilter: entry => included(entry) && (!linksOnly || entry.dirent.isSymbolicLink()),
  });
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
    if (!isPathInside(root, target)) throw new Error(`symlink escapes the declared input: ${path}`);
    // Copy dereferences links after applying the filter to their displayed
    // paths. Reject aliases into subtrees that the closure check skipped.
    if (relative(root, target).split(sep).some(part => !stagePath(part))) {
      throw new Error(`symlink targets an excluded directory in the declared input: ${path}`);
    }
  }
}

export function assertDeclaredInput(source) {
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
  if (!isPathInside(realpathOrThrow(dirname(source)), target)) {
    throw new Error(`symlink escapes the declared input: ${source}`);
  }
}

/** Copy the candidate after the link checks in assertDeclaredInput. */
export function copyInstructions(source, destination) {
  cpSync(source, destination, { recursive: true, dereference: true, filter: stagePath });
}
