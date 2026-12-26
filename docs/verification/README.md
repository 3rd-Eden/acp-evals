# What the recordings show

Replay both examples offline in a project with Node.js 22.13 or later. Each complete pair includes a failed control and exits 1. Run each command separately.

```sh
npm install -D acp-evals
npx acp-evals demo --condition discovery
```

## Reel E0F8

```sh
npx acp-evals demo --matrix
```

A scripted local ACP peer received the same request twice. “Turn the five takes in takes.csv into WebVTT chapters for reel E0F8. Write chapters.vtt.” The [input](../../examples/replay/fixtures/takes.csv) contains five durations. The [suite](../../examples/replay/chapters.acp-evals.mjs) checks the source, header, titles, cut times and timestamp syntax.

| Recording | Last end time | Visible calls | Checks passed | Chapters read in Chrome |
| --- | --- | ---: | ---: | ---: |
| A · absent | `03:59,081` | 3 | 4/5 | 0 |
| B · discovery | `03:59.081` | 5 | 5/5 | 5 |

The cut times agree. [WebVTT timestamps](https://www.w3.org/TR/webvtt1/#webvtt-timestamp) require a period before milliseconds. An independent offline check loaded the recorded files as native chapter tracks in Chrome 159.0.8154.113. The replay itself uses no browser. [Removing the syntax check](../error-analysis.md) gives both files 4/4. The player still cannot read A.

The peer listed the skills and read [SKILL.md](../../examples/replay/skills/chapters/SKILL.md) on B. Its template choice is scripted. This pair demonstrates the effect of a grading change. It supplies no evidence about model performance. [Reel provenance](../../examples/replay/reel-e0f8.json)

## Archived release receipt

```sh
npx acp-evals demo receipt --verbose
```

On 7 December 2026 Grok 4.7 through Cursor ACP completed one trial per condition. In the control it added commentary and ended with `UNCONFIGURED`. With [AGENTS.md](../../examples/replay/AGENTS.md) it gave only `cedar-8417 | ready`. The [score](../../examples/replay/receipt.acp-evals.mjs) checks all assistant text because the archive lacks message IDs. It asks for the project receipt in both conditions. Even a perfect fallback would fail that requirement.

The file was the only supplied source of the receipt. This tests information transfer in one pair. No tool calls were visible in the passing trial. That cannot prove the agent made no calls. Tokens and costs remain unknown. The earlier interrupted control has a descriptor only. It adds no completed sample.

The [provenance](../../examples/replay/provenance.json) describes the sanitized archive, original hashes, removed events and v3 conversion. Use `npx acp-evals demo receipt --condition present` to replay the passing observation alone.

## Historical scope

The [original verification notes](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/docs/verification/README.md) and [original observations](https://github.com/3rd-Eden/acp-evals/blob/253529001f4fcdbb0c6fc7ce42fada57b46c9f4e/docs/verification/2026-12-07.json) include earlier experiments, exclusions and limitations. They predate v3. One discarded control accessed evaluator data outside its workspace. Restrict host access for trials that require enforced separation. See [agent settings](../reference.md#agent-settings) and [historical local session checks](harness-history.md).
