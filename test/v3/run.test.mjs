import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { waitUntil } from 'sumo/util';
import { issueTask } from '../../src/budget.mjs';
import { loadConfig } from '../../src/discover.mjs';
import { run } from '../../src/run.mjs';
import { grades, makeBundle, promote, readRecording, writeBundle } from '../../src/store.mjs';
import { project } from './plan-project.mjs';

const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));
const target = { command: `"${process.execPath}" "${peer}"`, harness: 'local', model: 'fixture' };
const suite = 'release.acp-evals.mjs';
const config = 'acp-evals.config.mjs';
const request = `import {agent,scenario,instructions,verify,defineScore,readText} from 'acp-evals'
import {exists,toolCalls} from 'acp-evals/scorers'
export default instructions('AGENTS.md',[scenario(['Prepare release','Confirm result'],{id:'release'},[`;
const end = '])])';
const basic = request + `agent('local',[exists('release.txt')])` + end;

async function setup(t, entry = basic, agents = { local: target }) {
  const files = { 'AGENTS.md': 'List each package once.', [suite]: entry };
  if (agents) files[config] = 'export default ' + JSON.stringify({ agents });
  const { cwd, write } = await project(t, files);

  return { cwd, write, root: join(cwd, '.acp-evals') };
}

describe('runner', { concurrency: true }, function runner() {
  test('preview counts gaps, focus and budgets before creating private state', async function preview(t) {
    const entry =
      request.replace("{id:'release'}", "{id:'release',conditions:['present','absent'],repeats:2}") +
      "agent.each(['local','extra'],[exists('release.txt')])" +
      end;
    const { cwd, root, write } = await setup(t, entry, {
      local: target,
      extra: { ...target, optional: true, command: 'no-such-acp-command' }
    });
    const pending = run({ cwd, plan: true, live: true, verify: true });
    assert.ok(pending instanceof Promise);
    const plan = await pending;
    assert.equal(plan.trials.length, 8);
    assert.equal(plan.summary.skipped, 4);
    assert.equal(plan.summary.sessions, 4);
    assert.equal(plan.summary.prompts, 8);
    assert.equal(plan.summary.live, 0);
    assert.equal(plan.exitCode, 0);
    const missing = await run({ cwd, ci: true, condition: 'present', repeat: 2, agent: 'local' });
    assert.equal(missing.exitCode, 2);
    assert.equal(missing.partial, true);
    assert.equal(missing.excluded.length, 7);
    assert.deepEqual(
      missing.trials.map(row => [row.agent.id, row.condition, row.repeat, row.status]),
      [['local', 'present', 2, 'missing']]
    );
    assert.deepEqual(
      missing.trials[0].staged.map(entry => entry.path),
      ['AGENTS.md']
    );

    const oversized = await run({ cwd, live: true, maxSessions: 3 });
    assert.match(oversized.budget.blocked, /max-sessions/);
    assert.equal(oversized.exitCode, 2);
    assert.equal(oversized.summary.live, 0);
    const absent = await run({ cwd, live: true, task: 'no-such-task' });
    assert.match(absent.budget.blocked, /allowance/);
    assert.equal(absent.exitCode, 2);
    await write(suite, basic.replace('agent(', 'agent.only('));
    const focused = await run({ cwd, live: true, ci: true });
    assert.equal(focused.focused, true);
    assert.equal(focused.exitCode, 2);
    assert.match(focused.diagnostics.join(' '), /only/);
    assert.equal(existsSync(root), false);
  });

  test('missing configuration and missing mandatory target cannot purchase another agent', async function required(t) {
    const { cwd, root, write } = await setup(t, basic, null);
    const blocked = await run({ cwd, live: true });
    assert.equal(blocked.exitCode, 2);
    assert.equal(blocked.trials[0].status, 'blocked');
    assert.match(blocked.trials[0].reason, /Configure agent/);

    await Promise.all([
      write(suite, request + "agent.each(['local','required'],[exists('release.txt')])" + end),
      write(
        config,
        'export default ' +
          JSON.stringify({
            agents: { local: target, required: { ...target, command: 'no-such-acp-command' } }
          })
      )
    ]);
    const result = await run({ cwd, live: true });
    assert.equal(result.exitCode, 2);
    assert.match(result.trials[1].reason, /command unavailable/);
    assert.equal(result.summary.live, 0);
    assert.equal(existsSync(root), false);
    await assert.rejects(run({ cwd, fresh: true }), /live/);
    await assert.rejects(run({ cwd, from: 'bundle', live: true }), /--from/);
  });

  test('failed assertions are pinned across fresh samples, regrades and promotion', async function pinning(t) {
    const entry =
      request + `agent('local',[defineScore('second attempt',({recording})=>recording.attempt===2)])` + end;
    const { cwd, root, write } = await setup(t, entry, { local: { ...target, budget: { retries: 2 } } });
    const task = await issueTask(root, await loadConfig(cwd), { maxSessions: 2 });
    const first = await run({ cwd, task, live: true, ci: true });
    const [failure] = first.trials;
    assert.equal(first.exitCode, 1);
    assert.equal(first.summary.live, 1);
    assert.equal(first.budget.remaining, 1);
    assert.equal(first.summary.livePrompts, 2);
    assert.equal(failure.status, 'failed');
    assert.equal(failure.attempt, 1);
    assert.equal(failure.history.length, 1);
    const fresh = await run({ cwd, task, live: true, fresh: true });
    const [second] = fresh.trials;
    assert.equal(fresh.exitCode, 0);
    assert.equal(fresh.budget.remaining, 0);
    assert.equal(second.status, 'passed');
    assert.equal(second.attempt, 2);
    assert.notEqual(failure.recordingId, second.recordingId);
    assert.deepEqual(
      second.history.map(item => [item.attempt, item.selected]),
      [
        [1, true],
        [2, false]
      ]
    );

    const blocked = await run({ cwd, task, live: true, fresh: true });
    assert.equal(blocked.exitCode, 2);
    assert.equal(blocked.summary.live, 0);
    const replay = await run({ cwd, task, live: true });
    assert.equal(replay.exitCode, 1);
    assert.equal(replay.summary.replayed, 1);
    assert.equal(replay.summary.live, 0);
    assert.equal(replay.trials[0].recordingId, failure.recordingId);
    await write(suite, basic);
    const changed = await run({ cwd, task, live: true });
    assert.equal(changed.exitCode, 0);
    assert.equal(changed.trials[0].recordingId, failure.recordingId);
    assert.equal(changed.summary.sessions, 0);
    const saved = await readRecording(root, failure.recordingId);
    const previous = await grades(root, saved);
    assert.deepEqual(
      previous.map(item => item.status),
      ['failed', 'failed', 'passed']
    );
    assert.equal(new Set(previous.map(item => item.id)).size, 3);
    await promote(root, second.recordingId);
    const promoted = await run({ cwd, plan: true });
    assert.equal(promoted.trials[0].recordingId, second.recordingId);
    assert.equal(promoted.trials[0].attempt, 2);
    await write('AGENTS.md', 'Different task');
    const stale = await run({ cwd, ci: true });
    assert.equal(stale.exitCode, 2);
    assert.equal(stale.trials[0].status, 'stale');
    assert.equal(stale.trials[0].history.length, 2);
    assert.match(stale.trials[0].reason, /staged files/);
  });

  test('all rules see the same effective evidence, and incomplete work stays distinct', async function grading(t) {
    const entry =
      request +
      `agent('local',[
      defineScore('context',async ({agent,recording,original,workspace,changes,turns,events,reply,verification})=>
        agent.model===agent.confirmedModel && agent.settings.reasoning==='high' &&
        recording.repeat===1 && recording.metadata.promptsStarted===2 &&
        Object.isFrozen(changes) && changes[0].path==='release.txt' &&
        turns[1].prompt==='Confirm result' && reply==='Framework test turn ran.' &&
        events.some(event=>event.method==='session/new') && verification===null &&
        (await readText(original,'release.txt')).status==='missing' &&
        (await readText(workspace,'release.txt')).value==='done'),
      defineScore('zero',({usage})=>usage.outputTokens.value,{max:0}),
      defineScore('unknown',toolCalls(),{reportOnly:true})
    ])` +
      end;
    const { cwd, write } = await setup(t, entry);
    const command = target.command + ` "--scenario=${join(cwd, 'trial.json')}"`;
    await Promise.all([
      write(
        'trial.json',
        JSON.stringify({
          reasoning: 'low',
          files: { 'release.txt': 'done' },
          usage: { outputTokens: 0 },
          updates: [
            { sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 0.25, currency: 'USD' } }
          ]
        })
      ),
      write(
        config,
        'export default ' +
          JSON.stringify({ agents: { local: { ...target, command, reasoning: 'high', optional: true } } })
      )
    ]);
    const live = await run({ cwd, live: true });
    const [row] = live.trials;
    assert.deepEqual(
      row.scores.map(score => score.status),
      ['passed', 'passed', 'unverified']
    );
    assert.equal(live.exitCode, 0);
    assert.deepEqual(live.summary.costs, { USD: 0.25 });
    assert.equal(live.summary.unknownCosts, 0);
    assert.equal(row.agent.confirmedModel, 'fixture');
    assert.equal(row.scores[1].value, 0);
    assert.equal(JSON.stringify(live).includes(command), false);
    assert.equal('events' in row, false);

    await write(
      suite,
      request +
        `agent('local',[
      defineScore('error',()=>{throw Error('grader exploded')}),
      exists('wrong'), exists('release.txt')
    ])` +
        end
    );
    const grader = await run({ cwd, ci: true });
    assert.equal(grader.exitCode, 2);
    assert.match(grader.trials[0].reason, /grader exploded/);
    assert.deepEqual(
      grader.trials[0].scores.map(score => score.status),
      ['error', 'failed', 'passed']
    );

    await write(suite, request + "agent('local',[exists('wrong')])" + end);
    const failed = await run({ cwd, ci: true });
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.summary.failed, 1);
    await write(
      config,
      'export default ' + JSON.stringify({ agents: { local: { ...target, command, reasoning: 'high' } } })
    );
    await write(suite, request + "agent('local',[defineScore('unknown',toolCalls(),{max:5})])" + end);
    const unknown = await run({ cwd, ci: true });
    assert.equal(unknown.exitCode, 2);
    assert.equal(unknown.trials[0].status, 'unverified');
    await write(suite, request + "agent('local',[])" + end);
    const empty = await run({ cwd, ci: true });
    assert.equal(empty.exitCode, 2);
    assert.equal(empty.trials[0].status, 'ungraded');
  });

  test('unsupported model keeps the failed start and never buys a fallback', async function unsupported(t) {
    const { cwd } = await setup(t, basic, {
      local: { ...target, model: 'unsupported', budget: { retries: 1 } }
    });
    const result = await run({ cwd, live: true });
    assert.equal(result.exitCode, 2);
    assert.equal(result.summary.live, 1);
    assert.equal(result.summary.livePrompts, 0);
    assert.equal(result.trials[0].status, 'error');
    assert.match(result.trials[0].reason, /model/);
    assert.deepEqual(
      result.trials[0].history.map(item => item.status),
      ['failed']
    );
    assert.equal(result.summary.unknownCosts, 1);
  });

  test('reported reads of a custom private state root invalidate a capture without retrying', async function privateRead(t) {
    const { cwd, write } = await setup(t);
    const root = 'evidence history';
    const command = target.command + ` "--scenario=${join(cwd, 'trial.json')}"`;
    const updates = [
      {
        sessionUpdate: 'tool_call',
        title: 'read',
        kind: 'read',
        toolCallId: 'private',
        status: 'completed',
        locations: [{ path: join(cwd, root, 'budget-v3.sqlite') }]
      }
    ];
    await Promise.all([
      write('trial.json', JSON.stringify({ updates })),
      write(
        config,
        'export default ' +
          JSON.stringify({ agents: { local: { ...target, command, budget: { retries: 2 } } } })
      )
    ]);

    const result = await run({ cwd, root, live: true });
    assert.equal(result.exitCode, 2);
    assert.equal(result.summary.live, 1);
    assert.match(result.trials[0].reason, /private evaluator/);
    assert.equal(result.trials[0].history[0].status, 'failed');
    assert.equal(result.trials[0].recordingId, undefined);
  });

  test('interrupted starts remain charged and visible to later invocations', async function cancel(t) {
    const { cwd, root, write } = await setup(t);
    const command = target.command + ` "--scenario=${join(cwd, 'trial.json')}"`;
    const pids = join(cwd, 'pids');
    await Promise.all([
      write('trial.json', JSON.stringify({ waitFor: join(cwd, 'release'), pids })),
      write(
        config,
        'export default ' +
          JSON.stringify({ agents: { local: { ...target, command, budget: { retries: 2 } } } })
      )
    ]);
    const cancel = new AbortController();
    const task = await issueTask(root, await loadConfig(cwd), { maxSessions: 1 });
    const pending = run({ cwd, live: true, task, signal: cancel.signal });
    try {
      await waitUntil(() => existsSync(pids), { timeoutMs: 15000 });
      const plan = await run({ cwd, plan: true, task });
      assert.equal(plan.summary.sessions, 0);
      assert.equal(plan.trials[0].status, 'in-progress');
    } finally {
      cancel.abort();
    }
    const result = await pending;
    assert.equal(result.exitCode, 130);
    assert.equal(result.summary.live, 1);
    assert.equal(result.trials[0].status, 'cancelled');
    const later = await run({ cwd, live: true, task });
    assert.equal(later.exitCode, 2);
    assert.equal(later.budget.remaining, 0);
    assert.deepEqual(
      later.trials[0].history.map(item => item.reason),
      ['Cancelled']
    );
  });

  test('bundle replay is read-only, preserves missing bodies and rejects tampering before scoring', async function bundles(t) {
    const { cwd, root, write } = await setup(t);
    const result = await run({ cwd, live: true });
    const saved = await readRecording(root, result.trials[0].recordingId);
    const from = 'example.acp-bundle';
    const file = join(cwd, from);
    const bundle = await makeBundle(root, [saved], { omit: ['release.txt'] });
    await writeBundle(file, bundle);
    const original = await readFile(file, 'utf8');
    await write(
      suite,
      request +
        `agent('local',[
      exists('release.txt'),
      defineScore('release contents',async ({workspace})=>{
        const file=await readText(workspace,'release.txt')
        if(file.status==='unavailable') return {status:'unverified',reason:file.message}
        return file.value==='api'
      })
    ])` +
        end
    );
    const replay = await run({ cwd, from, ci: true });
    assert.equal(replay.exitCode, 2);
    assert.deepEqual(
      replay.trials[0].scores.map(score => score.status),
      ['passed', 'unverified']
    );
    assert.equal(replay.summary.replayed, 1);
    assert.equal(replay.summary.live, 0);
    assert.equal((await grades(root, saved)).length, 1);
    assert.equal(await readFile(file, 'utf8'), original);
    await write(from, original.replace('Prepare release', 'Different request'));
    await assert.rejects(run({ cwd, from }), /integrity/);
  });

  test('a change to a hidden verifier never purchases an agent, with separate process authorization', async function verification(t) {
    const { cwd, root, write } = await setup(
      t,
      request +
        `agent('local',[
      verify('all'),verify('release'),
      defineScore('outside',({verification})=>verification===null)
    ])` +
        end
    );
    const configuration = `import {defineVerifier,verify,defineScore} from 'acp-evals'
    import {exits} from 'acp-evals/scorers'
    export default {agents:{local:${JSON.stringify(target)}},verifiers:[
      defineVerifier('release',{base:'final',hidden:'hidden.mjs',command:['node','hidden.mjs'],timeoutMs:8000},[
        exits(0),defineScore('marker',({verification})=>Object.isFrozen(verification) && verification.stdout.trim()==='done')
      ]),defineVerifier('all',[verify('release')])
    ]}`;
    await Promise.all([write(config, configuration), write('hidden.mjs', "console.log('done')")]);
    const preview = await run({ cwd, plan: true, verify: true, live: true });
    assert.equal(preview.summary.verifications, 1);
    assert.equal(preview.summary.verified, 0);
    assert.equal(preview.summary.live, 0);
    const first = await run({ cwd, live: true });
    assert.equal(first.exitCode, 2);
    assert.deepEqual(
      first.trials[0].scores.map(score => score.status),
      ['unverified', 'unverified', 'passed']
    );
    assert.match(first.trials[0].reason, /--verify/);
    const saved = await readRecording(root, first.trials[0].recordingId);
    assert.deepEqual(
      saved.original.entries.map(entry => entry.path),
      ['AGENTS.md']
    );

    if (process.env.ACP_EVALS_TEST_DOCKER === '1') {
      const verified = await run({ cwd, verify: true });
      assert.equal(verified.exitCode, 0, JSON.stringify(verified.trials[0].verifiers));
      assert.equal(verified.summary.verified, 1);
      assert.equal(verified.summary.live, 0);
      assert.deepEqual(
        verified.trials[0].scores.map(score => score.status),
        ['passed', 'passed', 'passed']
      );
      const replay = await run({ cwd });
      assert.equal(replay.exitCode, 0);
      assert.equal(replay.summary.verifications, 0);
      assert.equal(replay.trials[0].verifiers[0].status, 'ready');
      const from = 'receipt.acp-bundle';
      await writeBundle(join(cwd, from), await makeBundle(root, [saved]));
      const shared = await run({ cwd, from });
      assert.equal(shared.exitCode, 0);
      assert.equal(shared.summary.verified, 0);
      await write('hidden.mjs', "console.log('done');process.exitCode=1");
      const stale = await run({ cwd, from });
      assert.equal(stale.exitCode, 2);
      assert.equal(stale.summary.verifications, 1);
      assert.equal(stale.summary.sessions, 0);
      const revised = await run({ cwd, from, verify: true });
      assert.equal(revised.exitCode, 1);
      assert.deepEqual(
        revised.trials[0].scores.map(score => score.status),
        ['failed', 'passed', 'passed']
      );
      assert.equal(revised.summary.verified, 1);
      const stillStale = await run({ cwd, from });
      assert.equal(stillStale.summary.verifications, 1);
    }
    await write('hidden.mjs', "throw new Error('other check')");
    const changed = await run({ cwd, live: true });
    assert.equal(changed.exitCode, 2);
    assert.equal(changed.summary.live, 0);
    assert.equal(changed.summary.verifications, 1);
    assert.notEqual(changed.trials[0].verifiers[0].key, first.trials[0].verifiers[0].key);
    assert.equal(changed.trials[0].recordingId, saved.id);
  });
});
