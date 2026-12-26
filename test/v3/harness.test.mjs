import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { project } from './plan-project.mjs';

const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));
const skill = 'Read the release log, check the package names and report the number of published packages.';
const root = '.agents/skills/release/';
const config = 'acp-evals.config.mjs';

/** @param {Record<string, { harness: string, isolated?: boolean, multiAgent?: boolean, completeReadCoverage?: boolean }>} [profiles] */
async function setup(
  t,
  rules,
  scenario,
  profiles = { local: { harness: 'fixture' } },
  condition = 'discovery'
) {
  const { cwd, write } = await project(t, {
    'release/SKILL.md': skill + '\n',
    'release/references/check.md':
      'Compare the list of packages to the inventory. Ignore lines starting with a hash character.\r\n',
    'release.acp-evals.mjs': `import {agent,scenario,skill,defineScore} from 'acp-evals'
      import {skillUsed,readReference} from 'acp-evals/scorers'
      export default skill('release/SKILL.md',[
        scenario('Prepare release',{conditions:['${condition}']},[agent.each(${JSON.stringify(Object.keys(profiles))},[${rules}])])
      ])`,
    'scenario.json': JSON.stringify(scenario),
    'home/.agents/skills/personal/SKILL.md': 'personal instructions',
    'account/auth.json': 'dummy account',
    'account/config.toml': 'personal settings',
    'account/agents/personal.toml': 'personal agent',
    'account/skills/personal/SKILL.md': 'personal skill'
  });
  const agents = {};
  for (const [id, settings] of Object.entries(profiles)) {
    const probe = settings.isolated ? ` "--import=${join(cwd, 'probe.mjs')}"` : '';
    agents[id] = {
      command: `"${process.execPath}"${probe} "${peer}" "--scenario=${join(cwd, 'scenario.json')}"`,
      model: 'fixture',
      ...settings
    };
  }
  await write(config, 'export default ' + JSON.stringify({ agents }));
  const env = { PATH: process.env.PATH, HOME: join(cwd, 'home'), CODEX_HOME: join(cwd, 'account') };
  async function invoke(...args) {
    const { stdout } = await execa(process.execPath, [cli, '--cwd', cwd, '--format', 'json', ...args], {
      env,
      extendEnv: false,
      timeout: 30_000
    });

    return JSON.parse(stdout);
  }

  return { cwd, invoke, write };
}

describe('ACP harness controls', { concurrency: true }, function harness() {
  test('isolated Codex trials retain the login link and ephemeral preload, never the personal skills or settings', async function isolation(t) {
    const { cwd, invoke, write } = await setup(
      t,
      'defineScore("reply",({reply})=>reply==="Framework test turn ran.")',
      {},
      {
        solo: { harness: 'codex', isolated: true },
        team: { harness: 'codex', isolated: true, multiAgent: true }
      },
      'absent'
    );
    // Inspect only the local test peer's process environment, outside the evidence workspace.
    await write(
      'probe.mjs',
      `
      import {existsSync, readFileSync, readlinkSync, statSync, writeFileSync} from 'node:fs'
      import {join} from 'node:path'
      const {HOME, CODEX_HOME, TMPDIR, NODE_OPTIONS} = process.env
      const config = readFileSync(join(CODEX_HOME,'config.toml'),'utf8')
      writeFileSync(join(import.meta.dirname,'profile-'+process.pid),JSON.stringify({
        home: HOME, codex: CODEX_HOME, tmp: TMPDIR, preload: NODE_OPTIONS, config,
        privateMode: statSync(HOME).mode & 0o077,
        link: readlinkSync(join(CODEX_HOME,'auth.json')),
        personal: ['.agents/skills','skills','agents'].some(path=>existsSync(join(HOME,path)))
      }))
    `
    );
    const first = await invoke('--live');
    assert.equal(first.summary.live, 2);
    const names = (await readdir(cwd)).filter(name => name.startsWith('profile-'));
    const profiles = await Promise.all(
      names.map(async name => JSON.parse(await readFile(join(cwd, name), 'utf8')))
    );
    assert.equal(profiles.length, 2);
    assert.notEqual(profiles[0].home, profiles[1].home);
    for (const item of profiles) {
      assert.equal(item.home, item.codex);
      assert.equal(item.privateMode, 0);
      assert.equal(item.personal, false);
      assert.equal(item.link, join(cwd, 'account/auth.json'));
      assert.equal(item.tmp, join(item.home, 'tmp'));
      assert.match(item.preload, /adapter-env\.cjs/);
      assert.match(item.config, /web_search = "disabled"\n\[features\]\napps = false/);
      assert.equal(existsSync(item.home), false);
    }
    assert.deepEqual(profiles.map(item => item.config.includes('multi_agent = true')).sort(), [false, true]);
    assert.ok(profiles.some(item => item.config.includes('multi_agent = false')));
    assert.equal(await readFile(join(cwd, 'account/auth.json'), 'utf8'), 'dummy account');
    const bundle = join(cwd, 'results.json');
    await invoke('export', '--out', bundle);
    const raw = await readFile(bundle, 'utf8');
    assert.doesNotMatch(
      raw,
      /dummy account|personal instructions|personal skill|personal agent|personal settings/
    );
    for (const item of profiles) assert.equal(raw.includes(item.home), false);
    for (const record of JSON.parse(raw).recordings) {
      assert.equal(record.condition, 'absent');
      assert.deepEqual(record.original.entries, []);
      assert.equal(record.agent.settings.isolated, true);
      assert.equal(record.agent.settings.multiAgent, record.agent.id === 'team' ? true : undefined);
      assert.equal(record.evidence.metadata.sessionStrategy, 'codex-isolated');
    }
    const replay = await invoke('--from', bundle);
    assert.equal(replay.summary.replayed, 2);
    assert.equal(replay.summary.live, 0);

    await write('scenario.json', JSON.stringify({ model: 'different' }));
    await assert.rejects(invoke('--live', '--fresh', '--agent', 'solo'), {
      exitCode: 2,
      stdout: /did not confirm requested model/
    });
    const failed = (await readdir(cwd)).filter(name => name.startsWith('profile-') && !names.includes(name));
    assert.equal(failed.length, 1);
    const rejected = JSON.parse(await readFile(join(cwd, failed[0]), 'utf8'));
    assert.equal(existsSync(rejected.home), false);
  });

  test('matching staged instructions printed by a command survive a later failure and replay with source lines', async function output(t) {
    const { cwd, invoke } = await setup(
      t,
      `
        skillUsed(true),readReference("references/check.md"),
        defineScore('final answer',({reply,turns})=>reply==='Three packages.' && turns[0].text.startsWith('Framework test turn ran.'))
      `,
      {
        updates: [
          {
            sessionUpdate: 'tool_call',
            kind: 'execute',
            title: 'run',
            toolCallId: 'read-both',
            rawInput: { command: `cat './${root}SKILL.md' ${root}references/check.md && false` }
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'read-both',
            _meta: { terminal_output_delta: { terminal_id: 'read-both', data: skill.slice(0, 40) } }
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'read-both',
            _meta: {
              terminal_output_delta: {
                terminal_id: 'read-both',
                data:
                  skill.slice(40) +
                  '\r\nCompare the list of packages to the inventory. Ignore lines starting with a hash character.\n'
              }
            }
          },
          {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'read-both',
            status: 'failed',
            _meta: { terminal_exit: { terminal_id: 'read-both', exit_code: 1 } }
          },
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Three ' } },
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'packages.' } }
        ]
      }
    );
    await invoke('--live');
    const bundle = join(cwd, 'results.json');
    await invoke('export', '--out', bundle);
    const { evidence } = JSON.parse(await readFile(bundle, 'utf8')).recordings[0];
    assert.deepEqual(
      evidence.activity.workspace.observations,
      evidence.activity.observations.map(item => ({ ...item, path: root + item.path }))
    );
    assert.ok(evidence.activity.workspace.coverage.every(item => !item.complete));
    assert.deepEqual(
      evidence.activity.observations.map(item => item.path),
      ['SKILL.md', 'references/check.md']
    );
    for (const item of evidence.activity.observations) {
      assert.equal(item.action, 'read');
      assert.equal(item.outcome, 'succeeded');
      assert.equal(item.callId, 'read-both');
      assert.deepEqual(item.lines, evidence.calls[0].lines);
      assert.deepEqual(
        item.lines.map(line => evidence.events[line - 1].params.update.toolCallId),
        Array(4).fill('read-both')
      );
    }
    assert.equal(evidence.calls[0].status, 'failed');
    assert.equal(evidence.calls[0].title, 'run');
    assert.equal(evidence.calls[0].terminal.exitCode, 1);
    assert.equal(evidence.calls[0].terminal.output.startsWith(skill), true);
    assert.equal((await invoke('--from', bundle)).summary.replayed, 1);
  });

  test('instruction and fixture reads stay distinct across turns, absent controls and replay', async function staged(t) {
    const path = 'tools/release/SKILL.md';
    const { cwd, invoke, write } = await setup(
      t,
      '',
      {
        deniedWrite: 'receipt.txt',
        turns: [
          [
            {
              sessionUpdate: 'tool_call',
              kind: 'read',
              title: 'read',
              toolCallId: 'instructions',
              status: 'completed',
              rawInput: { path: 'AGENTS.md' },
              locations: [{ path: './AGENTS.md' }]
            }
          ],
          [
            {
              sessionUpdate: 'tool_call',
              kind: 'execute',
              title: 'check instructions',
              toolCallId: 'chain',
              status: 'failed',
              locations: [{ path: 'release/SKILL.md' }],
              rawInput: { command: "cat './release/SKILL.md' && head -c 10 other/SKILL.md && false" },
              _meta: {
                terminal_info: { terminal_id: 'chain', cwd: 'tools' },
                terminal_output_delta: { terminal_id: 'chain', data: skill + '\nOnly this ' },
                terminal_exit: { terminal_id: 'chain', exit_code: 1 }
              }
            }
          ]
        ]
      },
      { local: { harness: 'fixture', completeReadCoverage: true } }
    );
    await Promise.all([
      write('AGENTS.md', 'Follow the release guide.'),
      write(
        'release.acp-evals.mjs',
        `import {agent,scenario,instructions,defineScore} from 'acp-evals'
        import {readFixture} from 'acp-evals/scorers'
        const score = defineScore('fixture read', ({activity,activation,calls}) => {
          const reads = activity.workspace.observations
          const last = reads.at(-1)
          return activation === 'not_applicable' && !activity.observations.length &&
            last.path === '${path}' && last.outcome === 'succeeded' && last.turn === 2 &&
            last.callId === 'chain' && last.lines[0] === calls.at(-1).lines[0] &&
            calls.at(-1).source === 'tool_call' &&
            calls[0].source === 'fs/write_text_file' && calls[0].status === 'failed'
        })
        export default instructions('AGENTS.md', [
          scenario(['Prepare', 'Check'], {conditions:['present','absent'], fixtures:{
            '${path}': 'release/SKILL.md',
            'tools/other/SKILL.md': {text: 'Only this guide applies to the mobile team. Send the test report to engineering.'},
            'notes.txt': {text: 'No changes.'}
          }}, [agent('local', [score,readFixture('${path}'),readFixture('AGENTS.md',{when:['present']}),
             readFixture('notes.txt',{expected:false})])])
        ])`
      )
    ]);
    assert.equal((await invoke('--live')).summary.live, 2);
    const bundle = join(cwd, 'instructions.acp-bundle');
    await invoke('export', '--out', bundle);
    const { recordings } = JSON.parse(await readFile(bundle, 'utf8'));
    for (const { condition, evidence } of recordings) {
      const { observations, coverage } = evidence.activity.workspace;
      const reads = observations.map(item => [item.path, item.turn, item.callId]);
      const expected = [[path, 2, 'chain']];
      if (condition === 'present') expected.unshift(['AGENTS.md', 1, 'instructions']);
      assert.deepEqual(reads, expected);
      assert.deepEqual(
        coverage.filter(item => !item.complete),
        [{ action: 'read', path: 'tools/other/SKILL.md', turn: 2, complete: false }]
      );
      assert.deepEqual(
        coverage.filter(item => item.path === 'notes.txt'),
        [1, 2].map(turn => ({ action: 'read', path: 'notes.txt', turn, complete: true }))
      );
      assert.equal(coverage.length, condition === 'present' ? 8 : 6);
    }
    const replays = await Promise.all([invoke(), invoke('--from', bundle)]);
    for (const result of replays) {
      assert.equal(result.summary.replayed, 2);
      assert.equal(result.summary.live, 0);
    }
  });

  test('paths, matching content and attribution must belong to the same completed call', async function ambiguous(t) {
    const updates = [];
    for (const [id, path, data, status] of [
      ['other', 'different/' + root + 'SKILL.md', skill, 'completed'],
      ['elsewhere', root + 'SKILL.md', skill, 'completed'],
      ['suffix', root + 'SKILL.md.bak', skill, 'completed'],
      ['prefix', root + 'SKILL.md', skill.slice(0, 20), 'completed'],
      ['head', root + 'SKILL.md', skill.slice(0, 20), 'completed'],
      ['command', root + 'SKILL.md', undefined, 'completed'],
      ['pending', root + 'SKILL.md', skill, 'pending'],
      ['mismatch', root + 'SKILL.md', skill, 'completed'],
      ['rejected', root + 'SKILL.md', skill, 'failed']
    ]) {
      updates.push({
        sessionUpdate: 'tool_call',
        kind: id === 'head' ? 'read' : 'execute',
        locations: id === 'head' ? [{ path }] : [],
        title: 'cat',
        toolCallId: id,
        status,
        rawInput: { command: 'cat ' + path },
        rawOutput: { rejected: id === 'rejected' },
        _meta: {
          terminal_info: { terminal_id: id, cwd: id === 'elsewhere' ? 'different' : '.' },
          terminal_output_delta: { terminal_id: id === 'mismatch' ? 'other' : id, data }
        }
      });
    }
    const { invoke } = await setup(
      t,
      `defineScore('unverified',({reply,activation,activity})=>reply===null && activation==='unknown' &&
        !activity.workspace.observations.length &&
        activity.workspace.coverage.some(item => item.path === '${root}SKILL.md' && !item.complete))`,
      { updates },
      { local: { harness: 'fixture', completeReadCoverage: true } }
    );
    await invoke('--live');
  });

  test('an unmarked preamble and response with no tool or message boundary stay ambiguous', async function unknownFinal(t) {
    const { invoke } = await setup(
      t,
      `
      defineScore('unverified',({reply,turns})=>reply===null && turns[0].text.endsWith('all done'))
      `,
      {
        updates: [
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'all ' } },
          { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } }
        ]
      }
    );
    await invoke('--live');
  });
});
