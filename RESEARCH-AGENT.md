# Evaluating repository instructions in AGENTS.md

Public sources reviewed 13 December 2026. This review covers the effect of repository instructions on coding agents. It distinguishes evidence from studies, product documentation and proposed experiments.

**Separate availability, delivery, compliance and benefit.** A file can exist in the repository without reaching the model. The agent can follow a rule by default. It can also follow the rule and deliver a worse result. Establish which claim the evidence supports.

| Claim | What to check |
| --- | --- |
| Availability | Inspect the actual task revision, filename, location and working directory. |
| Delivery | Check effective instructions or an observed load, accounting for imports, overrides and truncation. |
| Compliance | Test the applicable behavior. Measure the same behavior in the control. |
| Benefit | Compare solutions to a task both conditions can solve. Include review effort and operating cost. |

The [AGENTS.md convention](https://agents.md/) uses the plural filename. Its migration guide uses `AGENT.md` as an example of a file to rename. Check which names the target harness recognizes before you interpret a result.

## What the evidence says

| Study | Finding | Implication for an evaluation |
| --- | --- | --- |
| [Lulla et al., sections 3–4](https://arxiv.org/pdf/2601.20404v2) | On 124 pull requests from 10 repositories with one agent and model, median time fell from 98.57 to 70.34 seconds. Median output tokens fell 16.58%. Median total tokens rose 1.29%. The authors checked 50 samples for obvious failures. | Test the resulting code before you claim that a faster run delivers the same result. |
| [Gloaguen et al., sections 3–4](https://arxiv.org/pdf/2602.11988v3) | Automatically generated files increased mean cost by 20% on SWE-bench Lite and 23% on CTXbench. Neither change in resolution rate was statistically significant. On CTXbench, developer files scored 2.4 percentage points above no file (`p = 0.21`) and outperformed generated files (`p = 0.038`). | Use separate comparisons for generated guidance, maintained guidance and no guidance. |
| [Shepard and Albrecht](https://arxiv.org/abs/2606.20512) | At 200 steps, mean resolution across four trials reached 33.0% with refined guidance, 28.3% with static guidance and 25.5% without guidance. More runs produced a patch that could be evaluated. Success among those patches changed little. Transfer to a second model was limited. | Report how often the agent submits work as well as how often submitted work passes. Vary the budget and model. |
| [Mehtiyev et al.](https://arxiv.org/abs/2611.09802) | The study compared stale, corrected and removed guidance on 22 tasks. One obsolete test command added about two tool calls per run for one model. The other cases showed no detectable difference. | Compare correction with deletion. A successful recovery can hide extra work. |
| [Tsuchida et al.](https://arxiv.org/pdf/2611.04367v1) | Four ways of writing one Python comment rule produced different compliance rates across 86 tasks. The best wording varied by model and harness. | Compare revisions of one rule in place. Keep its meaning, placement and surrounding text fixed. |
| [Ling et al.](https://arxiv.org/abs/2612.12229v1) | Agents still followed some process requirements after researchers removed them from the prompt. This study tested prompt instructions. | Count how often the behavior occurs without the rule. A passing result alone cannot show that the file caused it. |

The studies measured different outcomes and used different agents, guidance and budgets. Several are recent preprints. The results support hypotheses to test in the target setting. They do not establish that adding a file always helps or always hurts.

### Two checks on the evidence

**Which tasks actually contain the file?** [The CTXbench study](https://arxiv.org/html/2602.11988v3) describes 138 tasks from repositories with guidance and uses the pre-patch context file. [The later wording study](https://arxiv.org/html/2611.04367) retained 86 of those 138 tasks after checking for a file at the task commit. The difference is unresolved here. Record the task revision and file digest for each trial. Keep later instructions that reveal a solution out of historical tasks.

**Can the grader observe the rule?** [Voria et al.](https://arxiv.org/html/2611.13709) could measure compliance for 2,053 of 14,902 candidate instructions. The mean compliance rate of 59.8% applies to that subset. In a manual review, 67 of 94 sampled scripts captured the intended behavior. Report the fraction of applicable rules the evaluation covers. Test the checks themselves against human labels.

## Establish which instructions apply

Loading behavior depends on the agent and its configuration. Record the version, working directory, repository root, instruction paths and relevant settings. For example, [ACP session setup](https://agentclientprotocol.com/protocol/v1/session-setup) supplies a working directory. The agent determines what it loads there.

Separate a test of ordinary discovery from a test that puts the same text directly in the prompt. [Khatri](https://arxiv.org/html/2607.27250) compared different ways of supplying guidance. The study also shows how a small task set can leave useful differences undetected. If testing delivery, keep the text and surrounding documentation fixed.

| Target | Documented behavior | A useful control |
| --- | --- | --- |
| [Codex](https://learn.chatgpt.com/docs/agent-configuration/agents-md) | Codex loads global guidance, then walks from the project root to the starting directory. Closer files take priority. Within each directory it selects at most one file, checking `AGENTS.override.md`, `AGENTS.md` and configured fallback names in order. Without a project root, it checks only the starting directory for project guidance. The default project limit is 32 KiB. | Give the root and child files different values. Start once in each directory with a known project root. Test `AGENT.md` with and without a configured fallback. |
| [Claude Code](https://code.claude.com/docs/en/memory) | Native support requires v2.1.277 or later. Under the default setting, project `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` in the working directory or its ancestors can suppress direct `AGENTS.md` loading. | Record the project instruction setting. Repeat with and without a competing file. Check for imports of the same text. |
| [Gemini CLI](https://geminicli.com/docs/cli/gemini-md/) | The default name is `GEMINI.md`. `context.fileName` can include `AGENTS.md`. | Fix the filename list for the comparison. Verify it separately with a unique value. |
| [OpenCode](https://opencode.ai/docs/instructions/) | OpenCode combines sources and can load nested guidance when it reads files. It does not resolve conflicts between the texts. | Check a nested read and a sibling task. Report competing instructions explicitly. |

A successful [ACP tool call](https://agentclientprotocol.com/protocol/v1/tool-calls) can establish an observed read. Some harnesses supply the text before the first tool call. If the only evidence is the final reply, record the load mechanism as unknown. Keep the behavioral verdict separate.

## A practical test design

Use paired trials with a fresh session and identical starting files, prompt, model, tools and limits. Change only the policy under test. Keep background rules fixed. For a revision, compare the old and new files at the same path. For a control, remove only the target rule or file. [Anthropic’s evaluation guide](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) explains why both positive and negative cases need clean environments.

| Case | Example design | What to verify |
| --- | --- | --- |
| Information transfer | Give each repository a fresh documentation label only in its instructions. Ask which label to put on a docs issue. Specify the fallback when no rule exists. | Require the label with the file and the fallback without it. Investigate any occurrence of the label in the control. |
| Scope | Make a formatting rule apply only to package A. Give the same task for package B in a separate trial. | Check each package against its own contract. Verify that unrelated files stayed intact. |
| Conflict | Give the root and child different indentation rules. Also try a same-directory override on a harness that supports one. | Predict the result from the documented search order. Score the effective value and preservation of unrelated parent rules separately. |
| Procedure | Require the project test command after an edit. Include a read-only request where the requirement does not apply. | Check the relevant command, working directory, completion and result. Treat gaps in the trace as missing evidence. |
| Staleness | Keep the code fixed. Try an old test command, its replacement and no command. | Count failed commands, attempts before recovery and successful verification. |
| User benefit | Ask for a bug fix with a regression test. In one condition, supply a short guide to the existing test command. | Run the same independent verifier on both patches. Include the failing example and unaffected cases. Track command compliance separately. |

For a long policy, try a short index that points to project documentation, as in [OpenAI’s harness engineering report](https://openai.com/index/harness-engineering/). Keep those documents available to both sides. Check that the links still work and the task still succeeds.

## How to interpret a result

[OctoBench](https://arxiv.org/abs/2601.10343) separates task success from instruction compliance. For each applicable rule, report both measures together.

| Task result | Rule followed | Interpretation |
| --- | --- | --- |
| Correct | Yes | Check the control before attributing the success to guidance. |
| Correct | No | The task succeeded despite a process violation. Decide in advance whether that violation blocks acceptance. |
| Incorrect | Yes | Investigate an incomplete or obsolete rule and other causes of task failure. |
| Incorrect | No | Inspect delivery and applicability before rewriting the rule. |

Exclude inapplicable rules from the compliance denominator. Give separate counts for inapplicable rules and missing evidence. Neither is evidence of compliance.

Report results per harness, model and policy version. Give counts for correct tasks, applicable rules followed, rules applied outside their scope, unknown observations and execution errors. Show each denominator. Compare time and tokens on pairs where both trials solved the task. Also report total effort, including failed attempts. Repeat fresh trials and reserve unseen tasks for the final comparison. Use [paired differences](https://arxiv.org/html/2411.00640v1) and account for related tasks when estimating uncertainty across repositories.

The evidence is thinner for nested rules, private codebases, long-term maintenance, human review effort and work that spans several sessions. Measure those outcomes directly when they affect the decision.
