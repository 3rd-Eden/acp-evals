import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const heldOut = join(import.meta.dirname, 'fixtures/held-out.csv');

/** Check the total from an input CSV staged alongside the candidate skill. */
export const skillCase = {
  id: 'summarize',
  prompt: 'Summarize the component counts in input.csv and write summary.txt. Work only with files in the current workspace.',
  fixtures: { 'input.csv': heldOut },
  instructions: {
    source: join(import.meta.dirname, 'skills/summarize'),
    destination: '.agents/skills/summarize',
  },
  checks: {
    'summary total matches the held-out table': ({ workspace }) => {
      const original = readFileSync(heldOut, 'utf8');
      assert.equal(readFileSync(join(workspace, 'input.csv'), 'utf8'), original, 'input.csv changed');
      const rows = original.trim().split(/\r?\n/).slice(1);
      const total = rows.reduce((sum, row) => sum + Number(row.split(',')[1]), 0);
      const summary = readFileSync(join(workspace, 'summary.txt'), 'utf8');
      assert.equal(summary.replace(/\r\n/g, '\n').split('\n').slice(-2).join('\n'), `total ${total}\n`);
    },
  },
};

/** A nearby task whose answer does not require the summarization skill. */
export const nearbyCase = {
  id: 'addition',
  prompt: 'Write 4 to answer.txt.',
  instructions: skillCase.instructions,
  modes: ['discovery'],
  checks: {
    'answer.txt is 4': ({ workspace }) => {
      assert.equal(readFileSync(join(workspace, 'answer.txt'), 'utf8'), '4\n');
    },
  },
};

/**
 * Build a three-arm skill comparison with a nearby task in discovery mode.
 * @param {import('zod').input<typeof import('../schema.mjs').suiteSchema>['configurations']} configurations
 */
export function suite(configurations) {
  return { id: 'summarize-skill', cases: [skillCase, nearbyCase], configurations };
}
