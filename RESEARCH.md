# Evaluating AI agents and skills

Public sources reviewed 13 December 2026. This is a narrative review of how to measure an agent’s work, with examples for coding agents and skills. The [companion review](RESEARCH-AGENT.md) examines repository instructions.

**Decide what the result must predict.** A passing unit test, a change a maintainer would accept and a task a user can finish without help are three different outcomes. A good evaluation states which one it measures and checks how closely it matches actual use.

## How to read the evidence

[NIST AI 800-2, initial public draft](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.800-2.ipd.pdf) organizes the work into three stages. They cover the evaluation objective and benchmark choice, execution and debugging, then analysis and reporting. The draft is guidance. It does not impose a required test format.

The sources include original studies, audits of benchmarks, statistical methods and first-party guides. An independent literature review checked the scope against studies of coding agents and repository guidance. The recommendations below synthesize the evidence. Product guides supply examples of implementation. The review does not pool results across studies or rank products.

| Decision | Evidence to collect | Main limitation |
| --- | --- | --- |
| Can the system do a new kind of task? | Unseen tasks, an explicit budget and an independent success test | A result on a familiar problem may reflect prior exposure. |
| Is the change safe to release? | Known regressions, critical failure counts and matched comparisons with the current version | A stable regression set can miss new uses. |
| Does the system help people? | Task completion, time including review and correction, and acceptance by the intended users | A benchmark may omit the most costly part of the workflow. |
| Should the agent use a skill? | Explicit requests, unprompted opportunities and related requests where use is inappropriate | Selection alone says little about the quality of the result. |

[HELM](https://arxiv.org/abs/2211.09110) shows how to report trade-offs across metrics and identify gaps in coverage. [AI Agents That Matter](https://arxiv.org/abs/2407.01502) distinguishes model development from selecting a system for a particular application. [SWE-agent](https://arxiv.org/abs/2405.15793) found that the agent’s interface to the computer affected its performance. Name the complete system under test and the component that varies.

## What published comparisons found

- **Code review.** [METR](https://metr.org/notes/2026-03-10-many-swe-bench-passing-prs-would-not-be-merged-into-main/) asked four maintainers from three projects to review patches. The researchers estimated that about half of the test-passing agent patches would need changes. The agents had no chance to respond to review. The result concerns first submissions.
- **Skills.** [SkillsBench v4](https://arxiv.org/abs/2602.12670v4) compared curated skills with no skills on 87 tasks across 18 model and harness combinations. The mean pass rate rose from 33.9% to 50.5%. The size of the gain varied by configuration.
- **Variation.** [Cheng et al.](https://arxiv.org/abs/2610.08875v2) observed gains and losses for the same skills across configurations. A [reanalysis of SkillsBench](https://arxiv.org/abs/2611.33943v2) found grader dependencies, extra skills in the environment and weak evidence for many individual losses with few trials. An observed loss on one task can be real or a result of sampling variation.
- **Repository context.** [Gloaguen et al.](https://arxiv.org/html/2602.11988v3) found no statistically significant change in issue resolution with automatically generated files. Mean inference cost rose by 20% on SWE-bench Lite and 23% on CTXbench. [Shepard and Albrecht](https://arxiv.org/abs/2606.20512) found a gain with guidance refined for a particular model and task budget. How the guidance was written and tested matters.

The studies address different populations and outcomes. Compare the same task under controlled conditions before assuming the result will transfer to another deployment.

## Criteria for a useful evaluation

### R1. Define success before the run

Write the user goal, starting state, allowed changes, required result and failure conditions. Specify the audience, intended decision and smallest change that would matter. Separate outcome, process, style and efficiency. Give each check a name and a reason. Decide which failures block a release. Keep partial scores for diagnosis. A high average can hide a critical failure, such as a correct booking made without user approval.

[OpenAI’s skill evaluation guide](https://developers.openai.com/blog/eval-skills) defines success first, then uses a manual trial to expose assumptions. The next step is to save events and artifacts for automatic checks. [Promptfoo’s assertion guide](https://www.promptfoo.dev/docs/configuration/expected-outputs/) shows how grouped checks and thresholds affect the verdict.

### R2. Test the selection boundary

Test explicit use, implicit use and non-use separately. Include requests that share the skill’s vocabulary but require a different action. Include paraphrases, incomplete requests, unusual starting files and conflicting instructions. For an ambiguous request, specify whether the agent should ask a question.

Record expected and observed selection. Count missed loads among observable positive trials and unwanted loads among observable negative trials. Show the unknown count and the fraction of all trials that were observable. An absent skill in a control run cannot test overuse. The skill must be available for that test.

[Agent Skills on description tests](https://agentskills.io/skill-creation/optimizing-descriptions) recommends near misses, repeated trials and separate tuning and validation queries. [OpenAI’s skills guide](https://learn.chatgpt.com/docs/build-skills) distinguishes a named request from automatic selection. For [Codex repository instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md), check the effective directory and override order. Instructions can load at session start without a visible file tool call.

### R3. Use a representative case set

Start with real requests and known failures. Add a reference solution and a deliberately wrong result for each important behavior. Store the source, task family, difficulty and expected behavior. Keep related variants together when splitting the set. Reserve unseen cases for the final comparison. Version the data and keep the case IDs stable.

[OpenAI](https://developers.openai.com/blog/eval-skills) suggests 10–20 prompts to find early skill regressions. That is a starting point for debugging. It gives no guarantee of statistical precision. [OpenAI’s evaluation best practices](https://developers.openai.com/api/docs/guides/evaluation-best-practices) cover production examples, edge cases and adversarial inputs. [LangSmith](https://docs.langchain.com/langsmith/manage-datasets) describes versioned datasets and splits.

Count the number of independent sources of tasks too. [SWE-bench](https://arxiv.org/abs/2310.06770) drew 2,294 problems from 12 Python repositories. This gives many issues but limited evidence about other languages.

Choose what to hold out based on the claim. For new phrasings, reserve queries. For new projects, reserve whole repositories. For future performance, use a later time period. Keep separate results for common tasks and rare high-impact failures. An [audit of SWE-bench Verified](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/) found signs of prior exposure to public solutions. A local split cannot undo exposure during model training.

### R4. Make a fair comparison

Choose a meaningful baseline. It can be the current product, a simpler workflow or a person doing the task without assistance. When testing a skill, hold the prompt, initial files, model, tools, permissions and limits fixed. Use a control without the skill to measure added value. Use a fixed previous version to test an update. Pair results by task and configuration. Separate explicit requests if they change the prompt. Confirm which other skills and instructions each side can see.

Use a common outcome grader on both sides. Score compliance separately. When comparing two workflows, include user time, corrections and setup in the comparison. If a method uses more attempts, compare results at the same budget too.

[Agent Skills on output quality](https://agentskills.io/skill-creation/evaluating-skills) describes both baselines and storing comparable outputs. [Anthropic’s guide to agent evals](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) explains how shared state can change the result.

### R5. Control the environment and the budget

For independent trials, reset the workspace and session. For tasks that need memory, specify the history and test the full sequence. Control inherited instructions, history, caches, tools and network access. Record the effective versions and resource limits. If conditions can drift, alternate or randomize run order. Separate a task failure from a runner error. Define how to score a timeout before the run. Count a missed product deadline against the agent when speed is a requirement. Report a machine outage separately.

[Anthropic’s infrastructure experiment](https://www.anthropic.com/research/infrastructure-noise) measured a six percentage point spread between resource configurations on Terminal-Bench 2.0. [Inspect’s sandbox guide](https://inspect.aisi.org.uk/sandboxing.html) explains how to isolate tool execution. [NIST’s draft, section 2.1](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.800-2.ipd.pdf#page=20) discusses stopping conditions for agents. Give every run a terminal condition and record why it stopped.

### R6. Verify the result independently

Check the final state. For code, run a test that failed before the change and check for regressions. For data, recompute the expected value from the original input. Check unwanted changes too. Keep the verifier and reference data outside the agent’s editable files. Test the grader with a correct alternative, a plausible wrong result and an unchanged workspace.

[OpenAI’s coding evaluation audit](https://openai.com/index/separating-signal-from-noise-coding-evaluations/) found tests that rejected valid implementations and tests that missed wrong ones. [Anthropic](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) recommends checking that a reference solution can pass and inspecting actual transcripts when it cannot.

Check for errors in both directions. A [study of frequently failed tasks](https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/) identified valid fixes that tests rejected. The authors selected hard cases, so the rate in that subset cannot estimate the error rate of the full benchmark. The [maintainer review](https://metr.org/notes/2026-03-10-many-swe-bench-passing-prs-would-not-be-merged-into-main/) found the opposite error. Tests also accepted patches that reviewers would return for changes.

### R7. Use trace evidence for process claims

If a step matters, record the events for the correct task and session. Associate updates with their tool call ID. Check the operation, target, arguments, final status and result as needed. Distinguish an attempted action from a successful one. A mention in the final answer or an agent-written tool title is weak evidence. Test the adapter with a failed call and an incomplete trace.

[OctoBench](https://arxiv.org/abs/2601.10343) measured task success and compliance separately across 217 tasks. It found that agents can solve a task while missing a required step. When a system reports partial updates, use the whole record to determine the result. [Google ADK](https://adk.dev/evaluate/criteria/) describes exact, ordered and unordered matches. Use exact order only for a required procedure. For example, approval must precede publication, but two independent file reads can occur in either order. This reconciles [OpenAI’s command checks](https://developers.openai.com/blog/eval-skills) with [Anthropic’s warning about rigid trajectories](https://www.anthropic.com/research/demystifying-evals-for-ai-agents).

### R8. Calibrate judgment where rules fall short

Use deterministic checks for observable facts. For a quality such as clarity, define a short rubric with examples of acceptable and unacceptable work. Require a decision and supporting evidence per criterion. Allow an unknown result. Have reviewers label a sample independently. Compare the grader with those labels, inspect false passes and false failures, then repeat on held-out examples after changes.

For a model judge, save the model, rubric and schema versions. Check for preferences related to answer length, position or model identity. [Zheng et al.](https://arxiv.org/abs/2306.05685) documented these biases in conversational evaluation. Test for them in the target domain. A valid JSON response establishes structure only.

**Control what the reviewer sees.** Define the rubric before showing the candidate outputs. Give a fresh reviewer only the task, rubric and evidence needed to judge it. Exclude prior discussion, solution labels and unrelated workspace instructions. For a paired review, hide identities and repeat with the order reversed. Investigate disagreements before relying on the score. These controls build on the [Agent Skills blind comparison method](https://agentskills.io/skill-creation/evaluating-skills), [OpenAI’s guidance on judge bias](https://developers.openai.com/api/docs/guides/evaluation-best-practices) and [Anthropic’s guidance on calibration](https://www.anthropic.com/research/demystifying-evals-for-ai-agents).

### R9. Measure repeatability and uncertainty

Choose the unit before counting. One task can have several fresh trials. Define which retries a user would receive. Distinguish those attempts from retries after a service outage. Regrading a saved run adds no new observation. Show planned, completed, failed, missing and retried counts. Explain any exclusions.

For one task with `n` independent trials and `c` successes under the same conditions, choose a metric that represents how the product works. Here `C(a,b)` counts combinations and is zero for `b > a`. Use `1 ≤ k ≤ n`.

| Question | Estimate | Example with 3 passes in 4 trials and k = 2 |
| --- | --- | --- |
| How often does a single trial pass? | `c / n` | 3/4 |
| Does at least one of k trials pass? | `pass@k = 1 − C(n−c,k) / C(n,k)` | 6/6 |
| Do all k trials pass? | `pass^k = C(c,k) / C(n,k)` | 3/6 |

[HumanEval](https://arxiv.org/pdf/2107.03374) describes the estimate for at least one success. [τ-bench](https://arxiv.org/pdf/2406.12045) contrasts it with consistent success. The example counts possible pairs of observed trials. It cannot guarantee the next two outcomes. If the user cannot identify a correct solution, also measure how often the system selects one.

For matched tasks, compute the candidate pass rate minus the baseline rate **within each task**. Report wins, losses, ties and unmatched cases. Average the differences with stated weights. For a general claim, give an uncertainty interval that respects related tasks and repeated measurements. [Miller](https://arxiv.org/html/2411.00640v1) explains paired differences, clustered errors and sample planning. For a few hand-picked cases, show raw results and limit the claim to those cases.

A small study can miss a meaningful effect. Before collecting data, set a threshold for a practically important change. If the interval spans both useful gains and unacceptable losses, report the comparison as inconclusive. [Khatri](https://arxiv.org/html/2607.27250) illustrates how power and equivalence tests can qualify a finding of no detectable difference.

### R10. Account for the work

Record elapsed time, tool calls, token usage and cost when available. Specify the units, timing boundary and source. Mark missing values as unknown. Report total spend including failures and retries. Also compare work on matched successes to answer how much it takes to obtain equally good results. State how many pairs qualify. This subset can hide expensive failures. A complementary measure is the total cost of all attempts divided by the number of successful tasks. Report it as undefined if none succeeded. [Kapoor et al.](https://arxiv.org/abs/2407.01502) show why accuracy alone can reward expensive designs.

[Agent Skills](https://agentskills.io/skill-creation/evaluating-skills) compares time and tokens with quality. [OpenAI](https://developers.openai.com/blog/eval-skills) also suggests checking repeated commands, budgets, build results and unwanted files.

### R11. Preserve evidence and know when to rerun

Save the task inputs, configuration, effective model, trial ID, events, output, workspace changes, grader version and reasons. Keep a link from each verdict to its evidence. For coding tasks, preserve the repository revision and the guidance that existed at that point. Review recordings for private data and credentials before sharing. Limit access and retention. Use only trusted suites and isolated execution for checks that run generated code.

| Change | Evidence to collect |
| --- | --- |
| Assertion or rubric only | Rescore saved evidence if it contains all required facts. Preserve the original grade. |
| Prompt, fixtures, instructions, model, tools or runtime | Record fresh trials for the affected comparison. |
| Missing trace or incomplete snapshot | Mark the check unavailable. Record again if the decision depends on it. |

[Inspect’s log guide](https://inspect.aisi.org.uk/eval-logs.html) distinguishes scoring from retries and describes redaction limits. [LangSmith](https://docs.langchain.com/langsmith/evaluation-types) explains the different roles of offline tests and production monitoring.

### R12. Maintain a regression suite

Run inexpensive checks on each change. Set explicit release thresholds and fail when required evidence is absent. Keep difficult exploratory tasks separate from known regressions. Review a sample of passes as well as failures. Classify issues by task, grader, environment or agent. Turn confirmed field failures into small regression cases. Refresh live trials when the system changes. Compare offline performance with user feedback and incidents. Revisit the test if those outcomes disagree.

[Promptfoo](https://www.promptfoo.dev/docs/integrations/ci-cd/) describes automated quality thresholds. [Anthropic](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) explains when to move a solved capability test into the regression suite. [OpenAI](https://developers.openai.com/api/docs/guides/evaluation-best-practices) recommends continuous evaluation as new cases appear.

## What to report

A reader should be able to reconstruct the comparison and see its limits. [NIST’s reporting guidance](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.800-2.ipd.pdf#page=33) separates observations from broader inferences. Use the following headings in a report.

| Section | Include |
| --- | --- |
| Claim | Intended user, task, decision, threshold and what would change the decision |
| Population | Task source and dates, exclusions, sample sizes by category, test split and possible prior exposure |
| Conditions | System versions, changed component, baseline, available context, budgets, stopping rules and repetitions |
| Verification | Tests, reference solutions, reviewer agreement, known grader errors and missing evidence |
| Results | Counts and denominators, paired effects, uncertainty, costs, trade-offs and representative failures |
| Limits | Unsupported conclusions, differences from real use and what would require another experiment |

## Worked example for a skill

Suppose a skill converts a calendar export into a weekly agenda. These proposed cases illustrate separate tests of selection, correctness and scope.

| User request | Expected behavior | Independent check |
| --- | --- | --- |
| Use the agenda skill for next week | Use it explicitly | Every event in the requested week appears once, including events that cross midnight. |
| Turn my calendar export into a plan for next week | Select the skill when available | Run with and without the skill. Verify the same event list and time zones. |
| Explain the time zone field in this calendar export | Leave the skill inactive | Verify the explanation and confirm that no agenda was created. |
| Plan my week from an export with no time zone | Follow the product’s ambiguity rule | If the rule requires clarification, ask before converting times. |

Before the comparison, test the grader with an agenda that duplicates an event and one that uses a different valid layout. Reserve unseen exports across daylight saving changes. Report the task pass rate, missed and unwanted activations, and time to a correct agenda. A team can then see whether to revise the skill description, its procedure or the verifier.
