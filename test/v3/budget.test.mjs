import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { issueTask, inspectBudget, runBudgeted } from '../../src/budget.mjs';
import { defineConfig } from '../../src/definitions.mjs';

const settings = { model: 'test', command: 'local' };
const config = defineConfig({
  agents: { luna: settings, astra: { ...settings, budget: { concurrency: 1, sessions: 2 } } },
  budget: { sessions: 4, concurrency: 2, retries: 1 }
});

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'acp-budget-'));
  t.after(() => rm(root, { force: true, recursive: true }));

  return root;
}

function trial(key, id = 'luna', project = config) {
  return { key, agent: { id, budget: project.agents[id].budget } };
}

function recordings(root) {
  return {
    async lookup({ key }) {
      try {
        return await readFile(join(root, key), 'utf8');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;

        return null;
      }
    },
    async execute({ key }) {
      const value = 'recording-' + key;
      await writeFile(join(root, key), value, { flag: 'wx' });

      return value;
    }
  };
}

function worker(t, root, task, key) {
  const script = `
    import { runBudgeted } from ${JSON.stringify(new URL('../../src/budget.mjs', import.meta.url).href)};
    import { once } from 'node:events';
    import { writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    const [root, task, key] = process.argv.slice(1);
    try {
      const rows = await runBudgeted(root, ${JSON.stringify(config)}, [${JSON.stringify(trial(key))}], {
        task, fresh: true,
        async execute() {
          process.send('started');
          await once(process, 'message');
          await writeFile(join(root, key), 'worker-recording', { flag: 'wx' });

          return 'worker-recording';
        }
      });
      process.send(rows);
    } catch (error) {
      process.send({ error: error.message });
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, root, task, key], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  });
  const done = once(child, 'exit');
  t.after(async function stop() {
    child.kill();
    await done;
  });

  return { child, done, event: once(child, 'message').then(([message]) => message) };
}

describe('live session budgets', { concurrency: true, timeout: 15000 }, async function budgets() {
  test('plans without creating state and refuses a missing or invalid grant', async function noGrant(t) {
    const root = join(await workspace(t), 'absent');
    const trials = [trial('one'), trial('two')];
    const plan = inspectBudget(root, config, trials, { maxSessions: 1 });
    assert.ok(plan instanceof Promise);
    assert.match((await plan).blocked, /--max-sessions/);
    await assert.rejects(issueTask(root, config, { maxSessions: -1 }), /max-sessions/);
    await assert.rejects(inspectBudget(root, config, trials, { maxSessions: 1.5 }), /max-sessions/);
    for (const task of ['', 'missing', "' OR 1 = 1 --"]) {
      assert.match((await inspectBudget(root, config, trials, { task })).blocked, /task/i);
      await assert.rejects(runBudgeted(root, config, trials, { task, ...recordings(root) }), /task/i);
    }
    await assert.rejects(stat(root), { code: 'ENOENT' });
  });

  test('honors fixed task and agent limits even after config expansion', async function ceilings(t) {
    const root = await workspace(t);
    const grant = issueTask(root, config, { maxSessions: 3 });
    assert.ok(grant instanceof Promise);
    const task = await grant;
    const project = defineConfig({ agents: { astra: settings, luna: settings, new: settings } });
    const options = { task, ...recordings(root) };
    const trials = ['one', 'two', 'three'].map(key => trial(key, 'astra', project));
    await assert.rejects(runBudgeted(root, project, trials, options), /astra.*sessions/);
    await assert.rejects(runBudgeted(root, project, [trial('new', 'new', project)], options), /new/);
    const run = runBudgeted(root, project, trials.slice(0, 2), options);
    assert.ok(run instanceof Promise);
    assert.deepEqual(
      (await run).map(row => row.value),
      ['recording-one', 'recording-two']
    );
    const plan = await inspectBudget(root, project, [trials[2]], { task });
    assert.equal(plan.remaining, 1);
    assert.match(plan.blocked, /astra.*sessions/);
    await runBudgeted(root, project, [trial('last')], options);
    await assert.rejects(runBudgeted(root, project, [trial('more')], options), /taskBudget.sessions/);
    const [replay] = await runBudgeted(root, project, [trial('last')], options);
    assert.deepEqual(replay, { key: 'last', value: 'recording-last', joined: true, attempts: 0 });
    await assert.rejects(
      runBudgeted(root, project, [trial('last')], { ...options, fresh: true }),
      /taskBudget/
    );
  });

  test('joins the last reserved session in a different process and preserves its recording ID', async function joinOwner(t) {
    const root = await workspace(t);
    const task = await issueTask(root, config, { maxSessions: 1 });
    const owner = worker(t, root, task, 'only');
    assert.equal(await owner.event, 'started');
    const before = await inspectBudget(root, config, [trial('only')], { task });
    assert.equal(before.remaining, 0);
    assert.deepEqual(before.inProgress, ['only']);
    assert.equal(before.blocked, undefined);

    const waiting = runBudgeted(root, config, [trial('only')], { task, ...recordings(root) });
    const [other, result] = await Promise.all([
      worker(t, root, task, 'other').event,
      inspectBudget(root, config, [trial('other')], { task })
    ]);
    assert.match(other.error, /taskBudget.sessions/);
    assert.equal(other.error, result.blocked);
    owner.child.send('finish');
    assert.deepEqual(await waiting, [{ key: 'only', value: 'worker-recording', joined: true, attempts: 0 }]);
    assert.deepEqual(await owner.done, [0, null]);
    assert.equal(owner.child.stderr.read(), null);
  });

  test('a killed worker loses its concurrency slot but stays charged across restart', async function interruption(t) {
    const root = await workspace(t);
    const project = defineConfig({ agents: config.agents, taskBudget: { sessions: 2, concurrency: 1 } });
    const task = await issueTask(root, project);
    const owner = worker(t, root, task, 'crash');
    assert.equal(await owner.event, 'started');
    const waiting = runBudgeted(root, config, [trial('second')], { task, fresh: true, ...recordings(root) });
    const plan = await inspectBudget(root, config, [trial('crash'), trial('second')], { task });
    assert.deepEqual(plan.inProgress, ['crash', 'second']);
    await assert.rejects(stat(join(root, 'second')), { code: 'ENOENT' });
    owner.child.kill('SIGKILL');
    await owner.done;
    assert.equal((await waiting)[0].value, 'recording-second');
    await assert.rejects(
      runBudgeted(root, config, [trial('crash')], { task, ...recordings(root) }),
      /taskBudget/
    );
    assert.deepEqual((await inspectBudget(root, config, [trial('crash')], { task })).inProgress, []);
  });
  test('a retry cannot spend a queued trial or command slot', async function retries(t) {
    const root = await workspace(t);
    const task = await issueTask(root, config);
    const files = recordings(root);
    const calls = [];
    const options = {
      ...files,
      task,
      async execute(trial) {
        calls.push(trial.key);
        if (calls.at(-2) !== trial.key) throw new Error('interrupted');

        return files.execute(trial);
      }
    };
    const [first, queued] = await runBudgeted(
      root,
      config,
      [trial('one', 'astra'), trial('two', 'astra')],
      options
    );
    assert.deepEqual(calls, ['one', 'two']);
    assert.match(first.error, /interrupted.*astra.*sessions/);
    assert.match(queued.error, /interrupted.*astra.*sessions/);
    const [second] = await runBudgeted(root, config, [trial('three')], { ...options, maxSessions: 1 });
    assert.match(second.error, /interrupted.*--max-sessions/);
    const [third] = await runBudgeted(root, config, [trial('four')], options);
    assert.match(third.error, /interrupted.*taskBudget/);
    const [standalone] = await runBudgeted(root, config, [trial('five')], { ...options, task: undefined });
    assert.deepEqual(standalone, { key: 'five', value: 'recording-five', joined: false, attempts: 2 });
  });

  test('runs independent agents together, aborts queued starts and keeps interrupted dispatches', async function cancel(t) {
    const root = await workspace(t);
    const task = await issueTask(root, config);
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const calls = [];
    const selection = [trial('a', 'astra'), trial('b', 'astra'), trial('c'), trial('d')];
    const pending = runBudgeted(root, config, selection, {
      task,
      fresh: true,
      lookup: recordings(root).lookup,
      signal: controller.signal,
      async execute(trial) {
        calls.push(trial.key);
        if (calls.length === 2) started.resolve();
        await once(controller.signal, 'abort');
        controller.signal.throwIfAborted();
      }
    });
    await started.promise;
    assert.deepEqual(calls, ['a', 'c']);
    assert.equal((await inspectBudget(root, config, [], { task })).remaining, 0);
    controller.abort();
    const rows = await pending;
    assert.deepEqual(
      rows.map(row => row.attempts),
      [1, 0, 1, 0]
    );
    assert.deepEqual(
      rows.map(row => row.error),
      Array(4).fill('Cancelled')
    );
    const next = await inspectBudget(root, config, selection, { task });
    assert.equal(next.remaining, 2);
    assert.deepEqual(next.inProgress, []);
    const rerun = await runBudgeted(root, config, [selection[1], selection[3]], {
      ...recordings(root),
      task
    });
    assert.deepEqual(
      rerun.map(row => row.value),
      ['recording-b', 'recording-d']
    );
  });

  test('a second process cannot overspend while the last session is unclaimed', async function compete(t) {
    const root = await workspace(t);
    const task = await issueTask(root, config, { maxSessions: 1 });
    const children = ['one', 'two'].map(key => worker(t, root, task, key));
    const first = await Promise.all(children.map(peer => peer.event));
    const started = first.indexOf('started');
    assert.notEqual(started, -1);
    assert.match(first[1 - started].error, /taskBudget.sessions/);
    children[started].child.send('finish');
    await Promise.all(children.map(peer => peer.done));
    assert.equal((await inspectBudget(root, config, [], { task })).remaining, 0);
  });

  test('read-only inspection preserves private files and refuses symlink destinations', async function storage(t) {
    const root = await workspace(t);
    const task = await issueTask(root, config);
    const [name] = await readdir(root);
    const path = join(root, name);
    const before = await stat(path);
    if (process.platform !== 'win32') assert.equal(before.mode & 0o077, 0);
    const bytes = await readFile(path);
    assert.equal(bytes.includes(task), false);
    await inspectBudget(root, config, [], { task });
    assert.deepEqual(await readdir(root), [name]);
    assert.equal((await stat(path)).mtimeMs, before.mtimeMs);
    assert.deepEqual(await readFile(path), bytes);
    const outside = await workspace(t);
    const alias = join(root, 'alias');
    await symlink(outside, alias, 'junction');
    await assert.rejects(issueTask(alias, config), /symlink/);
    await symlink(root, join(outside, name), 'junction');
    await assert.rejects(issueTask(outside, config), /links/);
    await assert.rejects(
      runBudgeted(outside, config, [trial('sample')], { task, ...recordings(outside) }),
      /links/
    );
  });
  test('joins an overlapping failed capture without buying an implicit retry', async function failedOwner(t) {
    const root = await workspace(t);
    const project = defineConfig({ ...config, budget: { retries: 0 }, agents: { luna: settings } });
    const target = trial('one', 'luna', project);
    const task = await issueTask(root, project);
    const owner = Promise.withResolvers();
    const files = recordings(root);
    const first = runBudgeted(root, project, [target], {
      task,
      fresh: true,
      lookup: files.lookup,
      execute: () => owner.promise
    });

    const checking = Promise.withResolvers();
    const second = runBudgeted(root, project, [target], {
      task,
      ...files,
      async lookup(trial) {
        const value = await files.lookup(trial);
        await checking.promise;

        return value;
      }
    });
    owner.reject(new Error('interrupted'));
    assert.equal((await first)[0].attempts, 1);
    checking.resolve();
    const [joined] = await second;
    assert.equal(joined.joined, true);
    assert.equal(joined.attempts, 0);
    assert.match(joined.error, /failed|interrupted/);
    assert.equal(await files.lookup(target), null);
  });
  test('recovers published evidence before spending a retry after an interrupted return', async function persisted(t) {
    const root = await workspace(t);
    const task = await issueTask(root, config);
    const files = recordings(root);
    const [result] = await runBudgeted(root, config, [trial('one')], {
      ...files,
      task,
      async execute(target) {
        await files.execute(target);
        throw new Error('interrupted after publishing');
      }
    });
    assert.deepEqual(result, { key: 'one', attempts: 1, joined: false, value: 'recording-one' });
    assert.equal((await inspectBudget(root, config, [], { task })).remaining, 3);
  });

  test('applies agent limits to exact identities across commands', async function identities(t) {
    const root = await workspace(t);
    const alias = "trial'; DELETE FROM jobs; --";
    const invalid = 'trial\0suffix';
    const project = defineConfig({
      agents: { [alias]: settings, [invalid]: settings },
      budget: { sessions: 1 },
      taskBudget: { sessions: 4 }
    });
    const task = await issueTask(root, project);
    const options = { ...recordings(root), task };
    await runBudgeted(root, project, [trial('one', alias, project)], options);
    await assert.rejects(
      runBudgeted(root, project, [trial('two', alias, project)], options),
      /budget.sessions/
    );
    await assert.rejects(
      runBudgeted(root, project, [trial('other', invalid, project)], options),
      /invalid.*agent/i
    );
  });
  for (const key of ['one', 'other']) {
    test(`a worker finishes trial one during a stale lookup for ${key}`, async function overlap(t) {
      const root = await workspace(t);
      const task = await issueTask(root, config, { maxSessions: 1 });
      const target = trial(key);
      const files = recordings(root);
      const pending = runBudgeted(root, config, [target], {
        ...files,
        task,
        async lookup(trial) {
          const value = await files.lookup(trial);
          const winner = worker(t, root, task, 'one');
          assert.equal(await winner.event, 'started');
          winner.child.send('finish');
          assert.deepEqual(await winner.done, [0, null]);

          return value;
        }
      });

      if (key === 'one') {
        assert.deepEqual(await pending, [{ key, value: 'worker-recording', joined: true, attempts: 0 }]);
      } else {
        await assert.rejects(pending, {
          budget: {
            blocked: 'taskBudget.sessions has 0 left. Focus the selection.',
            remaining: 0,
            inProgress: []
          }
        });
        assert.equal(await files.lookup(target), null);
      }
    });
  }
});
