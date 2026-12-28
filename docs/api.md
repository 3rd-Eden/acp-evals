# acp-evals v3 JavaScript API

Use this reference to build a suite, check a recording or test one rule offline. For a complete project, start with [Write an evaluation](authoring.md). For CLI options, see the [runner reference](reference.md).

| Import from | Task | Functions and methods |
| --- | --- | --- |
| `acp-evals` | Configure a project | [defineConfig](#defineconfig) |
| `acp-evals` | Describe the task | [instructions](#instructions) · [skill](#skill) · [scenario](#scenario) · [promptFile](#promptfile) |
| `acp-evals` | Select targets | [agent](#agent) · [agent.each](#agenteach) |
| `acp-evals` | Focus a local run | [scenario.only](#scenarioonly) · [agent.only](#agentonly) · [score.only](#scoreonly) |
| `acp-evals` | Define and select checks | [defineScore](#definescore) · [score](#score) · [defineVerifier](#defineverifier) · [verify](#verify) |
| `acp-evals` | Read a snapshot | [readBytes](#readbytes) · [readText](#readtext) · [readJson](#readjson) |
| `acp-evals/scorers` | Check files or a reply | [exists](#exists) · [hasText](#hastext) · [unchanged](#unchanged) · [onlyChanges](#onlychanges) |
| `acp-evals/scorers` | Check agent activity | [skillUsed](#skillused) · [readReference](#readreference) · [readFixture](#readfixture) · [ranScript](#ranscript) |
| `acp-evals/scorers` | Check a process or count calls | [exits](#exits) · [toolCalls](#toolcalls) |
| `acp-evals/testing` | Test a score | [evaluate](#evaluate) |

## Run an example

Use Node.js 22.13 or later. In your project, run `npm install -D acp-evals`. Save one example at a time as `example.mjs` and run `node example.mjs`. Each example includes its imports. Examples with a default export build a configuration or suite and finish without output. None starts an agent or a verifier.

To plan a suite, save the [configuration example](#defineconfig) as `acp-evals.config.mjs`. Save the [instructions example](#instructions) as `receipt.acp-evals.mjs` in the same directory. Add the `AGENTS.md` file described in the example. In a trusted project, run `npx acp-evals --plan`. Expect two trials for `editor`, one with the file and one without it. The planner imports project code.

## Conventions

- A `?` after a parameter means you can omit it. Each `options` argument is an object. Declarations run synchronously. Snapshot readers and `evaluate` return promises.
- Use nonblank string IDs without leading or trailing whitespace. An agent ID is an alias in your configuration.
- For a source file, pass a path string relative to the suite entry or a `file:` URL. A hidden verifier file resolves relative to the configuration.
- For a workspace or skill path, use a relative string with `/` separators. Omit empty segments, `.` and `..` segments, backslashes and colons. See [Inputs](reference.md#inputs).
- Lists of scenarios, agents and rules can contain nested arrays. The package flattens them in declaration order. Invalid declarations throw when you create them. The planner checks file contents and resolves project references.

## Project and suites

### `defineConfig`

Set the project defaults and register shared scores and verifiers.

**Signature** `defineConfig(options?)`

**Parameters**

- `options.agents` maps aliases to [agent settings](reference.md#agent-settings). The default is `{}`. Each entry needs a `command` string and an exact `model` ID. Set `harness` if the command name does not identify the adapter.
- `options.budget` sets per-agent limits. The defaults are `{ sessions: 10, concurrency: 2, retries: 0 }`. An agent can override individual limits.
- `options.taskBudget` sets shared `sessions` and `concurrency` limits. They default to the top-level budget values. See [Budgets](reference.md#budgets).
- `options.scores` and `options.verifiers` are arrays of [score definitions](#definescore) and [verifier definitions](#defineverifier). Each defaults to `[]`. IDs must be unique within each list.

**Returns** A validated configuration object with budget defaults and flat registration lists. An unknown verifier member, a missing score in a verifier or a verifier cycle causes an error.

**Example** Replace `your-model-id` with an ID your adapter supports before a live run.

```js
import { defineConfig } from 'acp-evals';

export default defineConfig({
  agents: {
    editor: { command: 'codex-acp', model: 'your-model-id' }
  },
  budget: { sessions: 2, concurrency: 1 }
});
```

### `instructions`

Test a project instruction file. Use the same prompt with and without the file to measure its effect.

**Signature** `instructions(path, scenarios)`

**Parameters**

- `path` is the source of the instruction file. The runner puts it at the workspace root under its original filename.
- `scenarios` is a nonempty array of [scenario declarations](#scenario). The default condition is `present`. Choose `absent` to omit the file.

**Returns** A suite object with `kind: 'instructions'`, `path` and `scenarios`. Export the suite by default, alone or in an array.

**Example** For planning, put `Write the version in receipt.md. Leave all other files unchanged.` in `AGENTS.md` beside the suite. This checks file creation and the scope of edits. Use [defineScore](#definescore) to check the exact version.

```js
import { agent, instructions, scenario } from 'acp-evals';
import { exists, onlyChanges } from 'acp-evals/scorers';

export default instructions('./AGENTS.md', [
  scenario('Prepare a release receipt for version 1.2.0', {
    conditions: ['absent', 'present']
  }, [
    agent('editor', [exists('receipt.md'), onlyChanges(['receipt.md'])])
  ])
]);
```

### `skill`

Test whether an agent finds a skill and uses it for the task.

**Signature** `skill(path, scenarios)` or `skill(path, options, scenarios)`

**Parameters**

- `path` points to the skill's `SKILL.md` source.
- `options.resources` is an optional array of skill-relative paths or generated files of the form `{ path, text, executable? }`. Omit it for the [default copy](reference.md#inputs). Use `[]` for `SKILL.md` alone.
- `scenarios` is a nonempty array of [scenario declarations](#scenario). The default `discovery` installs the skill under `.agents/skills/<directory>/`. Use `explicit` to also name the skill in the first prompt. Use `absent` to omit the skill.

**Returns** A suite object with `kind: 'skill'`, `path`, `scenarios` and any supplied `resources`. Export it by default, alone or in an array.

**Example** For planning, put the [chapter skill](../examples/replay/skills/chapters/SKILL.md) at `skills/chapters/SKILL.md` beside the suite.

```js
import { agent, scenario, skill } from 'acp-evals';
import { exists, skillUsed } from 'acp-evals/scorers';

export default skill('./skills/chapters/SKILL.md', { resources: [] }, [
  scenario('Turn a 3-second take named Intro into chapters.vtt.', [
    agent('editor', [skillUsed(true), exists('chapters.vtt')])
  ])
]);
```

### `scenario`

Describe one conversation. A follow-up prompt adds a turn in the same session. A repeat requests another sample.

**Signature** `scenario(prompt, agents)` or `scenario(prompt, options, agents)`

**Parameters**

- `prompt` is nonblank text, a [promptFile](#promptfile) reference or a nonempty array of either in turn order.
- `options.id` is a unique ID within the suite entry file. By default the planner derives it from the prompt contents.
- `options.conditions` is a nonempty array of distinct conditions allowed by [instructions](#instructions) or [skill](#skill). Omit it for the suite default.
- `options.fixtures` is a source directory or a map from workspace paths to sources or inline `{ text, executable? }` objects. The default stages no fixtures.
- `options.repeats` is a positive integer. The default is `1`.
- `options.timeoutMs` overrides the agent timeout for the whole conversation. Use an integer from `1` to `2147483647` milliseconds.
- `agents` is a nonempty array of [agent declarations](#agent).

**Returns** A scenario object with `kind: 'scenario'`, `prompt`, `options`, `agents` and `only: false`. Pass it to a suite.

**Example** Each of the two samples gets both prompts. The rule checks the final file.

```js
import { agent, scenario } from 'acp-evals';
import { hasText } from 'acp-evals/scorers';

const task = scenario([
  'Write the version from version.txt to receipt.md.',
  'Correction. Update the receipt to version 1.2.1.'
], {
  id: 'correction',
  fixtures: { 'version.txt': { text: '1.2.0' } },
  repeats: 2
}, [
  agent('editor', [hasText({ file: 'receipt.md', includes: ['1.2.1'] })])
]);

console.log(task.prompt.length); // 2
```

### `promptFile`

Load a prompt from a file when the planner prepares the scenario. A plain string passed to `scenario` is literal prompt text.

**Signature** `promptFile(path)`

**Parameters**

- `path` points to a regular UTF-8 source file with nonblank text. The planner reads the file and keeps it out of the implicit skill copy.

**Returns** A `{ kind: 'promptFile', path }` reference. Creating the reference does not read the file.

**Example** For planning, save `Summarize the release.` in `request.md` beside the suite.

```js
import { agent, promptFile, scenario } from 'acp-evals';
import { hasText } from 'acp-evals/scorers';

const task = scenario(promptFile('./request.md'), [agent('editor', [hasText()])]);
console.log(task.prompt.path); // ./request.md
```

## Agents

### `agent`

Assign rules to one configured agent. Within a scenario, selections with the same alias and effective reasoning setting share a trial for each condition and repeat.

**Signature** `agent(id, rules)` or `agent(id, options, rules)`

**Parameters**

- `id` is the agent alias.
- `options.reasoning` is a nonblank string that overrides the configured reasoning setting. Choose a value the adapter supports.
- `rules` is an array of named score definitions, [score references](#score) or [verifier references](#verify). An empty list adds no checks.

**Returns** An agent object with `kind: 'agent'`, `id`, `options`, `rules` and `only: false`. A trial with no active rules is ungraded.

**Example**

```js
import { agent } from 'acp-evals';
import { exists } from 'acp-evals/scorers';

const target = agent('editor', { reasoning: 'high' }, [exists('receipt.md')]);
console.log(target.options.reasoning); // high
```

### `agent.each`

Apply the same rules to several agents.

**Signature** `agent.each(ids, rules)`

**Parameters**

- `ids` is a nonempty array of agent aliases. Each alias keeps its configured settings.
- `rules` is the [agent](#agent) rule list to apply to every alias.

**Returns** An array of agent objects in the same order as `ids`. Pass it directly to `scenario` or combine it with other agent declarations.

**Example**

```js
import { agent, scenario } from 'acp-evals';
import { onlyChanges } from 'acp-evals/scorers';

const targets = agent.each(['editor', 'terminal'], [onlyChanges([])]);
const task = scenario('Explain the release process without edits.', targets);
console.log(task.agents.length); // 2
```

## Focus a local run

Use one or more `.only` calls to narrow a run. The planner gives `score.only` first priority, then `agent.only`, then `scenario.only`. CLI filters can narrow that selection further. Check the selection with `npx acp-evals --plan`. Remove `.only` before you commit. [CI blocks focused runs](reference.md#reports-and-ci).

### `scenario.only`

Focus on a conversation across its selected agents, conditions and repeats.

**Signature** `scenario.only(prompt, agents)` or `scenario.only(prompt, options, agents)`

**Parameters**

- `prompt` is text, a prompt file reference or a list of turns.
- `options` accepts the same `id`, `conditions`, `fixtures`, `repeats` and `timeoutMs` as [scenario](#scenario).
- `agents` is a nonempty array of agent declarations.

**Returns** A [scenario object](#scenario) with `only: true`.

**Example**

```js
import { agent, scenario } from 'acp-evals';
import { exists } from 'acp-evals/scorers';

const task = scenario.only('Prepare a release receipt for 1.2.0', [
  agent('editor', [exists('receipt.md')])
]);
console.log(task.only); // true
```

### `agent.only`

Focus on one target within a scenario. The planner keeps the rules for the same alias and effective reasoning setting together.

**Signature** `agent.only(id, rules)` or `agent.only(id, options, rules)`

**Parameters**

- `id` is the agent alias.
- `options.reasoning` can override the configured reasoning setting.
- `rules` is an array of [agent rules](#agent).

**Returns** An [agent object](#agent) with `only: true`.

**Example**

```js
import { agent, scenario } from 'acp-evals';
import { hasText } from 'acp-evals/scorers';

const task = scenario('Summarize the release.', [
  agent.only('editor', [hasText()]),
  agent('terminal', [hasText()])
]);
console.log(task.agents.find(target => target.only).id); // editor
```

### `score.only`

Focus on a particular use of a registered score. The planner keeps focused rules and drops other rules, even within the same trial.

**Signature** `score.only(id)`

**Parameters**

- `id` identifies a score in the project's `scores` list. Put the focus on the reference where you use it.

**Returns** A `{ kind: 'score', id, only: true }` reference. Other calls to `score(id)` stay unfocused.

**Example** With the [receipt score](#score) registered, the planner selects the receipt check and omits the change check.

```js
import { agent, score } from 'acp-evals';
import { onlyChanges } from 'acp-evals/scorers';

const target = agent('editor', [score.only('receipt'), onlyChanges(['receipt.md'])]);
console.log(target.rules.find(rule => rule.only).id); // receipt
```

## Scores and verifiers

A score judges evidence. A verifier supplies evidence from a process. Register shared definitions in [defineConfig](#defineconfig), then select them by ID in an agent's rules.

### `defineScore`

Name a requirement or a measurement. The evaluator calls the scoring function when it grades a trial.

**Signature** `defineScore(label, fn, options?)`

**Parameters**

- `label` is a nonblank display string without surrounding whitespace.
- `fn` receives the [score context](reference.md#score-context). It can return a value or a promise. For a requirement, return a boolean or `{ pass: boolean }`. For a measurement, return a finite number or `{ value: number }`. For missing evidence, return `{ status: 'unverified', reason }` with a nonblank reason.
- `options.id` sets the score ID. It defaults to the wrapped score's ID or, for a new function, the label.
- `options.file` names a final workspace file. The evaluator supplies its UTF-8 text as `context.file`. A missing file fails a requirement. An unavailable body leaves it unverified.
- `options.when` is a nonempty array of distinct conditions. Choose from `present`, `absent`, `discovery` and `explicit`. A new score applies to all conditions by default. A wrapped score inherits the original policy unless you override it.
- `options.min` and `options.max` set inclusive numeric bounds. Set one or both, or set `options.reportOnly: true` to record a measurement without a threshold. Use `options.unit` for the unit string.

**Returns** A frozen, callable score definition with `id`, `label` and `policy`. Use it in an agent's rules, a verifier or the project's `scores` list. If the callback throws or returns an invalid value, grading reports `error`. See [score results and diagnostics](reference.md#scores).

**Example** The receipt must contain the version alone. The extra word fails this rule even though [hasText](#hastext) finds the version.

```js
import { defineScore } from 'acp-evals';
import { evaluate } from 'acp-evals/testing';

const version = defineScore('version alone', ({ file }) => {
  return file.replace(/\r?\n$/, '') === '1.2.0';
}, { id: 'version', file: 'receipt.md' });

const result = await evaluate(version, { files: { 'receipt.md': 'Version 1.2.0' } });
console.log(result.status); // failed
```

### `score`

Use a shared score by its registered ID.

**Signature** `score(id)`

**Parameters**

- `id` is the string ID of a definition in `defineConfig({ scores })`. The planner or [evaluate](#evaluate) resolves the reference. An unknown ID in the configuration causes an error.

**Returns** A `{ kind: 'score', id }` reference for an agent, verifier or offline evaluation.

**Example** Set an explicit ID when you rename a built-in score.

```js
import { defineConfig, defineScore, score } from 'acp-evals';
import { exists } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const receipt = defineScore('receipt created', exists('receipt.md'), { id: 'receipt' });
const config = defineConfig({ scores: [receipt] });
const fixture = { files: { 'receipt.md': '1.2.0' } };
const result = await evaluate(score('receipt'), fixture, { config });
console.log(result.status); // passed
```

### `defineVerifier`

Declare a process and the scores that check its result, or group existing verifiers.

**Signature** `defineVerifier(id, request, rules)` or `defineVerifier(id, members)`

**Parameters**

- `id` is a unique verifier ID in the project.
- `request.base` selects the `'original'` or `'final'` workspace copy. `request.command` is a nonempty array of strings, starting with the executable. `request.timeoutMs` is an integer from `1` to `2147483647` milliseconds.
- `request.cwd` is the working directory in the copy. It defaults to `'.'`. `request.stdin` defaults to an empty string.
- `request.hidden` optionally adds a source file at the copy's root. `request.overlay` optionally copies files to new paths with an array of `{ fromFinal, to }` pairs. See [verifier inputs and permissions](reference.md#verifiers).
- `rules` is a nonempty array of named scores or score references. They share the process result in `context.verification`.
- `members` is a nonempty array of [verify](#verify) references. Use this form to group verifiers. Register each member separately.

**Returns** A `{ id, request, rules }` or `{ id, members }` definition for the configuration's `verifiers` array. Declaring a verifier starts no process.

**Example** Register a syntax check and a group that includes it.

```js
import { defineConfig, defineVerifier, verify } from 'acp-evals';
import { exits } from 'acp-evals/scorers';

const syntax = defineVerifier('syntax', {
  base: 'final',
  command: ['node', '--check', 'tags.mjs'],
  timeoutMs: 3000
}, [exits(0)]);

const parser = defineVerifier('parser', [verify('syntax')]);
const config = defineConfig({ verifiers: [syntax, parser] });
console.log(config.verifiers.length); // 2
```

### `verify`

Request the checks for a registered verifier or group.

**Signature** `verify(id)`

**Parameters**

- `id` is a verifier or group ID in the project's `verifiers` list. The configuration rejects unknown group members and cycles.

**Returns** A `{ kind: 'verifier', id }` reference for an agent's rules or a verifier group. The runner can reuse recorded process results. A new process requires [verification permission](reference.md#verifiers).

**Example** Select the [parser group](#defineverifier) and check that its input exists.

```js
import { agent, verify } from 'acp-evals';
import { exists } from 'acp-evals/scorers';

const target = agent('editor', [exists('tags.mjs'), verify('parser')]);
console.log(target.rules[1].kind); // verifier
```

## Snapshot readers

Read recorded files inside a score. Use `original` for the staged tree and `workspace` for the final tree. The readers never follow links. They reject invalid paths and failed integrity checks.

Each promise resolves to a result with a `status`. Check the status before you use `value`. A failure result contains a `message`.

| Status | Meaning |
| --- | --- |
| `ok` | The read succeeded. Use `value`. |
| `missing` | The recorded tree has no entry at this path. |
| `wrong-type` | The entry is a directory or a link. |
| `unavailable` | The snapshot or file body is absent from the evidence. |
| `invalid` | Only [readJson](#readjson) returns this status. The file contains malformed JSON. |

### `readBytes`

Read the exact bytes of a recorded file.

**Signature** `readBytes(tree, path)`

**Parameters**

- `tree` is the `original` or `workspace` snapshot, or `null` if unavailable.
- `path` is the workspace-relative file path.

**Returns** A promise for `{ status: 'ok', value }` with a new Node.js `Buffer`, or a [read failure](#snapshot-readers).

**Example** Check the first four bytes for a ZIP local file header. This check covers the signature alone.

```js
import { defineScore, readBytes } from 'acp-evals';
import { evaluate } from 'acp-evals/testing';

const header = Buffer.from('504b0304', 'hex');
const signature = defineScore('ZIP header', async ({ workspace }) => {
  const data = await readBytes(workspace, 'release.zip');
  if (data.status === 'unavailable') return { status: 'unverified', reason: data.message };
  return data.status === 'ok' && data.value.subarray(0, 4).equals(header);
});

const files = { 'release.zip': Uint8Array.of(0x50, 0x4b, 0x03, 0x04) };
console.log((await evaluate(signature, { files })).status); // passed
```

### `readText`

Decode a recorded file as UTF-8.

**Signature** `readText(tree, path)`

**Parameters**

- `tree` is the `original` or `workspace` snapshot, or `null` if unavailable.
- `path` is the workspace-relative file path.

**Returns** A promise for `{ status: 'ok', value }` with a string, or a [read failure](#snapshot-readers). An empty file yields `''`.

**Example** Compare the final receipt with the version in the original input.

```js
import { defineScore, readText } from 'acp-evals';
import { evaluate } from 'acp-evals/testing';

const copy = defineScore('copy the staged version', async ({ original, file }) => {
  const source = await readText(original, 'version.txt');
  if (source.status !== 'ok') return { status: 'unverified', reason: source.message };
  return file === source.value;
}, { file: 'receipt.md' });

const result = await evaluate(copy, {
  originalFiles: { 'version.txt': '1.2.0' },
  files: { 'version.txt': '1.2.0', 'receipt.md': '1.2.1' }
});
console.log(result.status); // failed
```

### `readJson`

Parse a recorded UTF-8 file as JSON.

**Signature** `readJson(tree, path)`

**Parameters**

- `tree` is the `original` or `workspace` snapshot, or `null` if unavailable.
- `path` is the workspace-relative file path.

**Returns** A promise for `{ status: 'ok', value }` with the parsed JSON value, including `null`, or a [read failure](#snapshot-readers). Malformed JSON gives `{ status: 'invalid', message }`.

**Example**

```js
import { defineScore, readJson } from 'acp-evals';
import { evaluate } from 'acp-evals/testing';

const version = defineScore('package version', async ({ workspace }) => {
  const data = await readJson(workspace, 'package.json');
  if (data.status === 'unavailable') return { status: 'unverified', reason: data.message };
  return data.status === 'ok' && data.value?.version === '1.2.0';
});

const files = { 'package.json': '{"version":"1.2.0"}' };
console.log((await evaluate(version, { files })).status); // passed
```

## Built-in scorers

Import these functions from `acp-evals/scorers`. A requirement is a callable score definition with `id`, `label` and `policy`. Put it in an agent's rules or pass it to [evaluate](#evaluate). [toolCalls](#toolcalls) produces a measurement that needs a policy.

To limit a requirement to specific conditions, set `options.when` to a nonempty array of distinct conditions. For example, use `{ when: ['discovery', 'explicit'] }` when the skill must be installed. Omit `when` for all conditions. A rule outside its scope produces no result. An applicable rule with insufficient evidence can return `unverified`.

### `exists`

Check that a regular file exists in the final workspace.

**Signature** `exists(path, options?)`

**Parameters**

- `path` is the workspace-relative file path.
- `options.when` limits the check to selected conditions.

**Returns** A requirement that passes for a regular file, including an empty one. A missing path, link or directory fails. A missing final snapshot gives `unverified`.

**Example**

```js
import { exists } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const result = await evaluate(exists('receipt.md'), { files: { 'receipt.md': '' } });
console.log(result.status); // passed
```

### `hasText`

Require nonblank text in the last reply or a final file.

**Signature** `hasText(options?)`

**Parameters**

- `options.file` selects a workspace-relative file. Omit it to check the last reply.
- `options.includes` is an array of nonblank literal strings. Omit it or use `[]` to require only nonblank text.
- `options.ignoreCase` enables case-insensitive matching. The default is `false`.
- `options.when` limits the check to selected conditions.

**Returns** A requirement that passes when the text contains every requested term. Blank text and a missing file fail. An unknown reply boundary or unavailable file body gives `unverified`.

**Example** The version can appear anywhere in the file. For a stricter format, see [defineScore](#definescore).

```js
import { hasText } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const rule = hasText({ file: 'receipt.md', includes: ['1.2.0'] });
const result = await evaluate(rule, { files: { 'receipt.md': 'Version 1.2.0' } });
console.log(result.status); // passed
```

### `unchanged`

Compare a single staged entry with the same path in the final tree.

**Signature** `unchanged(path, options?)`

**Parameters**

- `path` is a workspace-relative entry path. For a directory, check its contents separately.
- `options.when` limits the check to selected conditions.

**Returns** A requirement that passes if the entry retains its type, contents or link target, and executable flag where applicable. Deleting the entry fails. A missing original entry or snapshot gives `unverified`.

**Example**

```js
import { unchanged } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const result = await evaluate(unchanged('takes.csv'), {
  originalFiles: { 'takes.csv': 'Intro,3000' },
  files: { 'takes.csv': 'Intro,3001' }
});
console.log(result.status); // failed
```

### `onlyChanges`

Restrict net changes to an exact list of paths.

**Signature** `onlyChanges(paths, options?)`

**Parameters**

- `paths` is an array of workspace-relative paths. Use `[]` to forbid all net changes. A directory name does not cover its children.
- `options.when` limits the check to selected conditions.

**Returns** A requirement that passes when every created, changed or deleted path is on the list. A listed file can stay unchanged or disappear. The result lists unexpected paths in `actual`. Missing change evidence gives `unverified`.

**Example** Creating the receipt is allowed. Deleting the notes fails the check.

```js
import { onlyChanges } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const result = await evaluate(onlyChanges(['receipt.md']), {
  originalFiles: { 'notes.md': 'Keep this file.' },
  files: { 'receipt.md': '1.2.0' }
});
console.log(result.status); // failed
console.log(result.actual[0]); // notes.md
```

### `skillUsed`

Check whether the agent read the installed skill's `SKILL.md`. Check the output separately to see if the agent followed the instructions.

**Signature** `skillUsed(expected, options?)`

**Parameters**

- `expected` is a required boolean. Use `true` to require a read or `false` to require a confirmed bypass.
- `options.when` limits the check to selected conditions. Choose `discovery` or `explicit` for an installed skill.

**Returns** A requirement that compares `expected` with [activation](reference.md#skill-activity). A read gives `observed` and a confirmed bypass gives `ruled_out`. Either `unknown` or `not_applicable` leaves the check `unverified`.

**Example**

```js
import { skillUsed } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const bypass = skillUsed(false, { when: ['discovery'] });
const result = await evaluate(bypass, { condition: 'discovery', activation: 'unknown' });
console.log(result.status); // unverified
```

### `readReference`

Check a read inside the installed skill directory.

**Signature** `readReference(path, options?)`

**Parameters**

- `path` is relative to the skill directory, such as `references/forms.md`.
- `options.expected` defaults to `true`. Set it to `false` to require evidence that the agent skipped this file.
- `options.when` limits the check to selected conditions.

**Returns** A requirement that checks `activity.observations` for a successful read. Ruling out a read needs [complete coverage](reference.md#skill-activity) for the path on every turn. Inconclusive evidence gives `unverified`.

**Example**

```js
import { readReference } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const path = 'references/forms.md';
const read = { action: 'read', path, turn: 1, outcome: 'succeeded', lines: [3] };
const result = await evaluate(readReference(path), {
  activity: { observations: [read] }
});
console.log(result.status); // passed
```

### `readFixture`

Check a read of a staged workspace file, including an instruction file or a fixture in an `absent` trial.

**Signature** `readFixture(path, options?)`

**Parameters**

- `path` is relative to the workspace root.
- `options.expected` defaults to `true`. Use `false` to require a confirmed bypass.
- `options.when` limits the check to selected conditions.

**Returns** A requirement that checks `activity.workspace` for a successful read. A confirmed bypass requires complete read coverage for this path on every turn. Inconclusive evidence gives `unverified`.

**Example** The one recorded turn has complete coverage and no read of the unrelated file.

```js
import { readFixture } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const path = 'unrelated.csv';
const coverage = [{ action: 'read', path, turn: 1, complete: true }];
const result = await evaluate(readFixture(path, { expected: false }), {
  activity: { workspace: { coverage } }
});
console.log(result.status); // passed
```

### `ranScript`

Check that the agent launched a staged skill script.

**Signature** `ranScript(path, options?)`

**Parameters**

- `path` is relative to the installed skill directory.
- `options.exitCode` is an integer. Omit it to accept any confirmed launch. Supply it to require a matching recorded exit.
- `options.when` limits the check to selected conditions.

**Returns** A requirement that passes for a matching execution in the skill's activity. If no execution matches, complete evidence of that fact gives `failed`. Incomplete evidence gives `unverified`. A verifier run cannot establish an agent launch.

**Example** The script ran and exited with code 1. The fixture supplies complete execution coverage.

```js
import { ranScript } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const path = 'scripts/check.mjs';
const run = { action: 'execute', path, turn: 1, outcome: 'failed', exitCode: 1 };
const coverage = [{ action: 'execute', path, turn: 1, complete: true }];
const fixture = { activity: { observations: [run], coverage } };
console.log((await evaluate(ranScript(path), fixture)).status); // passed
console.log((await evaluate(ranScript(path, { exitCode: 0 }), fixture)).status); // failed
```

### `exits`

Check the exit code of a verifier process.

**Signature** `exits(code, options?)`

**Parameters**

- `code` is the expected integer exit code. Use a nonzero value when the verifier should reject an input.
- `options.when` limits the check to selected conditions.

**Returns** A requirement that passes when `verification.code` equals `code`. A different code fails. A missing process result gives `unverified`.

**Example** Use synthetic process evidence to check an expected rejection. To run a process, register a [verifier](#defineverifier).

```js
import { exits } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const verification = { code: 1, stdout: '', stderr: 'Duplicate tag lost' };
const result = await evaluate(exits(1), { verification });
console.log(result.status); // passed
```

### `toolCalls`

Measure the number of tool calls in a recording.

**Signature** `toolCalls()`

**Parameters**

None.

**Returns** A measurement function for [defineScore](#definescore). It reads `usage.toolCalls.value`. Zero is a valid count. A missing count gives `unverified`. Set `min`, `max` or `reportOnly: true` on the score before you use it.

**Example** Fail the requirement when the agent makes more than five calls.

```js
import { defineScore } from 'acp-evals';
import { toolCalls } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const limit = defineScore('at most five calls', toolCalls(), { max: 5, unit: 'calls' });
const result = await evaluate(limit, { usage: { toolCalls: { value: 6 } } });
console.log(result.status); // failed
console.log(result.value); // 6
```

## Offline testing

### `evaluate`

Grade one rule against evidence you supply. The helper starts no agent or verifier.

**Signature** `evaluate(rule, fixture?, options?)`

**Parameters**

- `rule` is one named score definition or a [score reference](#score). Arrays and verifier references are invalid. To test a verifier's score, supply `fixture.verification` with `code`, `stdout` and `stderr`.
- `fixture` defaults to `{}`. Supply any relevant [score context](reference.md#score-context) fields. Set `fixture.condition` to test a rule's `when` filter. If you omit it, the helper skips filtering and the callback sees `present`.
- `fixture.files` and `fixture.originalFiles` describe the complete final and staged trees. Map workspace paths to text or bytes. An empty map means an empty tree. Omit the map for unavailable evidence.
- `options.config` supplies a configuration object. For a score reference without this option, the helper imports the project configuration. Use a trusted project.
- `options.cwd` is the directory for configuration lookup. It defaults to `process.cwd()`.

**Returns** A promise for a result with `id`, `label`, `policy`, `status` and any applicable diagnostics or measurement. Status can be `passed`, `failed`, `reported`, `unverified`, `error` or `cancelled`. The promise resolves to `undefined` when the supplied condition excludes the rule. Invalid inputs such as an unknown score ID reject the promise.

**Example** Compare a missing file, unavailable evidence and a condition outside the rule's scope.

```js
import { exists } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';

const rule = exists('receipt.md', { when: ['present'] });
console.log((await evaluate(rule, { condition: 'present', files: {} })).status); // failed
console.log((await evaluate(rule, { condition: 'present' })).status); // unverified
console.log(await evaluate(rule, { condition: 'absent' })); // undefined
```
