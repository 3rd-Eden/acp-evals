import assert from 'node:assert/strict';
import { readToolCalls } from '../index.mjs';
import { receiptCase } from './receipt.eval.mjs';
import { skillCase } from './skill.eval.mjs';

const harness = process.env.HARNESS ?? 'grok-build';
const model = process.env.MODEL ?? 'grok-4.7';
const agentCommand = process.env.AGENT_COMMAND ?? (harness === 'grok-build' ? 'grok --trust agent stdio' : undefined);

/** CLI-ready suite for comparing skill and AGENTS.md treatment arms. */
export const suite = {
  id: 'instructions',
  configurations: [{ id: 'target', harness, model, agentCommand, timeoutMs: 120_000 }],
  gates: { quality: { pass: ['present', 'explicit', 'discovery'], allowFailure: ['absent'] } },
  cases: [{
    ...skillCase,
    checks: {
      ...skillCase.checks,
      'ACP records a completed edit or execution': ({ result }) => {
        const calls = readToolCalls(result);
        assert.ok(calls.some(call => call.status === 'completed' && ['edit', 'execute'].includes(call.kind)),
          'No completed edit or execution visible in ACP');
      },
    },
  }, receiptCase],
};
