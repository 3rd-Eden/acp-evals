import { defineConfig } from 'acp-evals';

// Match the recorded agent. The copy has no live session allowance.
export const reel = { harness: 'local', command: 'reel.mjs', model: 'scripted' };

export default defineConfig({
  budget: { sessions: 0 },
  agents: { reel }
});
