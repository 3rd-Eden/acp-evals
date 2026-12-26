import { defineConfig } from 'acp-evals';
import { reel } from './reel.config.mjs';

export default defineConfig({
  budget: { sessions: process.env.RECORD_REEL === '1' ? 2 : 0 },
  agents: {
    reel,
    target: {
      budget: { sessions: 0 },
      harness: 'cursor',
      command: 'cursor-agent acp',
      model: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]',
      timeoutMs: 120_000
    }
  }
});
