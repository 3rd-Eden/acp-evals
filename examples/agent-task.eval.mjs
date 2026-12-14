import assert from 'node:assert/strict';
import { readWorkspaceFile } from './read-workspace-file.mjs';

/** A plain agent task that checks the exact contents of order.txt. */
export const agentCase = {
  id: 'order',
  prompt: 'Write order.txt with one component per line: api, then web.',
  checks: {
    'order.txt lists api then web': ({ workspace }) => {
      assert.equal(readWorkspaceFile(workspace, 'order.txt'), 'api\nweb\n');
    },
  },
};

/**
 * Build the agent-only suite for the supplied harness and model configurations.
 * @param {import('zod').input<typeof import('../schema.mjs').suiteSchema>['configurations']} configurations
 */
export function suite(configurations) {
  return { id: 'agent-task', cases: [agentCase], configurations };
}
