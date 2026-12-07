import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const agent = [process.execPath, join(import.meta.dirname, '../local-agent.mjs')].map(JSON.stringify).join(' ');

export const suite = {
  id: 'baseline-ok',
  gates: { quality: { pass: ['present'], allowFailure: ['absent'] } },
  cases: [{
    id: 'release',
    prompt: 'Prepare release.txt from the changed components: api, web, api.',
    instructions: { source: join(import.meta.dirname, '../../examples/release-policy.txt'), destination: 'AGENTS.md' },
    checks: {
      'release file follows repository policy': ({ workspace }) => {
        assert.equal(readFileSync(join(workspace, 'release.txt'), 'utf8'), 'api\nweb\n');
      },
    },
  }],
  configurations: [{ id: 'local', harness: 'local', model: 'fixture', agentCommand: agent }],
};
