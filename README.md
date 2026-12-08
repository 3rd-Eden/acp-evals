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

Both Grok 4.7 runs computed the correct total. The baseline wrote `Total: 42`. In the discovery run, Grok read the staged `SKILL.md` and wrote the required `total 42`. The table shows **1/2** checks passing for the baseline and **2/2** for discovery. The suite allows the baseline failure, so this replay exits `0`. It uses the saved model turns and needs no credentials. [Recorded suite](examples/snapshots/grok-4.7/skill.eval.mjs)

## Record your own comparison

This package is unpublished. Run `npm pack` in this checkout, then install the tarball in your project with `npm install --save-dev /path/to/acp-evals-0.0.0.tgz`. The harness is the program that runs the model and exposes its tools over ACP.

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
