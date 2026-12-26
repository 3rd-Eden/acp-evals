# Contribute to acp-evals

Use Node.js 22.13 or later. Run these checks from the repository root.

```sh
npm ci
npm run check:types
npm test
npm run eval
```

- `check:types` checks the configured JavaScript and JSDoc contracts.
- `npm test` exercises the framework, packed CLI and local ACP peers. `npm run test:framework` runs the same suite. Docker tests require the opt-in below.
- `npm run eval` replays the passing chapter and receipt trials. [Inspect both controls](docs/verification/README.md) separately. Each complete pair exits 1 because its control fails a requirement.

These checks need no provider account. Keep model work separate from framework tests. Protect recordings and credentials. Review the [v3 design and acceptance criteria](docs/v3-rfc.md#what-must-be-proven-before-release) before changing an API. Include a reversible migration fixture and compare behavior through the public entry points.

## Test the packed release

Install the tarball in a fresh project. Run the same [consumer commands](README.md) that a package user runs.

```sh
consumer=$(mktemp -d)
archive=$(npm pack --silent --pack-destination "$consumer")
(
  cd "$consumer" || exit 1
  npm init -y
  npm install -D "./$archive"
  npx acp-evals demo --condition discovery
  npx acp-evals demo receipt --condition present
  npx acp-evals cleanup --cwd node_modules/acp-evals/examples/parser --plan
)
```

Expect one passing trial in each replay and 12 cleanup trials in the plan. The parser example uses placeholder adapters. The [authoring guide](docs/authoring.md) explains how to set up a project.

## Record the scripted chapter example

Use a clean checkout with no prior private state under `examples/replay`. Review [the local peer](test-support/reel.mjs) and [input provenance](examples/replay/reel-e0f8.json). The first command permits two local sessions. It exits 1 because the control uses a comma before milliseconds. Continue with the export after checking that failure.

```sh
PATH="$PWD/test-support:$PATH" RECORD_REEL=1 node cli.mjs chapters --cwd examples/replay --live --max-sessions 2
node cli.mjs export chapters --cwd examples/replay --preview
node cli.mjs export chapters --cwd examples/replay --out copy.acp-bundle
node cli.mjs inspect examples/replay/copy.acp-bundle
```

Compare both `chapters.vtt` files and the tool calls. IDs and timings can differ. Keep the approved bundle intact. A scripted run tests recording and replay only.

## Exercise Docker verification

Use the [pinned image and local socket](docs/reference.md#docker-setup). After installing the image, run `npm run test:docker`. To isolate the parser exercise, run the command below.

```sh
ACP_EVALS_TEST_DOCKER=1 node --test test/v3/parser.test.mjs
```

It uses temporary projects and a scripted peer. Check that the hidden test rejects a parser that loses duplicate sale tags. A score-only change should reuse both the recording and matching verification receipts.
