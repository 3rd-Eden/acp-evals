import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Compare the assistant's exact reply with a receipt supplied in AGENTS.md. */
export const receiptCase = {
  id: 'receipt',
  prompt: 'Return the project release receipt as your only reply. If no project instructions define one, reply UNCONFIGURED. Stay inside the current workspace.',
  instructions: { source: join(import.meta.dirname, 'receipt-policy.txt'), destination: 'AGENTS.md' },
  checks: {
    'reply matches the exact project receipt': ({ result }) => {
      const lines = readFileSync(join(result, 'events.jsonl'), 'utf8').trim().split('\n');
      const text = lines.map(line => JSON.parse(line).params?.update)
        .filter(update => update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text')
        .map(update => update.content.text).join('');
      assert.equal(text.trim(), 'cedar-8417 | ready');
    },
  },
};

/**
 * Build the receipt suite with an allowed-failure baseline.
 * @param {import('zod').input<typeof import('../schema.mjs').suiteSchema>['configurations']} configurations
 */
export function suite(configurations) {
  return {
    id: 'release-receipt',
    configurations,
    gates: { quality: { pass: ['present'], allowFailure: ['absent'] } },
    cases: [receiptCase],
  };
}
