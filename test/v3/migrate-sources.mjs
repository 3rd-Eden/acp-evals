// Static v2 inputs for offline plan and assertion comparisons.
const targets = `const configurations = [
  { id: 'luna', harness: 'codex', model: 'luna-1', agentCommand: 'node', timeoutMs: 120_000 },
  { id: 'astra', harness: 'codex', model: 'astra-2', agentCommand: 'node' }
];`;
export const instructions = `import { strictEqual as same } from 'node:assert/strict';
import { readFileSync as read } from 'node:fs';
import { join as at } from 'node:path';
${targets}
// Keep the exact final newline.
const checks = {
  'packages': ({workspace: dir}) => {
    same(read(at(dir, 'release.txt'), 'utf8'), 'api\\nweb\\n', 'Check the package list');
  },
  'receipt': ({turns}) => same(turns.at(-1).reply.trim(), 'ready')
};
export const suite = {
  id: 'releases', configurations, repeats: 2,
  cases: [{
    id: 'release',
    turns: [{prompt:'Prepare a receipt.\\n'}, {prompt:'Confirm.'}],
    instructions: {source: at(import.meta.dirname, '../AGENTS.md'), destination:'AGENTS.md'},
    checks
  }]
};`;
export const skill = `import assert from 'node:assert/strict'
${targets}
export const suite = {
  id: 'parser', configurations,
  cases: [{
    id: 'cleanup', prompt: 'Preserve repeated tags.', repeats: 2,
    instructions: {source: 'parser', destination: '.agents/skills/parser', kind: 'skill'},
    checks: { routing: ({turns}) => assert.equal(turns[0].reply, 'clean') }
  }]
}`;
