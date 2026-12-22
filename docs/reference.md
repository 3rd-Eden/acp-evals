# Reference

## CLI

Run `npx acp-evals <command> --help` for accepted flags. A suite path names a trusted local ES module exporting a suite object as `suite` or `default`.

| Command | Starts a model? | Result |
|---|---|---|
| `plan suite.mjs` | No | Shows the selected trials, maximum trial count, refresh count and historical cost estimate. |
| `iterate suite.mjs --baseline dir --case id --model name` | Only with `--record --out NEW_DIR` | Replays one compatible trial or previews the change. |
| `record suite.mjs --out dir` | Yes, for new attempts | Captures model turns, grades them, and writes suite and report files. The former run alias is disabled. |
| `replay suite.mjs --recordings dir` | No | Verifies the source, grades a disposable copy, and prints the report. Use this in CI. |
| `grade suite.mjs --results dir` | No | Updates the grades and report **in place**. |
| `report dir --format json` | No | Reads saved grades and emits a report on stdout. |
| `report revised --baseline current` | No | Compares the same cases and activation modes across two instruction revisions. |

Select trials with `--case`, `--configuration`, `--harness`, `--model`, `--mode`, or `--repeat`. Repeat a flag to select multiple values. Different flags narrow the selection together. When capturing a subset, pass the same selection to replay.

`record --concurrency 2` permits two simultaneous trials. An existing output root resumes eligible work and reuses matching finished attempts. Use a fresh directory to sample the same configuration again.

Recording and in-place grading hold `.suite.lock` until the report is written. A second writer stops immediately. The first line contains a JSON object with the writer's `pid`. The lock also contains an ownership token. Older lock files contain only a PID. The runner does not remove a lock from a previous run. If a lock remains after a crash, confirm that its process has stopped before you remove the file.

`record --reporter ./progress.mjs` loads an additional Consola reporter with a synchronous `log(record)` method. Its `record.event` contains structured progress. Progress goes to stderr.

| Exit | Meaning |
|---|---|
| `0` | Selected gates passed, or planning succeeded. |
| `1` | A quality or efficiency gate failed. |
| `2` | Invalid input, insufficient quality coverage, missing or changed evidence, an unfinished trial, incompatible graders, or a grader or reporter error. |
| `130` | A live run received SIGINT. |

The runner records `process_exit` as `124` for a timeout and `130` for cancellation. On POSIX, the runner gives the process tree 400 ms to stop before it forces the remaining processes to exit. If the runner cannot list descendants, it can stop the trial's process group immediately. In that case, a child that started a separate process group can survive.

## Plan a refresh

Use `plan --baseline DIR` or `plan --out DIR` with the same filters as a proposed recording. Both read saved results without writing. Use `--format json` for the queue. `reusable` includes failed assertions and grader changes. `stale` identifies changed inputs. `missing` has no completed trial. `blocked` means a terminal failure will not retry automatically. An incompatible or corrupt baseline stops the preview.

`sessions` and `prompts` count the requests needed to refresh selected trials. Internal model calls can vary. `estimate.currencies` sums historical costs for those trials by currency. `--prices FILE` can price saved usage. `estimate.unknown` counts trials without a usable previous cost. These figures cannot predict a subscription percentage.

`iterate` requires one case, one model or configuration and one matching trial. Repeat defaults to 1. Add `--mode` when needed. Offline replay uses a disposable copy. A stale or missing trial returns a preview with no current verdict. Explicit recording always samples that trial once, even if it matches. Use a new sibling directory. A missing baseline gives no earlier verdict or cost estimate. `iteration.json` stores the previous and current checks, grader information and evidence path. Development reports stay separate from acceptance. A changed prompt or grader limits the comparison.

## JavaScript API

Import these names from `acp-evals`. Paths named `result` refer to **one trial attempt**. `resultRoot` and `recordings` refer to the **suite directory** containing `suite.json`.

| Call | What the caller gets |
|---|---|
| `planIncremental(suite, { resultRoot, filter, prices })` | Read-only refresh plan and estimated costs. |
| `await iterateSuite(suite, { baseline, filter, prices })` | Preview or replay one trial. Supply `record: true` and a fresh `resultRoot` only on request. |
| `planSuite(suite, { resultRoot, filter })` | Validated trial matrix without an adapter launch. |
| `await runSuite(suite, { resultRoot, concurrency, signal, observer })` | Persisted suite manifest and attempt outcomes. `harnessConcurrency` can cap concurrency per harness. |
| `await replaySuite(suite, { recordings, filter, prices })` | Report from applying the current checks to a copy of the saved suite. |
| `buildReport(resultRoot, { filter, prices, gates, baseline })` | Structured counts, rows, cost totals, comparisons, gate decisions, and observer errors for saved grades. Set `baseline` to an earlier result directory to compare the same activation mode. |
| `await runTrial(options)` | One attempt’s run metadata. Supply `task`, `prompt`, `mode`, `model`, `harness`, and a fresh `result` path. Inspect `terminal_status` and `process_exit` before grading. |
| `await gradeTrial(result, checks, { revision })` | Grade bound to the verified recording, also written to `grade.json`. |
| `inspectGrade(result, checks, { revision })` | Saved grade with a `stale` flag. |
| `graderRevision(checks, revision)` | Fingerprint of the grading policy, named check functions and optional external revision. |
| `new SetupError(message)` | Throw from a check to identify a grader setup failure. |
| `readToolCalls(result)` | Tool observations with status, paths, input, output, and contributing transcript lines. Requires a complete transcript. |
| `skillActivation(result, { skill, completeReadCoverage })` | `observed`, `unknown`, or `ruled_out`, plus evidence for an observed skill read. Supply `completeReadCoverage: true` only if all reads are instrumented. |
| `readTelemetry(result, { prices })` | Duration in seconds, available counts, context occupancy, and cost with provenance. |
| `compareArms(manifest, { prices })` | Paired outcomes, effort deltas, and unmatched trials, grouped by model. |
| `renderTable(report)` | Human-readable report string. |
| `createConsoleReporter(stream, extraReporter)` | Observer suitable for `runSuite`. The default stream is stderr. |
| `exitStatus({ signal, cells, suiteStatus, gate, observerErrors })` | Numeric CLI status. Pass report rows in `cells` and report gates in `gate`. |
| `parseEventChunks(chunks)` | Transport diagnostics from ACP text or buffer chunks, including the reported model and stop reason. Use recording verification and grading for verdicts. |

Each configuration needs `id`, `harness`, and `model`. Optional fields include `agentCommand` for the adapter launch command, `acpx` for the client executable, `timeoutMs` for the trial deadline, `concurrency`, and `allowedTools` for the client's tool list. Case and suite `repeats` default to one. Programmatic filters use plural keys, for example `{ cases: ['receipt'], modes: ['present'], repeats: [1] }`. Use identical harness settings within a baseline/treatment pair. [Suite authoring](authoring.md)

Live trials request temporary sessions where the harness has a storage control. Set `persistSession: true` on a configuration or in `runTrial` to use the adapter's normal storage. The existing `persistCodexSession` option still works for Codex. An explicit `persistSession` takes precedence. The runner always saves its own recording under `--out` for offline replay.

| Harness | Default request in `run.json` | Effect on local history |
| --- | --- | --- |
| Codex | `codex-ephemeral` | The official adapter starts an ephemeral Codex thread. |
| Claude Code | `claude-no-transcript` | The official adapter receives the SDK option `persistSession: false` on `session/new`. |
| OpenCode | `opencode-memory` | The CLI receives `OPENCODE_DB=:memory:` for this process. |
| Cursor | `cursor-private-profile` | Cursor writes its ACP store under a temporary `CURSOR_CONFIG_DIR`. |
| Grok Build | `grok-private-profile` | A private `GROK_HOME` holds the review and its index. The CLI uses the existing sign-in. |
| GitHub Copilot | `copilot-private-profile` | A private `COPILOT_HOME` holds the session and index. The profile sets `remoteExport` and `remoteSessions` to false to disable account history sync and remote control. |
| Gemini CLI with an environment API key | `gemini-api-key-private-profile` | A private `GEMINI_CLI_HOME` holds the chat files. The process must have `GEMINI_API_KEY` and an eligible user profile. |
| Other Gemini sign-ins and other harnesses | `adapter-default` | The adapter uses its existing profile and can retain the chat. |

The private profiles reuse the harness settings and resources needed for the run. Each process gets a separate directory outside the trial workspace. The runner removes it when the run finishes or fails. A hard kill or machine crash can leave a temporary directory on disk.

Gemini keeps its normal profile when there is no environment API key, when Google login or Vertex is configured, or when the user profile contains a Google sign-in. See the [live verification](verification/harness-history.md) for the routes tested.

`session_storage_request` identifies the requested setting. Third-party adapters and versions can handle it differently. Live comparisons include changes to the storage strategy. Existing recordings still replay offline.

Use the same settings for a one-shot review outside an eval with `acpx-session HARNESS [acpx options] -- [exec arguments]`. It runs the bundled acpx client from the current directory and returns its output and exit status. Use `--agent COMMAND` before the separator for a custom adapter. For example:

```sh
acpx-session claude --model "$model" --approve-reads --non-interactive-permissions deny --format quiet -- -f review.txt
```

## Reuse a recording

Each report verifies the saved evidence again. Within that report, rows, comparisons and cost calculations use the same verified recording and grade. Grading checks the recording before and after the checks run. A change to the evidence invalidates the grade.

The runner uses version 2 input fingerprints for fixtures, instruction files and skill packages. It checks file contents and whether any execute bit is set. For skills it also checks link targets and the directory tree, including empty directories. It skips `.git`, `node_modules` and `evals` inside a skill package during staging and fingerprinting.

A change to these inputs requires a new recording. The first `record` with older fingerprints also starts a new attempt for cases with these inputs. It keeps earlier attempts. Later runs can reuse a matching attempt. For a comparison across instruction revisions, the fixtures must still match. The candidate instructions can change.

For older recordings, `grade` and `replay` first check the original replay fingerprint. They then compare each fixture with the verified final workspace. They also compare the instruction file or skill tree in modes that staged it. This check can confirm the final state only. It cannot prove the starting permissions or directory tree. If the agent changed an input, the check can fail even with the original suite. Restore the original inputs or record a new attempt.

## Check outcomes

`gradeTrial` records a failed Node assertion or a negative verdict as `outcome: "failed"`. It records other exceptions, gaps and invalid results as `outcome: "setup"`. The same rules apply to synchronous checks and to promises that resolve or reject. Later checks still run.

Each setup error increases the row's `grader_setup_errors` count. The report excludes that check from quality counts, improvements and regressions. The CLI exits `2` even when `allowFailure` includes the mode. [Migrate existing checks](authoring.md#migrate-existing-checks)

## Check the prompted turn

Supply exactly one of `prompt` or `turns`. A conversation has at least two objects with a nonempty `prompt` each. It uses the bundled ACP runtime. Custom `acpx` executables support single prompts only. The timeout covers the whole session. Explicit skill instructions apply to the first prompt. Verification checks the order, text, session ID, activity, model evidence and completion of each turn.

Checks receive `turns` with each `prompt`, combined text `reply`, `updates`, `calls` and `stopReason`. The workspace contains the final state. `readTurnUpdates` and `readToolCalls` select the last turn. `skillActivation` checks all recorded turns. `readTelemetry` counts conversation prompts and tool calls, sums complete prompt usage and uses the latest session cost snapshot.

For a recorded trial, `readToolCalls`, `skillActivation`, `readTelemetry` and the receipt example use only the session that received the prompt. The turn starts with the `session/prompt` request and ends with its response. The runner matches replies to file requests within that turn. It ignores updates from other sessions and activity outside the turn. Duration still measures the full attempt.

If both peers use the same request ID, Sumo uses the message direction to match replies. If the prompt reply is ambiguous, the runner cannot seal the recording. A tool call with no status starts as `pending`. An ambiguous file reply gives the call the status `ambiguous`.

The runner keeps the full `events.jsonl` file for inspection and verifies all its bytes. Tool observations keep the original line numbers. For separate protocol fragments without a prompt or session ID, the evidence helpers read the supplied events.

A completed read of the skill gives `observed`. To get `ruled_out`, the transcript must be complete, the prompt must end with `end_turn`, and you must set `completeReadCoverage: true`. If a read of the skill is still pending when the turn ends, the result stays `unknown` unless another read already proved it. A late reply cannot resolve that read.

Grading policy version 2 includes these changes and the new check outcomes. Use `replay` to test earlier recordings with this policy. Use `grade` to update all saved grades together. The `report` command reads saved grades and calculates telemetry from the trace.

## Read the quality summary

The table starts with the fraction of graded trials that passed every check. The table column `passed` counts checks within one trial. An allowed failure still counts as a failure in both places. Gate settings control the exit status.

In JSON, `counts.passed` gives the overall result. Each entry in `quality` groups selected trials by case, configuration, harness, model, mode and grader revision. Only the latest attempt of each trial counts. The attempt must have completed with a grade and no grader setup errors. A group with no complete grades has no entry. Check coverage before comparing results.

- `quality[].passed` gives the number of trials that passed every check and the number with complete grades.
- `quality[].checks[].passed` uses only trials that ran that check. Each ratio has a `value` and a `denominator`.
- Match each ID in `failed_trials` to `rows[].id` to find the evidence and diagnostics. Several checks can fail on the same trial.
- Each row includes the full `grader_revision` and individual quality results in `checks`. A partial grade can have individual results even when the summary excludes the trial.

See the [example report](../examples/report.example.json) and the [review guide](error-analysis.md).

## Quality coverage

Without `gates.quality.pass`, all selected modes must pass unless listed in `gates.quality.allowFailure`. With `pass`, only listed modes must pass their assertions. A mode listed in both must pass. Every selected trial must still complete and have a grade free of setup errors.

The `pass` list must contain at least one mode. Each listed mode must occur in the full suite after applying each case's `modes` setting and before filtering. The runner checks this when planning, before recording, and when evaluating saved or overridden gates.

With a `pass` list, JSON reports include `gates.skipped_modes` and the table names any skipped requirements. By default a filter may omit some listed modes if it selects at least one. Set `gates.quality.requireAllModes: true` alongside `pass` to require at least one selected trial for every listed mode. This checks coverage by mode across the selection, so you can still narrow the cases or repeats.

If the selection falls short, the report keeps the trial outcomes, sets `gates.met` to `false` and includes a `quality:coverage` result with `reason: "missing_modes"`. The CLI exits `2`. Use `replay` to apply the current suite's policy in CI. The `report` command uses the policy saved by `record` or `grade`.

## Interpret effort

The JSON report lists the outcome and relative evidence path for each trial, then the paired comparisons and gate decisions. [Example report](../examples/report.example.json)

You can regrade and inspect a single mode. Comparing two modes requires both grades to have the same grader fingerprint. If they differ, the report keeps the individual results and marks the pair with `reason: "grader_mismatch"` and `observation: false`. It withholds check differences and effort deltas and exits `2`, even when the baseline may fail.

Run `acp-evals grade suite.mjs --results dir` without a mode filter to regrade both modes together. The fingerprint covers the grading policy version, check names, function source and the suite’s `graderRevision`. Change `graderRevision` when you change an imported helper or a captured value.

Tool observations and provider usage have different coverage. An absent token count or bill is `null`. A reported zero remains `0`. Effort deltas use treatment minus baseline for comparable passing arms. `treatment_cost_per_success` includes spending on failed attempts. A single pair gives one observation.

`rows[].effort.cost` gives the cost of the latest attempt. Each entry in `rows[].attempts` gives the attempt number, execution status, cost and its source, and `grade_passed`. For selected trials, `grade_passed` is `true` for a passing saved grade, `false` for a saved grade that failed, or `null` when the saved grade is unavailable. Use this field to find the cost of a passing attempt. Other rows have `grade_passed: null`.

`rows[].effort.total_cost` includes all started attempts for that trial, including failures and retries after a change to the trial settings. The top-level `total_cost` covers the selected trials in the current result directory.

Each total lists available amounts by currency in `entries` and counts attempts with unknown cost in `attempts_without_cost`. `value` gives a single sum when every started attempt has cost data in one shared currency. Otherwise it is `null`. The text report shows the amounts by currency and the number of attempts with unknown cost. An attempt that stops before its adapter reports final usage can have a partial amount.

The table shows each trial's tool call count under `calls`. A missing count appears as `unknown`. The `Δ calls` column shows the treatment count minus the baseline count. If the baseline uses 3 calls and the treatment uses 5, the treatment row shows `5` and `+2`. Equal counts give `0`. A dash (`—`) means the comparison is unavailable.

`readTelemetry(result).peak_context_used.value` is the maximum reported `usage_update.used` for that attempt, in tokens. The adapter can miss a peak between updates. The final snapshot stays in `context.used`. Compaction can make the final reading smaller. Each report row includes the latest peak under `effort.peak_context_used` and the peak for each attempt under `attempts`. A missing reading is `null`.

Run `acp-evals report revised/ --baseline current/ --mode explicit` to compare two saved skill revisions. Record each revision in its own directory with the same suite, cases, repeats, fixtures, grader, and harness settings. The report pairs each selected revised trial with its original trial in the same mode. Read `comparisons.pairs[].effort.peak_context_used.delta` for the difference in tokens. A negative value means the revised run used less context at its observed peak. A failed trial or a missing reading gives a null delta.

Old recordings report peaks from their saved events. To pair different revisions recorded with an older runner, run `acp-evals grade suite.mjs --results dir` on each directory with its original instructions, fixtures, settings, and ACP client version. Use the same graders and filters for both. This offline step verifies the original execution fingerprint and adds the shared settings fingerprint to the bound grade.

To estimate cost from saved usage, pass `--prices rates.json` to `report` or `replay`. The following is an illustrative rate card. Replace the model key, rates, source, and date with those for your evaluation. A reported provider amount takes precedence. Mixed currencies remain separate entries.

```json
{
  "source": "example contract",
  "date": "2026-12-01",
  "currency": "EUR",
  "per": 1000000,
  "models": { "exact-model-id": { "input": 1, "output": 4, "cached": 0.2 } }
}
```

## Verify a source checkout

Run `npm ci`, then `npm test` for the committed model recordings, `npm run test:framework` for the runner and packed CLI, and `npm run check:types` for the JavaScript and JSDoc contracts. The framework suite uses a local ACP peer for transport checks. It does not evaluate model behavior.
