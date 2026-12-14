# acp-evals

Does a coding agent do better with your skill or `AGENTS.md`? Give it the same task with and without the instructions. `acp-evals` runs the model through the Agent Client Protocol (ACP), records its tool calls and final workspace, and grades each attempt. When both attempts pass, you can also compare the work they took.

Live runs keep eval recordings and request temporary sessions on supported harnesses. The [harness settings](docs/reference.md) describe the storage used for each adapter and Gemini authentication mode.

## Replay a real result

From the package checkout, using Node.js 22.13 or later, run the bundled skill comparison.

```sh
npm ci
node cli.mjs replay examples/snapshots/grok-4.7/skill.eval.mjs \
  --recordings examples/snapshots/grok-4.7/skill
```

Both Grok 4.7 runs preserved the input and wrote the correct component counts and total. ACP recorded an edit to `summary.txt` in each run. The baseline passed **4/5** checks. Only the format failed with `Total: 42`. In discovery, Grok read the staged `SKILL.md` and wrote `total 42`, passing **5/5**. The [recorded suite](examples/snapshots/grok-4.7/skill.eval.mjs) allows the baseline failure, so replay exits `0`. It needs no credentials.

The [combined suite](examples/instructions.eval.mjs) now plans six trials. The new trial asks for CSV headers with the skill available. The [original five trials](docs/verification/README.md) used the earlier checks. The archive contains four of those trials.

The report shows that **1/2 graded trials passed all checks**. The gate permits the baseline failure. [Review the evidence and turn a failure into a regression test](docs/error-analysis.md).

## Record your own comparison

To test this version before publication, run `npm pack` in this checkout. Install the package in your project with `npm install --save-dev /path/to/acp-evals-2.0.0.tgz`. The harness is the program that runs the model and exposes its tools over ACP.

For a first run, save this as `suite.mjs`. The bundled receipt case asks for a release receipt whose exact text appears only in its `AGENTS.md` fixture.

```js
import { suite as receipt } from 'acp-evals/examples/receipt';

export const suite = receipt([{
  id: 'target',
  harness: process.env.HARNESS,
  model: process.env.MODEL,
  agentCommand: process.env.AGENT_COMMAND,
}]);
```

Set `HARNESS` and `MODEL` in your shell. For example, `HARNESS=cursor` runs `cursor-agent acp`. It needs an installed, signed-in Cursor CLI and a model ID available to your account. Set `AGENT_COMMAND` for a custom adapter.

```sh
npx acp-evals plan suite.mjs
npx acp-evals record suite.mjs --out evals/receipt-v1
npx acp-evals replay suite.mjs --recordings evals/receipt-v1
```

Planning lists two trials without spending model credit. Recording starts two agent sessions, one without the policy and one with it. Each session can make multiple model requests. Review and commit the suite, its fixtures, and the recording directory together. Run `replay` in CI to apply current assertions to that evidence. Changing the task, instructions, or model requires a fresh recording.

Live Codex trials through the official Codex ACP adapter are ephemeral by default. Keep the directory passed to `--out` for replay.

[Write cases and assertions](docs/authoring.md) · [CLI and JavaScript API](docs/reference.md) · [What the recorded runs established](docs/verification/README.md)
