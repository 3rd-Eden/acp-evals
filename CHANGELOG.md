# acp-evals

## 3.0.1

### Patch Changes

- adbc9fb: Declare the MIT license in the package metadata and include the license text in the npm archive.

## 3.0.0

### Major Changes

- Write a scenario once and run it across the agents you configure. Compare results with and without a skill or an `AGENTS.md` file.
- Replay saved trials by default. Use `--plan` to see which trials need a recording and `--live` to allow new sessions. Set limits per agent and across a delegated task.
- Use the same evidence for built-in and custom scores. Register reusable verifiers to test generated files in isolation.

The v3 runner uses `*.acp-evals.mjs` and `acp-evals.config.mjs`. Keep your v2 checkout and recordings while you [migrate existing checks](https://github.com/3rd-Eden/acp-evals/blob/v3.0.0/docs/authoring.md#migrate-existing-checks).
