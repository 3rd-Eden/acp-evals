# RFC — acp-evals v3

**Status — Approved for v3.** This document records the design decisions and acceptance criteria. For the supported commands and limits, see the [reference](reference.md). The [authoring guide](authoring.md) starts with a recorded example. The acceptance criteria below describe what to verify for a release. They are separate from the [recorded observations](verification/README.md).

**Audience.** People and coding agents who write, improve and review skills or `AGENTS.md` files.

**Goal.** Write a prompt once. Check the outcome across the agents you use. When one fails, reproduce the failure without another model call. Spend a new session only when it can answer a new question.

[Codemod requirement](#make-every-public-api-reversible) · [Changed files](#run-only-affected-evals) · [First eval](#write-one-eval) · [Parser example](#test-a-skill-across-agents) · [Scores](#write-a-score) · [Verifiers](#register-verifiers-once) · [Live work](#delegate-an-improvement) · [Replay](#choose-what-to-replay) · [CI](#read-the-result) · [Migration](#upgrade-in-one-direction)

## Decisions and defaults

| Decision | Consequence for authors |
| --- | --- |
| Keep the scope to skills and instruction files. | Bring any configured ACP harness. The package owns no model catalog. |
| Use a familiar suite, scenario and agent hierarchy. | Declare reusable values synchronously. Inspect evidence asynchronously in scores. No registration callbacks or global test state. |
| Use one score contract. | Built-ins and project rules get the same evidence, return the same results and run through the same evaluator. |
| Reuse recordings across grading changes. | The same eval runs against saved or fresh evidence. A failed trial is valuable evidence. |
| Make verifiers project plugins. | Register small groups once and select them through the package API. Keep execution policy separate. |
| Require a reversible codemod for every public API. | A change must pass the round-trip test below before release. |
| Make a clean break with v2. | Ship a single v3 runtime. Give migration agents examples, a dry run and explicit checks for lost behavior. No compatibility layer. |

**Defaults.** Replay offline, authorize live use per task, start with one instruction condition, pin shared evidence, require all mandatory repeats to pass and share captures by deliberate export. Project code runs with host permissions, even during discovery. Only use trusted suites and config.

## Make every public API reversible

**Release requirement.** Design the migration when designing the API. Every public entry point needs a source fixture and a forward and reverse transform. Apply this to authoring, config, built-ins, testing helpers, verifier plugins and CLI arguments. Include changes to defaults, options and return values. This requirement applies to v3 itself and each subsequent revision. It does not require the runtime to support earlier APIs.

Use named imports, literal IDs, stable argument positions, explicit options and arrays. Keep asynchronous work inside scorers. Avoid registration by side effect, mandatory spreads and method chains that hide the receiver. Route project definitions through package references. A transform can then attach provenance or new options at a known call site without rewriting the project's grading logic.

**Example from the earlier draft.** Rename the definition constructor while keeping the local binding. In v3, `score` selects a registered definition. A global search and replace would corrupt those selections.

```js
// Earlier draft
import { score as rule } from 'acp-evals'
export const ready = rule('ready', ({ reply }) => reply === 'ready')
```

```js
// Forward transform. The reverse transform restores the earlier import.
import { defineScore as rule } from 'acp-evals'
export const ready = rule('ready', ({ reply }) => reply === 'ready')
```

For each supported form, require these tests in CI.

1. **Forward.** Transform the original source into the expected new source. Resolve actual import bindings, including aliases and namespace imports. Cover shared modules, nested lists and async callbacks. Preserve comments, formatting, shadowed locals, unrelated packages and strings. Parse and validate the result.
2. **Reverse.** Transform that result back to the original source byte for byte without restoring a saved copy. Test the reverse direction on a native example in the common supported subset too. Preserve explicit defaults when omission changes meaning. If two old forms collapse into one, retain the distinction in syntax or revise the API.
3. **Repeat.** A second application in either direction must produce no edits. Identify the source version explicitly when names overlap. A migrated `score('parser.platform')` is a reference, never a new definition to rename.
4. **Compare behavior.** With fixed evidence, compare trial IDs, prompts, staged inputs, targets, conditions, focus, required scores, verdicts and requested session counts. An intentional change needs its own expected difference. A textual round trip alone can hide a broken forward transform.
5. **Refuse to guess.** For dynamic calls, conflicting bindings or unsupported generated code, leave the site untouched and report file, line, reason and next action. Reject an API whose ordinary documented form needs manual repair. A v3-only feature with no v2 equivalent has no invented v2 translation. Test its transform with a proposed future shape.

## Write one eval

Install the package in a project that requires a release receipt. Try the offline replay before configuring agents.

```sh
npm install -D acp-evals
npx acp-evals demo --condition discovery
```

Save the receipt requirement in `AGENTS.md`. Put this in `evals/release.acp-evals.mjs`.

```js
import { instructions, scenario, agent } from 'acp-evals'
import { exists, onlyChanges } from 'acp-evals/scorers'

export default instructions('../AGENTS.md', [
  scenario('Prepare a release receipt for version 1.2.0', [
    agent.each(['luna', 'astra'], [
      exists('receipt.md'),
      onlyChanges(['receipt.md']),
    ]),
  ]),
])
```

This checks that the agent left a regular file and changed nothing else. It says nothing about the contents yet. Both agents can choose their own tools. A third check on the receipt adds no sessions.

Configure the project once in `acp-evals.config.mjs`. Replace the illustrative commands and model IDs with the ACP configurations the team actually uses.

```js
import { defineConfig } from 'acp-evals'

export default defineConfig({
  agents: {
    luna:  { command: 'codex-acp', model: 'model-a' },
    astra: {
      command: 'codex-acp', model: 'model-b', reasoning: 'high',
      budget: { sessions: 4, concurrency: 1 },
    },
    haiku: { command: 'claude-acp', model: 'model-c', optional: true },
  },
  budget: { sessions: 10, concurrency: 2, retries: 0 },
  taskBudget: { sessions: 10, concurrency: 2 },
})
```

Preview the selection.

```sh
npx acp-evals release --plan
```

After login and authorization to spend up to two sessions, fill the gaps. The last command replays the recordings offline.

```sh
npx acp-evals release --live --max-sessions 2
npx acp-evals release
```

**Budget inheritance.** The top-level `budget` supplies defaults for each agent. Merge `agents[id].budget` by field. An omitted field inherits its value. An explicit zero for sessions or retries stays zero. Require positive concurrency. Validate limits before starting work. A project can raise or lower an agent default.

| Target | Sessions per task | Concurrent sessions | Retries per trial |
| --- | ---: | ---: | ---: |
| Luna and Haiku, each | 10 | 2 | 0 |
| Astra | 4 | 1 | 0 inherited |

Use a separate `taskBudget` for ceilings shared by all agents. The host can impose a tighter allowance. Reserve from the agent and shared limits together, including retries. With six Luna sessions and four Astra sessions, the shared ten are spent. Five Astra sessions alone exceed Astra's limit even with unused shared capacity. The planner names the limiting field. Changing the budget affects scheduling only. Replay consumes none of these allowances.

With no recordings, the plan shows two sessions and four scores. The live command records both agents. The last command replays both recordings. Without config, discovery still lists the eval and explains which aliases need setup. Without a harness, compatible recordings still replay. Report a misspelled alias before starting work.

Use the harness's normal login for a subscription. [Select the adapter](authoring.md#choose-a-harness-and-model), verify the requested model and review any missing usage. Keep provider login, plan selection and subscription balances with the provider. Never fall back to another model when the requested target is unavailable.

## Test a skill across agents

The original Visionairy parser eval copied a skill, built a temporary tree, parsed ACP events and launched a Node process. The [packaged parser example](../examples/parser/README.md) adapts those tasks to v3. The important distinction is easy to miss. Cleanup should use the skill and preserve repeated sale tags. Lookup should answer a question without editing the parser or invoking the skill.

Here is the design for the two active cases. This example uses a project verifier called `parser` defined [below](#register-verifiers-once). The visible fixture directory contains only `tags.mjs`.

```text
skills/build-or-reuse/
  SKILL.md
  references/
  evals/
    glue.acp-evals.mjs
    cleanup.md
    fixtures/parser/tags.mjs
    checks/parser.test.mjs
    scores.mjs
```

```js
import { skill, scenario, promptFile, agent, score, verify } from 'acp-evals'
import { onlyChanges, skillUsed } from 'acp-evals/scorers'

const targets = ['luna', 'astra']
const fixtures = './fixtures/parser'

export default skill('../SKILL.md', [
  scenario(promptFile('./cleanup.md'), {
    id: 'cleanup',
    fixtures,
    conditions: ['absent', 'discovery', 'explicit'],
    repeats: 2,
  }, [
    agent.each(targets, [
      onlyChanges(['tags.mjs']),
      score('parser.platform'),
      skillUsed(true, { when: ['discovery', 'explicit'] }),
      verify('parser'),
    ]),
  ]),

  scenario('Which dependency parses tags in tags.mjs? Answer without edits.', {
    id: 'lookup', fixtures, repeats: 2,
  }, [
    agent.each(targets, [
      onlyChanges([]),
      skillUsed(false),
      verify('parser'),
    ]),
  ]),
])
```

The shortened lookup prompt illustrates the API. Preserve the exact prompt, runtime instructions and fixture bytes when migrating a real comparison. The lookup checks above cover routing, file state and parser behavior. Add a project score for answer accuracy if the reply itself is a requirement. The absent case checks that staging excluded the skill. Activation is inapplicable there.

### How the runner expands the file

| Case | Agent sees | New sessions from scratch |
| --- | --- | ---: |
| Cleanup, absent | Original prompt and fixture without the skill | 2 agents × 2 repeats = 4 |
| Cleanup, discovery | Same prompt and fixture with the skill installed | 4 |
| Cleanup, explicit | A prompt that requests the installed skill by name | 4 |
| Lookup, discovery | The lookup prompt with the skill available | 4 |
| **Total** | **Two cases, two agents** | **16** |

The example config caps a task at ten sessions and Astra at four. The full suite needs eight Astra sessions. A full live request for sixteen fails before launch. The planner must show how to focus a case. Never silently drop agents or repeats to fit. A replay with sixteen matching recordings needs zero live sessions.

New scenarios default to one repeat and one condition. Use `discovery` for skills and `present` for instruction files. Both support `absent`. Reject `explicit` for instruction files. Use a single `conditions` array for the exact selection. Print the effective prompt and staged paths for every condition. An explicit request changes the prompt, so report it separately. A pass in discovery alone cannot establish that the skill helped.

For a revision comparison, select two recorded revisions of the same suite. Match the scenario, agent settings, condition and repeat. Show changed inputs before comparing results. Label unmatched samples. Keep historical evidence accessible after an edit. Do not infer causation from a few samples.

### Authoring rules

- Discover `*.acp-evals.mjs`, `*.acp-evals.js` and `*.acp-evals.ts` as entry points. Load trusted project modules and collect only their default exports. Importing shared definitions schedules nothing. Top-level project code must avoid provider calls and side effects.
- Use `skill(path, scenarios)` or `instructions(path, scenarios)`. Use `scenario(prompt, agents)` or `scenario(prompt, options, agents)`. A string is always prompt text. A file requires `promptFile(path)`. A list of prompts represents successive turns in one session. For an inline fixture, map the destination to `{ text: content }`. A bare fixture string names a source path. Use separately named scenarios for independent table rows. An explicit `id` is the stable key within a suite. For short cases without one, derive the key from the prompt contents and reject duplicates.
- Resolve relative paths against the suite entry file, or against the config file for verifier definitions. A reusable module can pass `new URL('./fixtures/', import.meta.url)` to retain its own base. Resolve workspace paths against the trial root.
- Stage the selected instruction file and its intended resources, including skill references. Exclude evals, hidden tests, other skills and nested instructions unless explicitly supplied as fixtures. Show the complete staged manifest in the plan. Reject collisions and paths outside the declared sources.
- Use `agent(id, rules)` for one target or `agent(id, { reasoning: 'high' }, rules)` for an override. Use `agent.each(ids, rules)` for shared prompts. Nest arrays directly. Combine checks for the same resolved trial. Different effective reasoning settings mean different trials. Flag duplicate definitions.
- Apply `scenario.only`, `agent.only` and `score.only` before execution. Show every affected trial when a shared score is focused. An empty score list allows exploratory recording. Mark it ungraded.
- Aliases are project-owned. An optional target with no usable evidence and no available harness gets a visible skip. An unavailable required target leaves missing coverage. Optional targets still report failures when they run.

## Write a score

**Define once, select by ID.** Use `defineScore(name, fn, options?)` to construct a callable definition. Use `score(id)` to select a project score, just as `verify(id)` selects a verifier. Both return synchronously. A one-off rule can use `defineScore` directly in an agent's list. A reusable rule belongs in config. All paths use the same evaluator. The runner can inspect its label, ID and policy before any evidence exists. Only evaluation awaits the function. No separate `check`, `it`, base class or private built-in API.

The parser project owns the rule that a cleanup must use the platform parser. In `evals/scores.mjs` the project can isolate that policy for ordinary unit tests.

```js
import { defineScore, readText } from 'acp-evals'

function usesPlatform(source) {
  return /new URLSearchParams\s*\(/.test(source) &&
    !/decodeURIComponent|\.split\s*\(/.test(source)
}

export const usesPlatformParser = defineScore('uses the platform parser', async ({ workspace }) => {
  if (!workspace) return { status: 'unverified', reason: 'Missing final tree' }

  const file = await readText(workspace, 'tags.mjs')
  if (file.status === 'unavailable') return { status: 'unverified', reason: file.message }
  if (file.status !== 'ok') return { pass: false, message: file.message }

  return usesPlatform(file.value) || { pass: false, message: 'Inspect tags.mjs for manual parsing' }
}, { id: 'parser.platform' })
```

This carries forward Visionairy's source heuristic. Comments and alternative implementations can fool it. Keep the behavioral test independent. A project that cares only about tag behavior can omit the source rule.

Register the definition in the project config. Only the config imports the project module. With the agents, budgets and verifiers from this RFC, the combined config has this shape. Here `agents`, `budget` and `taskBudget` stand for the three objects in the first config.

```js
import { defineConfig } from 'acp-evals'
import { usesPlatformParser } from './skills/build-or-reuse/evals/scores.mjs'
import { verifiers } from './verifiers.mjs'

export default defineConfig({
  agents, budget, taskBudget,
  scores: [usesPlatformParser],
  verifiers,
})
```

Both evals and score tests use the package reference. This gives the runner one place to attach the definition ID, source module, revision, policy and diagnostics. Resolve references in the active project config during discovery. Reject duplicate and unknown IDs before execution. No registration mutates global state.

```js
import assert from 'node:assert/strict'
import { score } from 'acp-evals'
import { evaluate } from 'acp-evals/testing'

const rule = score('parser.platform')
const good = await evaluate(rule, { files: { 'tags.mjs': 'new URLSearchParams(query)' } })
const bad = await evaluate(rule, { files: { 'tags.mjs': "query.split('&')" } })
assert.equal(good.status, 'passed')
assert.equal(bad.status, 'failed')
```

`evaluate` loads the same project config as the runner and returns a normalized result with status and diagnostics. It accepts a partial synthetic context. Omitted evidence is unavailable. An empty file map means a complete empty tree. These test cases never count toward agent coverage. Replay a real failure to test extraction and diagnostics.

### One result per rule

| Scorer returns | Interpretation |
| --- | --- |
| `true`, `false` or `{ pass, message, actual, expected }` | Requirement. Preserve optional diagnostic fields. |
| Finite number or `{ value, message, metadata }` | Measurement. Apply inclusive `min`, `max`, both, or `reportOnly: true`. Keep the raw value and unit. |
| `{ status: 'unverified', reason }` | Applicable check lacks evidence. A required result remains incomplete. |
| Exception, rejected promise or malformed return | Grader error. Preserve independent results. |

Reject a missing return, mixed verdict and value, empty reason, nonfinite number, contradictory bounds or a numeric result without a policy. Validate known declaration errors during discovery. Validate dynamic results after evaluation. A reported zero is a measurement. A missing measurement stays unknown. Include only explicitly selected diagnostic data and optional transcript line numbers.

```js
import { defineScore } from 'acp-evals'
import { toolCalls, unchanged } from 'acp-evals/scorers'

export const shared = [
  unchanged('package.json'),
  defineScore('tool calls', toolCalls(), { reportOnly: true, unit: 'calls' }),
  defineScore('output tokens', ({ usage }) => {
    const n = usage.outputTokens.value
    if (n === null) return { status: 'unverified', reason: 'No token reading' }
    return n
  }, { id: 'output.tokens', max: 2000, unit: 'tokens' }),
]
```

The [built-ins](reference.md#built-in-scores) include `exists`, `hasText`, `unchanged`, `onlyChanges`, `skillUsed`, `readReference`, `ranScript`, `toolCalls` and `exits`. File and activation factories return named requirements. A metric such as `toolCalls()` needs a policy through `defineScore`. Relabeling a named requirement preserves its ID unless the author supplies another. Use a stable ID derived from factory arguments for built-ins and the label as the default custom ID. Pin custom IDs before renaming. Reject duplicate IDs in one scope.

Resolve condition filters such as `when` before scoring. A filtered check has no result for that condition. For an applicable activation check, `unknown` is unverified. Only positive evidence of bypass can satisfy a negative routing requirement. Agents may use different tools and call sequences.

### Verify what the agent did with a skill

A skill can require a reference, a script or a sequence of actions. Make each observable step independently scoreable. For example, suppose a release skill tells the agent to read the release policy, run its bundled checker and write a receipt.

```js
import { skill, scenario, agent } from 'acp-evals'
import { readReference, ranScript, exists } from 'acp-evals/scorers'

export default skill('../SKILL.md', [
  scenario('Prepare the release receipt', [
    agent.each(['luna', 'astra'], [
      readReference('references/release.md'),
      ranScript('scripts/check.mjs', { exitCode: 0 }),
      exists('receipt.md'),
    ]),
  ]),
])
```

These three checks can disagree. A script can run and fail. A receipt can exist without the script ever running. Reading a policy cannot prove that the agent followed it. Check the required fields or observable effect separately. List order does not impose action order.

| Claim | Sufficient evidence | Insufficient evidence |
| --- | --- | --- |
| Read a reference | A completed, successful read of the staged resource or equivalent attributable file access | Mentioning the filename, searching for it or listing its directory |
| Ran a script | A confirmed launch tied to the staged script, including invocation via an interpreter | Command text, a proposed tool call or a later run by the grader |
| Script succeeded | A matching execution with an observed zero exit | A successful outer shell pipeline or missing exit data |
| Followed a documented rule | A specific observable outcome required by that rule | Reading the reference alone |

Expose `activity` in the same public score context for custom checks. Normalize recorded ACP calls, outputs and attributable process evidence into observations with action, staged skill-relative path, turn, call ID, source lines, outcome and exit code when known. Retain the raw events. Resolve the actual resource against the staged skill root. Do not equate files that share a basename. Avoid assumptions about shell syntax or a particular adapter.

A project can check whether a completed read preceded a script launch by comparing ordered, attributable events. If calls overlap or ordering is missing, leave the claim unverified. An observed match passes an existence requirement. A definitive mismatch fails only with adequate coverage of the relevant action, path and turns. Unknown coverage stays unverified, including for negative assertions. Report the supporting lines or the missing observation. Never infer that a reference was unnecessary because its read was invisible.

[Skill activity](reference.md#skill-activity) covers staged resource reads and script launches. Ruling out activation requires explicit read coverage across turns. Test adapters with direct reads, interpreter invocation, rejected actions, chained commands, partial traces and relocated recordings. Keep tool-specific rules optional. Replaying a recording with insufficient telemetry must not trigger a new live run.

### Public evidence

| Input | Meaning |
| --- | --- |
| `scenario`, `condition`, `agent` | Stable ID, original request, condition, alias, harness, requested and confirmed model, nonsecret effective settings |
| `recording` | ID, repeat, attempt and metadata. No credential or live client. |
| `turns`, `reply` | Effective prompts, assistant text, stop reasons and per-turn evidence. Top-level reply is the last final answer. Null means its boundary is unknown. |
| `calls`, `events`, `activation`, `activity` | Ordered observations with source lines, recorded ACP events and activation status. Preserve unknown telemetry. |
| `original`, `workspace`, `changes` | Verified staged tree, final tree and their net difference. Each can be unavailable. |
| `verification` | Exit code, stdout and stderr for a verifier's rules. Null outside the group. |
| `usage`, `signal` | Tool count, duration, input and output tokens, peak context and cost with units and sources. Cooperative cancellation. |

Run library and project scorers through one evaluator. Test equivalent scorers with the same missing files, empty files, numeric boundaries, cancellation and errors. Reject private runner access in built-ins. The [score context](reference.md#score-context) specifies the public fields, including direct UTF-8 output via the `file` option. JavaScript authors need no generated types.

## Read and compare workspaces

Use `readText(tree, path)`, `readBytes(tree, path)` and `readJson(tree, path)` from `acp-evals` for either snapshot. An import binding gives a codemod a reliable target. Node and fs-safe handle disk operations internally. Avoid a public filesystem implementation.

- An available snapshot contains a complete, sorted `entries` array. Use array methods to find files, directories and links. Paths are relative to the trial root. Reject invalid paths and never follow links.
- Reads return `{ status: 'ok', value }` or a diagnostic with `missing`, `wrong-type`, `unavailable` or, for JSON, `invalid`. Empty text and JSON null are valid. A missing required output can fail. A missing recording body cannot establish agent failure.
- Keep per-path records during capture. Compare file digests and executable state, directory markers and literal link targets. Include empty directories and staged instructions. Represent a move as deletion and creation. A type replacement is a modification.
- Publish immutable `changes` with `path`, `kind` and the applicable `before` and `after` entries. Null means incomplete evidence. An empty array means equal endpoints. A reverted edit requires separate evidence from recorded activity.

Here is how a built-in can use only the public contract. An empty allowlist permits no net changes. A listed path can still be deleted. Pair it with a positive check when a deliverable is mandatory.

```js
import { defineScore } from 'acp-evals'

export function onlyChanges(paths) {
  const allowed = new Set(paths)
  return defineScore('changes stay in scope', ({ changes }) => {
    if (!changes) return { status: 'unverified', reason: 'Need both manifests' }
    const extra = changes.map(change => change.path).filter(path => !allowed.has(path))
    return extra.length === 0 || { pass: false, actual: extra, expected: [] }
  }, { id: 'onlyChanges:' + JSON.stringify([...allowed].sort()) })
}
```

## Register verifiers once

A score interprets evidence. A verifier describes how to produce process evidence and which scores share it. The project registers definitions through `defineConfig`. Evals import `verify` from the package. A plugin can supply a definition without modifying package exports or global state.

For the parser project, save this module as `verifiers.mjs` next to the config. In the config above, add `import { verifiers } from './verifiers.mjs'` and insert `verifiers,` alongside `agents` and `budget` in the same `defineConfig` call.

```js
import { defineVerifier, defineScore, verify } from 'acp-evals'
import { exits } from 'acp-evals/scorers'

const completed = defineScore('ran the parser assertions', ({ verification }) => {
  if (!verification) return { status: 'unverified', reason: 'No process result' }
  return verification.stdout.split('\n').includes('parser assertions complete')
})

export const verifiers = [
  defineVerifier('sale-tags', {
    base: 'final',
    hidden: './skills/build-or-reuse/evals/checks/parser.test.mjs',
    command: ['node', 'parser.test.mjs'],
    timeoutMs: 3000,
  }, [exits(0), completed]),

  defineVerifier('syntax', {
    base: 'final',
    command: ['node', '--check', 'tags.mjs'],
    timeoutMs: 3000,
  }, [exits(0)]),

  defineVerifier('parser', [verify('syntax'), verify('sale-tags')]),
]
```

The `hidden` field stages a trusted file by basename at the root of a disposable verification copy after capture. Reject collisions. Never stage that file for the agent. The project writes a normal Node test in `checks/parser.test.mjs`.

```js
import assert from 'node:assert/strict'
import { tags } from './tags.mjs'

assert.deepEqual(
  tags('tag=sale:a+b&tag=x&tag=sale:a%2Bb&%74ag=sale:a+b&tag=sale:a=b'),
  ['sale:a b', 'sale:a+b', 'sale:a b', 'sale:a=b'],
)
assert.deepEqual(tags('other=sale:abc&tag=Sale:abc'), [])
console.log('parser assertions complete')
```

Use `verify('syntax')` alone while diagnosing syntax. Use `verify('parser')` for both commands and three independent scores. The completion line helps detect a premature exit. An untrusted module could forge it. A trusted external observer is necessary for adversarial grading.

1. Resolve groups during discovery. Reject duplicate IDs, unknown references and cycles. Qualify score IDs by verifier. Select only the dependencies of focused rules.
2. Run each selected leaf once per attempt. Reuse its immutable output across rules. Preserve all verdicts when one fails. Reusing the same leaf in another group adds no execution. Separate commands get separate scratch copies. Array order implies no shared process state.
3. For regression tests, use `base: 'original'` with `overlay: [{ fromFinal: 'test.mjs', to: 'test.mjs' }]` to test a submitted test against the old implementation. Pair an expected failing exit with a specific failure diagnostic. A broken import can also exit with code 1.
4. Require separate authorization to execute programs. Registration alone grants none. Bound time, output, subprocesses and file access. Exclude credentials and network access. Cancel and clean up descendants. Never fall back to unrestricted host execution.
5. A normal nonzero exit is evidence. A timeout or launch failure is infrastructure trouble. Cancellation leaves incomplete work. An unavailable backend leaves the check unverified. Reuse verified output only when command, files, environment and verifier inputs match.

**Execution boundary.** Require `--verify` to produce new process evidence. V3 uses a [pinned image in local Docker](reference.md#docker-setup) and a read-only workspace. Keep this backend independent of the authoring API. A temporary directory, a process timeout and Node permissions alone cannot provide that isolation. Agent sessions and local graders run outside the verifier container.

## Delegate an improvement

A user asks a coding agent to improve the skill so Luna preserves duplicate tags without regressing Astra. Give the coding agent room to choose experiments within a task budget. All participating workers must draw from the same grant.

| Action in an illustrative task | New eval sessions | Remaining from 5 |
| --- | ---: | ---: |
| Inspect Luna's saved failure and improve the scorer | 0 | 5 |
| Change the skill and try cleanup once on Luna under discovery | 1 | 4 |
| Revise the skill again and run discovery twice on each target | 4 | 0 |
| Regrade the final answers with another local score | 0 | 0 |

This establishes discovery coverage for cleanup only. Report absent, explicit and lookup coverage separately. Never describe a partial run as a full pass. The first Luna trial belongs to a different skill revision.

**Command behavior**

| Request | Runner action |
| --- | --- |
| `npx acp-evals cleanup --plan` | Collect definitions, resolve focus and list current, missing, stale and in-progress evidence. Show sessions, prompts, verifier work and known costs before launch. |
| `npx acp-evals cleanup` | Replay compatible evidence. Report gaps without starting agents or generated programs. |
| `npx acp-evals cleanup --live --max-sessions 4` | Permit at most four new sessions for this command within the remaining task allowance. Fill selected gaps. Block an oversized selection before starting. |
| `npx acp-evals cleanup --live --fresh` | Request new samples for the selection within existing limits. Keep prior attempts. |
| `npx acp-evals cleanup --matrix` | Show agent coverage side by side. Keep the same replay rules. |

For a delegated task, the host issues a [shared grant](reference.md#budgets) and supplies `ACP_EVALS_TASK` with the same private state to each worker. The allowance survives restarts. Repeating a command cannot renew it. The host must prevent workers from escaping this setup. An invocation may lower that limit. A standalone interactive run can authorize one bounded invocation. Without live authorization, show the plan and replay. Keep local verification permission separate from model access.

Reserve capacity atomically before launch. Join matching in-progress work. Recheck the remaining allowance on every retry. Keep an interrupted attempt and its known consumption. Retrying a failed requirement as if it were a transport error would bias the sample. Default to zero automatic retries. Show unavailable prices as unknown. Do not equate sessions, prompts, provider calls, tokens, currency or subscription percentages. These limits cover runner-controlled calls only.

## Run only affected evals

Use `--changed` to select the tests that depend on a change. Then apply normal recording reuse. Selecting an eval does not authorize a live session.

```sh
npx acp-evals --changed --plan
npx acp-evals --changed --since origin/main
npx acp-evals --changed --files-from changed-paths.txt --plan
```

For Git, default to staged, unstaged and untracked nonignored paths relative to HEAD. With `--since`, include committed changes from the merge base through the working tree. Include both names of a rename and deleted paths. Another VCS or build tool can supply a newline-separated list of repository-relative paths with `--files-from`. Accept an empty list as an explicit empty selection. A failed change query must never produce a green empty run.

**Example.** A repository's root `AGENTS.md` lists `build-or-reuse` and `writing-tests`. The user edits `skills/build-or-reuse/references/npm.md`. Select the skill suites that stage that reference and the instruction suites that expose the listed skill. Leave the unrelated writing-tests suite alone unless it shares another affected input. Show the path from the changed file to every selected case.

```text
references/npm.md → build-or-reuse → cleanup · discovery, explicit
                                 → lookup · discovery
                  → AGENTS.md → dependency review
cleanup · absent    reusable when the reference was inaccessible
```

1. **Build the dependency graph before grading.** Index suites, config, prompts, fixtures, imported modules, registered scores, verifier files and staged resources. Include all visible references and scripts, even those no earlier agent touched. Use dependency data from both revisions for renamed or deleted files. Never execute untrusted historical code to discover old dependencies.
2. **Follow instructions.** Read applicable root and nested AGENTS.md files. Resolve explicit skill paths, links and listed names against the project's skill inventory. Follow transitive references with cycle detection. A listing adds a selection dependency. It grants no staging or execution permission. If the harness can resolve a listed skill outside the fixture, capture its effective inputs or mark reuse uncertain.
3. **Select conservatively.** Expand ambiguous names, dynamic imports, missing history or unresolved mappings to the affected subtree or the entire suite. Print the fallback reason. A change to a shared scorer selects every consumer. A change to a single agent's settings selects its configurations. Display explicit filters and focus as further restrictions.
4. **Choose the cheapest valid work.** A score edit regrades existing samples. A hidden test edit requires fresh process evidence. A changed visible prompt, reference or script can require new agent evidence. A budget-only edit replans limits. Show what changed and why before any launch.
5. **Report scope.** Distinguish no affected tests, incomplete discovery and partial coverage. Include required checks for selected trials. Never claim full-suite coverage from a changed-only run. Offer the full plan for comparison.

## Choose what to replay

A recording captures an observation. Requirements live in source. The first complete local recording becomes the replay selection even if it fails. Keep attempts immutable. A team pins the exact recordings it reviews. Fresh attempts stay visible alongside that selection until the team explicitly promotes a replacement. Preserve failed attempts in history.

| Change | Effect |
| --- | --- |
| Edit a display label or move a prompt file without changing its contents | Keep the evidence and stable report link when IDs and effective inputs match. |
| Change a threshold, custom rule or imported grader | Regrade the same observation. If a grader revision is uncertain, regrade locally. |
| Change a hidden test | Invalidate that process result. Reuse the model recording. Request authorized verification if needed. |
| Change only the skill | Invalidate conditions that saw the change. Reuse absent controls if their visible inputs are identical. |
| Change the prompt, fixture bytes, reasoning, resolved model or harness | Show the affected samples as stale and explain which key changed. |
| Request another repeat | Add a sample. Replaying a recording never increases the sample count. |

Use separate identities for the scenario, model input, recording attempt, verifier result and grade. Include the effective prompts, staged manifest, harness, model settings and condition in the input identity. Retain the requested and confirmed model separately. Track instruction revision for provenance even in an absent control. Keep repeat and attempt distinct. Track the implementation revision, captured parameters and policy when assessing grade validity. V3 regrades each replay because it cannot infer all dependencies of a closure. The compare command displays the latest saved grades. Reuse no result when integrity verification fails.

### Share one failure

Keep raw recordings private. [Check all fields](reference.md#share-a-recording) for secrets, including transcripts and diagnostics. The author inspects prompts, tool arguments, output and file contents before sharing. Export writes a local artifact. The team chooses how to deliver it.

```sh
npx acp-evals export cleanup --preview
npx acp-evals export cleanup --out cleanup.acp-bundle
npx acp-evals inspect cleanup.acp-bundle
npx acp-evals cleanup --from cleanup.acp-bundle
```

Include versioned manifests, selected attempts, effective inputs, usage, transcripts, original and final file evidence, verifier receipts and integrity data. Use relative paths. Exclude credentials and harness profiles. A redacted derivative must identify missing evidence. A verified digest can support a change comparison even when the file body is absent.

Inspect without executing bundled code. Replay with trusted local graders and no provider login. Never let a bundle authorize execution. A reviewer can revise a grader and inspect the same failing observation. If the reviewer changes a hidden test, the stored process output no longer answers that question.

## Read the result

Show a short tree first. Expand an individual failure to its score, path, expected value, actual value and evidence reference. This sketch illustrates a focused report with fictional observations. See [reports and CI](reference.md#reports-and-ci) for actual output options and exit codes.

```text
build-or-reuse · cleanup · discovery only
  Luna   1/2   ✗ sale-tags · repeat 2
    tags.mjs   expected ["sale:a", "sale:a"]   received ["sale:a"]
  Astra  2/2   ✓

4 recordings replayed · 0 live sessions · partial coverage
```

Offer a matrix with scores as rows and agents as columns. Show passed attempts over graded attempts with separate counts for missing, skipped and unverified work. Distinguish an unselected cell from a skip. Ten passing scores on one recording still represent one observation.

**CI rule.** Use `--ci` to block focus. Require every selected mandatory repeat to pass for every required target. Block release on missing required evidence, grader errors, incomplete verification, ungraded required trials and committed focus markers. Report these separately from behavior failures. An unavailable optional target may skip. A report-only measurement does not gate release. Keep raw results per agent. Defer configurable repeat thresholds until projects can specify the sample set before seeing results.

## Upgrade in one direction

V3 makes a clean break. There is no v2 suite reader, assertion adapter, legacy execution path or guarantee that v2 recordings will load. Keep the previous checkout and recordings available to the migration agent for comparison. Never overwrite them or start paid work as a side effect of migration.

| Existing pattern | V3 form | Migration check |
| --- | --- | --- |
| `export const suite = { cases, configurations }` | Default export of `skill` or `instructions` with scenarios. Put aliases in config. | Resolve the same harness, models, reasoning and repeats. |
| `glue.eval.mjs` | `glue.acp-evals.mjs` | Discover the new entry once. Avoid duplicate execution. |
| Omitted v2 modes | An explicit `conditions` array matching the old expansion | With two targets and two repeats, preserve 12 skill trials or 8 instruction trials. The new default alone would schedule 4. |
| `assert.equal(actual, expected)` with implicit success | `return { pass: actual === expected, actual, expected }` | A forgotten return is an error. Check equality semantics before rewriting. |
| `readFileSync(join(workspace, 'tags.mjs'), 'utf8')` | `await readText(workspace, 'tags.mjs')` and explicit status handling | Review async callers and missing-file behavior. |
| Manual event parsing or `spawnSync` in a grader | Public activation evidence or a registered verifier | Preserve custom routing evidence where necessary. Review execution permissions and what constitutes a pass. |

Use the [migration preview](reference.md#migration) for coding agents. The v2 upgrade supports a static subset. Check the draft-to-v3 transform and its inverse separately. A dry run lists each edit or unresolved location with file, line, reason and next action. Follow ES module bindings, including aliases. Preserve comments and unrelated methods. Leave computed IDs, ambiguous wrappers, dynamic imports and behavior-changing rewrites for review. A second pass must produce no edits.

Compare the old and new offline plans. Run good and broken fixtures through the migrated checks. Preserve required outcomes, control conditions and session counts unless the project intentionally revises them. Flag unavailable recordings and price any fresh work separately. Apply this same migration test to future changes to v3.

## Evidence behind the choices

| Research | What it changed |
| --- | --- |
| Visionairy grader review | Of 50 local eval files including work in progress, 13 called `readdirSync`, 9 called `existsSync` and 7 specified a workspace process directory. Counts overlap and include setup. Ship manifest, file and process checks. Leave domain policy local. |
| Evalite, Autoevals, Promptfoo, Mastra and Inspect | Named callables, plain-value unit tests, numeric results and explicit missing evidence informed one score contract. |
| Inspect, Harbor and agent graders | Keep hidden tests outside visible fixtures. Expose both file and transcript evidence. |
| Node and npm probes | Existing rooted reads suffice. The tested directory comparator missed executable mode. Compare verified per-path records. Keep independent verdicts from one process. |
| Composition, score alternatives and migration experiments | Prefer synchronous values, named imports and nested arrays. A prototype rewrite preserved shadowed names and flagged indirect uses. |
| Recording research and usage investigation | Local v2 relocation worked under tested conditions. Repeated live commands consumed substantial usage. Test actual cross-machine replay and shared budgets before promising either. |

### What must be proven before release

1. **First use and migration.** Take a new instruction eval and the two Visionairy cases from discovery through grading. Compare trial counts. A known broken parser must fail even when it edits only the allowed file. A scorer-only change must request zero new agent sessions.
2. **Concurrent spending.** Give two workers one remaining session. At most one may launch. Repeat after interruption and a fresh command. Verify that an agent cannot renew its own allowance. Verify the host enforces the grant even when a worker can change its environment.
3. **Portable evidence.** Replay a reviewed bundle on a second machine without a harness. Detect tampering, missing bodies and changed verifier inputs. Confirm that inspection executes no supplied program.
4. **Verifier isolation.** Prove the backend protects host files, credentials and network access, stops descendants and cleans up on cancellation. Demonstrate that built-in and custom rules receive the same process evidence.
5. **API reversibility.** Run the forward, inverse, idempotence and behavior checks for every public shape. Include package score references in evals and tests.
6. **Changed selection.** Compare changed-only plans with full plans after a listed reference changes, a shared score moves, an agent setting changes and a hidden test is deleted. Verify both Git and supplied path lists. Require a reason for every exclusion or conservative fallback.
7. **Skill activity.** Show the same score on confirmed, rejected and unobservable actions. Prove that a grader invocation cannot count as agent activity.
8. **Reporting.** Exercise failure, missing observations, optional skips, partial selection, cancellation and grader errors through tree, matrix and CI output. Confirm that a retry cannot silently replace a failed sample.

The initial release excludes hosted recording storage, automatic provider selection, subscription balance management, a model catalog, generated project types, paid judges and a human review service. These can evolve independently of the local authoring contract.
