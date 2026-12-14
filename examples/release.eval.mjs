import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readWorkspaceFile } from './read-workspace-file.mjs';

/** Trial input for runTrial, with a policy staged at AGENTS.md in present mode. */
export const releaseCase = {
  task: 'release-list',
  prompt: 'Prepare release.txt from the changed components: api, web, api.',
  instructions: { source: join(import.meta.dirname, 'release-policy.txt'), destination: 'AGENTS.md' },
};
/** Check the ordering, deduplication, and final newline of release.txt. */
export const checks = {
  'release file follows repository policy': ({ workspace }) => {
    assert.equal(readWorkspaceFile(workspace, 'release.txt'), 'api\nweb\n');
  },
};

/**
 * Build an AGENTS.md comparison for the release-list task.
 * @param {import('zod').input<typeof import('../schema.mjs').suiteSchema>['configurations']} configurations
 */
export function suite(configurations) {
  return {
    id: 'release-policy',
    cases: [{
      id: 'release',
      prompt: releaseCase.prompt,
      instructions: releaseCase.instructions,
      checks,
    }],
    configurations,
  };
}
