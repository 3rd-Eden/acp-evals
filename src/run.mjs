import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createAgentRegistry } from 'acpx/agent-registry';
import pLimit from 'p-limit';
import { BudgetDenied, inspectBudget, runBudgeted } from './budget.mjs';
import { capture, defaultTimeoutMs } from './capture.mjs';
import { plan } from './plan.mjs';
import { grade, scoreContext } from './scores.mjs';
import {
  getReceipt,
  readBundle,
  saveFailure,
  saveGrade,
  saveReceipt,
  saveRecording,
  selectRecording
} from './store.mjs';
import { prepareVerification, runVerification } from './verify.mjs';

/**
 * Resolve process evidence separately for each observation. A missing recording permits
 * request validation, but cannot supply an output or predict the agent's final files.
 */
async function prepareLeaves(trial, recording, root, bundle) {
  const leaves = new Map();
  for (const { verifier } of trial.rules) {
    if (!verifier || leaves.has(verifier.id)) continue;
    const { id, request } = verifier;
    const report = { id, status: 'needed' };
    const leaf = { report };
    leaves.set(id, leaf);
    let prepared;
    try {
      prepared = await prepareVerification(request, recording ?? { original: trial.original });
    } catch (error) {
      Object.assign(report, { status: 'error', reason: error.message });
      continue;
    }
    if ('status' in prepared) {
      if (recording || prepared.reason !== 'Missing verifier workspace') Object.assign(report, prepared);
      continue;
    }
    if (!recording) continue;
    const receipt = await getReceipt(root, recording, prepared.key, { bundle });
    Object.assign(leaf, { prepared, receipt });
    Object.assign(report, { key: prepared.key, status: receipt ? 'ready' : 'needed' });
  }

  return leaves;
}

/**
 * Preview a trusted project's selection or grade its recorded trials. Only live=true
 * permits new ACP starts. Only verify=true permits running local verification commands.
 * A preview uses neither permission and creates no state. Bundles are read-only.
 * @param {Parameters<typeof plan>[0] & {
 *   root?:string, task?:string, maxSessions?:number, live?:boolean, fresh?:boolean,
 *   verify?:boolean, from?:string, plan?:boolean, signal?:AbortSignal
 * }} [options]
 */
export async function run(options = {}) {
  const { cwd = process.cwd(), task, maxSessions, from, ci, signal = new AbortController().signal } = options;
  const root = resolve(cwd, options.root ?? '.acp-evals');
  const live = options.live === true;
  const verify = options.verify === true;
  const fresh = options.fresh === true;
  const preview = options.plan === true;
  if (from !== undefined && (live || fresh))
    throw new Error('Cannot start live or fresh sessions with --from');
  if (fresh && !live && !preview) throw new Error('--fresh needs --live or --plan');

  const bundle = from === undefined ? undefined : await readBundle(resolve(cwd, from));
  const selection = { ...options, root };
  const { config, trials, focused, diagnostics, ...scope } = await plan(selection);
  const summary = {
    sessions: 0,
    prompts: 0,
    verifications: 0,
    live: 0,
    livePrompts: 0,
    unknownLivePrompts: 0,
    replayed: 0,
    joined: 0,
    verified: 0,
    costs: {},
    unknownCosts: 0,
    passed: 0,
    failed: 0,
    missing: 0,
    skipped: 0,
    unverified: 0,
    ungraded: 0,
    errors: 0,
    cancelled: 0
  };

  const reads = pLimit(8);
  const commands = new Map();
  const work = await reads.map(trials, async function inspect(trial) {
    const {
      id,
      key,
      suite,
      scenario,
      condition,
      repeat,
      agent,
      prompts,
      instructionRevision,
      reasons,
      blocked
    } = trial;
    const uncertain = 'uncertain' in trial && trial.uncertain;
    /** @type {Record<string, any>} */
    const row = {
      id,
      key,
      suite,
      scenario,
      condition,
      repeat,
      prompts,
      reasons,
      instructionRevision,
      agent: {
        id: agent.id,
        model: agent.model,
        harness: agent.harness,
        settings: agent.settings,
        timeoutMs: agent.timeoutMs ?? defaultTimeoutMs,
        optional: agent.optional
      },
      staged: trial.original.entries,
      scores: trial.rules.map(({ id, label, policy, verifier }) => ({
        id,
        label,
        policy,
        status: 'planned',
        ...(verifier && { verifier: verifier.id })
      }))
    };
    const selected = blocked
      ? { status: 'blocked', reason: blocked, history: [] }
      : await selectRecording(root, trial, { bundle });
    let { recording, status, reason, history } = selected;
    if (recording && (uncertain || fresh)) {
      recording = undefined;
      status = fresh ? 'fresh' : 'stale';
      reason = fresh ? 'New attempt requested' : String(uncertain);
    }

    let unavailable = false;
    if (!recording && !blocked) {
      // inspect() never starts a process. Package launchers can have unknown availability.
      const { command } = agent;
      if (!commands.has(command)) {
        const registry = createAgentRegistry({ overrides: { trial: command } });
        commands.set(command, registry.inspect('trial')?.launch.kind);
      }
      unavailable = commands.get(command) === 'missing';
      if (unavailable) {
        reason = `${reason}. Agent command unavailable for ${agent.id}`;
        if (agent.optional) status = 'skipped';
      }
    }
    const leaves = status === 'skipped' ? new Map() : await prepareLeaves(trial, recording, root, bundle);
    Object.assign(row, { history, status, ...(reason && { reason }) });

    return { trial, row, recording, leaves, unavailable };
  });

  // Keep the entire selection intact. Reserve only gaps, excluding skipped optional targets.
  const gaps = [];
  let blocked = Boolean(ci && focused);
  for (const { trial, row, recording, leaves, unavailable } of work) {
    if (!recording && !trial.blocked && row.status !== 'skipped') gaps.push(trial);
    if (trial.blocked || (unavailable && !trial.agent.optional)) blocked = true;
    for (const { report } of leaves.values()) {
      if (report.status === 'needed') summary.verifications++;
      if (report.status === 'error') blocked = true;
    }
  }
  let budget = bundle
    ? { remaining: 0, inProgress: [], blocked: undefined }
    : await inspectBudget(root, config, gaps, { task, maxSessions, fresh });
  if (live && blocked && !(ci && focused))
    diagnostics.push('Live selection blocked. Resolve required agents and verifier errors before launch.');

  const attempts = new Map();
  if (!preview && live && !blocked && !budget.blocked && gaps.length && !signal.aborted) {
    const results = await runBudgeted(root, config, gaps, {
      task,
      maxSessions,
      fresh,
      signal,
      async lookup(trial) {
        if (trial.uncertain) return null;
        const selected = await reads(selectRecording, root, trial);

        return selected.recording?.id ?? null;
      },
      async execute(trial) {
        let evidence;
        try {
          evidence = await capture(trial, { signal, root });
        } catch (error) {
          const count = error?.metadata?.promptsStarted;
          if (count === undefined) summary.unknownLivePrompts++;
          else summary.livePrompts += count;
          try {
            await saveFailure(root, trial, error);
          } catch (failure) {
            throw Object.assign(failure, { retryable: false });
          }
          throw error;
        }
        summary.livePrompts += evidence.metadata.promptsStarted;
        /** @type {{id:string}} */
        const saved = await saveRecording(root, trial, evidence).catch(function unavailable(error) {
          // Persistence failure must never purchase another answer.
          throw Object.assign(error, { retryable: false });
        });

        return saved.id;
      }
    }).catch(function beforeDispatch(error) {
      if (error instanceof BudgetDenied) budget = error.budget;
      else if (!signal.aborted || error !== signal.reason) throw error;

      return [];
    });
    for (const attempt of results) {
      attempts.set(attempt.key, attempt);
      summary.live += attempt.attempts;
    }
    budget.remaining = Math.max(0, budget.remaining - summary.live);
    if (!budget.blocked && task !== undefined)
      budget.remaining = Math.min(
        budget.remaining,
        (await inspectBudget(root, config, [], { task })).remaining
      );
  }

  const active = new Set(budget.inProgress);
  for (const trial of gaps) {
    if (active.has(trial.key)) continue;
    summary.sessions++;
    summary.prompts += trial.prompts.length;
  }
  const stop = Boolean(ci && focused) || (live && (blocked || Boolean(budget.blocked)));
  if (budget.blocked) diagnostics.push(budget.blocked);
  let exitCode =
    stop || (preview && budget.blocked && (task !== undefined || maxSessions !== undefined)) ? 2 : 0;
  const costs = new Map();
  const queue = pLimit(config.taskBudget.concurrency);
  await queue.map(work, async function evaluate({ trial, row, leaves, recording }) {
    const attempt = attempts.get(trial.key);
    if (attempt) {
      const selected = await selectRecording(root, trial, { id: attempt.value });
      row.history = selected.history;
      if (attempt.cancelled) {
        row.status = 'cancelled';
        row.reason = 'Run cancelled';
      } else if (attempt.error || !attempt.value || !selected.recording) {
        row.status = 'error';
        row.reason = attempt.error ?? 'Capture did not produce matching evidence';
      } else {
        recording = selected.recording;
        leaves = await prepareLeaves(trial, recording, root, undefined);
        delete row.reason;
      }
    } else if (active.has(trial.key) && !recording) {
      row.status = 'in-progress';
      row.reason = 'Matching capture in progress';
    }

    for (const entry of row.history) {
      const cost = entry.usage?.cost;
      if (cost?.value == null || !cost.unit || cost.unit === 'unknown') summary.unknownCosts++;
      else costs.set(cost.unit, (costs.get(cost.unit) ?? 0) + cost.value);
    }
    row.verifiers = Array.from(leaves.values(), leaf => leaf.report);
    if (recording) {
      const { id, attempt, evidence } = recording;
      Object.assign(row, {
        status: 'ready',
        recordingId: id,
        attempt,
        usage: evidence.usage,
        activation: evidence.activation
      });
      row.agent.confirmedModel = evidence.confirmedModel;
      if (signal.aborted) row.reason = 'Scoring did not start';
    }
    if (signal.aborted || preview || stop) return;
    if (!recording) {
      if (row.status === 'skipped') return;
      exitCode = 2;

      return;
    }
    row.source = attempt ? (attempt.joined ? 'joined' : 'live') : 'replay';
    if (row.source === 'replay') summary.replayed++;
    if (row.source === 'joined') summary.joined++;

    const { evidence, original } = recording;
    const context = scoreContext({
      ...evidence,
      original,
      recording,
      agent: trial.agent,
      scenario: trial.scenario,
      condition: trial.condition,
      signal
    });
    const outputs = new Map();
    for (const leaf of leaves.values()) {
      const { report, prepared } = leaf;
      if (report.status === 'needed' && !verify) {
        Object.assign(report, {
          status: 'unverified',
          reason: 'No matching verifier receipt. Use --verify to authorize verification.'
        });
      } else if (report.status === 'needed') {
        if (!outputs.has(prepared.key)) {
          let result;
          try {
            result = await runVerification(prepared, { signal });
          } catch (error) {
            result = { status: signal.aborted ? 'cancelled' : 'error', reason: error.message };
          }
          if (result.verification) {
            summary.verified++;
            if (!bundle) await saveReceipt(root, recording, result);
          }
          outputs.set(prepared.key, result);
        }
        const result = outputs.get(prepared.key);
        if (result.verification) {
          leaf.receipt = result;
          report.status = 'verified';
        } else Object.assign(report, result);
      }
      if (leaf.receipt)
        leaf.context = Object.freeze({ ...context, verification: Object.freeze(leaf.receipt.verification) });
    }

    row.scores = await Promise.all(
      trial.rules.map(async function score(rule, index) {
        if (!rule.verifier) return grade(rule, context);
        const verifier = rule.verifier.id;
        const leaf = leaves.get(verifier);
        if (!leaf.context) {
          const { status, reason } = leaf.report;

          return { ...row.scores[index], status, reason };
        }

        return { ...(await grade(rule, leaf.context)), verifier };
      })
    );
    const failed = row.scores.find(score => score.status === 'failed');
    const incomplete = row.scores.find(score => score.status === 'unverified' && !score.policy.reportOnly);
    const error = row.scores.find(score => score.status === 'error');
    if (row.scores.some(score => score.status === 'cancelled'))
      Object.assign(row, { status: 'cancelled', reason: 'Run cancelled' });
    else if (error) Object.assign(row, { status: 'error', reason: error.message ?? error.reason });
    else if (incomplete) Object.assign(row, { status: 'unverified', reason: incomplete.reason });
    else if (failed) Object.assign(row, { status: 'failed', reason: failed.message ?? failed.label });
    else if (!row.scores.length) Object.assign(row, { status: 'ungraded', reason: 'No applicable scores' });
    else row.status = 'passed';

    if (error || incomplete || (!row.scores.length && !trial.agent.optional)) exitCode = 2;
    else if (failed && !exitCode) exitCode = 1;

    // A closure's dependencies cannot be inferred. Give every evaluation its own identity.
    if (!bundle) {
      const { status, scores, verifiers } = row;
      const result = JSON.parse(JSON.stringify({ id: randomUUID(), status, scores, verifiers }));
      await saveGrade(root, recording, result);
    }
  });

  summary.costs = Object.fromEntries(costs);
  const rows = work.map(({ row }) => row);
  for (const { status } of rows) {
    if (status === 'error') summary.errors++;
    else if (['stale', 'blocked', 'in-progress'].includes(status)) summary.missing++;
    else if (Object.hasOwn(summary, status)) summary[status]++;
  }
  if (signal.aborted) exitCode = 130;

  return { ...scope, focused, diagnostics, trials: rows, summary, budget, plan: preview, exitCode };
}
