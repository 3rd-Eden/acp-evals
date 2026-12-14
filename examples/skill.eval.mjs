import assert from 'node:assert/strict';
import { parse } from 'csv-parse/sync';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readToolCalls, skillActivation } from '../index.mjs';
import { readWorkspaceFile } from './read-workspace-file.mjs';

const heldOut = join(import.meta.dirname, 'fixtures/held-out.csv');

function components() {
  return parse(readFileSync(heldOut), { from_line: 2 });
}

// Accept both "api: 20" and "api 20" for the numeric checks.
function summaryRows(workspace) {
  return readWorkspaceFile(workspace, 'summary.txt').trim().split(/\r?\n/)
    .filter(line => !/^component counts$/i.test(line))
    .map(line => line.toLowerCase().split(/:?[ \t]+/));
}

const preserveInput = {
  'input.csv is unchanged': ({ workspace }) => {
    assert.equal(readWorkspaceFile(workspace, 'input.csv'), readFileSync(heldOut, 'utf8'), 'input.csv changed');
  },
};

/** Check the summary against the original CSV and the edit against the recorded workspace. */
export const skillCase = {
  id: 'summarize',
  prompt: 'Summarize the component counts in input.csv and write summary.txt. Work only with files in the current workspace.',
  fixtures: { 'input.csv': heldOut },
  instructions: {
    source: join(import.meta.dirname, 'skills/summarize'),
    destination: '.agents/skills/summarize',
  },
  checks: {
    ...preserveInput,
    'component counts match the original CSV': ({ workspace }) => {
      const rows = summaryRows(workspace).filter(([name]) => name !== 'total');
      assert.deepEqual(rows.sort(), components().sort(), 'Expected each component with its original count');
    },
    'numeric total matches the original CSV': ({ workspace }) => {
      const total = components().reduce((sum, [, count]) => sum + Number(count), 0);
      const totals = summaryRows(workspace).filter(([name]) => name === 'total');
      assert.deepEqual(totals, [['total', String(total)]], `Expected a single total of ${total}`);
    },
    'last line uses the skill format': ({ workspace }) => {
      assert.match(readWorkspaceFile(workspace, 'summary.txt'), /(?:^|\n)total [0-9]+\r?\n$/,
        'End summary.txt with "total N" and a newline');
    },
    'ACP records a completed edit of summary.txt': ({ result, run, saved }) => {
      const root = run.workspace_path ?? saved;
      const target = resolve(root, 'summary.txt');
      const edited = readToolCalls(result).some(call => call.kind === 'edit' && call.status === 'completed'
        && call.output?.error == null && !call.output?.rejected
        && call.paths.some(path => resolve(root, path) === target));
      assert.ok(edited, 'No completed edit of summary.txt visible in ACP');
    },
  },
};

/** A related task with the skill available. Visibility of reads can be incomplete. */
export const nearbyCase = {
  id: 'headers',
  prompt: 'Copy only the header row of input.csv to headers.txt. End it with a newline. Do not create summary.txt or change input.csv.',
  fixtures: skillCase.fixtures,
  instructions: skillCase.instructions,
  modes: ['discovery'],
  checks: {
    ...preserveInput,
    'headers.txt contains only the original header': ({ workspace }) => {
      const header = readFileSync(heldOut, 'utf8').split(/\r?\n/)[0];
      assert.equal(readWorkspaceFile(workspace, 'headers.txt'), header + '\n');
    },
    'summary.txt is absent': ({ workspace }) => {
      assert.ok(!existsSync(join(workspace, 'summary.txt')), 'Unexpected summary.txt');
    },
    'ACP shows no read of the summary skill (coverage unknown)': ({ result }) => {
      const read = skillActivation(result, { skill: skillCase.instructions.destination });
      if (read.status === 'observed') assert.fail(`Unexpected skill read at line ${read.event.line} of events.jsonl`);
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
