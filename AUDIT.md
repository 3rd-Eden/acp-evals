# Audit of acp-evals 1.2.1

> Historical review. The examples, commands and findings refer to the earlier checkout. See the [v3 reference](docs/reference.md) for current behavior.

Reviewed 13 December 2026 at commit `14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47`. This audit applies the [12 research criteria](RESEARCH.md#criteria-for-a-useful-evaluation) to the runner, examples, reports and saved evidence. The [repository instruction study](RESEARCH-AGENT.md) covers `AGENTS.md` in more detail.

**Use the package to inspect specific behavior and replay regressions. Fix the comparison and gate checks before using a passing report to approve a change.** A partial regrade produced an apparent improvement with no change to the agent output. A gate for the wrong mode returned success when every selected check failed.

The strongest features are evidence verification, independent copies for each grader and conservative handling of missing cost data. See the [full comparison](#how-the-package-compares-with-the-research), [repository instruction tests](#additional-tests-for-repository-instructions) and [reproduction commands](#verification-and-reproduction).

## What the recordings establish

The [archive](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/snapshots/grok-4.7/provenance.json) contains two matched comparisons from Grok 4.7 through Cursor ACP. Each condition has one completed trial. The [verification notes](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/docs/verification/README.md#reproduce) describe a fifth, explicit skill trial. Its recording is outside the archive. The interrupted receipt attempt supplies no additional observation.

| Case and mode | Bundled checks passed | Tool calls in JSON | Seconds | Observed result |
| --- | ---: | ---: | ---: | --- |
| Summary, absent | 1/2 | 3 | 48.44 | Correct counts. The [last line](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/AUDIT.md#what-the-recordings-establish) failed the format check. |
| Summary, discovery | 2/2 | 5 | 44.32 | Correct counts. Read the staged skill and met the format requirement. |
| Receipt, absent | 0/1 | 3 | 49.32 | Commentary followed by `UNCONFIGURED`. |
| Receipt, present | 1/1 | Unknown | 30.75 | Only the exact receipt from `AGENTS.md`. |

Both replays exited `0` because both suites allow baseline failures. Neither pair qualified for an efficiency comparison under the bundled checks. The receipt treatment exposed no tool calls and no reported count. Its JSON value is `null`. Token totals and costs were unavailable for all four trials.

**The summary result depends on the question.** I rescored the same recordings with three separate checks. They required unchanged input, both correct component counts and the correct total. The checks accepted either capitalization and an optional colon. Both trials passed 3/3. Discovery used two more visible calls and finished 4.12 seconds sooner in this pair. Only discovery followed the requested skill format. One pair cannot establish a typical speed or accuracy gain.

**The receipt tests information transfer.** The expected text occurs only in the policy. The [grader](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/receipt.eval.mjs#L5-L30) requires it even when the file is absent. A perfect fallback would fail that check. Test the fallback and the exact receipt separately. Use a second task that both conditions can solve to measure general benefit.

## Findings in priority order

The first four findings can change a decision without a corresponding change in agent behavior. The remaining findings concern what the examples and reports can establish. The tests below used disposable copies or a [local ACP peer](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/test-support/local-agent.mjs#L77-L103). Synthetic results describe the evaluator.

### 1. A partial regrade can report an improvement

**High · R4, R11.** I graded both saved summary trials with a check named `example` that always failed. I then changed it to pass and regraded only `discovery`. The two grader fingerprints differed. The full report listed `example` in `improvements` and returned success. The recordings were unchanged.

[Selective grading](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/suite.mjs#L687-L716) updates the selected fingerprints. [Pair comparison](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L413-L432) checks each grade against its own fingerprint and matches checks by name. [Comparison across revisions](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L546-L559) already rejects different graders.

**Fix first.** Require equal grader fingerprints for comparisons within a suite. For unequal fingerprints, identify the affected pair and withhold quality and effort differences. Require a common regrade before a comparison can pass. Until then, replay the full pair with one suite definition. Set [`graderRevision`](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/suite.mjs#L108-L122) for imported helpers and captured values.

### 2. A quality gate can pass without checking any selected mode

**High · R1, R12.** I set `quality.pass` to `['present']` on the saved skill suite, which has only `absent` and `discovery`. I used one failing check for each trial. The report returned `{ met: true, results: [] }` and exit code `0`.

The [schema](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/schema.mjs#L66-L75) accepts the mode. [Gate evaluation](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/report.mjs#L104-L140) skips unlisted modes, checks for zero selected rows and calls `every` on the empty result list. A selection can contain rows and still have zero applicable requirements.

**Fix.** Reject a required mode that the full suite cannot produce. For an intentional filter, distinguish skipped requirements from satisfied ones. Test an empty list, an impossible mode and a filter that excludes every required mode. Give CI a way to require complete coverage. Preserve explicit baseline exemptions.

### 3. A grader exception can count as an agent failure

**High · R6, R12.** I threw a `TypeError` only while grading the allowed baseline. The report counted one failed assertion, zero setup errors and an improvement for discovery. The exit code was `0`.

The [grader](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.mjs#L648-L675) deliberately treats ordinary exceptions as failures, as the [test](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.test.mjs#L57-L79) confirms. The [authoring guide](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/docs/authoring.md#decide-what-passes) gives a broader guarantee about broken graders than this behavior supports.

**Fix.** Keep assertion failures and explicit negative results as quality failures. Classify unexpected exceptions as grader errors, with a compatibility option if needed. A broken grader should give exit `2` and no improvement. Until then, use `SetupError` for unavailable grader inputs. Assert explicitly when the agent omits a required deliverable.

### 4. Changes to executable files and empty directories can reuse stale trials

**High · R5, R11.** I recorded a local trial with a skill script at mode `0644`. I changed it to `0755` and added an empty `data/` directory. Neither operation changed the execution fingerprint. The replay fingerprint also stayed the same. Recording into the same result root reused attempt 1 with the old permissions and no directory. A fresh root contained both changes.

[Input hashing](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/suite.mjs#L86-L102) covers file bytes and link targets but omits these properties. [Staging](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.mjs#L222-L236) copies them. The [saved workspace hash](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/recording.mjs#L66-L90) already includes directories and executable status.

**Fix.** Version the input fingerprint and include the directory layout and executable flags that reach the workspace. Test each change separately for live reuse and replay. Until then, record in a fresh directory after either change.

### 5. The skill examples can pass without the behavior they illustrate

**High for claims about skill use · R1, R2, R6, R7.** I ran the following controlled tests. The saved Grok discovery transcript has stronger evidence than the example requires. The [archive test](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/test/recorded-behavior.test.mjs#L48-L70) independently checks the skill read, returned content and later edit.

| Test input | Result | Change to the evaluation |
| --- | --- | --- |
| A [summary](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/skill.eval.mjs#L16-L25) with [incorrect rows and a correct total](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/AUDIT.md#5-the-skill-examples-can-pass-without-the-behavior-they-illustrate). The only reported tool was a successful `ls`. | Both [recorded suite checks](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/snapshots/grok-4.7/skill.eval.mjs#L14-L24) passed. Skill activation was `unknown`. | Require correct rows and total from the original CSV. Grade input preservation and formatting separately. For process claims, check the exact read or the target edit. |
| A [nearby task](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/skill.eval.mjs#L28-L39) with a completed read of the staged skill and the requested `4` in the output file. | 1/1 passed despite the unwanted read. The [combined suite](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/instructions.eval.mjs#L11-L26) omits this case. | Add a request with similar terms, such as explaining the CSV headers without creating a summary. Test for unwanted use with the skill available. Keep unknown coverage separate. |
| A release skill with a name, no description and only `Bananas.` as its body. | The [opening check](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/authoring.eval.mjs#L24-L37) passed. It measures a narrow style rule. | Keep that rule. Check metadata and run the generated skill on a separate release task before claiming it works. |

### 6. A tool call from another session can count toward the trial

**Medium · R7.** In a synthetic ACP transcript, session A received the prompt, replied and ended successfully. Only session B reported a completed read of the target skill. The recording verified, `skillActivation` returned `observed` and telemetry counted one tool call. This tests a mixed stream. The bundled results do not show this failure.

[Verification](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/recording.mjs#L181-L203) checks for activity on the prompted session. [Skill detection](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L65-L85) and [telemetry](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L272-L296) then scan the whole capture. Grouping duplicate tool IDs by session does not decide which session to score.

In a second test, the read was pending when the prompted session ended. With `completeReadCoverage: true`, the result was `ruled_out`. Without that flag, it was `unknown`.

**Fix.** Scope scoring to the verified session and turn. Preserve the full trace for inspection. Add tests for an unrelated session, a pending read and a legitimate read within the measured turn. Keep unresolved reads unknown.

### 7. The text report mixes counts with differences

**Medium · R10.** In the 3/3 regrade above, JSON showed three baseline calls, five discovery calls and a difference of +2. The table printed `calls 3` and `calls 2`. [The renderer](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/report.mjs#L200-L227) changes the meaning of the column for a comparable treatment. A reader can infer the opposite result.

**Fix.** Show the count and signed difference in separate columns, as for peak tokens. Add a table test where the treatment takes more calls. Use the JSON report for decisions in the meantime.

## How the package compares with the research

“Extends” means the package adds a useful check beyond the basic workflow in [OpenAI’s skills guide](https://developers.openai.com/blog/eval-skills). It makes no claim of superiority over other frameworks. A gap in the example data does not imply a missing API.

| Criterion | Assessment | Evidence and limits |
| --- | --- | --- |
| [R1 Success](RESEARCH.md#r1-define-success-before-the-run) | Matches | [Named checks](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/schema.mjs#L35-L51), per-check diagnostics and [explicit denominators](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/report.mjs#L143-L162) separate check totals from trial totals. The summary case combines several claims. |
| [R2 Selection](RESEARCH.md#r2-test-the-selection-boundary) | Extends, with a coverage gap | [Three evidence states](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L56-L85) distinguish an observed read from unknown coverage and a ruled-out read. The examples do not score unwanted skill use. |
| [R3 Cases](RESEARCH.md#r3-use-a-representative-case-set) | Gap in the evidence | The two distributed tasks use one model and adapter. The file called [held-out.csv](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/fixtures/held-out.csv) is the task input. It supplies no independent validation split. |
| [R4 Comparison](RESEARCH.md#r4-make-a-fair-comparison) | Extends | [Pairing](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L488-L530) uses case, configuration, harness, model and repeat. [Explicit mode](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/suite.mjs#L124-L127) adds a path to the prompt. Use discovery to test unprompted selection. See finding 1. |
| [R5 Environment](RESEARCH.md#r5-control-the-environment-and-the-budget) | Partial | [Fresh directories](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.mjs#L220-L245) and [checks for observed access to results](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.mjs#L461-L477) reduce leakage. [Private profiles](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/session/profiles.mjs#L6-L44) can retain user instructions and skills. The host controls access. |
| [R6 Outcomes](RESEARCH.md#r6-verify-the-result-independently) | Extends | [Each check gets a disposable copy](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.mjs#L609-L627). [The runner rechecks evidence](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.mjs#L666-L678) after grading. The bundled cases need stronger tests of wrong outputs. |
| [R7 Trace](RESEARCH.md#r7-use-trace-evidence-for-process-claims) | Partial | [Tool observations](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L43-L54) retain contributing lines and statuses. The example uses a broad activity check. See findings 5 and 6. |
| [R8 Judgment](RESEARCH.md#r8-calibrate-judgment-where-rules-fall-short) | Optional | [Custom checks](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/docs/authoring.md#assert-an-action) support asynchronous review. No calibrated human or model rubric ships with the examples. Deterministic facts need none. |
| [R9 Reliability](RESEARCH.md#r9-measure-repeatability-and-uncertainty) | Partial | [Repeats](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/suite.mjs#L183-L216) and [attempt history](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/suite.mjs#L298-L329) are separate. The plan groups repeats by mode. [The summary](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L564-L579) counts pairs per model without uncertainty or a per-task effect estimate. |
| [R10 Work](RESEARCH.md#r10-account-for-the-work) | Extends | [Effort differences](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L413-L470) require passing grades. [Cost per success](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/evidence.mjs#L354-L399) includes eligible failed attempts and handles unknown costs. It is per trial history. Aggregate spend still needs a separate calculation. |
| [R11 Evidence](RESEARCH.md#r11-preserve-evidence-and-know-when-to-rerun) | Extends | [Recording validation](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/recording.mjs#L206-L253) binds the evidence to the attempt. [Replay](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/replay.mjs#L19-L48) works on a copy. [Redactions](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/snapshots/grok-4.7/provenance.json) are documented for the archive. Review new captures before sharing. |
| [R12 Maintenance](RESEARCH.md#r12-maintain-a-regression-suite) | Partial | [Separate test commands](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/package.json#L42-L46) and [exit codes](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/report.mjs#L272-L280) support CI. This checkout has no GitHub Actions workflow. Replaying a recording cannot detect a change in a live model. |

## Additional tests for repository instructions

The [repository instruction research](RESEARCH-AGENT.md) distinguishes file placement, effective scope, rule compliance and user benefit. The following tests apply those distinctions to this package.

- **Receipt controls.** With a passing `present` row, the [gate](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/report.mjs#L104-L125) accepted all three simulated baseline replies. `UNCONFIGURED` and unrelated text failed the assertion. The configured receipt passed it. Use a strict check that chooses the expected reply by `run.mode`. Reject a leaked receipt in the control. On replay with that rule the saved baseline still failed because of its commentary.
- **Sorting.** The [release example](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/release.eval.mjs#L6-L16) uses `api, web, api`. Keeping the first occurrence of each item already satisfies the [alphabetical rule](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/examples/release-policy.txt). Add `web, api, web` and vary the names. The [local peer](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/test-support/local-agent.mjs#L119) responds to file existence. A real agent trial must test the meaning of the policy.
- **Discovery.** Planning accepted `AGENT.md`, `AGENTS.md`, `AGENTS.override.md` and `packages/api/AGENTS.md`. That checks placement only. The [nested test](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.test.mjs#L301-L317) uses a missing executable. [The runner](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/index.mjs#L220-L245) starts at the temporary workspace root and the [schema](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/schema.mjs#L38-L64) lacks a separate starting directory. Test startup from the root, a child and a sibling with a known repository root. Keep the parent policy as a shared fixture and vary the child file.
- **Background instructions.** `absent` means the runner omitted the candidate. A [Grok profile](https://github.com/3rd-Eden/acp-evals/blob/14e37d8d210e4d2d4202e9c9b25cc5039b2f9d47/session/profiles.mjs#L27-L37) can still include a user `AGENTS.md`. Use a controlled profile. Record the effective sources or their digests where possible. Label unknown sources. Keep credentials and private text out of shared evidence.

## Next comparison to run

Use a small bug fix that both conditions can solve. Keep the issue, starting tree and independent tests identical. Compare no guidance with a skill, then separately with a repository rule. Include a related task where the guidance should have no effect. Set the required outcomes and trial budget before recording. Use fresh trials in alternating order and keep a separate set of unseen tasks.

Track how often each condition produces a patch and how often that patch passes. Sample passing patches for blind maintainer review. Report matched wins, losses, ties, unknown observations, execution errors and total work by model and harness. Inspect every disagreement in the pilot. Expand across repositories before drawing a general conclusion. Keep the existing summary and receipt pairs as focused regression examples.

## Verification and reproduction

The initial research used the README and package metadata for context. A second reviewer derived criteria from public literature without the conversation history or local files. The workspace path was visible. I checked the findings against that review. The archive supplies evidence about two specific tasks. It has no cross-project sample, independent coding benchmark or maintainer review.

I used Node.js 24.9.0 and npm 11.6.0. A clean copy of the tracked files passed `npm ci`, all 5 recording tests, all 66 framework tests and the type check. The original checkout initially lacked the declared dependency `jsonc-parser`. After restoring dependencies offline, the same checks passed there. No live model ran. These tests cover the runner and the saved evidence. They give no estimate of current model performance.

Run these commands from a checkout with the locked dependencies installed.

```sh
npm test
npm run test:framework
npm run check:types
node cli.mjs plan examples/instructions.eval.mjs
for name in skill receipt
do
  node cli.mjs replay "examples/snapshots/grok-4.7/$name.eval.mjs" \
    --recordings "examples/snapshots/grok-4.7/$name" --format json
done
```

### Reproduce findings 1 to 3 offline

This probe uses a temporary copy for in-place grading. It leaves the archive intact. In 1.2.1 all three results show exit `0`. The first and third show an improvement. The second shows two failures and zero gates.

```sh
node --input-type=module <<'JS'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildReport, exitStatus, replaySuite } from './index.mjs'
import { gradeSuiteResults } from './suite.mjs'
import { suite } from './examples/snapshots/grok-4.7/skill.eval.mjs'

const recordings = 'examples/snapshots/grok-4.7/skill'
const withCheck = example => ({
  ...suite, cases: [{ ...suite.cases[0], checks: { example } }]
})
function show({ rows, gates, comparisons }) {
  const exit = exitStatus({ cells: rows, gate: gates })
  console.log({ exit, gates: gates.results.length,
    failures: rows.map(r => r.failed),
    improvements: comparisons.pairs[0].improvements })
}

const resultRoot = mkdtempSync(join(tmpdir(), 'audit-'))
try {
  cpSync(recordings, resultRoot, { recursive: true })
  await gradeSuiteResults(withCheck(() => false), { resultRoot })
  await gradeSuiteResults(withCheck(() => true), {
    resultRoot, filter: { modes: ['discovery'] }
  })
  show(buildReport(resultRoot))
} finally {
  rmSync(resultRoot, { recursive: true, force: true })
}

show(await replaySuite({
  ...withCheck(() => false), gates: { quality: { pass: ['present'] } }
}, { recordings }))
show(await replaySuite(withCheck(({ run }) => {
  if (run.mode === 'absent') throw new TypeError('grader bug')
}), { recordings }))
JS
```
