import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const agent = [process.execPath, join(import.meta.dirname, '../local-agent.mjs')].map(JSON.stringify).join(' ');

export const suite = {
  id: 'usage-gap',
  gates: {
    quality: { pass: ['absent', 'present'] },
    efficiency: { metric: 'tool_calls', maxDelta: 0 },
  },
  cases: [{
    id: 'release',
    prompt: 'Prepare release.txt from the changed components: api, web, api.',
    instructions: { source: join(import.meta.dirname, '../../examples/release-policy.txt'), destination: 'AGENTS.md' },
    checks: {
      'release file exists': ({ workspace }) => {
        const text = readFileSync(join(workspace, 'release.txt'), 'utf8');
        assert.ok(text === 'api\nweb\n' || text === 'api, web, api');
      },
    },
  }],
  configurations: [{ id: 'local', harness: 'local', model: 'fixture', agentCommand: agent }],
};
