import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { localConfiguration } from '../capture.mjs';

function done({ workspace }) {
  assert.equal(readFileSync(join(workspace, 'done.txt'), 'utf8'), 'ok\n');
}

export const suite = {
  id: 'finish-order',
  cases: [
    { id: 'slow', prompt: 'slow task', checks: { 'slow output exists': done } },
    { id: 'fast', prompt: 'fast task', checks: { 'fast output exists': done } },
  ],
  configurations: [{ ...localConfiguration, agentCommand: localConfiguration.agentCommand + ' --order', concurrency: 2 }],
};
