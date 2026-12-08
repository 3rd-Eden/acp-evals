# Write an evaluation

Choose an observable outcome before writing the prompt. A skill for summarizing a CSV might promise an exact output format, preservation of the input file, or fewer steps. Make a separate check for each claim you want in the report. The bundled skill case checks the file contents, and the recorded suite also checks for a completed edit or execution. [Skill case](../examples/skill.eval.mjs) · [Recorded checks](../examples/snapshots/grok-4.7/skill.eval.mjs)

## Define the task

Put the following in `suite.mjs` next to your `skills/summarize/` directory and a fixture named `input.csv` whose counts total 42. The agent sees the prompt and the staged files. The grader runs afterward.

```js
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const suite = {
  id: 'component-summary',
  configurations: [{ id: 'target', harness: process.env.HARNESS, model: process.env.MODEL }],
  cases: [{
    id: 'format-total',
    prompt: 'Summarize input.csv in summary.txt.',
    fixtures: { 'input.csv': join(import.meta.dirname, 'input.csv') },
    instructions: {
      source: join(import.meta.dirname, 'skills/summarize'),
      destination: '.agents/skills/summarize',
    },
    modes: ['absent', 'discovery'],
    checks: {
      'last line uses the project format': async ({ workspace }) => {
        const summary = await readFile(join(workspace, 'summary.txt'), 'utf8');
        assert.equal(summary.trimEnd().split(/\r?\n/).at(-1), 'total 42');
      },
    },
  }],
};
```

Use the instruction destination that your harness discovers. Fixture keys and instruction destinations are relative to the trial workspace. Resolve source files relative to the suite module so commands work from another directory.

| What you supply | Modes available |
|---|---|
| Prompt and optional fixtures | `absent` runs the plain task. |
| An `AGENTS.md` file | `absent` omits it. `present` stages it at the specified destination. |
| A skill directory containing `SKILL.md` | `absent` omits it. `discovery` stages it with the original prompt. `explicit` also names the skill in the prompt. |

Omit `modes` to run every mode for that case. Add a configuration per model or adapter and set `repeats` for independent repetitions. Start with `plan` to see the number of model sessions. Each treatment is compared with the baseline for the same case, configuration, harness, model, and repeat.

## Assert an action

Checks can be synchronous or asynchronous. A passing Node assertion can return `undefined`. A thrown assertion, a returned `false`, or `{ ok: false }` records a failure. Throw `SetupError` if the grader itself cannot run. Each check gets its own copy of the final `workspace` and the path to the recorded attempt in `result`.

```js
import assert from 'node:assert/strict';
import { readToolCalls } from 'acp-evals';

export const checks = {
  'agent completed an edit': ({ result }) => {
    const edits = readToolCalls(result).filter(call => call.kind === 'edit');
    assert.ok(edits.some(call => call.status === 'completed'));
  },
};
```

Use `skillActivation(result, { skill: '.agents/skills/summarize' })` for a claim that the agent read that specific skill. An observed read carries the transcript line, tool-call ID, and path. When the harness gives incomplete visibility, an unobserved read stays `unknown`.

## Decide what passes

By default, selected trials must complete and their checks must pass. If a baseline failure is expected, set `gates.quality.allowFailure` to `['absent']`. A broken adapter or grader still fails the run. To test whether instructions save work when both arms succeed, use an efficiency gate such as `efficiency: { metric: 'tool_calls', maxDelta: 0 }` inside `gates`. A positive delta means the treatment used more. Missing usage stays unknown and cannot satisfy an efficiency gate.

To check a context budget, use `efficiency: { metric: 'peak_context_used', maxDelta: 0 }` inside `gates`. The limit applies to the change in observed peak tokens for each passing pair. Use the same-mode report to compare two versions of a skill. [Report commands](reference.md#interpret-effort)

## Keep a replayable fixture

Use a new `--out` directory for a fresh recording. Keep `suite.json` and each completed attempt’s `events.jsonl`, `prompt.txt`, `run.json`, `workspace/`, and `recording.json`. Preserve their bytes across checkouts. `recording.json` binds those files to the trial and records empty directories. Grades and reports can be regenerated. Review transcripts and files for private data before sharing them. [Snapshot provenance](../examples/snapshots/grok-4.7/provenance.json)

Replay verifies the saved session, prompt, completion, observable activity, and evidence digests before grading. It can reuse a recording when only checks change. Set `graderRevision` when a check depends on external code whose source is outside the check function. ACP evidence reflects what the configured adapter reported. The harness controls host permissions and which actions are visible.
