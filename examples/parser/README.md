# Test a receipt and a query parser

A parser can pass a source check and still drop a repeated tag. Plan this example with Node.js 22.13 or later. Start in your project and use the example included in the package.

```sh
npm install -D acp-evals
npx acp-evals release --cwd node_modules/acp-evals/examples/parser --plan
npx acp-evals cleanup --cwd node_modules/acp-evals/examples/parser --plan
npx acp-evals lookup --cwd node_modules/acp-evals/examples/parser --plan
npx acp-evals cleanup --cwd node_modules/acp-evals/examples/parser --condition discovery --repeat 1 --plan
```

A plan imports the project. It starts no agents or verifiers.

| Case | Trials | What the scores check |
| --- | ---: | --- |
| [Release](evals/release.acp-evals.mjs) | 2 | A regular `receipt.md` exists. All other files stay unchanged. Review the version separately. |
| [Cleanup](skills/simplify-query/evals/parser.acp-evals.mjs) | 12 | Only `tags.mjs` can change. Check the source, syntax and sale tags. Require a skill read when the skill is present. |
| Lookup | 4 | The files stay unchanged. The agent bypasses the skill. The parser still works. Review the answer separately. |

Each parser case runs twice per agent. Cleanup compares an absent skill, discovery and an explicit request. Lookup tests discovery alone. A bypass needs complete evidence of file reads. Set `completeReadCoverage` only for an adapter that supplies that evidence.

The [config](acp-evals.config.mjs) uses placeholder commands and models. The task limit is ten sessions. Astra can use four. All 18 trials together exceed those limits. The last command selects two trials. To use your own targets, copy the example to a separate project and [configure your adapters](../../docs/authoring.md#choose-a-harness-and-model).

## Why run the hidden check?

The [source score](skills/simplify-query/evals/scores.mjs) looks for text. Both `get('tag')` and `getAll('tag')` can pass it. The first drops repeated values. The [hidden check](skills/simplify-query/evals/checks/parser-check.mjs) tests duplicates, order, decoding and the sale filter. The [verifiers](verifiers.mjs) check syntax separately and share one process result for the exit code and completion line. A program can print that line itself. See [verification permissions](../../docs/reference.md#verifiers).

This example adapts the cleanup and lookup tasks from [Visionairy](https://github.com/3rd-Eden/visionairy) with an original skill, prompts and fixture. The plans show the work requested. They contain no model results.
