# Write an evaluation

Choose an observable outcome before writing the prompt. Make a separate check for each claim. The [summary case](../examples/skill.eval.mjs) checks the original input, component counts, numeric total, last-line format and a completed ACP edit to the exact `summary.txt` path. Both modes in the [recorded suite](../examples/snapshots/grok-4.7/skill.eval.mjs) use these checks.

## Test a correction

Keep each user message separate. Add this case to a suite with Node's strict assertion module imported as `assert`.

```js
{
  id: 'edit',
  turns: [
    { prompt: 'Reply with the meeting day only. It is Monday.' },
    { prompt: 'Correction, it is Friday. Give only the day.' },
  ],
  checks: {
    draft: ({ turns }) => assert.equal(turns[0].reply.trim(), 'Monday'),
    correction: ({ turns }) => assert.equal(turns[1].reply.trim(), 'Friday'),
  },
}
```

The agent receives each message after it completes the previous turn. Check earlier actions through `turns[i].calls`. The saved workspace shows only the final state. Changing any message invalidates that conversation. Use the [refresh plan](reference.md#plan-a-refresh) before requesting a fresh sample.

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
        const summary = await readFile(join(workspace, 'summary.txt'), 'utf8').catch(error => {
          if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes(error.code)) assert.fail('Expected a file at summary.txt');
          throw error;
        });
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

Checks can be synchronous or asynchronous. Each check gets its own copy of the final `workspace` and the path to the recorded attempt in `result`. A check that returns `undefined` passes. A failed Node assertion or a negative result such as `false`, `{ ok: false }` or `{ pass: false }` records a quality failure.

```js
import assert from 'node:assert/strict';
import { skillActivation } from 'acp-evals';

export const checks = {
  'ACP records a read of the staged skill': ({ result }) => {
    const read = skillActivation(result, { skill: '.agents/skills/summarize' });
    assert.equal(read.status, 'observed');
  },
};
```

Use this check only when the skill is available and the task requires evidence of a read. An observed read gives the transcript line, tool-call ID and path. It cannot prove that the skill caused the result.

The `headers` case in both the [skill suite](../examples/skill.eval.mjs) and the [combined suite](../examples/instructions.eval.mjs) tests a related task. The agent must copy the CSV header, preserve the input and leave no summary. An observed read of the summary skill fails a separate check. This check passes if ACP shows no such read. Coverage stays `unknown`, so a pass cannot confirm that the agent did not use the skill.

## Test a generated release skill

Save this module as `author.mjs` and set `HARNESS` and `MODEL`. Run `npx acp-evals record author.mjs --out evals/author`. The [authoring example](../examples/authoring.eval.mjs) checks the YAML name and description and the opening style. These checks cannot establish whether the instructions work.

```js
import { join } from 'node:path';
import { suite as authoring, behaviorSuite } from 'acp-evals/examples/authoring';

const configurations = [{ id: 'target', harness: process.env.HARNESS, model: process.env.MODEL }];
export const suite = authoring(configurations);
```

Review the generated `workspace/.agents/skills/release/` directory in the chosen attempt. Check every file before you copy the approved directory to `reviewed/release/` next to the module. Save a copy of the module as `behavior.mjs` and replace its last line with the following export.

```js
export const suite = behaviorSuite(configurations, join(import.meta.dirname, 'reviewed/release'));
```

Run `npx acp-evals plan behavior.mjs`, then `npx acp-evals record behavior.mjs --out evals/behavior`. This separate trial explicitly requests the skill on a new, unsorted list with a duplicate. One check requires a visible skill read and fails if the read is unknown. The other requires each component once in alphabetical order in `release.txt`, one per line with a final newline. A pass applies to this task and trial only.

## Migrate existing checks

The runner now treats an exception as a grader error unless it is a Node assertion failure. The same rule applies to rejected promises. After a grader error, the runner completes the remaining checks. The CLI exits `2` even if the suite allows the baseline to fail.

1. If your check uses `throw new Error('Wrong total')` to reject an answer, replace it with `assert.fail('Wrong total')` or `return { ok: false, message: 'Wrong total' }`.
2. Handle missing output where you read the file. The example above calls `assert.fail` if the agent did not create a file at `summary.txt`. It rethrows other read errors. Let errors from missing grader fixtures reach the runner, or use `throw new SetupError('Missing reference data')`.
3. Run `acp-evals replay suite.mjs --recordings dir` to test the changes on a copy. To update saved grades, run `acp-evals grade suite.mjs --results dir` without a mode filter. Both commands reuse the recordings offline. The new policy changes the grader fingerprint. The `report` command alone reads the old grades.

## Decide what passes

By default, selected trials must complete and their checks must pass. If a baseline failure is expected, set `gates.quality.allowFailure` to `['absent']`. A broken adapter or grader still fails the run.

Use `gates.quality.pass` to specify which modes must pass. For a skill suite that runs both `discovery` and `explicit`, the following setting lets you inspect either mode on its own and requires both when `CI=true`.

```js
gates: {
  quality: {
    pass: ['discovery', 'explicit'],
    allowFailure: ['absent'],
    requireAllModes: process.env.CI === 'true',
  },
},
```

The report lists any required modes the filter skipped. Selecting only the exempt baseline exits `2` because neither required mode was selected. [Quality coverage](reference.md#quality-coverage)

To test whether instructions save work when both arms succeed, use an efficiency gate such as `efficiency: { metric: 'tool_calls', maxDelta: 0 }` inside `gates`. A positive delta means the treatment used more. Missing usage stays unknown and cannot satisfy an efficiency gate.

To check a context budget, use `efficiency: { metric: 'peak_context_used', maxDelta: 0 }` inside `gates`. The limit applies to the change in observed peak tokens for each passing pair. Use the same-mode report to compare two versions of a skill. [Report commands](reference.md#interpret-effort)

## Keep a replayable fixture

Use a new `--out` directory for a fresh recording. Keep `suite.json` and each completed attempt’s `events.jsonl`, `prompt.txt`, `run.json`, `workspace/`, and `recording.json`. Preserve their bytes across checkouts. `recording.json` binds those files to the trial and records empty directories. Grades and reports can be regenerated. Review transcripts and files for private data before sharing them. [Snapshot provenance](../examples/snapshots/grok-4.7/provenance.json)

Replay verifies the saved session, prompt, completion, observable activity, and evidence digests before grading. It can reuse a recording when only checks change. Set `graderRevision` when a check depends on external code whose source is outside the check function. ACP evidence reflects what the configured adapter reported. The harness controls host permissions and which actions are visible.
