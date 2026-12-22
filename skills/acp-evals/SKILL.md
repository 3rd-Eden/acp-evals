---
name: acp-evals
description: Plan, replay, or diagnose ACP agent evaluations with acp-evals. Use for trial selection, prompt iteration, conversation checks and recording costs. Skip ordinary edits to the task under test.
---

Use the installed acp-evals CLI and trusted local suites. Suite modules and checks execute code. Check them for side effects before loading them. Stay offline unless the user explicitly requests a recording. Apply the same rule to retries and workers.

1. Run `acp-evals plan suite.mjs --baseline results --format json`. Report reusable, stale, missing and blocked trials. Give the proposed session and prompt counts. Keep costs by currency and list unknowns. These estimates cannot predict a subscription limit.
2. For a check change, use `acp-evals replay suite.mjs --recordings results`. Keep the original grades. For a prompt edit, use `acp-evals iterate suite.mjs --baseline results --case edit --model gpt-6-luna --mode absent`. This replays compatible evidence or previews the gap. It selects repeat 1 by default. Choose a model and mode from the plan.
3. For a correction, use one case with `turns: [{ prompt: 'Draft a note.' }, { prompt: 'Change the date to Friday.' }]` in place of `prompt`. Check the first reply, later correction and tool calls through `checks: { correction: ({ turns }) => ... }`. Only the final workspace is available. A changed turn needs a fresh conversation to test the new behavior.
4. Only for an explicit recording request, add `--record --out NEW_DIR` to the scoped iteration. Keep the directory outside results. Review iteration.json and the grader revisions. Treat this as development evidence. For an explicitly requested acceptance run, use `acp-evals record suite.mjs --out DIR` with the approved filters. Use matching cases on Luna and Astra when both are configured. Never expand a single trial into an acceptance run.

Report failed checks, setup errors and missing evidence separately. A preview gives no verdict on new behavior.
