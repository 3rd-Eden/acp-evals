---
name: acp-evals
description: Write, plan or replay ACP evaluations for skills and AGENTS.md. Diagnose grades and session costs. Skip this skill for ordinary edits to the work under test. Make those edits directly.
when_to_use: >-
  Invoke for “How do I try an ACP eval offline?” or “Does the saved answer pass my new check?”
  Skip this skill for “Fix the date in the draft our agent wrote.” Edit the draft directly.
---

Start offline. Review project code first. Even a plan imports the config and suites. Replay runs local scores. For ordinary edits to the work under test, edit it directly.

## Choose a guide

- Use the [authoring guide](https://github.com/3rd-Eden/acp-evals/blob/main/docs/authoring.md) to write a suite, compare conditions or test a correction across turns.
- Check the [JavaScript API reference](https://github.com/3rd-Eden/acp-evals/blob/main/docs/api.md) for a function's signature, parameters, return value and a runnable example.
- Consult the [runner reference](https://github.com/3rd-Eden/acp-evals/blob/main/docs/reference.md) to configure agents and budgets, choose CLI flags, replay recordings or interpret exit codes.

## Try a recording

Use Node.js 22.13+ and the project’s v3 install (`npm install -D acp-evals` for a new project). Run `npx acp-evals demo --condition discovery` for a 5/5 pass. Run `npx acp-evals demo --matrix` to include the absent control. Expect 4/5 and exit 1 because its WebVTT timestamps use commas. Both recordings are scripted.

## Write the smallest useful test

Preserve the user’s prompt. Stage only needed inputs and keep answers out of fixtures. Suppose `AGENTS.md` requires one service per line in release order, without duplicates.

For this `acp-evals.config.mjs`, set `AGENT_COMMAND` to the approved ACP command and `MODEL` to the exact model ID.

```js
import { defineConfig } from 'acp-evals';

export default defineConfig({
  agents: { editor: { harness: 'custom', command: process.env.AGENT_COMMAND, model: process.env.MODEL } }
});
```

In `release.acp-evals.mjs`, check the output and other file changes separately.

```js
import { agent, defineScore, instructions, scenario } from 'acp-evals';
import { onlyChanges } from 'acp-evals/scorers';

export default instructions('./AGENTS.md', [
  scenario('Write release.txt for api, web, api.', {
    id: 'release', conditions: ['absent', 'present']
  }, [
    agent('editor', [
      defineScore('release order', ({ file }) => /^api\r?\nweb(?:\r?\n)?$/.test(file),
        { file: 'release.txt' }),
      onlyChanges(['release.txt'])
    ])
  ])
]);
```

- For skills, import `skill` from `acp-evals`. Use the `SKILL.md` path and `['absent', 'discovery']`. Score reads separately with `skillUsed(true, { when: ['discovery'] })` from `acp-evals/scorers`. Use `false` for a nearby bypass. Silence alone cannot prove bypass.
- For corrections, pass an array of prompts to one `scenario`. Check each `turns[i].reply` and relevant calls. Only the final tree is available.
- Test scores offline with `evaluate` from `acp-evals/testing`. Try valid, broken and unavailable outputs. A missing required file fails. An omitted body is unverified. A thrown exception is a grader error.

## Focus and replay

Run `npx acp-evals release --plan --format json`. Check prompts, staged paths, models and repeats. Report reuse, stale or missing trials, blockers and planned sessions and prompts before retries. Separate historical costs by currency and list unknowns.

Focus with `npx acp-evals release --agent editor --condition present --repeat 1 --plan`. Substitute the failing sample and target. Drop `--plan` to regrade locally. Report failures, gaps and errors separately. A focused pass covers only that selection.

For a shared bundle, use `npx acp-evals inspect review.acp-bundle` first. Keep recordings private. Add `--from review.acp-bundle` to the plan and replay with matching trusted definitions. Score edits reuse evidence. Changed prompts or staged files need new evidence for affected trials.

## Before spending

Only an explicit request for new sessions permits `--live`. Confirm inputs and scope first. Set `--max-sessions` to the approved limit, including retries. Authorize verifier runs (`--verify`) separately. Preserve failed samples.

Keep the host’s shared `ACP_EVALS_TASK` and private state directory across workers and restarts. Separate command limits cannot enforce a shared allowance. Without a grant, keep delegated work offline. Never renew a grant or switch models to fill a gap.
