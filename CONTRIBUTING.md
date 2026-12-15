# Contribute to acp-evals

Use Node.js 22.13 or later. From the repository root, install the locked dependencies and run the checks.

```sh
npm ci
npm test
npm run test:framework
npm run check:types
```

- `npm test` replays the four [archived trials](docs/verification/README.md) and checks how the runner handles invalid evidence.
- `npm run test:framework` tests the runner and the packed CLI. It uses a local ACP peer for transport checks. It does not evaluate model behavior.
- `npm run check:types` checks the JavaScript and JSDoc contracts.

## Replay the README example from source

```sh
node cli.mjs replay examples/snapshots/grok-4.7/skill.eval.mjs \
  --recordings examples/snapshots/grok-4.7/skill
```

Expect one of two trials to pass all checks. The suite allows the baseline to fail the format check.

## Test a local package

Run `npm pack` in this checkout. From a separate project, run `npm install --save-dev /path/to/acp-evals-2.0.0.tgz` with the path to the archive. Follow the [quick start](README.md#quick-start) to check the installed CLI and recordings.
