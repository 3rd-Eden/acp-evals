import { defineConfig } from 'acp-evals';
import { platform } from './skills/simplify-query/evals/scores.mjs';
import { verifiers } from './verifiers.mjs';

export default defineConfig({
  // Replace these placeholders with your own ACP commands and model IDs.
  agents: {
    luna: { command: 'example-acp', model: 'model-a' },
    astra: {
      command: 'example-acp',
      model: 'model-b',
      reasoning: 'high',
      budget: { sessions: 4, concurrency: 1 }
    }
  },
  budget: { sessions: 10, concurrency: 2, retries: 0 },
  taskBudget: { sessions: 10, concurrency: 2 },
  scores: [platform],
  verifiers
});
