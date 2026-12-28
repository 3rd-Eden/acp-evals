# acp-evals v3 reference

See the [JavaScript API](api.md) for signatures, parameters, return values and examples for each public function and method.

Use Node.js 22.13 or later. Try the passing recording first. The second replay adds the broken WebVTT file and exits 1.

```sh
npm install -D acp-evals
npx acp-evals demo --condition discovery
```

To see both files side by side, run the following command separately.

```sh
npx acp-evals demo --matrix
```

[Write an evaluation](authoring.md) · [Agent settings](#agent-settings) · [Budgets](#budgets) · [Scores](#scores) · [Verifiers](#verifiers) · [Replay](#recordings) · [CI](#reports-and-ci) · [Migration](#migration)

## CLI

Use `npx acp-evals [filter] [options]` in a **trusted project**. A plan imports your config, suites and their dependencies. Replay runs your local scores with your permissions. Keep these modules free of side effects. Keep private data out of logs, including plan and JSON output.

| Request after `npx acp-evals` | Result |
| --- | --- |
| `demo` or `demo receipt` | Replay the packaged chapter or receipt example offline. [Evidence and limitations](verification/README.md) |
| `demo --copy regrade` | Create the chapter project in a new direct subdirectory. [Edit a score and replay](error-analysis.md). |
| `release --plan` | List matching trials, prompts, staged paths, scores, gaps and costs. Start no agents or verifiers. |
| `release` | Regrade matching recordings. Report missing evidence. Omit the filter to select the project. |
| `release --live --max-sessions 2` | Permit up to two new sessions for gaps, including retries. This can spend money. |
| `release --live --fresh` | Request new attempts even for matching recordings. Preview the cost in sessions with `--plan --fresh`. |
| `cleanup --verify` | Permit [Docker verification](#verifiers) for missing process results. Add `--live` separately to permit agent sessions. |
| `release --from review.acp-bundle` | Use only the named bundle and local definitions. `--verify` permits local checks on its files. No live sessions or state updates. |
| `--help` or `export --help` | Show the options available for that operation. |

The filter matches a case-sensitive substring in the suite path, scenario ID, effective prompts or trial ID. Narrow it with `--agent ID`, `--condition NAME` and `--repeat N`. Repeat 1 selects the first sample. It does not change the sample count. Use `--cwd DIR` for the project and its relative paths. The built-in demo uses its own project.

Use `--format json` for machine-readable results. A tree is the default. `--matrix` compares scores across agents or conditions. `--verbose` adds diagnostics, model confirmation and attempt history. For a committed suite, use [`--ci`](#reports-and-ci). See also [changed files](#changed-files), [grant](#budgets), [export and inspect](#share-a-recording), [compare and promote](#recordings) and [migrate](#migration).

## Project files

Save one default config as `acp-evals.config.mjs`, `.js` or `.ts` at the project root. Export a suite or an array of suites by default from each `*.acp-evals.mjs`, `*.acp-evals.js` or `*.acp-evals.ts` file. The CLI loads TypeScript with tsx. Importing helpers alone schedules nothing.

A nested directory with its own `acp-evals.config.mjs`, `.js` or `.ts` is a separate project. Use `--cwd` to select it. Discovery skips the private state, root `plan/`, `.git`, `node_modules`, `.acp-evals`, `.cache`, `.aws` and `.ssh` directories. Without config, the plan identifies aliases that need setup. An unknown alias in a configured project is an error.

Import these synchronous declarations from `'acp-evals'`. Use nested arrays for scenarios, agents and rules.

| Call | Meaning |
| --- | --- |
| `instructions(path, scenarios)` | Stage one file by basename at the trial root. Default `present`. Add `absent` for a control. |
| `skill(path, options?, scenarios)` | Point to `SKILL.md`. Optionally limit [resources](#inputs). Default `discovery` installs the skill under `.agents/skills/<directory>/`. `explicit` also prefixes the first prompt with the skill path. `absent` omits the skill. |
| `scenario(prompt, options?, agents)` | Supply text, `promptFile(path)` or an ordered list of either for one conversation. Options are `id`, `fixtures`, `conditions`, `repeats` and `timeoutMs`. Defaults are a hash of the prompts, no fixtures, the suite default condition, one sample and the agent’s session timeout. |
| `agent(id, options?, rules)` | Select a config alias. The only scenario override is `{ reasoning: 'high' }` or another adapter-supported value. Same alias and effective reasoning share a trial. Distinct settings require separate trials. |
| `agent.each(ids, rules)` | Apply the same rules to each alias. An empty rule list leaves the trial ungraded. |
| `score(id)` and `verify(id)` | Select a registered score or verifier. A named score definition also works directly. |

Supply distinct IDs for scenarios in one entry. Use a nonempty `conditions` array for an exact selection. Each target, condition and repeat contributes one trial. A second prompt in a conversation adds a turn. A second score adds no sessions.

For local focus, use `scenario.only(...)`, `agent.only(...)` or `score.only(id)` at the reference. Score focus takes priority over agent focus, then scenario focus. Check `--plan` to see which uses remain. Explicit filters further restrict the selection.

### Inputs

Resolve sources against the entry file, or against the config for hidden verifier files. A helper can use `new URL('./fixtures/', import.meta.url)` for its own directory. Use workspace-relative paths with `/` separators for destinations and scores. Omit leading `./`, parent references, empty segments, backslashes and colons.

Set `fixtures` to a directory to stage its contents, or map each destination to a source file, directory or inline text. For example, this scenario option supplies two inputs.

```js
fixtures: {
  'takes.csv': './fixtures/takes.csv',
  'notes.txt': { text: 'Use the original titles.\n', executable: false }
}
```

A string in the map names a source. Use `{ text }` for literal content, including an explicit file under `evals/`. Keep private tests and answers outside fixtures. The implicit skill copy excludes evals, checks, nested skills and instructions, registered hidden inputs and common private files. It includes ordinary references and scripts. Check the actual manifest with `--plan` before recording. Collisions, unsafe links and reserved paths can prevent staging. File filters cannot detect arbitrary secrets.

Use `resources` to install only selected public files and directory trees beside `SKILL.md`. For example, a parser suite can include its references and one tool, and give the repair task ten minutes on the same agent.

```js
import { agent, scenario, skill } from 'acp-evals';
import { hasText } from 'acp-evals/scorers';

export default skill('../SKILL.md', { resources: ['references', 'scripts/tool.mjs'] }, [
  scenario('Explain how repeated tags work.', [agent('editor', [hasText()])]),
  scenario('Repair the parser so repeated tags survive.', {
    fixtures: './parser',
    timeoutMs: 600_000
  }, [agent('editor', [hasText({ file: 'parser.mjs', includes: ['tags'] })])])
]);
```

Paths are literal, relative to the skill directory. Missing string paths are optional and contribute nothing. Use `[]` for `SKILL.md` alone. Omit `resources` for the implicit copy. Wildcards, dot-prefixed names and private paths cannot be selected. Exclusions still apply inside selected trees. Fixture sources are private to the suite using them. Another suite can still install the same public reference. Prompt files and hidden verifier inputs remain private across suites.

To ship a bundled checker, include `{ path: 'scripts/check.mjs', text: bundledChecker }` alongside string paths. The runner adds the UTF-8 text to the skill snapshot in `discovery` and `explicit`. It creates missing parent directories in the snapshot. If a regular file already exists at that path, the runner checks its metadata and leaves its contents untouched. Set `executable: true` to make the file executable. Changing the text or executable flag changes the installed trial keys. An `absent` control keeps its original fixtures and key.

Use a distinct public path for each file. Select sibling scripts individually. Selecting `scripts` as a tree would overlap the generated checker. Generated files cannot replace `SKILL.md`, directories, links, private inputs or files in nested skills.

A scenario’s `timeoutMs` overrides each selected agent’s limit for the whole conversation, including follow-ups. Use an integer from 1 to 2147483647 milliseconds. This keeps the same alias, settings and shared budget. Check `trials[].agent.timeoutMs` in the JSON plan.

## Agent settings

Use `defineConfig({ agents, budget, taskBudget, scores, verifiers })` from `'acp-evals'`. The [receipt guide](authoring.md#choose-a-harness-and-model) configures two different harnesses. The [parser config](../examples/parser/acp-evals.config.mjs) registers project scores and verifiers.

| Field in `agents[id]` | Behavior |
| --- | --- |
| `command`, `model` | Required ACP launch command and exact model ID. Confirm the adapter supports that ID. A missing or mismatched confirmation stops capture. |
| `harness` | Selects profile handling. By default the runner derives the name from the executable. Specify it for wrappers and launchers. |
| `reasoning` | Optional adapter setting. An unsupported or unconfirmed value stops capture. |
| `optional` | Default false. An optional target with no reusable evidence and a known missing executable can skip. A failed trial still counts. |
| `budget` | Override any per-agent default. See [budgets](#budgets). |
| `timeoutMs` | Positive session timeout in milliseconds. Default 330000 for the whole ACP conversation. |
| `allowedTools` | Optional array passed to the ACP client. Enforcement depends on the adapter. |
| `completeReadCoverage` | Default false. Set true only when the adapter reports every relevant read. It affects [bypass claims](#skill-activity). |
| `isolated`, `multiAgent` | Both default false. Only Codex supports these opt-ins. `multiAgent: true` requires `isolated: true`. |

The runner uses a temporary workspace. It requests read approval and denies unresolved noninteractive permission requests. The adapter can inherit environment variables, credentials and host file access. Restrict its permissions, network and environment at the host. A workspace or a temporary profile alone cannot confine an agent. If another installed skill or global instruction can reach the agent, an absent control may be contaminated.

Codex uses an ephemeral session. With `isolated: true` the runner gives Codex private `HOME`, `USERPROFILE`, `CODEX_HOME` and temp directories. It links only an existing `auth.json` from the original Codex home. Login and token refresh can still use that file. The temporary config disables web search, apps and, by default, multi-agent work. Other adapter settings and the inherited process environment can affect a run. Verify the setup before comparing targets.

### One-shot sessions

For an independent live request, use `acpx-session HARNESS [acpx options] -- [exec arguments]` from the installed binaries. Supply `--agent COMMAND` before the separator for a custom adapter. The wrapper runs `acpx exec` in the current directory and forwards its output and exit status. It can incur charges outside the eval budget.

The session settings request ephemeral Codex sessions, suppress Claude transcripts and use an in-memory OpenCode database. Cursor, Grok Build and Copilot use temporary profiles that can include local settings and linked resources. Gemini uses a private profile for compatible API-key setups. Other configurations can use the adapter default. These settings cannot guarantee deletion from a hosted service. [Historical local checks](verification/harness-history.md)

## Budgets

`budget` defaults to `{ sessions: 10, concurrency: 2, retries: 0 }` per alias. `agents[id].budget` overrides individual fields. `taskBudget` shares the top-level session and concurrency defaults across aliases unless you set them separately. Sessions and retries accept zero. Concurrency must be positive. `--max-sessions N` sets a positive command limit.

A standalone invocation gets its own allowance. For delegated work, the host can issue a shared grant once and pass it to every worker.

```sh
ACP_EVALS_TASK=$(npx acp-evals grant --max-sessions 5)
export ACP_EVALS_TASK
npx acp-evals cleanup --plan
```

Use the same private state directory for each command. A process with `ACP_EVALS_TASK` cannot issue another grant. The host must enforce the environment, protect the ledger and prevent work outside the grant. An unrestricted worker can remove environment variables or run a provider directly. The grant limits cooperating runner processes.

The runner reserves the selected gaps together. Matching work in progress can be joined. If the selection exceeds a limit, narrow it before launch. Started attempts count even after interruption. A retry of an eligible capture error needs another reservation. A failed score never triggers a retry. Replay consumes no sessions.

The plan counts new sessions and prompts before retries. It also lists verifier work. `summary.costs` totals historical readings by currency across the selected histories. `unknownCosts` counts unknown readings. Neither value predicts a new bill. Session limits cannot cap internal provider calls, delegated model work, tokens or subscription usage.

## Changed files

```sh
npx acp-evals --changed --plan
npx acp-evals --changed --since origin/main --plan
npx acp-evals --changed --files-from changed-paths.txt --plan
```

By default Git supplies staged, unstaged and untracked nonignored changes relative to HEAD. `--since` starts at the merge base. Use either `--since` or `--files-from`. A failed Git query without a list is an error.

`--files-from` opens the list relative to the project selected by `--cwd`. Write one path per line in UTF-8. Include deleted paths and both names of a rename. An empty list selects no trials.

To see which trials depend on the parser skill’s form rules, start where you installed `acp-evals`, with no existing `parser/` directory.

```sh
cp -R node_modules/acp-evals/examples/parser parser
```

If you’re at the root of a Git repository with at least one commit, list paths relative to the repository root. Keep the `parser/` prefix or the runner will skip the file.

```sh
printf '%s\n' parser/skills/simplify-query/references/forms.md > parser/changed.txt
npx acp-evals --cwd parser --changed --files-from changed.txt --plan
```

Outside Git or before the first commit, use paths relative to the project. With the same copy, only the line inside `parser/changed.txt` changes.

```sh
printf '%s\n' skills/simplify-query/references/forms.md > parser/changed.txt
npx acp-evals --cwd parser --changed --files-from changed.txt --plan
```

Both plans read `parser/changed.txt` and select 12 trials. The example’s session budget is too small to run them all, but `--plan` starts no sessions.

Selection follows entry modules, imports, config, prompts, fixtures, applicable instructions, listed skills, resources, scores and hidden verifier files. It uses current and historical paths when available. It reads old source as data. A skill link adds a selection dependency. It grants no staging or execution permission.

A listed skill name matches a public skill’s directory or frontmatter name. Copies under `evals/`, `tests/`, `fixtures/` or another skill stay out of name lookup, as do prompt files and hidden verifier inputs. Explicit links to those copies still count as dependencies. If two public skills share a name, the planner keeps both and reports the ambiguity.

For shared scores and verifiers, list imports directly in the config. For example, `defineConfig({ agents, scores: [marketing, routing], verifiers: [checks] })` accepts individual definitions and nested arrays in declaration order. IDs must be unique across each flattened list.

With this form, an edit to the marketing module or its data selects the trials that use its scores, including references inside verifier groups. A module also used in agent settings stays shared. Spreads, computed registrations and historical configs with a different layout can widen selection to the whole project.

Selection also follows project data files read by suites, scores and their imported helpers with `readFile` or `readFileSync` from Node’s `fs` or `fs/promises`. For example, `readFileSync(new URL('./threshold.json', import.meta.url))` tracks the file beside that module. A string path resolves from the process working directory, even with `--cwd`. A hidden verifier reads its staged workspace. Snapshot helpers such as `readText` and `readJson` read recorded evidence and add no project dependencies. If a reader uses a computed path that the planner cannot resolve, it keeps that module’s consumers and explains why in `diagnostics`.

For a hidden check that imports `./subscription.mjs`, declare the expected output with `hasText({ file: 'subscription.mjs' })` or a custom score's `file` option. With `base: 'final'`, `--changed` recognizes files named by scores active for that trial. Both bases recognize staged files and the verifier's own overlay destinations (`to`). Imports and module-relative URLs resolve from the workspace root. String reads use the verifier's `cwd`. Unknown and private paths keep the trial in the selection.

A declaration does not stage a file or prove it exists. Missing outputs still fail file requirements. Editing the hidden check selects its consumers and can require new verification while reusing the agent recording.

Inspect `changes`, `trials[].reasons`, `diagnostics` and `excluded` in JSON. Dynamic imports, ambiguous links or missing history can widen the selection. Uncertain external skill availability can prevent reuse. A precise alias edit can select only that target. Shared config changes can select all. Run without filters or `--changed` for full coverage.

## Scores

Import `defineScore(label, fn, options?)` from `'acp-evals'`. It returns a named callable definition immediately. The evaluator awaits `fn(context)`. Use it directly in an agent's rules, or register it in `defineConfig({ scores: [definition] })` and use `score(id)`. IDs must be unique in the resolved scope. Verifier rules get a verifier ID prefix.

```js
import { defineScore } from 'acp-evals';
import { toolCalls } from 'acp-evals/scorers';

export const calls = defineScore('visible calls', toolCalls(), {
  id: 'calls', unit: 'calls', reportOnly: true
});
```

| Return from `fn` | Result |
| --- | --- |
| Boolean or `{ pass: boolean }` | Requirement, `passed` or `failed`. |
| Finite number or `{ value: number }` | Measurement. Use inclusive `min` and/or `max` in the options, or `reportOnly: true` for `reported`. Set `unit` if useful. |
| `{ status: 'unverified', reason: '…' }` | Applicable rule lacks evidence. Supply a nonblank reason. |
| Throw, reject, omit a return or mix incompatible fields | Grader `error`. Independent scores still run. |

Verdict and measurement objects can include `message`, JSON values for `actual`, `expected` and `metadata`, and `lines` with positive transcript line numbers. Diagnostics can enter a bundle. Include only what reviewers need. A cancelled score gets `cancelled`.

Set `id` before changing a label. Custom IDs default to the label. Relabel a built-in with `defineScore('receipt created', exists('receipt.md'))` to keep its ID. Use `when: ['discovery', 'explicit']` to apply a rule only in those conditions. A filtered rule has no result.

Set `file: 'receipt.md'` for direct final UTF-8 output in `context.file`. A missing file or wrong type fails a requirement before the function runs. An unavailable body or snapshot leaves it unverified. A report-only measurement stays unverified for either problem.

### Built-in scores

Import from `'acp-evals/scorers'`. Each requirement accepts an options object with `when`. Put it last, or in the single object for `hasText`.

| Call | Checks |
| --- | --- |
| `exists(path)` | A regular file exists, even if empty. |
| `hasText({ includes, ignoreCase, file, when })` | Require a nonblank final reply or named final file and every literal term. All options are optional. Omit `includes` or use `[]` for text alone. Terms must be nonblank. Matching is case-sensitive unless `ignoreCase: true`. Unknown reply boundaries give `unverified`. |
| `unchanged(path)` | One original entry is intact. Check a directory's contents separately. A missing original entry leaves this unverified. |
| `onlyChanges(paths)` | Every net change is on the exact list. `[]` permits none. A listed file can still be deleted. |
| `skillUsed(boolean)` | Require observed activation or confirmed bypass. |
| `readReference(path, { expected })` | Check a skill-relative read. Default true. Use `expected: false` to require a confirmed bypass. |
| `readFixture(path, { expected })` | Check a workspace-relative read of any staged file, including `AGENTS.md`. Same default and coverage rules as `readReference`. |
| `ranScript(path, { exitCode })` | Require a confirmed launch. Omit `exitCode` if success is a separate question. |
| `exits(code)` | Require this exit code from a verifier, including a deliberate nonzero exit. |
| `toolCalls()` | Measure recorded calls. Wrap this metric in `defineScore` with bounds or `reportOnly`. |

### Score context

The evaluator supplies read-only evidence. Use the same context for local and built-in rules.

| Field | Contents |
| --- | --- |
| `scenario`, `condition` | Scenario `id` and original first `prompt`, plus the selected condition. |
| `agent` | `id`, `harness`, requested `model`, `confirmedModel` and effective `settings`. |
| `recording` | `id`, `repeat`, `attempt` and `metadata`. A retry or fresh attempt keeps the repeat number. |
| `turns`, `reply` | Each turn has its effective `prompt`, all assistant `text`, final `reply`, `stopReason`, `calls` and `events`. The top-level reply is the last final answer. Null means the boundary is unknown. |
| `calls`, `events` | Calls across turns and the recorded ACP events. Each call includes `id`, `kind`, `status`, `paths`, `input`, `output` and `lines`. Optional fields include `source` (`tool_call`, `fs/read_text_file` or `fs/write_text_file`), `title` and `terminal` with `output`, `exitCode` and sometimes `cwd`. |
| `activation`, `activity` | Skill status, observations and coverage. `activity.workspace` covers all staged files. |
| `original`, `workspace`, `changes` | Staged and final snapshots and their net difference. Each can be null. `file` is available only on request. |
| `verification` | `{ code, stdout, stderr }` for a verifier's rules. Otherwise null. |
| `usage` | `toolCalls`, `durationMs`, `inputTokens`, `outputTokens`, `peakContextTokens` and `cost`. Each has `value`, `unit` and `source`. Null means unknown. Preserve measured zeroes. |
| `signal` | AbortSignal for cooperative cancellation. |

### Files and changes

Use `await readBytes(tree, path)`, `await readText(tree, path)` or `await readJson(tree, path)` from `'acp-evals'`. A successful read gives `{ status: 'ok', value }` with a Buffer, UTF-8 string or parsed JSON value. Empty text and JSON null are valid.

A diagnostic has `message` and a `status` of `missing`, `wrong-type`, `unavailable` or `invalid` for malformed JSON. Readers never follow links. Invalid paths and failed integrity checks throw. A missing deliverable can fail a task. An omitted body cannot establish failure.

`tree.entries` is a sorted manifest of paths and kinds. Files include a digest and executable flag. Directories include empty ones. Symlinks retain their literal target. Each change includes `path`, `kind` (`created`, `modified` or `deleted`) and the applicable `before` and `after` entries. A move gives two changes. A type replacement gives one modification. An empty array means equal endpoints. Check activity separately for reverted edits.

### Skill activity

`activation` is `observed` for an attributable successful `SKILL.md` read. It is `ruled_out` only with complete read coverage across turns. Otherwise it is `unknown` or, without an installed skill, `not_applicable`. Limit activation requirements to installed conditions.

`activity.observations` includes `action` (`read` or `execute`), skill-relative `path`, one-based `turn`, `callId`, `lines`, `outcome` and `exitCode` when known. `activity.coverage` records completeness by action, path and turn. The runner recognizes direct reads and some terminal output attributable to the staged file. It requires a structured launch for a script. An outer shell's successful exit does not prove a nested script ran.

`activity.workspace.observations` and `activity.workspace.coverage` use the same fields with paths relative to the workspace root. They include fixture files in `absent` controls. Older recordings without this evidence supply empty arrays. A complete, attributable printout can establish a read even if a later command fails. A filename mention, partial printout, denied read or verifier launch cannot.

A successful read passes the default requirement and fails `expected: false`. Ruling a read out requires `complete: true` for that path on every turn. Otherwise both checks stay unverified. For order-sensitive checks inspect the events. Rule order says nothing about action order.

### Test a rule

Import `evaluate` from `'acp-evals/testing'`. Use `await evaluate(rule, fixture, { config, cwd })` for one definition or `score(id)`. The last two arguments are optional. A reference loads the project config unless you supply one. Supply partial context and complete `files` or `originalFiles` maps of paths to text or bytes. `{}` as a file map means an empty tree. Omit that map for unavailable evidence.

The result includes `id`, `label`, `policy`, `status` and applicable diagnostics. If a supplied condition excludes the rule, the result is `undefined`. Supply `verification` to exercise a process score. This helper never launches a verifier. [Runnable example](authoring.md#test-the-score-offline)

## Verifiers

A verifier produces process evidence. A score judges it. In config, register `defineVerifier(id, request, rules)` or a group such as `defineVerifier('parser', [verify('syntax'), verify('sale-tags')])`. Import both operations from `'acp-evals'`. Select `verify('parser')` in the suite. Duplicate registrations, cycles and unknown IDs are errors. [Complete verifier module](../examples/parser/verifiers.mjs)

- Set `base` to `'final'` or `'original'`. Supply an argv array such as `command: ['node', '--check', 'tags.mjs']` and a positive `timeoutMs`. Optional `cwd` defaults to the copy's root. Optional `stdin` defaults to empty text.
- Set `hidden` to a trusted file. The runner adds it by basename at the copy's root after the trial. A tested program can read it during verification.
- Use `overlay: [{ fromFinal: 'test.mjs', to: 'test.mjs' }]` with the original base to test a submitted regression test against the old implementation. Destinations must be new. Check the failure message as well as a nonzero exit.

The runner shares one process result among its scores. Distinct commands use separate copies. Matching receipts can replay without Docker. The receipt key covers the image and limits, base, working directory, command, input, timeout, overlay and prepared files including the hidden check. A changed check can require new verification with zero new model sessions.

### Docker setup

Use a trusted local Linux or macOS Docker host with the Unix socket at `/var/run/docker.sock`. Install this pinned Node 24 Alpine image separately if you authorize a download.

```sh
docker pull node@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f
```

After review, use `npx acp-evals cleanup --verify` to run missing checks against recorded files. Verification never pulls an image or falls back to running the command on the host. A missing local image or missing input leaves checks unverified. A normal process exit supplies evidence. Launch errors, resource failures and timeouts indicate infrastructure trouble.

The container runs as UID 1000 with a read-only root and workspace, no external network, dropped capabilities, one CPU, 256 MiB memory, 64 processes and a 16 MiB temporary filesystem. Limits include 4096 entries, 32 MiB of workspace data, an 8 MiB hidden file, 64 KiB of command arguments and 1 MiB each for stdin, stdout and stderr. The runner requests forced container removal after execution or cancellation. Keep secrets out of the files and arguments. A process can forge its own success message.

## Recordings

Private state defaults to `.acp-evals/` under the project. Exclude it from source control. `--state DIR` overrides `ACP_EVALS_STATE`. Protect recordings, reports and the budget ledger together.

The first complete capture for exact inputs stays selected, including a failed answer. A fresh run grades the new attempt and keeps history. Read `--verbose` before using `npx acp-evals promote RECORDING_ID` to change the local selection. Promotion keeps earlier attempts.

The input key covers the entry path, scenario ID, alias, effective prompts, staged manifest, harness, launch command, requested model, settings, tool restrictions, read coverage, timeout, condition and repeat. Changing only a budget, score, threshold or display label permits regrading. A skill edit can leave an absent control reusable. External adapter updates or account changes can escape this key. Request fresh evidence when they matter.

Use `npx acp-evals compare before.acp-bundle after.acp-bundle` or supply two local recording IDs. It shows the latest saved grades and changed inputs without regrading. Check unmatched rows, settings, prompts, files and policies before interpreting differences. To compare scoring changes, run the same trusted local definitions against each compatible recording.

### Share a recording

Review a narrow selection in private. Export requires a complete recording for every selected trial. Use a new output file.

```sh
npx acp-evals export receipt --agent editor --condition present --repeat 1 --preview
npx acp-evals export receipt --agent editor --condition present --repeat 1 --out review.acp-bundle
npx acp-evals inspect review.acp-bundle
```

Inspect the prompts, events, tool arguments, files, usage, grades, attempt history and verifier output. Export checks for some credential patterns. It cannot guarantee that private data is absent. `--omit path1 path2` removes matching file bodies from both snapshots. Copies can remain elsewhere. The manifest retains digests so some comparisons still work. Keep the bundle private until you have reviewed all fields.

`inspect` checks integrity without loading a project or executing supplied programs. A digest cannot authenticate the sender. Replay in a trusted project with the same suite, config and inputs.

```sh
npx acp-evals receipt --agent editor --condition present --repeat 1 --from review.acp-bundle
```

## Reports and CI

Run `npx acp-evals --ci --format json` for the full local replay. Supply `--from FILE` for a reviewed bundle with matching coverage. No provider login is necessary. A committed `.only` blocks CI. A filter or changed-only run can pass with partial coverage. Check `partial`, `focused`, `excluded`, `diagnostics` and `trials` before claiming full coverage.

| Exit | Meaning |
| --- | --- |
| 0 | Selected requirements passed, or the requested operation succeeded. A plan can list missing evidence and still succeed. |
| 1 | At least one check failed without an overriding error. A failed control counts. |
| 2 | Incomplete required work, grader or infrastructure error, invalid request, blocked run or unresolved migration. |
| 130 | Cancellation. Inspect history before trying again. |

Every selected required repeat must pass. Missing, stale, blocked and in-progress trials lack current coverage. An unverified required score or an ungraded required trial blocks a pass. Report-only measurements do not impose a threshold. A broken scorer still produces an error. Read individual scores even when a different error determines the exit.

Use `summary` for trial totals, planned sessions, prompts and verifications, actual starts (`live`), `livePrompts`, `unknownLivePrompts`, joined work, replays and costs. `budget` shows remaining capacity and blockers. A matrix separates selected trials from checks. Multiple scores on one recording still give one observation. [Analyze a failure](error-analysis.md)

## Migration

Keep the v2 checkout, offline plan and recordings for comparison. V3 cannot replay v2 recordings. In a working copy, preview a declarative suite before applying the edits.

```sh
npx acp-evals migrate --source v2 --target v3 evals/release.eval.mjs
npx acp-evals migrate --source v2 --target v3 evals/release.eval.mjs --write
npx acp-evals release --plan
```

The preview parses files without importing them. For supported static suites the v2 upgrade creates sibling `*.acp-evals.mjs`, `.js` or `.ts` entries and `acp-evals.config.mjs`. It preserves the original files. Review each unresolved file, line, reason and next action. Dynamic factories, ambiguous bindings, conflicting destinations and checks outside the supported subset can require manual work. If the preview has unresolved locations, `--write` applies no edits.

Compare prompts, staged inputs, models, conditions, repeats, scores and session counts. Test a passing and a broken result. V2 could expand all conditions by default. Preserve them explicitly. [Check migration semantics](v3-rfc.md#upgrade-in-one-direction) before authorizing any fresh samples.

For the earlier API draft, `--source draft --target v3` and `--source v3 --target draft` handle the reversible subset. `--write` edits those files in place. Pass source modules or JSON argument arrays beginning with `"acp-evals"`. The transforms distinguish the old score constructor from v3 references and map `--mode` and `--configuration` to `--condition` and `--agent`. Check positional filters by hand. This inverse does not recreate a v2 suite.
