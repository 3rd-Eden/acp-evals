import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Read a file that the agent must create or preserve. */
export function readWorkspaceFile(workspace, name) {
  const path = join(workspace, name);
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) assert.fail(`Expected a file at ${name}`);
    throw error;
  }
}
