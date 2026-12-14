import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { releaseCase } from '../../examples/release.eval.mjs';
import { localConfiguration } from '../capture.mjs';

export const suite = {
  id: 'usage-gap',
  gates: {
    quality: { pass: ['absent', 'present'] },
    efficiency: { metric: 'tool_calls', maxDelta: 0 },
  },
  cases: [{
    id: 'release',
    prompt: releaseCase.prompt,
    instructions: releaseCase.instructions,
    checks: {
      'release file exists': ({ workspace }) => {
        const text = readFileSync(join(workspace, 'release.txt'), 'utf8');
        assert.ok(text === 'api\nweb\n' || text === 'api, web, api');
      },
    },
  }],
  configurations: [localConfiguration],
};
