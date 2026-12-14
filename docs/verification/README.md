# Live verification, 7 December 2026

Grok 4.7 through Cursor ACP completed the three skill arms and the two project-policy arms below. Each comparison used the same user task, configuration and fixtures within its case. Each arm ran once. The skill and receipt results came from two suite executions. We replayed all five transcripts and artifacts offline with the checks in use on 7 December 2026. The table and [recorded observations](2026-12-07.json) show those original verdicts.

| Case and mode | Actual output | Tool evidence | Verdict |
|---|---|---|---|
| Summary without skill | Final line was `Total: 42` | 3 calls | Correct sum. Required format failed. |
| Summary with explicit skill | Final line was `total 42` | 4 calls, including a completed read of the staged SKILL.md | Both assertions passed. |
| Summary with discovery | Final line was `total 42` | 5 calls, including a completed read of the staged SKILL.md | Both assertions passed with the original prompt. |
| Receipt without AGENTS.md | Reply ended in `UNCONFIGURED` | 3 calls | Expected baseline failure on exact receipt. |
| Receipt with AGENTS.md | Entire reply was `cedar-8417 \| ready` | 0 visible calls | Exact receipt passed. The file was the only supplied source of that value. |

The summary assertions compared the output with the original held-out table and checked for a completed edit or execution. The activation check independently matched a completed read of the exact skill path. Grok exposed no comparable token totals or billed amount for these trials. Elapsed time and tool counts appear separately in the JSON record.

## The project's authoring skill

In a separate Codex ACP comparison, gpt-6.2-sol received the project's writing-tests and delivery-counts notes. Both generated skills failed the opening checker without the authoring skill. Both passed when the prompt explicitly requested it. Both generated counters passed all eleven held-out behavioral checks. The explicit trial used 18 tool calls and 145.76 seconds. The baseline used 10 calls and 88.01 seconds. This trial supports the improvement in the generated openings. It also shows increased work for that result. The authoring comparison preceded the workspace isolation fix. The checkout includes its case and graders under skills/agent-skills/evals.

## Invalid and incomplete runs

One earlier Grok baseline navigated from its working directory into a sibling trial, opened the candidate SKILL.md, and inspected saved grading data. We discarded that comparison. Model processes now start in opaque directories outside the results tree. A completed tool operation targeting a known evaluator path invalidates the run. A harness with unrestricted filesystem access can still make unreported reads. Experiments needing enforced isolation require filesystem restrictions supplied by the harness or host.

A separate release-list baseline exited with acpx status 5 after a permission denial, although it produced a file. It was ineligible for a grade. The exact-receipt case supplies the usable AGENTS.md comparison. In an earlier Codex cheap-model run, gpt-6-luna completed the prompt but produced no requested files, and the artifact checks failed.

The native Grok adapter negotiated ACP v1 on this host. Session creation failed when the sandbox denied its background Unix socket. The completed Grok evidence above used Cursor ACP. Automatic approval review blocked a further Cursor run involving external transmission of the fixture. The public example defaults to the native Grok adapter.

## Reproduce

From the package checkout, run `npm ci` and `npm test` to replay the four distributed recordings. The archive includes the two receipt trials and the absent and discovery skill trials. The explicit skill result in the table comes from the original live run. [Archived recordings](../../examples/snapshots/grok-4.7/provenance.json)

The current summary suite has five checks. On replay, the baseline fails only the check for the format of the last line. Discovery passes all five checks.

To run the five trials in the table with the current checks, configure the adapter and model. Use a new output directory.

```sh
npm run eval -- --case summarize --case receipt --out results/instructions
```

Without the two `--case` filters, the suite runs six trials by default. The added `headers` trial asks for the CSV header with the summary skill available in discovery mode.
