import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const agent = [process.execPath, join(import.meta.dirname, '../local-agent.mjs'), '--order'].map(JSON.stringify).join(' ');

function done({ workspace }) {
  assert.equal(readFileSync(join(workspace, 'done.txt'), 'utf8'), 'ok\n');
}

export const suite = {
  id: 'finish-order',
  cases: [
    { id: 'slow', prompt: 'slow task', checks: { 'slow output exists': done } },
    { id: 'fast', prompt: 'fast task', checks: { 'fast output exists': done } },
  ],
  configurations: [{ id: 'local', harness: 'local', model: 'fixture', agentCommand: agent, concurrency: 2 }],
};
