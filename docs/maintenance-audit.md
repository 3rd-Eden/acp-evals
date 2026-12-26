# Maintenance audit, 7 December 2026

> Historical review. The examples, commands and findings refer to the earlier checkout. See the [v3 reference](reference.md) for current behavior.

The audited prototype has one trial execution path. A caller awaits `runTrial(options)` for one model or `runSuite(suite, options)` for a matrix. The same runner handles cancellation and deadlines in both cases.

| Responsibility | Owner after cleanup | Eval-specific code we keep |
|---|---|---|
| Commands, parsing, help and usage errors | Commander | Four commands, the supported filters, and exit statuses |
| Progress output and reporter plugins | Consola | Map suite and trial events to log records and attach the structured event |
| Human summary tables | cli-table3 | The columns, evidence paths, and assertion diagnostics |
| Process execution and raw file redirection | Execa and acpx | Select the harness and model, save evidence, and decide whether the trial completed |
| Child process discovery | pidtree | Signal only the owned processes, including the POSIX process group when listing is unavailable |
| Concurrency | p-limit | Set global and per-harness caps and stop launching trials when interrupted |
| Schema validation | Zod | Describe suites, configurations, filters, checks, gates and prices |
| Directory enumeration | @nodelib/fs.walk | Input exclusions, symlink containment, and the ordering of historical fingerprints |
| Transcript framing and atomic result-file writes | split2 and write-file-atomic | Interpret the ACP events and decide which artifacts to commit |

The runtime comprised 2,409 physical lines before the first cleanup, 2,329 after it, and 2,112 after the second pass. These counts include every top-level runtime JavaScript module, comments, and blank lines. They exclude third-party packages, example suites, and tests. The CLI went from 257 to 179 lines in this pass. Its remaining work includes loading the requested suite, executing or regrading selected trials, writing their results, and returning their gate status.

## What was deleted

- The blocking runner, its alternate method name, and the sync-only configuration restrictions.
- The bespoke CLI parser and static help. Commander now rejects flags that belong to a different subcommand.
- The terminal control sequences, TTY state, and reporter fan-out. A CLI reporter plugin implements Consola’s `log(record)` interface.
- Separate tree enumeration code in staging, fingerprinting, and grading. A case hashes its instruction source once per plan, across all modes, repeats, and configurations.
- The alternate grader descriptor, check ID and mutation flags, duplicate-ID bookkeeping, and second grader fingerprint algorithm. Each named function owns one assertion. Each assertion still receives a disposable workspace.
- The extra write of `gates.json`. New suites store gates in their manifest. Replay still understands the earlier separate file.

## Why the subprocess still exists

A local peer completed a trial through the public `acpx/runtime` API in version 0.23.0. Two additional trials exposed gaps that matter to an evaluator. An adapter that wrote partial JSON and exited appeared as a disconnect in the runtime’s decoded message hook. The partial bytes were missing. Cancelling a hanging peer left its descendant alive after runtime shutdown. The probe explicitly terminated the leftover process. Execa retains raw stdout and stderr, and the timeout test checks that the evaluator terminates the owned subtree while an unrelated process stays alive.

## Verification

All 35 tests passed on macOS arm64 with Node 22.13.0, 24.9.0, and 26.14.0. Linux and Windows process-tree execution remain unverified. The offline suite exercises the packed CLI, real ACP negotiation, concurrent runs, interruption and resume, reporter failures, and saved-result grading. Three pre- and post-migration plans matched, including a nested skill fixture with symlinks and excluded directories. JSON reports matched for three archived result directories. Seven recorded model trials reproduced their original grades, observed tool calls, and artifact assertions with zero new inference calls. The skills project’s delivery grader also passed all eleven assertions against the replayed generator output. See [the recorded trials](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/docs/verification/README.md).

The remaining report code computes evaluator outcomes. For example, an absent arm can fail its artifact assertion and still meet the suite’s quality gate. A missing token count stays unknown. A setup failure makes the result incomplete. A presentation dependency receives those outcomes after the evaluator has determined them.
