import { defineScore, defineVerifier, verify } from 'acp-evals';
import { exits } from 'acp-evals/scorers';

const completed = defineScore(
  'stdout includes the completion line',
  function completionLine({ verification }) {
    if (!verification) return { status: 'unverified', reason: 'Missing process result' };

    return verification.stdout.split('\n').includes('sale tag checks complete');
  }
);

export const verifiers = [
  defineVerifier(
    'syntax',
    {
      base: 'final',
      command: ['node', '--check', 'tags.mjs'],
      timeoutMs: 3000
    },
    [exits(0)]
  ),
  defineVerifier(
    'sale-tags',
    {
      base: 'final',
      hidden: './skills/simplify-query/evals/checks/parser-check.mjs',
      command: ['node', 'parser-check.mjs'],
      timeoutMs: 3000
    },
    [exits(0), completed]
  ),
  defineVerifier('parser', [verify('syntax'), verify('sale-tags')])
];
