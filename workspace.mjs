import { walkSync } from '@nodelib/fs.walk';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';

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
  const rel = relative(root, path);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`expected a workspace-local path: ${destination}`);
  }
  return path;
}

/**
 * @param {string} left Normalized absolute workspace path.
 * @param {string} right Normalized absolute workspace path.
 * @returns {boolean} Whether the paths are equal or one contains the other.
 */
export function workspacePathsOverlap(left, right) {
  const inside = (root, path) => {
    const rel = relative(root, path);
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  return inside(left, right) || inside(right, left);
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
  const included = entry => !staged || !excluded.has(entry.name);
  return walkSync(root, {
    followSymbolicLinks: false,
    deepFilter: included,
    entryFilter: entry => included(entry) && (!linksOnly || entry.dirent.isSymbolicLink()),
  });
}
