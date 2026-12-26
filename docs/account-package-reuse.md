# Shared package ownership

> Historical review. The examples, commands and findings refer to the earlier checkout. See the [v3 reference](reference.md) for current behavior.

The runtime, examples and tests use these published APIs.

| Dependency | Responsibility |
|---|---|
| `sumo/transcript/acp` | Decode captured ACP envelopes, correlate tool calls and filesystem replies, and read model selection. [Sumo #4](https://github.com/3rd-Eden/sumo/pull/4) |
| `agent-models/rates` | Validate supplied rate cards and estimate cost from available usage. Reported costs take precedence. [agent-models #3](https://github.com/3rd-Eden/agent-models/pull/3) |
| `melusine` | Invoke each scorer and classify its verdict. The evaluator binds the resulting grade to a verified recording. [Melusine #1](https://github.com/3rd-Eden/melusine/pull/1) |
| `@openclaw/fs-safe` | Check path containment, manage temporary directories, lock suite writes and move workspaces across volumes. |
| `execa`, `@a5omic/kill-tree` and `kill-process-group` | Start the transport, direct its output to files and stop the trial processes on timeout or cancellation. |
| `csv-parse`, `unified`, `remark-parse`, `remark-frontmatter` and `yaml` | Read CSV fields, Markdown blocks and skill metadata in the examples. |
| `@agentclientprotocol/sdk` | Run the local ACP agent for tests. |

[Sumo 1.4.0](https://github.com/3rd-Eden/sumo/pull/7) reads streamed and saved ACP captures. It matches requests to replies and identifies the model, tool calls and usage for each turn. The evaluator excludes replies that arrive after the prompt ends. It also combines usage reports and reads counters from provider extensions.

Trial design, recording integrity, skill-activation criteria and baseline comparisons belong to acp-evals.

## Original pre-integration audit

The following measurements and proposals describe the checkout before integration. See the [function inventory](runtime-function-inventory.md) for the corresponding line counts.

## Sumo owns the protocol observations

Sumo already interprets five native transcript formats. ACP is a wire format that multiple harnesses can speak. Expose it as a protocol entry point, proposed as `sumo/transcript/acp`, so a consumer can read the same exchange from any ACP harness. Keep the actual harness identity on each trial. The native adapters currently emit only raw events when given the 97 envelopes of the recorded Grok discovery trial. The existing acp-evals implementation extracts five completed tool calls from those envelopes. That provides a fixture and a reference implementation for adding the capability to Sumo. [Sumo transcript registry](https://github.com/3rd-Eden/sumo/blob/7ba294143a872617e508f77633ebf137518a5445/packages/transcript/src/index.mjs) · [Recorded skill suite](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/examples/snapshots/grok-4.7/skill/suite.json)

I tested a local two-package prototype. I added a public export to a copy of the published Sumo 1.2.0 package and changed a copy of acp-evals to import it through Node’s normal package resolution. The new API decoded finite JSONL into line-numbered envelopes, combined tool notifications and filesystem replies, and read model selection from ACP session responses. It accepted a partial final line only when the caller requested partial telemetry. acp-evals kept its stricter envelope and turn verification before grading.

| Recorded Grok trial | ACP envelopes | Tool calls | Assertions passed |
|---|---:|---:|---:|
| Skill absent | 91 | 3 | 1 of 2 |
| Skill discovered | 97 | 5 | 2 of 2 |
| AGENTS.md absent | 38 | 3 | 0 of 1 |
| AGENTS.md present | 13 | 0 | 1 of 1 |

Every tool observation, telemetry result and full replay report matched the original implementation by deep equality. Both suite gates passed, including their expected baseline failures. All 13 recorded-behavior and evidence tests passed. The probes used existing recordings and made zero paid model calls. The prototype exercised the Sumo export through acp-evals. Integration with Sumo’s native ingestion pipeline remains a separate step. [Skill assertions](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/test/recorded-behavior.test.mjs) · [Telemetry and tool-call tests](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/evidence.test.mjs)

**Measured maintenance impact.** acp-evals fell from 2,646 to 2,571 runtime lines. Sumo gained a 77-line module and one export entry. The 75-line reduction in acp-evals moves ownership. Counting both packages shows why wiring Sumo’s own ACP ingestion to the same implementation matters. The streaming decoder in createLineParser also remains in that count. Replacing it requires preserving byte-split UTF-8, partial-run diagnostics and raw evidence. The prototype changed isolated copies only.

| Proposed shared capability | Remove or narrow in acp-evals | Second use and acceptance condition |
|---|---|---|
| Line-numbered envelopes, tool observations and current model | Remove callsFromEvents, modelFromConfigOptions and modelFromSessionResult. Reduce loadEvents to file access and readTranscript to recording policy. These changes were exercised in the prototype. | Sumo can emit session.tool events from an ACP capture. Preserve the native frames, session identity and source line. A second consumer must recover the same five discovery calls, including the successful skill read. |
| Incremental ACP session and usage events | Replace the protocol interpretation inside createLineParser and move usageUpdates and normalizeUsage. readTelemetry would assemble the eval report from reported measurements. | Sumo’s live event stream can expose the same tool state, model changes and usage as imported captures. Compare fragmented streams with complete-file reads. Keep unknown fields, distinguish missing counts from zero, and retain provider-reported costs. |
| Process lifecycle | Extend Sumo’s Subprocess with optional full stdout/stderr sinks and an awaited, owned-process-tree shutdown. Delegate process discovery and termination to existing libraries where they satisfy the contract. Remove descendantPids, signalPid, pidAlive and terminateOwned after verification. | Sumo’s native harnesses also benefit from reliable cancellation and diagnostics. Exercise timeout, abort, a surviving descendant and an unrelated process through both consumers. Count generic code removed from both projects before changing transports. |

Sumo’s existing tailer handles append-only files, its artifact importer decodes records, and its transport already owns child processes. Those are concrete integration points. Keep the redacted Sumo config snapshot separate from the tamper-evident trial archive. A public subpath still installs Sumo’s npm dependencies. If consuming the whole distribution is too costly, publish the transcript component separately and re-export the same implementation from Sumo. [Artifact ingestion](https://github.com/3rd-Eden/sumo/blob/7ba294143a872617e508f77633ebf137518a5445/packages/agent-artifacts/src/ingest-service.mjs) · [Subprocess](https://github.com/3rd-Eden/sumo/blob/7ba294143a872617e508f77633ebf137518a5445/packages/harness/src/transport/Subprocess.mjs)

## Two smaller upstream changes

| Owner | Upstream change | What disappears from acp-evals | Evidence and release condition |
|---|---|---|---|
| agent-models | Expose a dated rate card and an estimator that accepts caller-supplied rates. Make tier classification and estimates consume the same underlying rates where available. | estimateCost and the model-rate portion of pricesSchema. acp-evals still prefers the price reported by the harness and calculates cost per successful trial. | Its tier export already classifies the exact decorated Grok model ID as low. Expose input, output and cache rates with currency, unit, source and date. Verify historical custom tables, explicit zeros, missing counts and model overrides before switching. [Existing tier implementation](https://github.com/3rd-Eden/agent-models/blob/41d72610984c9ec411844622c4ec15d31e34eb1e/src/tier/index.js) · [Current estimator](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/evidence.mjs#L227-L248) |
| Melusine | Expose a standalone scorer runner with an explicit outcome for pass, assertion failure and execution error. Have its journey runner use that same primitive. | The callback result conversion and diagnostic classification inside gradeTrial. acp-evals would supply an isolated workspace, run the scorer and bind the grade to the recording. | In a probe against both receipt arms, Melusine reproduced the successful arm but put the baseline’s thrown assertion in errors and emitted no score. Today a returned object containing ok=false can also pass an acp-evals check. Define one shared result contract and exercise it in both consumers, including ordinary Node assertions. [Melusine runner](https://unpkg.com/melusine@0.1.0/src/run.js) · [Current grader](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/index.mjs#L505-L549) |

The cross-arm gates and the decision that a particular read proves skill activation express what this evaluator measures. They belong here. The duplicated comparisons array in suite.json can be removed outright because reports already derive the same grouping from cells. That deletion and removing the redundant post-grading verification reduce total maintenance across the account without an upstream release. [Removal inventory](runtime-function-inventory.md)

## Candidates reviewed

The account scan covered 147 public GitHub repositories including forks and 491 unique npm package names across the two accounts. I inspected the plausible candidates, including gjallarhorn for process ownership, fingerprinting for tree hashes, cli-storage for persistence, dryrag for artifact reuse, and sloperator, ekke and assume for execution or checks. Of these, gjallarhorn is an alternative home for shared process-tree shutdown if both Sumo and acp-evals adopt it. Its current completion callback runs before cleanup finishes. Extending both gjallarhorn and Sumo independently would repeat that maintenance. [GitHub account](https://api.github.com/users/3rd-Eden/repos?per_page=100) · [npm v1](https://registry.npmjs.org/-/user/v1/package) · [npm 3rdeden](https://registry.npmjs.org/-/user/3rdeden/package) · [Gjallarhorn implementation](https://unpkg.com/gjallarhorn@1.4.0/index.js)
