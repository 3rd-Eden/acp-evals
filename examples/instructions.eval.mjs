import { receiptCase } from './receipt.eval.mjs';
import { nearbyCase, skillCase } from './skill.eval.mjs';

const harness = process.env.HARNESS ?? 'grok-build';
const model = process.env.MODEL ?? 'grok-4.7';
const agentCommand = process.env.AGENT_COMMAND ?? (harness === 'grok-build' ? 'grok --trust agent stdio' : undefined);

/** CLI-ready suite for comparing skill and AGENTS.md treatment arms. */
export const suite = {
  id: 'instructions',
  configurations: [{ id: 'target', harness, model, agentCommand, timeoutMs: 120_000 }],
  gates: { quality: { pass: ['present', 'explicit', 'discovery'], allowFailure: ['absent'] } },
  cases: [skillCase, nearbyCase, receiptCase],
};
