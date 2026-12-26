# acp-evals

## Vision

People who write skills and `AGENTS.md` files need to know whether their instructions help the coding agents they use. They and their coding agents should be able to write one task, compare outcomes across harnesses and models, and reproduce a failure without buying another answer.

## Problem

A successful demo can hide a regression on another model. A retry can hide a failing sample. Handwritten grading code makes it hard to see what the test actually requires. Repeated live runs can drain a subscription before anyone sees the cost.

## Principles

- Make the common case read like a unit test. Make public APIs easy to change with reversible codemods.
- Grade the outcome. Require evidence for claims about specific actions. Keep missing evidence distinct from a failed task.
- Plan before spending. Reuse recorded evidence whenever the question permits it. Preserve the target model and the failed sample.
- Work must serve an established responsibility and respect explicit exclusions. Do only what the current task requests. Resolve a new responsibility or a conflict with the user before proceeding.

## Scope

### In scope

Own the authoring, selection, comparison, recording, replay and reporting of evaluations of skills and instruction files over ACP. Give local and built-in scores the same evidence. Bound runner-controlled work and keep sensitive recordings private until explicitly shared.

### Out of scope

Projects choose harnesses, models, success criteria and what evidence to share. Providers own accounts, authentication, prices and subscription balances. The package does not host recordings, choose providers or manage a model catalog.

## Success criteria

- An author can run one prompt across the actual target agents and see failures separately.
- A reviewer can inspect a shared failure and change a local score without a new model session.
- A coding agent can see which inputs changed, which checks need new evidence and what the planned work will consume.
- A report distinguishes a bad answer, missing coverage and an error in the grader.
