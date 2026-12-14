import { skillCase } from '../../skill.eval.mjs';

export const suite = {
  id: 'instructions',
  configurations: [{
    id: 'target',
    harness: 'cursor',
    model: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]',
    timeoutMs: 120_000,
  }],
  gates: { quality: { pass: ['discovery'], allowFailure: ['absent'] } },
  cases: [{ ...skillCase, modes: ['absent', 'discovery'] }],
};
