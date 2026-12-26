# How to turn a recording into a regression test

A chapter file can pass every check and still give the listener no chapters. Before changing a skill, check whether the score detects the problem.

## Read the result before you change the agent

Use Node.js 22.13 or later. Replay the passing recording and copy the [chapter suite](../examples/replay/chapters.acp-evals.mjs) to a new directory.

```sh
npm install -D acp-evals
npx acp-evals demo --condition discovery
npx acp-evals demo --copy regrade
```

The copy has its own config. Select that project with `--cwd regrade` to replay both recordings. Expect exit 1 for the failed control.

```sh
npx acp-evals --cwd regrade --from reel-e0f8.acp-bundle
```

In `regrade/chapters.acp-evals.mjs`, remove only the line `timestamps,` from the agent's list. Save the file. Run the same command again.

```sh
npx acp-evals --cwd regrade --from reel-e0f8.acp-bundle
```

Both recordings now pass 4/4. The command exits 0. Inspect the same bundle without executing the suite.

```sh
npx acp-evals inspect regrade/reel-e0f8.acp-bundle
```

| Question | What the recordings show | Next decision |
| --- | --- | --- |
| What changed? | The files still end their final cues at `03:59,081` and `03:59.081`. The timing check treats them as equal. | Restore the syntax check. A [browser check](verification/README.md#reel-e0f8) found zero chapters in A and five in B. |
| Did the skill help? | B contains a read of the staged skill. A scripted peer wrote both files. | Test an actual target before drawing conclusions about that model. |
| Did the skill save work? | The runs used three and five tool calls. Only B met the full requirement. | Compare resource use on matched passing trials. Account separately for the cost of failed attempts. |
| Can it disrupt other work? | Neither trial asked for the take titles alone. | Add a nearby task that should leave the files unchanged. Check the reply and bypass separately. |

Edit the skill in the copy and preview the selection with `npx acp-evals --cwd regrade --from reel-e0f8.acp-bundle --plan`. Discovery now needs new evidence. The control never saw the skill and can still match. No replay or plan invokes the scripted peer.

This guide applies Hamel Husain’s [eval resources](https://hamel.dev/notes/llm/evals/) and his [guide with Shreya Shankar](https://hamel.dev/blog/posts/evals-faq/) to this runner. Keep controls and treatments separate when [combining binary checks](https://hamel.dev/blog/posts/evals-faq/how-do-i-combine-my-evals-into-a-single-metric.html).

## Review a batch

1. **Choose traces.** Start with a random sample from the intended workload. Add a separate batch with failed checks, retries, high cost, nearby tasks and surprising passes. Include different repositories, harnesses and task types. Keep the two batches separate when estimating frequency. A targeted sample helps find rare errors and exaggerates their prevalence. [Sampling guidance](https://hamel.dev/blog/posts/evals-faq/how-can-i-efficiently-sample-production-traces-for-review.html)
2. **Inspect the evidence.** Match `trials[].recordingId` to the [export preview](reference.md#share-a-recording). Read the prompts, applicable instructions and both file trees. Use recorded events to check the sequence of actions. Review locally and remove private content before sharing. A missing event can mean limited visibility. Check the resulting state separately. [Verification by design](https://hamel.dev/blog/posts/eval-smell/) and [agent evaluation](https://hamel.dev/blog/posts/evals-faq/how-do-i-evaluate-agentic-workflows.html)
3. **Write a short note before reading the grader’s explanation.** Ask a maintainer who knows the task to identify the earliest supported mistake. Record independent errors separately. If the evidence is insufficient, mark the decision unknown. Keep notes outside the recording. Use the template below.
4. **Group the notes.** Merge equivalent descriptions, define each category with an example and a counterexample, and count distinct affected trials. A missing file can fail several checks. Check order does not establish cause. Keep grader defects, adapter failures and missing evidence visible as separate issues. [Error analysis](https://hamel.dev/blog/posts/evals-faq/why-is-error-analysis-so-important-in-llm-evals-and-how-is-it-performed.html)
5. **Choose a change.** Weigh severity, frequency and the cost of verification. Fix a clear defect directly. For a recurring or costly error, keep the smallest case that reproduces it. Have another reviewer challenge ambiguous decisions. Repeat review after major changes or when new failures appear. [Field guide](https://hamel.dev/blog/posts/field-guide/) and [production case study](https://hamel.dev/notes/llm/ai-product-engineering/evals-production.html)

For example, a reviewer could keep the following note beside the recording.

> **Control** · `chapters.acp-evals.mjs#chapters:reel:absent:1`
>
> **Expected** · A WebVTT timestamp has a period before milliseconds.
>
> **Observed** · The first cue in `chapters.vtt` starts with `00:00,000`.
>
> **Decision** · Reject the timestamp syntax. Keep the timing verdict.
>
> **Next test** · A valid file with one cut a millisecond late must fail timing alone.

The control had no skill. This note describes a defect in the output. It cannot show that an agent ignored a skill.

For a new workflow, the authors suggest a diverse pool of about 100 traces and personal review of roughly 30 before asking an agent for suggestions. Continue until new reviews seldom change the categories. These are planning estimates. The bundled recordings support a walkthrough only. [Sample sizes by purpose](https://hamel.dev/blog/posts/evals-faq/how-many-examples-do-i-need-for-an-eval.html)

## Decide what to automate

| Evidence | Action in this project |
| --- | --- |
| A deterministic requirement | Write one named check per condition. Test it with a correct result, a realistic violation and a boundary case. Derive expected values from trusted inputs. Keep grader exceptions separate from agent failures. [Coding agents](https://hamel.dev/blog/posts/evals-faq/how-should-i-evaluate-a-coding-agent.html) |
| The output passes but users still have a problem | Inspect the downstream consumer and ask the maintainer what it needed. In a [study of 100 leasing traces](https://parlance-labs.com/blog/posts/auto-evals/index.html), automated reviewers missed requirements that depended on delivery channel or business rules. Review passing trials for similar blind spots. |
| The trace shows the wrong action | Check tool choice, arguments, result and final state independently. Require a specific path only when the task depends on it. For retrieval, distinguish finding the right instruction from applying it. [Agent workflows](https://hamel.dev/blog/posts/evals-faq/how-do-i-evaluate-agentic-workflows.html) |
| A maintainer must judge the result | Start with human review. Define one binary question per failure. Give the reviewer enough context to verify the answer. Reject broad scores such as overall code quality. [Judge guide](https://hamel.dev/blog/posts/llm-judge/) and [auto eval critique](https://hamel.dev/blog/posts/claude-auto-evals/) |
| The suite lacks examples | Vary dimensions seen in real work. Cross task type, applicable instruction, input shape and a plausible distraction. Reject impossible combinations. Run the agent on the inputs and inspect actual outputs. Keep fresh real tasks for confirmation. [Synthetic data](https://hamel.dev/blog/posts/evals-faq/what-is-the-best-approach-for-generating-synthetic-data.html) |

### Before a model judge can block a release

Keep this as a separate validation exercise. The runner does not supply a calibrated judge.

- Ask a domain expert to label both good and bad results. Resolve human disagreements before tuning. The [sample size guide](https://hamel.dev/blog/posts/evals-faq/how-many-examples-do-i-need-for-an-eval.html) suggests 100 to 200 labels per failure type for a judge. Code checks need branch coverage.
- Split by underlying task so repeats and near copies stay together. Use training examples in the prompt, development examples for tuning and an untouched test set for the final estimate. Record the model, prompt, context, threshold and label version. [Validation procedure](https://hamel.dev/blog/posts/evals-faq/how-do-i-know-if-i-can-trust-my-automated-eval.html)
- Count a failure as positive. Report failures caught over actual failures, good outputs accepted over actual good outputs, and correct flags over all flags. Show counts and mark empty denominators unknown. Review false alarms and misses. A balanced test set can give a misleading estimate of precision on live traffic.
- Set tolerances from the cost of a miss and a false alarm. Choose the threshold on development data. Compare latency and cost among qualifying judges. Recheck on fresh data after changes. [Decision models](https://hamel.dev/blog/posts/decision-model-evals/)

## Close the loop

Keep a small regression suite for frequent replay. Change only the grader when the evidence already answers the question. Record fresh matched trials when the prompt, agent, fixture or instructions change. Hold the environment and budget fixed. Separate repeats from retries. Check the [report denominators](reference.md#reports-and-ci) before interpreting a change.

Keep a second sample of recent work for discovery. Compare task mix and failure types against the suite. If an automated classifier can distinguish the samples, inspect what it used, including incidental differences in logging. A detectable shift warrants investigation and does not by itself prove a quality drop. [Adversarial validation](https://hamel.dev/blog/posts/drift/) and [experimental design](https://hamel.dev/blog/posts/revenge/)

For a release decision, state what changed, cite one trace, list what remains uncertain and specify the next experiment. Track user outcomes such as accepted changes that survive review separately. This connects [unit checks, human review and product experiments](https://hamel.dev/blog/posts/evals/) without assuming that an offline score predicts user value.

For more workflow examples, see the [eval skills](https://hamel.dev/blog/posts/evals-skills/), [tool comparison](https://hamel.dev/blog/posts/eval-tools/) and [Inspect AI notes](https://hamel.dev/notes/llm/evals/inspect.html). Try a tool on one real failure and verify that a reviewer can reach the source evidence, correct a label and repeat the comparison.
