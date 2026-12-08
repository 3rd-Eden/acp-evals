# Reference

## CLI

Run `npx acp-evals <command> --help` for accepted flags. A suite path names a trusted local ES module exporting a suite object as `suite` or `default`.

| Command | Starts a model? | Result |
|---|---|---|
| `plan suite.mjs` | No | Prints the selected trials and the maximum trial count. |
| `record suite.mjs --out dir` | Yes, for new attempts | Captures model turns, grades them, and writes suite and report files. `run` is an alias. |
| `replay suite.mjs --recordings dir` | No | Verifies the source, grades a disposable copy, and prints the report. Use this in CI. |
| `grade suite.mjs --results dir` | No | Updates the grades and report **in place**. |
| `report dir --format json` | No | Reads saved grades and emits a report on stdout. |
| `report revised --baseline current` | No | Compares the same cases and activation modes across two instruction revisions. |

Select trials with `--case`, `--configuration`, `--harness`, `--model`, `--mode`, or `--repeat`. Repeat a flag to select multiple values. Different flags narrow the selection together. When capturing a subset, pass the same selection to replay.

`record --concurrency 2` permits two simultaneous trials. An existing output root resumes eligible work and reuses matching finished attempts. Use a fresh directory to sample the same configuration again. Recording and in-place grading claim the output directory using `.suite.lock`. If a process was killed and left its lock behind, check the PID in the file before removing it. `record --reporter ./progress.mjs` loads an additional Consola reporter with a synchronous `log(record)` method. Its `record.event` contains structured progress. Progress goes to stderr.

| Exit | Meaning |
|---|---|
| `0` | Selected gates passed, or planning succeeded. |
| `1` | A quality or efficiency gate failed. |
| `2` | Invalid input, missing or changed evidence, an unfinished trial, or a grader or reporter error. |
| `130` | A live run received SIGINT. |

## JavaScript API

Import these names from `acp-evals`. Paths named `result` refer to **one trial attempt**. `resultRoot` and `recordings` refer to the **suite directory** containing `suite.json`.

| Call | What the caller gets |
|---|---|
| `planSuite(suite, { resultRoot, filter })` | Validated trial matrix without an adapter launch. |
| `await runSuite(suite, { resultRoot, concurrency, signal, observer })` | Persisted suite manifest and attempt outcomes. `harnessConcurrency` can cap concurrency per harness. |
| `await replaySuite(suite, { recordings, filter, prices })` | Report from applying the current checks to a copy of the saved suite. |
| `buildReport(resultRoot, { filter, prices, gates, baseline })` | Structured counts, rows, comparisons, gate decisions, and observer errors for saved grades. Set `baseline` to an earlier result directory to compare the same activation mode. |
| `await runTrial(options)` | One attempt’s run metadata. Supply `task`, `prompt`, `mode`, `model`, `harness`, and a fresh `result` path. Inspect `terminal_status` and `process_exit` before grading. |
| `await gradeTrial(result, checks, { revision })` | Grade bound to the verified recording, also written to `grade.json`. |
| `inspectGrade(result, checks, { revision })` | Saved grade with a `stale` flag. |
| `graderRevision(checks, revision)` | Fingerprint of the named check functions and optional external revision. |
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

## Interpret effort

The JSON report lists the outcome and relative evidence path for each trial, then the paired comparisons and gate decisions. [Example report](../examples/report.example.json)

Tool observations and provider usage have different coverage. An absent token count or bill is `null`. A reported zero remains `0`. Effort deltas use treatment minus baseline for comparable passing arms. `treatment_cost_per_success` includes spending on failed attempts. A single pair gives one observation.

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
