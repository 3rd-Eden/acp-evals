import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { terminateTree } from '@a5omic/kill-tree';
import { execa } from 'execa';
import { waitUntil } from 'sumo/util';
import pkg from '../../package.json' with { type: 'json' };
import { project } from './plan-project.mjs';

const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));
const agent = { command: `"${process.execPath}" "${peer}"`, harness: 'local', model: 'fixture' };
const config = 'acp-evals.config.mjs';
const suite = 'release.acp-evals.mjs';
const entry = `import {agent,scenario,instructions,defineScore,readText} from 'acp-evals'
import {exists} from 'acp-evals/scorers'
export default instructions('AGENTS.md',[
  scenario('Prepare release',{id:'packages',conditions:['present','absent']},[
    agent('local',[
      exists('release.txt'),
      defineScore('unique lines', async ({workspace})=>{
        const {value}=await readText(workspace,'release.txt')
        const expected='api\\nweb\\n'
        return {pass:value===expected,actual:value,expected,lines:[1]}
      })
    ])
  ])
])`;
const files = {
  [config]: 'export default ' + JSON.stringify({ agents: { local: agent } }),
  [suite]: entry,
  'AGENTS.md': 'List one package per line.'
};
const json = ['--format', 'json'];
const present = ['--condition', 'present'];
const absent = ['--condition', 'absent'];

function invoke(cwd, args, env = {}) {
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) if (key.startsWith('ACP_EVAL')) delete clean[key];

  return execa(process.execPath, [cli, '--cwd', cwd, ...args], {
    reject: false,
    extendEnv: false,
    env: { ...clean, ...env },
    timeout: 30_000
  });
}

async function result(cwd, args, code = 0, env = {}) {
  const response = await invoke(cwd, args, env);
  assert.equal(response.exitCode, code, [args.join(' '), response.stderr, response.stdout].join('\n'));

  return response;
}

describe('acp-evals command line', { concurrency: 4 }, function commands() {
  test('explains permissions and rejects misplaced or ambiguous flags before importing the project', async function permissions(t) {
    const { cwd } = await project(t, { [config]: "throw new Error('unexpected project import')" });
    const { stdout } = await result(cwd, ['--help']);
    for (const item of [
      '--live',
      '--verify',
      '--plan',
      '--from',
      'demo',
      'inspect',
      'export',
      'compare',
      'grant',
      'migrate',
      'ACP_EVALS_TASK'
    ])
      assert.ok(stdout.includes(item));
    for (const flag of ['--version', '-V']) assert.equal((await result(cwd, [flag])).stdout, pkg.version);
    for (const args of [
      ['--live', '--from', 'a'],
      ['--fresh'],
      ['--agent', '  '],
      ['--repeat', '0'],
      ['--max-sessions', '1.2', '--live'],
      ['--max-sessions', '1', '--max-sessions', '2', '--live'],
      ['--state', '--live'],
      ['--condition', 'wrong'],
      ['--format', 'yaml'],
      ['--live', 'inspect', 'a'],
      ['inspect', 'a', '--live'],
      ['export', '--preview', '--out', 'a'],
      ['grant'],
      ['--verify', 'grant', '--max-sessions', '1'],
      ['compare', 'a'],
      ['--from', 'a', '--plan', '--fresh'],
      ['migrate', 'x.mjs', '--target', 'v3'],
      [' ', '--live']
    ]) {
      const response = await result(cwd, args, 2);
      assert.equal(response.stdout, '');
      assert.doesNotMatch(response.stderr, /unexpected project import|node:internal/);
      assert.match(response.stderr, /error:|acp-evals:/);
    }
    for (const args of [
      ['--live', 'demo'],
      ['demo', '--live'],
      ['demo', '--verify'],
      ['--cwd', cwd, 'demo']
    ]) {
      const denied = await execa(process.execPath, [cli, ...args], { reject: false });
      assert.equal(denied.exitCode, 2);
      assert.match(denied.stderr, /unavailable for demo|unknown option/);
    }
    assert.equal(existsSync(join(cwd, '.acp-evals')), false);
  });

  test('plans work, narrows repeats, reports missing evidence and leaves state absent', async function limits(t) {
    const { cwd } = await project(t, {
      ...files,
      [suite]: "console.log('suite loaded')\n" + entry.replace("id:'packages'", "repeats:2,id:'packages'")
    });
    const selection = ['packages', '--agent', 'local', ...absent, '--repeat', '2'];
    const [preview, missing, empty, oversized, blocked] = await Promise.all([
      result(cwd, [...selection, '--live', '--fresh', '--verify', '--plan', ...json]),
      result(cwd, [...selection, '--matrix'], 2),
      result(cwd, ['other', '--plan'], 2),
      result(cwd, ['--live', '--max-sessions', '3', ...json], 2),
      result(cwd, ['--live', '--max-sessions', '3'], 2)
    ]);
    const report = JSON.parse(preview.stdout);
    assert.match(preview.stderr, /suite loaded/);
    assert.equal(report.summary.sessions, 1);
    assert.equal(report.summary.prompts, 1);
    assert.equal(report.summary.live, 0);
    assert.deepEqual(
      report.trials.map(row => [row.scenario.id, row.condition, row.repeat, row.agent.id]),
      [['packages', 'absent', 2, 'local']]
    );
    assert.match(missing.stdout, /unique lines.*1 missing/);
    assert.match(missing.stdout, /Partial coverage.*3 excluded/);
    assert.match(missing.stdout, /--plan/);
    assert.match(empty.stderr, /No trials match/);
    assert.match(JSON.parse(oversized.stdout).budget.blocked, /max-sessions/);
    assert.match(blocked.stdout, /--max-sessions allows 3/);
    assert.match(blocked.stdout, /0 live sessions/);
    assert.match(blocked.stdout, /--agent.*--condition.*--repeat/);
    assert.equal(existsSync(join(cwd, '.acp-evals')), false);
  });

  test('shows unnamed prompts and staged paths once across targets and separates unselected matrix cells', async function namedPrompts(t) {
    const { cwd } = await project(t, {
      ...files,
      [config]:
        'export default ' +
        JSON.stringify({
          agents: { local: agent, extra: { ...agent, optional: true, command: 'no-such-acp-command' } }
        }),
      [suite]: `import {agent,scenario,instructions} from 'acp-evals'
      import {exists} from 'acp-evals/scorers'
      export default instructions('AGENTS.md',[
        scenario(['Prepare release','Explain it'],{repeats:2},[
          agent('local',[exists('release.txt')]),
          agent('extra',[exists('notes.txt')])
        ])
      ])`
    });
    const { stdout } = await result(cwd, ['--matrix', '--plan']);
    assert.match(stdout, /release.acp-evals.mjs · Prepare release · present/);
    assert.equal(stdout.match(/Prompt 2 · "Explain it"/g).length, 1);
    assert.equal(stdout.match(/Staged · AGENTS.md/g).length, 1);
    assert.match(stdout, /release.txt exists.*2 missing.*—/);
    assert.match(stdout, /notes.txt exists.*—.*2 skipped/);
    assert.match(stdout, /2 sessions · 4 prompts/);
  });

  test('a reference to an external skill makes a completed observation uncertain', async function uncertainInputs(t) {
    const { cwd } = await project(t, {
      ...files,
      'AGENTS.md': 'Use [helper](skills/helper/SKILL.md) when preparing releases.',
      'skills/helper/SKILL.md': 'Check the staged packages.'
    });
    await result(cwd, ['--live', ...present]);
    const replay = await result(cwd, [...present], 2);
    assert.match(replay.stdout, /stale.*External skill availability unconfirmed/);
    assert.match(replay.stdout, /0 recordings replayed · 0 live sessions/);
    const unsafe = await result(cwd, ['export', ...present, '--preview'], 2);
    assert.match(unsafe.stderr, /External skill availability unconfirmed/);
  });

  test('CI blocks .only and changed files resolve from --cwd', async function focusedChanges(t) {
    const { cwd } = await project(t, {
      ...files,
      [suite]: entry.replace('scenario(', 'scenario.only('),
      'paths.txt': 'AGENTS.md\n',
      'empty.txt': ''
    });
    const [ci, changed, none] = await Promise.all([
      result(cwd, ['--ci', '--live'], 2),
      result(cwd, ['--plan', '--changed', '--files-from', 'paths.txt']),
      result(cwd, ['--changed', '--files-from', 'empty.txt'])
    ]);
    assert.match(ci.stdout, /CI blocks committed \.only/);
    assert.match(ci.stdout, /0 live sessions/);
    assert.match(ci.stdout, /Remove \.only/);
    assert.match(changed.stdout, /AGENTS.md → packages/);
    assert.match(changed.stdout, /1 session · 1 prompt/);
    assert.match(none.stdout, /No affected trials/);
    assert.equal(existsSync(join(cwd, '.acp-evals')), false);
  });

  test('a delegated grant covers later commands, including fresh attempts', async function delegation(t) {
    const { cwd } = await project(t, files);
    const state = 'private state';
    const { stdout } = await result(cwd, ['grant', '--state', state, '--max-sessions', '2']);
    const env = { ACP_EVALS_STATE: state, ACP_EVALS_TASK: stdout };
    const [chained, unknown, empty] = await Promise.all([
      result(cwd, ['grant', '--max-sessions', '8'], 2, env),
      result(cwd, ['--live'], 2, { ...env, ACP_EVALS_TASK: 'unissued' }),
      result(cwd, ['--live'], 2, { ...env, ACP_EVALS_TASK: '' })
    ]);
    assert.match(chained.stderr, /cannot issue another grant/);
    for (const denied of [unknown, empty]) assert.match(denied.stdout, /Missing task allowance/);
    const first = JSON.parse((await result(cwd, ['--live', ...present, ...json], 0, env)).stdout);
    const second = JSON.parse((await result(cwd, ['--live', '--fresh', ...present, ...json], 0, env)).stdout);
    assert.equal(first.trials[0].attempt, 1);
    assert.equal(second.trials[0].attempt, 2);
    const before = first.trials[0].recordingId;
    const after = second.trials[0].recordingId;
    assert.notEqual(before, after);
    const [original, denied, comparison] = await Promise.all([
      result(cwd, [...present, ...json], 0, env),
      result(cwd, ['--live', ...absent, ...json], 2, env),
      result(cwd, ['compare', before, after, ...json], 0, env)
    ]);
    assert.equal(JSON.parse(original.stdout).trials[0].recordingId, before);
    assert.equal(JSON.parse(denied.stdout).summary.live, 0);
    const pair = JSON.parse(comparison.stdout).matched[0];
    assert.equal(pair.sameInputs, true);
    assert.equal(pair.before.grade.status, 'passed');
    assert.equal(pair.after.attempt, 2);
    await result(cwd, ['promote', after], 0, env);
    const selected = await result(cwd, [...present, '--state', state, ...json], 0, {
      ACP_EVALS_STATE: 'unused'
    });
    assert.equal(JSON.parse(selected.stdout).trials[0].recordingId, after);
    assert.equal(existsSync(join(cwd, '.acp-evals')), false);
  });

  for (const [limit, grant, sessions, remaining] of [
    ['taskBudget.sessions', '1', 2, 0],
    ['agents.local.budget.sessions', '2', 1, 1]
  ]) {
    test(`competing conditions share the last ${limit} slot and report the denial`, async function compete(t) {
      const { cwd } = await project(t, {
        ...files,
        [config]: 'export default ' + JSON.stringify({ agents: { local: { ...agent, budget: { sessions } } } })
      });
      const { stdout } = await result(cwd, ['grant', '--max-sessions', grant]);
      const log = join(cwd, 'starts');
      const env = { ACP_EVALS_TASK: stdout, ACP_EVAL_LAUNCH_LOG: log };
      const responses = await Promise.all(
        ['present', 'absent'].map(async function competeForGrant(condition) {
          const args = ['--live', '--fresh', '--condition', condition];
          const response = await invoke(cwd, [...args, ...json], env);
          assert.equal(response.stderr, '');

          return { args, condition, exitCode: response.exitCode, report: JSON.parse(response.stdout) };
        })
      );
      const winner = responses.find(row => row.exitCode !== 2);
      const denied = responses.find(row => row.exitCode === 2);
      assert.ok(winner && denied);
      assert.equal(winner.exitCode, winner.condition === 'present' ? 0 : 1);
      assert.equal(winner.report.summary.live, 1);

      const { report } = denied;
      assert.equal(report.exitCode, 2);
      assert.equal(report.budget.remaining, remaining);
      assert.ok(report.budget.blocked.startsWith(limit));
      assert.ok(report.diagnostics.includes(report.budget.blocked));
      assert.deepEqual(report.trials.map(row => row.condition), [denied.condition]);
      assert.equal(report.summary.live, 0);
      assert.equal(report.summary.livePrompts, 0);
      const later = await result(cwd, denied.args, 2, env);
      assert.ok(later.stdout.includes(report.budget.blocked));
      assert.match(later.stdout, /0 live sessions/);
      assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
    });
  }

  test('comparison names revised inputs without pairing targets with different observation settings', async function revisions(t) {
    const { cwd, write } = await project(t, files);
    const request = ['--live', ...present, ...json];
    const first = JSON.parse((await result(cwd, request)).stdout).trials[0].recordingId;
    await Promise.all([
      write('AGENTS.md', 'Write one package per line.'),
      write(suite, entry.replace('Prepare release', 'Prepare the release'))
    ]);
    const second = JSON.parse((await result(cwd, request)).stdout).trials[0].recordingId;
    await write(
      config,
      'export default ' + JSON.stringify({ agents: { local: { ...agent, completeReadCoverage: true } } })
    );
    const third = JSON.parse((await result(cwd, request)).stdout).trials[0].recordingId;
    const [revised, unrelated] = await Promise.all([
      result(cwd, ['compare', first, second]),
      result(cwd, ['compare', second, third, ...json])
    ]);
    assert.match(revised.stdout, /changed inputs/);
    assert.match(revised.stdout, /prompts.*staged AGENTS.md.*instruction revision/);
    const report = JSON.parse(unrelated.stdout);
    assert.equal(report.matched.length, 0);
    assert.deepEqual(report.unmatched[0].differences, ['agent.completeReadCoverage']);
  });

  test('migration previews and writes only requested files without importing them', async function migration(t) {
    const file = 'score.mjs';
    const source =
      "import { score as rule } from 'acp-evals'\nthrow new Error('module ran')\nexport const ready=rule('ready',()=>true)";
    const { cwd } = await project(t, { [file]: source, 'invalid.txt': 'Unrecognized' });
    const args = ['migrate', file, '--source', 'draft', '--target', 'v3'];
    const [dry, unresolved, blocked] = await Promise.all([
      result(cwd, args),
      result(cwd, [...args, 'invalid.txt', '--write', ...json], 2),
      result(cwd, [...args, 'invalid.txt', '--write'], 2)
    ]);
    assert.match(dry.stdout, /Preview.*no writes/);
    assert.match(dry.stdout, /score.mjs:1:.*defineScore/);
    assert.equal(JSON.parse(unresolved.stdout).unresolved[0].file, 'invalid.txt');
    assert.match(blocked.stdout, /Unresolved invalid.txt[\s\S]*No files written/);
    assert.equal(await readFile(join(cwd, file), 'utf8'), source);
    const { stdout } = await result(cwd, [...args, '--write', ...json]);
    assert.deepEqual(JSON.parse(stdout).written, [file]);
    assert.equal(await readFile(join(cwd, file), 'utf8'), source.replace('score as', 'defineScore as'));
  });

  test('a failed requirement can be reviewed and exported, then regraded without state or project access during inspection', async function sharing(t) {
    const { cwd, write } = await project(t, files);
    const incomplete = await result(cwd, ['export', '--out', 'empty.bundle'], 2);
    assert.match(incomplete.stderr, /complete recording/);
    const live = await result(cwd, ['--live'], 1);
    assert.match(live.stdout, /passed · 2\/2 checks/);
    assert.match(live.stdout, /failed · 1\/2 checks/);
    assert.match(live.stdout, /expected "api\\nweb\\n" · received "api, web, api" · evidence lines 1/);
    const [preview, whole, redacted, failed] = await Promise.all([
      result(cwd, ['export', 'packages', '--preview', ...json]),
      result(cwd, ['export', 'packages', '--out', 'all.bundle']),
      result(cwd, ['export', ...present, '--out', 'redacted.bundle', '--omit', 'release.txt']),
      result(cwd, ['export', ...absent, '--out', 'absent.bundle'])
    ]);
    assert.match(whole.stdout, /2 recording/);
    assert.match(redacted.stdout, /1 recording/);
    assert.match(failed.stdout, /1 recording/);
    assert.match(JSON.parse(preview.stdout).warnings.join(' '), /private data/);
    const saved = await readFile(join(cwd, 'all.bundle'), 'utf8');
    await result(cwd, ['export', '--out', 'all.bundle'], 2);
    assert.equal(await readFile(join(cwd, 'all.bundle'), 'utf8'), saved);
    await Promise.all([
      write(config, "throw new Error('config ran')"),
      write(suite, "throw new Error('suite ran')"),
      write('changed.bundle', saved.replace('Prepare release', 'Changed prompt'))
    ]);
    const [review, compare, tampered] = await Promise.all([
      result(cwd, ['inspect', 'redacted.bundle', ...json]),
      result(cwd, ['compare', 'all.bundle', 'absent.bundle', ...json]),
      result(cwd, ['inspect', 'changed.bundle'], 2)
    ]);
    assert.equal(
      JSON.parse(review.stdout).recordings[0].workspace.find(entry => entry.path === 'release.txt').status,
      'omitted'
    );
    const data = JSON.parse(compare.stdout);
    assert.equal(data.matched[0].before.condition, 'absent');
    assert.equal(data.unmatched[0].before[0].condition, 'present');
    assert.match(tampered.stderr, /integrity/);
    await Promise.all([
      write(config, files[config]),
      write(suite, entry.replace('pass:value===expected', 'pass:Boolean(value)'))
    ]);
    const replay = await result(cwd, ['--state', 'other', '--from', 'all.bundle', ...json]);
    assert.equal(JSON.parse(replay.stdout).summary.replayed, 2);
    assert.equal(JSON.parse(replay.stdout).summary.live, 0);
    assert.equal(existsSync(join(cwd, 'other')), false);
    await Promise.all([
      write(
        suite,
        entry
          .replace('agent,scenario', 'agent,verify,scenario')
          .replace("exists('release.txt')", "verify('check')")
      ),
      write(
        config,
        `import {defineVerifier} from 'acp-evals'
        import {exits} from 'acp-evals/scorers'
        export default {agents:{local:${JSON.stringify(agent)}},verifiers:[
          defineVerifier('check',{base:'final',command:['node','-e',"require('node:fs').accessSync('release.txt')"],timeoutMs:8000},[exits(0)])
        ]}`
      )
    ]);
    const request = [...present, '--from', 'all.bundle'];
    const [offline, plan] = await Promise.all([
      result(cwd, request, 2),
      result(cwd, [...request, '--verify', '--plan', ...json])
    ]);
    assert.match(offline.stdout, /unverified.*--verify/);
    assert.equal(JSON.parse(plan.stdout).summary.verifications, 1);
    assert.equal(JSON.parse(plan.stdout).summary.verified, 0);
    if (process.env.ACP_EVALS_TEST_DOCKER === '1') {
      const verified = await result(cwd, [...request, '--verify', ...json]);
      assert.equal(JSON.parse(verified.stdout).summary.verified, 1);
      assert.equal(JSON.parse(verified.stdout).summary.live, 0);
    }
    assert.equal(await readFile(join(cwd, 'all.bundle'), 'utf8'), saved);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    test(`${signal} cancels an isolated trial and removes its process tree and profile`, async function isolated(t) {
      const { cwd, write } = await project(t, {
        ...files,
        'probe.mjs': `import {writeFileSync} from 'node:fs'
        writeFileSync(new URL('profile', import.meta.url), JSON.stringify({
          profile: process.env.CODEX_HOME, launcher: process.ppid
        }))`
      });
      const local = {
        command: `"${process.execPath}" "--import=${join(cwd, 'probe.mjs')}" "${peer}"`,
        harness: 'codex',
        isolated: true,
        model: 'fixture'
      };
      // Repeat SIGTERM while cleanup is in progress. Leave SIGINT to the CLI alone.
      await write(
        config,
        `process.once('SIGTERM', () => process.kill(process.pid, 'SIGTERM'))
        export default ${JSON.stringify({ agents: { local } })}`
      );
      const pids = join(cwd, 'started');
      const child = invoke(cwd, ['--live', ...present, ...json], {
        CODEX_HOME: cwd,
        TMPDIR: cwd,
        ACP_EVAL_MODE: 'delay',
        ACP_EVAL_PIDS: pids,
        ACP_EVAL_DETACHED: '1',
        ACP_EVAL_HOLD: '1',
        ACP_EVAL_RELEASE: join(cwd, 'resume')
      });
      const pending = [child.pid];
      t.after(async function stopOrphans() {
        await Promise.all(pending.map(pid => terminateTree(pid, { gracePeriodMs: 100 })));
      });

      await waitUntil(() => existsSync(pids), { timeoutMs: 20_000 });
      const [info, started] = await Promise.all([
        readFile(join(cwd, 'profile'), 'utf8'),
        readFile(pids, 'utf8')
      ]);
      const { profile, launcher } = JSON.parse(info);
      pending.push(launcher, ...started.trim().split('\n').map(Number));
      assert.equal(pending.length, 4);
      assert.ok(existsSync(join(profile, 'config.toml')));

      child.kill(signal);
      const response = await child;
      assert.equal(response.exitCode, 130, response.signal ?? response.stderr);
      assert.equal(JSON.parse(response.stdout).trials[0].status, 'cancelled');
      assert.equal(existsSync(profile), false);
      for (const pid of pending) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      pending.length = 0;
    });
  }

  for (const [format, flags] of [
    ['tree', []],
    ['matrix', ['--matrix']],
    ['json', json]
  ]) {
    test(`SIGINT preserves skips and ready evidence in ${format}`, async function interrupt(t) {
      const agents = {
        saved: agent,
        active: { ...agent, budget: { retries: 2 } },
        extra: { ...agent, optional: true, command: 'no-such-acp-command' }
      };
      const { cwd } = await project(t, {
        ...files,
        [config]: 'export default ' + JSON.stringify({ agents }),
        [suite]: `import {agent,scenario,instructions} from 'acp-evals'
        import {exists} from 'acp-evals/scorers'
        export default instructions('AGENTS.md',[
          scenario('Prepare release',[agent.each(['saved','active','extra'],[exists('release.txt')])])
        ])`
      });
      const saved = ['--agent', 'saved', '--live', ...json];
      const [seed, grant] = await Promise.all([
        result(cwd, saved),
        result(cwd, ['grant', '--max-sessions', '1'])
      ]);
      const id = JSON.parse(seed.stdout).trials[0].recordingId;
      const pids = join(cwd, 'started');
      const log = join(cwd, 'launches');
      const env = { ACP_EVALS_TASK: grant.stdout, ACP_EVAL_LAUNCH_LOG: log };
      const child = invoke(cwd, ['--live', '--ci', ...flags], {
        ...env,
        ACP_EVAL_MODE: 'delay',
        ACP_EVAL_PIDS: pids,
        ACP_EVAL_HOLD: '1',
        ACP_EVAL_RELEASE: join(cwd, 'resume')
      });
      try {
        await waitUntil(() => existsSync(pids), { timeoutMs: 20_000 });
        const fresh = JSON.parse((await result(cwd, [...saved, '--fresh'], 2, env)).stdout);
        assert.match(fresh.budget.blocked, /taskBudget.sessions/);
        assert.equal(fresh.summary.live, 0);
      } finally {
        child.kill('SIGINT');
      }
      const { stdout, stderr, exitCode } = await child;
      assert.equal(exitCode, 130, stderr);
      if (format === 'json') {
        const { trials, summary, budget } = JSON.parse(stdout);
        assert.deepEqual(
          trials.map(row => row.status),
          ['ready', 'cancelled', 'skipped']
        );
        assert.equal(trials[0].recordingId, id);
        assert.equal(trials[1].recordingId, undefined);
        assert.match(trials[2].reason, /command unavailable/);
        assert.equal(summary.cancelled, 1);
        assert.equal(summary.skipped, 1);
        assert.equal(summary.live, 1);
        assert.equal(summary.livePrompts, 1);
        assert.equal(summary.replayed, 0);
        assert.equal(budget.remaining, 0);
      } else {
        assert.match(stdout, /saved +ready/);
        assert.match(stdout, /active +cancelled/);
        assert.match(stdout, /extra +skipped/);
        assert.match(stdout, /0 recordings replayed · 1 live session · 1 live prompt/);
        if (format === 'matrix') assert.match(stdout, /Trials +│ 1 ready +│ 1 cancelled +│ 1 skipped/);
      }

      const later = JSON.parse((await result(cwd, ['--ci', ...json], 2, env)).stdout);
      assert.deepEqual(
        later.trials.map(row => row.status),
        ['passed', 'missing', 'skipped']
      );
      assert.equal(later.trials[0].recordingId, id);
      assert.equal(later.summary.replayed, 1);
      assert.equal(later.budget.remaining, 0);
      assert.deepEqual(
        later.trials[1].history.map(row => row.status),
        ['failed']
      );
      assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
    });
  }

  test('SIGINT during scoring keeps finished grades, pending evidence and capture errors distinct', async function grading(t) {
    const agents = {
      first: agent,
      grading: agent,
      next: agent,
      unsupported: { ...agent, reasoning: 'high' }
    };
    const { cwd } = await project(t, {
      ...files,
      [config]: 'export default ' + JSON.stringify({ agents, taskBudget: { concurrency: 1 } }),
      [suite]: `import {agent,scenario,instructions,defineScore} from 'acp-evals'
      import {writeFile} from 'node:fs/promises'
      import {setTimeout} from 'node:timers/promises'
      const check = defineScore('release', async ({agent, signal}) => {
        if (agent.id === 'grading') {
          await writeFile(new URL('grading', import.meta.url), 'started')
          await setTimeout(15_000, null, {signal})
        }
        return false
      })
      export default instructions('AGENTS.md',[
        scenario('Prepare release',[agent.each(['first','grading','next','unsupported'],[check])])
      ])`
    });
    const child = invoke(cwd, ['--live', '--ci', ...json]);
    try {
      await waitUntil(() => existsSync(join(cwd, 'grading')), { timeoutMs: 20_000 });
    } finally {
      child.kill('SIGINT');
    }
    const { stdout, stderr, exitCode } = await child;
    assert.equal(exitCode, 130, stderr);
    const { trials, summary } = JSON.parse(stdout);
    assert.deepEqual(
      trials.map(row => row.status),
      ['failed', 'cancelled', 'ready', 'error']
    );
    assert.equal(trials[1].scores[0].status, 'cancelled');
    assert.equal(trials[2].scores[0].status, 'planned');
    assert.ok(trials[2].recordingId);
    assert.match(trials[3].reason, /reasoning/);
    assert.equal(summary.live, 4);
    assert.equal(summary.cancelled, 1);
    assert.equal(summary.errors, 1);
  });
});
