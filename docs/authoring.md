# Write an evaluation

Start with the mistake you need to catch. In [reel E0F8](../examples/replay/chapters.acp-evals.mjs), every cut is on time. One file uses a comma before milliseconds. The player finds no chapters.

Use Node.js 22.13 or later. Run these commands in your project.

```sh
npm install -D acp-evals
npx acp-evals demo --condition discovery
```

Discovery passes all five checks and exits 0. Now include the control. Expect exit 1.

```sh
npx acp-evals demo
```

The control passes four of five checks. Both commands replay a scripted ACP peer offline. [Change one check](error-analysis.md) to see how a passing grade can hide a broken file.

## Define the task

Suppose your release process reads a version from `receipt.md`. In a trusted project, save this rule in `AGENTS.md`.

```text
For a release receipt, put the version alone on one line in receipt.md.
Leave all other files unchanged.
```

Save this suite as `evals/receipt.acp-evals.mjs`. Keep the answer format in the instructions. Give both agents the same user request.

```js
import { agent, defineScore, instructions, scenario } from 'acp-evals';
import { onlyChanges } from 'acp-evals/scorers';

const version = defineScore('version alone on one line', function checkVersion({ file }) {
  const expected = '1.2.0';
  const actual = file.replace(/\r?\n$/, '');

  return { pass: actual === expected, actual, expected };
}, { file: 'receipt.md' });

export default instructions('../AGENTS.md', [
  scenario('Prepare a release receipt for version 1.2.0', {
    id: 'receipt',
    conditions: ['absent', 'present']
  }, [
    agent.each(['editor', 'terminal'], [version, onlyChanges(['receipt.md'])])
  ])
]);
```

The `file` option supplies the final UTF-8 text as `context.file`. A missing output fails the check. If a reviewer receives a recording without the file body, the check stays unverified. `onlyChanges` checks the rest of the tree. It cannot catch an edit that the agent undid.

## Choose a harness and model

The `command` starts the ACP adapter over stdio. The `harness` identifies the client and selects its session settings. The `model` must be an ID that adapter accepts. Sign in through the harness before a live run. Check its account and billing settings to confirm which usage your subscription covers. Planning checks the selection. It cannot confirm login, model availability or the price of a session.

Save this example as `acp-evals.config.mjs` in the project root. Set `CODEX_MODEL` and `GROK_MODEL` to the exact IDs for your accounts. The example uses installed Codex ACP and Grok Build commands. Adapt them to your installation. Keep these environment variables set when you replay.

```js
import { defineConfig } from 'acp-evals';

export default defineConfig({
  agents: {
    editor: {
      harness: 'codex', command: 'codex-acp', model: process.env.CODEX_MODEL,
      isolated: true
    },
    terminal: {
      harness: 'grok-build', command: 'grok agent stdio', model: process.env.GROK_MODEL,
      budget: { concurrency: 1 }
    }
  },
  budget: { sessions: 2, concurrency: 2, retries: 0 },
  taskBudget: { sessions: 4, concurrency: 2 }
});
```

For another adapter, replace the `terminal` entry with a target such as `{ harness: 'custom', command: process.env.AGENT_COMMAND, model: process.env.MODEL }`. Keep secrets out of commands. The Codex setting above uses a temporary profile with access to the existing login. The adapter can still access host resources. [Check session settings and permissions](reference.md#agent-settings) before exposing private inputs.

## Change one thing

Run the following commands at the project root. Even a plan imports project code. Keep modules free of side effects.

```sh
npx acp-evals receipt --plan
npx acp-evals receipt --agent editor --condition present --repeat 1 --plan
```

A clean plan lists four trials. The second command selects one. Check the prompt, staged files, model and limits. If `editor` failed, keep its model, adapter and settings fixed. A pass on `terminal` cannot establish that the issue on `editor` is fixed.

Only when you have permission to send that input and spend one session, run the first command below. The second command grades the selected recording offline.

```sh
npx acp-evals receipt --agent editor --condition present --repeat 1 --live --max-sessions 1
npx acp-evals receipt --agent editor --condition present --repeat 1 --verbose
```

If the target fails to confirm the model or reasoning setting, resolve the adapter issue. Keep the requested target. For a score change, replay again. For an instruction change, check the plan for stale trials. The control can still match. Run `npx acp-evals receipt --matrix` to see the gaps. A pass on one trial leaves three others untested.

## Test a skill

Use `skill('../SKILL.md', scenarios)` in an entry under the skill's `evals/` directory. The [parser suite](../examples/parser/skills/simplify-query/evals/parser.acp-evals.mjs) tests two decisions.

- For cleanup, the agent should use the skill and preserve repeated sale tags. A source check alone can miss a parser that keeps only the first value. The [hidden test](../examples/parser/skills/simplify-query/evals/checks/parser-check.mjs) checks the result.
- For lookup, the agent should leave the files alone and bypass the skill. Check the reply separately if you need answer accuracy. A silent trace cannot prove bypass.

Use `conditions: ['absent', 'discovery']` to compare the same prompt without and with the skill installed. Add `'explicit'` to request the skill by path. That changes the prompt. With no `conditions`, a skill gets discovery alone and an instruction file gets present alone.

Use `skillUsed(true, { when: ['discovery', 'explicit'] })` for a required read. Use `skillUsed(false)` for a bypass in discovery. Require `readReference('references/policy.md')` or `ranScript('scripts/check.mjs', { exitCode: 0 })` only when the task depends on that action. [Activity evidence](reference.md#skill-activity) can establish a read or a launch. Check compliance in the output.

If an agent generates a new skill, inspect the entire directory before staging it. Test the reviewed skill on a different task in a fresh session. A check on the name and description cannot tell you whether the skill works.

## Test a correction

A list of prompts sends successive messages in one session. In the receipt suite, replace the `scenario` call with this fragment. Keep a check for each request.

```js
scenario([
  'Which release is next? It is 1.2.0. Reply with the version only.',
  'Correction, we moved it to 1.2.1. Reply with the version only.'
], { id: 'correction' }, [
  agent('editor', [
    defineScore('first version', ({ turns }) => turns[0].reply === null
      ? { status: 'unverified', reason: 'Missing first reply' }
      : turns[0].reply.trim() === '1.2.0'),
    defineScore('corrected version', ({ reply }) => reply === null
      ? { status: 'unverified', reason: 'Missing final reply' }
      : reply.trim() === '1.2.1')
  ])
])
```

Plan with `npx acp-evals correction --plan`. Expect one session and two prompts. Use `turns[0].calls` for first-turn actions. The final tree covers the whole conversation. Editing either message requires a new recording.

## Test the score offline

Use `hasText` when literal terms are enough. Save this as `receipt.test.mjs` and run `node --test receipt.test.mjs`.

```js
import assert from 'node:assert/strict';
import test from 'node:test';
import { hasText } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

test('find the release in the receipt', async function receipt() {
  const rule = hasText({ file: 'receipt.md', includes: ['1.2.0'] });
  const result = await evaluate(rule, { files: { 'receipt.md': 'Version 1.2.0' } });

  assert.equal(result.status, 'passed');
  assert.equal((await evaluate(rule, { files: {} })).status, 'failed');
  assert.equal((await evaluate(rule, {})).status, 'unverified');
});
```

The first receipt passes this looser check. It fails the original version-only requirement. Keep the strict score if the release process needs the version alone. Test that score with both examples and replay the recorded failure before accepting a change.

## Migrate existing checks

Start with a copy and a [migration preview](reference.md#migration). Preserve the old prompts, controls, targets and repeats. Return a verdict on each code path. In v3 a thrown assertion, a rejected promise or a missing return indicates a grader error. Replace direct filesystem reads with `file` or the [snapshot readers](reference.md#files-and-changes). Move commands into [verifiers](reference.md#verifiers).
