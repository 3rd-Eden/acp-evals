# ![acp-evals](docs/verification/acp-evals.webp)

**Did your skill help, or did you just like the second take better?**

Give a coding agent the same task with and without a skill or an `AGENTS.md` file. Use `acp-evals` to see which checks passed, which tools the agent used and what it left in the workspace.

Think of each run as a tape. You can go back tomorrow, ask a new question about both runs and get an answer without paying for another model call.

## Install

Use Node.js 22.13 or later. The package includes real recordings. Only live runs need an Agent Client Protocol (ACP) adapter and model access.

```sh
npm install --save-dev acp-evals
```

## Quick start

Two tapes, one prompt. Grok 4.7 got the same CSV and the same request through Cursor both times.

> Summarize the component counts in input.csv and write summary.txt. Work only with files in the current workspace.

Replay both runs from your project directory.

```sh
demo=node_modules/acp-evals/examples/snapshots/grok-4.7
npx acp-evals replay "$demo/skill.eval.mjs" \
  --recordings "$demo/skill"
```

![Replay shows one passing trial out of two. The baseline passed four checks and discovery passed five.](docs/verification/replay.gif)

The report starts with `1/2 graded trials passed all checks.` The `passed` column counts checks within each trial.

| A · Without the skill | B · Skill available |
| :---: | :---: |
| <img src="docs/verification/tape-a.png" width="132" alt="The engineer takes a closer look at tape A"> | <img src="docs/verification/tape-b.png" width="132" alt="The engineer gives tape B a thumbs up"> |
| `absent` | `discovery` |
| `Total: 42` | `total 42` |
| **4/5** · 3 tool calls | **5/5** · 5 tool calls |

Both runs got the arithmetic right. The [skill](examples/skills/summarize/SKILL.md) asks for a very particular last line. Lowercase `total`, one space, then the sum. The [check](examples/skill.eval.mjs) also requires a final newline. Only B got the format right.

**Why does replay exit `0`?** The [suite](examples/snapshots/grok-4.7/skill.eval.mjs) requires B to pass and allows A to fail. The failed check stays in the report.

## What happens when you press replay?

![During recording, the agent works in the booth. During replay, the engineer checks the same two tapes while the agent sleeps.](docs/verification/record-replay.webp)

`record` runs the agent and saves the prompt, the ACP transcript and the final workspace. Your checks run after the agent finishes.

`replay` verifies that the recording matches the task, then runs your current checks on a temporary copy. The agent stays asleep. The original files and grades stay intact.

**New checks can use the same tapes. New instructions need a new recording.** For example, you can check whether a configuration file still has its original contents. To test whether a new instruction prevents an unwanted edit, run the agent again.

### Try a different check

Suppose your parser accepts either format. Did the skill help with anything else?

Save this as `counts.mjs`. It drops the format check and keeps the checks for the original input, the component counts, the sum and the recorded edit to `summary.txt`.

```js
import { suite as recorded } from './node_modules/acp-evals/examples/snapshots/grok-4.7/skill.eval.mjs';

const [summary] = recorded.cases;
const checks = { ...summary.checks };
delete checks['last line uses the skill format'];

export const suite = {
  ...recorded,
  cases: [{ ...summary, checks }],
};
```

```sh
npx acp-evals replay counts.mjs --recordings "$demo/skill"
```

**Both runs now pass 4/4.** Look at the `Δ calls` column for B. The dash changed to `+2`. The runner only compares effort when both trials pass. For these four checks, the agent got the same score with two extra tool calls.

One pair tells you what happened on these two runs. Use [repeated trials](docs/authoring.md#define-the-task) to see how often it happens.

## Did the agent find the skill on its own?

Choose the comparison that answers your question. Each mode changes what the agent gets before it starts.

| Mode | Skill in workspace | Prompt |
| --- | --- | --- |
| `absent` | No | Original |
| `discovery` | Yes | Original |
| `explicit` | Yes | Names the skill |

Compare `absent` with `discovery` to test what happens when you make the skill available. Compare `discovery` with `explicit` to see whether the agent needs a hint.

**A correct file alone cannot prove a read.** Follow the report's `evidence` path from `$demo/skill`. On tape B, `events.jsonl` shows a completed read of `SKILL.md` before the edit. Open `workspace/summary.txt` to inspect the result. If the adapter omits reads, [`skillActivation`](docs/reference.md#check-the-prompted-turn) can return `unknown`.

Try a related task too. If you ask for only the CSV header, does the agent still create a summary? The [combined suite](examples/instructions.eval.mjs) includes that case. It plans six trials. The [archive](docs/verification/README.md) contains four of the original five trials.

## Change one prompt

Use the [acp-evals skill](skills/acp-evals/SKILL.md) or an installed CLI. Load only trusted suite modules. These commands stay offline.

```sh
acp-evals plan suite.mjs --baseline results --format json
acp-evals iterate suite.mjs --case edit --model gpt-6-luna --mode absent --baseline results
```

The plan shows what a recording in `results` would reuse and which trials need a fresh session. The iteration replays a matching trial or shows why the old evidence cannot test the edit. Use the case, model and mode from your plan.

Only if you want to record that one trial, add `--record --out experiment-1` to the iteration. The new directory keeps the comparison separate from the baseline. For follow-up messages, use [one conversation](docs/authoring.md#test-a-correction) per trial.

## Record your own comparison

Start with a rule you can check. For a repository policy, use `absent` and `present`. The prompt stays the same. Only the second workspace gets `AGENTS.md`.

### Test an AGENTS.md rule

The bundled receipt case asks for a release receipt. Only the [project instructions](examples/receipt-policy.txt) supply the exact reply. Replay it first with `demo` from the quick start.

```sh
npx acp-evals replay "$demo/receipt.eval.mjs" \
  --recordings "$demo/receipt"
```

- **Tape A** (`absent`) ends in `UNCONFIGURED`. The exact reply check fails.
- **Tape B** (`present`) contains only `cedar-8417 | ready`. The check passes.

### Run the case with your model

Save this as `suite.mjs` to run the [receipt case](examples/receipt.eval.mjs) with your own model. Only load suite modules you trust. Even planning executes the module.

```js
import { suite as receipt } from 'acp-evals/examples/receipt';

export const suite = receipt([{
  id: 'target',
  harness: process.env.HARNESS,
  model: process.env.MODEL,
  agentCommand: process.env.AGENT_COMMAND,
  timeoutMs: 120_000,
}]);
```

Export `HARNESS` and `MODEL` in your shell. For example, `HARNESS=cursor` uses `cursor-agent acp`. Install the Cursor CLI, sign in and choose a model ID available to your account. Set `AGENT_COMMAND` only for a custom adapter.

```sh
npx acp-evals plan suite.mjs
```

The plan lists two trials, `absent` and `present`, without starting the model. Recording starts a session for each new trial. Each session can make multiple billable requests and use the tools your harness permits.

```sh
npx acp-evals record suite.mjs --out evals/receipt-v1
```

The runner requests temporary sessions where supported. The official Codex adapter uses ephemeral threads by default. Check the [harness settings](docs/reference.md#javascript-api) for other adapters and Gemini sign-in methods. The runner keeps its own recordings in the directory you give to `--out`.

## When do you need a new recording?

```mermaid
flowchart TD
    change([What changed?])
    change -->|Task, inputs or model| record["record<br/>Run the agent"]
    change -->|Only the checks| save([Save grades?])
    save -->|No| replay["replay<br/>Check a copy"]
    save -->|Yes| grade["grade<br/>Update in place"]
    classDef question fill:#ffca30,stroke:#24180b,color:#181109
    classDef live fill:#ff642b,stroke:#24180b,color:#181109
    classDef offline fill:#ffe7b0,stroke:#24180b,color:#181109
    class change,save question
    class record live
    class replay,grade offline
```

If you change the prompt, fixtures, instructions or model, use `record` with a fresh directory. Keep both versions to [compare revisions with `report --baseline`](docs/reference.md#interpret-effort). When both runs pass and the data is available, the report compares tool calls, time, peak context use and cost.

If you change the checks, use `replay` to try them on a copy. Use `grade` to replace the saved grades and report in place.

### Replay in CI

Review the prompts, transcripts and files for private data before you commit the suite, fixtures and recordings together. In CI, use the same environment variables and selection flags as the original run.

```sh
npx acp-evals replay suite.mjs --recordings evals/receipt-v1
```

### When replay refuses a recording

<img src="docs/verification/tangled.png" width="116" align="left" alt="The engineer reaches for a pencil to untangle a tape">

If you see `recording does not match the current suite plan`, check the harness, model, adapter command and timeout. Even removing `timeoutMs: 120_000` from the receipt example can cause this error. Restore the original settings or record a new pair. [How replay verifies a recording](docs/reference.md#reuse-a-recording)

<br clear="left">

## Reference and help

[Write cases and assertions](docs/authoring.md) · [CLI, exit codes and JavaScript API](docs/reference.md) · [Turn a failure into a regression test](docs/error-analysis.md)

See the [verified runs](docs/verification/README.md) for the limits of these examples. [Report an issue](https://github.com/3rd-Eden/acp-evals/issues) or [contribute](https://github.com/3rd-Eden/acp-evals/blob/main/CONTRIBUTING.md). The package declares `UNLICENSED`.
