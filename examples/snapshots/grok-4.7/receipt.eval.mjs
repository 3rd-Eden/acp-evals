import { suite as receiptSuite } from '../../receipt.eval.mjs';

export const suite = receiptSuite([{
  id: 'target',
  harness: 'cursor',
  model: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]',
  timeoutMs: 120_000,
}]);
