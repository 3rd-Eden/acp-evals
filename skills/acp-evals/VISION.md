# acp-evals

## Vision

Help authors test how a skill or an instruction file affects an agent's work and review failures offline.

## Problem

An author can mistake missing evidence for a failed task or spend another session to test a change to a score.

## Principles

- Check what the recording can prove. Keep failed attempts available for review.
- Work must serve an established responsibility and respect explicit exclusions. Do only what the current task requests. Resolve a new responsibility or a conflict with the user before proceeding.

## Scope

### In scope

Help authors write, plan and replay ACP evaluations. Explain grades, gaps in the evidence and session costs.

### Out of scope

The agent handles ordinary edits to the work under test directly. The user chooses the targets and authorizes new sessions and verifier runs.

## Success criteria

- An author can preview a comparison and identify which trials need new evidence.
- A reviewer can change a check and grade a matching recording without a new agent session.
- The report distinguishes a failed requirement, missing evidence and a grader error.
