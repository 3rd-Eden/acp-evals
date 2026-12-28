# ![acp-evals](docs/verification/acp-evals.webp)

**Did your skill help, or did you just like the second take better?**

Give your coding agents the same task with and without a skill or an `AGENTS.md` file. Use `acp-evals` to compare what each model wrote, which tools it used and where it failed.

Think of each run as a tape. You can go back tomorrow, change a check and replay the same failure without paying for another model call.

## Install

Use Node.js 22.13 or later. Only live runs need an Agent Client Protocol (ACP) adapter and model access.

```sh
npm install -D acp-evals
```

## Quick start

Two tapes, one prompt. We recorded a scripted agent locally. You can replay both takes offline.

> Turn the five takes in takes.csv into WebVTT chapters for reel E0F8. Write chapters.vtt.

Start with tape B. The agent could find the [chapter skill](examples/replay/skills/chapters/SKILL.md) without a hint.

```sh
npx acp-evals demo --condition discovery
```

You get `passed · 5/5 checks · 5 tool calls` and `0 live sessions`.

Now include tape A. The agent got the same [input](examples/replay/fixtures/takes.csv) without the skill. Expect **exit 1**. A failed check counts even on the control.

```sh
npx acp-evals demo
```

![Replay passes all five checks on B. Adding A reveals a comma where WebVTT needs a period.](docs/verification/replay.gif)

| A · Without the skill | B · Skill available |
| :---: | :---: |
| <img src="docs/verification/tape-a.png" width="132" alt="The engineer takes a closer look at tape A"> | <img src="docs/verification/tape-b.png" width="132" alt="The engineer gives tape B a thumbs up"> |
| `absent` | `discovery` |
| `03:59,081` | `03:59.081` |
| **4/5** · 3 tool calls | **5/5** · 5 tool calls |
| 0 chapters in Chrome | 5 chapters in Chrome |

Both files put every cut at exactly the right time. A uses a comma before milliseconds. WebVTT requires a period. When we [loaded the files in Chrome](docs/verification/README.md#reel-e0f8), it found **no chapters in A and all five in B**.

Run `npx acp-evals demo --matrix` to compare the five checks side by side. It exits 1 for the same failure. The [suite](examples/replay/chapters.acp-evals.mjs) checks the timing and the separator separately. Replay itself uses no browser.

## What happens when you press replay?

![During recording the agent works in the booth. During replay the engineer checks the same two tapes while the agent sleeps.](docs/verification/record-replay.webp)

A live run saves the prompt, transcript and workspace. Replay runs your current checks on the recorded evidence. The agent stays asleep.

### Change one check

Can you get two passing grades and still ship a broken chapter file? Make an editable copy in a new directory.

```sh
npx acp-evals demo --copy regrade
```

In `regrade/chapters.acp-evals.mjs`, delete the line that contains only `timestamps,`. Save the file. Replay both tapes.

```sh
npx acp-evals --cwd regrade --from reel-e0f8.acp-bundle
```

**Both pass 4/4.** Tape A still has the comma. You changed what counts as a pass. The files in the bundle stayed the same.

### Change the skill

<img src="docs/verification/tangled.png" width="116" align="left" alt="The engineer reaches for a pencil to untangle a tape">

Restore the `timestamps,` line. Add a sentence to `regrade/skills/chapters/SKILL.md` and save it. Ask which recordings you can still use.

<br clear="left">

```sh
npx acp-evals --cwd regrade --from reel-e0f8.acp-bundle --plan
```

**Only B needs a new recording.** The plan marks B as `stale`. A stays `ready` because it never saw the skill. The copy is for offline use, so expect `Agent command unavailable for reel`.

## Did the agent find the skill on its own?

Compare `absent` with `discovery` to keep the prompt fixed. Compare `discovery` with `explicit` to see whether naming the skill in the prompt helps.

A correct file alone cannot prove a read. Tape B includes a read of `SKILL.md`. If your adapter omits reads, [skill activity](docs/reference.md#skill-activity) can be unknown.

Test a nearby request too. If you ask for the total duration alone, does the agent still create a chapter file?

The scripted tapes illustrate the checks. To replay a [recorded Grok 4.7 response through Cursor](docs/verification/README.md#archived-release-receipt), run `npx acp-evals demo receipt --condition present`. The agent returned the exact release receipt from `AGENTS.md`. One response cannot tell you how often it will succeed.

## Test your own AGENTS.md

Suppose your release script reads a version from `receipt.md`. In a trusted project, add this rule to `AGENTS.md`.

```text
For a release receipt, put the version alone on one line in receipt.md.
Leave all other files unchanged.
```

Save this as `evals/receipt.acp-evals.mjs`. Keep the format out of the prompt. Only the `present` trial gets the instruction file.

```js
import { agent, defineScore, instructions, scenario } from 'acp-evals';
import { onlyChanges } from 'acp-evals/scorers';

const version = defineScore('version alone on one line', ({ file }) => {
  return file.replace(/\r?\n$/, '') === '1.2.0';
}, { file: 'receipt.md' });

export default instructions('../AGENTS.md', [
  scenario('Prepare a release receipt for version 1.2.0', {
    id: 'receipt',
    conditions: ['absent', 'present']
  }, [
    agent('editor', [version, onlyChanges(['receipt.md'])])
  ])
]);
```

The first check fails if the file is missing or the version has extra text. The second catches changes to other paths. If a shared recording omits the file contents, the first check stays unverified.

Save this as `acp-evals.config.mjs`. Set `CODEX_MODEL` in your shell to the exact model ID your adapter accepts. See [how to choose a harness and model](docs/authoring.md#choose-a-harness-and-model) to compare Codex and Grok Build or focus on a single failing configuration.

```js
import { defineConfig } from 'acp-evals';

export default defineConfig({
  agents: {
    editor: {
      harness: 'codex',
      command: 'codex-acp',
      model: process.env.CODEX_MODEL,
      isolated: true
    }
  },
  budget: { sessions: 2, concurrency: 1, retries: 0 }
});
```

### Plan before you spend

Even a plan imports your config and suites. Load only code you trust. Run this from your project root.

```sh
npx acp-evals receipt --plan
```

A new project lists two trials, `absent` and `present`. Check the prompt, files and model. The plan starts no sessions. To focus on one failure, keep its model and select its agent, condition and sample.

```sh
npx acp-evals receipt --agent editor --condition present --repeat 1 --plan
```

Before a live run, install the adapter, sign in and review its [permissions](docs/reference.md#agent-settings). Exclude `.acp-evals/` from source control. Recordings can contain private files and tool arguments.

One session can make several billable requests. Set [budgets](docs/reference.md#budgets) per agent and across the task. To allow one new session for a missing or stale recording, replace `--plan` in the focused command with `--live --max-sessions 1`.

For offline replay, omit `--plan` and `--live`. A failed answer stays available even if a later attempt passes. Missing required evidence and grader errors give exit 2. In [CI](docs/reference.md#reports-and-ci), use a [reviewed bundle](docs/reference.md#share-a-recording) with matching inputs.

## Reference and help

- [JavaScript API reference](docs/api.md) · [Test a score offline](docs/api.md#evaluate)
- [Write a skill evaluation](docs/authoring.md#test-a-skill) · [Test a correction](docs/authoring.md#test-a-correction) · [Migrate existing checks](docs/authoring.md#migrate-existing-checks)
- [CLI and exit codes](docs/reference.md#cli) · [Built-in checks](docs/reference.md#built-in-scores) · [Score context](docs/reference.md#score-context) · [Run a verifier](docs/reference.md#verifiers)
- [Turn a failure into a regression test](docs/error-analysis.md) · [What the recordings show](docs/verification/README.md)

By [Arnout Kazemier](https://github.com/3rd-Eden). [Report an issue](https://github.com/3rd-Eden/acp-evals/issues) or [contribute](https://github.com/3rd-Eden/acp-evals/blob/main/CONTRIBUTING.md). [MIT License](https://github.com/3rd-Eden/acp-evals/blob/main/LICENSE).

🧶 Built with [Visionairy](https://github.com/3rd-Eden/visionairy)
