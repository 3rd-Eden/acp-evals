import assert from 'node:assert/strict';
import { chmod, link, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agent, defineConfig, readBytes, readText, scenario } from 'acp-evals';
import { execa } from 'execa';
import { plan } from '../../src/plan.mjs';
import { config, project } from './plan-project.mjs';

const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const entry = 'evals/run.acp-evals.mjs';
const definitions = `import {agent, instructions, skill, scenario, promptFile} from 'acp-evals'
const agents = [agent('luna', [])]
`;
const cases =
  definitions +
  `
export default [
  skill('../primary/SKILL.md', [
    scenario('Repair', {
      id: 'repair', conditions: ['absent', 'discovery'],
      fixtures: {
        'src/module':new URL('../primary/binary', import.meta.url),
        'src/config':{text:''},
        'bin/hello':{text:'hello\\n', executable:true},
        '.agents/skills/extra':'../extra',
        'docs':'../primary/material'
      }
    }, agents),
    scenario('Inspect',{id:'inspect', fixtures:{}},agents)
  ]),
  instructions('../AGENTS.md',[scenario('Report',{id:'report'},agents)])
]`;
const files = {
  'acp-evals.config.mjs': config,
  'primary/SKILL.md': 'Choose extra care when handling code.',
  'primary/binary': Buffer.from([0, 1, 2, 255]),
  'primary/material/guide.md': 'Local guide.',
  'primary/references/base.md': 'Read this.',
  'extra/SKILL.md': 'Use a tool.',
  'extra/evals/answers.txt': 'private',
  'AGENTS.md': 'Include the author.',
  [entry]: cases
};

describe('project inputs', { concurrency: true }, function staging() {
  test('only authored text can target an eval directory and no other exclusion changes', async function evalFixtures(t) {
    const target = 'skills/receipt/evals/cases.json';
    const suite = `export default skill('../primary/SKILL.md', [scenario('Write a case', { fixtures }, agents)])`;
    const authored = {
      [target]: { text: '[]' },
      'eval/readme': { text: 'instructions' },
      copy: '../extra'
    };
    const { cwd, write } = await project(t, {
      ...files,
      'primary/eval/private.json': 'private',
      'primary/evals/cases.json': 'private',
      [entry]: `${definitions}const fixtures = ${JSON.stringify(authored)}\n${suite}`
    });
    const {
      trials: [trial]
    } = await plan({ cwd });
    assert.deepEqual(await readText(trial.original, target), { status: 'ok', value: '[]' });
    assert.deepEqual(
      Object.keys(trial.original.bodies).filter(path => /\bevals?\//.test(path)).sort(),
      ['eval/readme', target]
    );
    for (const fixtures of [
      { [target]: '../primary/binary' },
      { [target]: { text: 'run', executable: true } },
      { evals: { text: 'not a directory' } },
      { 'evals/.env.local': { text: 'private' } },
      { 'eval/.acp-evals/state': { text: 'private' } },
      { 'evals/test.acp-evals.mjs': { text: 'throw Error()' } }
    ]) {
      await write(entry, `${definitions}const fixtures = ${JSON.stringify(fixtures)}\n${suite}`);
      await assert.rejects(plan({ cwd }), /Reserved fixture destination/);
    }
  });

  test('mounts sources and literals under their requested names, with portable bytes and modes', async function mounts(t) {
    const { cwd, write } = await project(t, files);
    await chmod(join(cwd, 'primary/binary'), 0o755);
    const { trials } = await plan({ cwd });
    const [control, installed, inspect, report] = trials;
    assert.deepEqual(
      trials.map(row => row.scenario.id),
      ['repair', 'repair', 'inspect', 'report']
    );
    assert.deepEqual(Object.keys(control.original.bodies).sort(), [
      '.agents/skills/extra/SKILL.md',
      'bin/hello',
      'docs/guide.md',
      'src/config',
      'src/module'
    ]);
    assert.deepEqual(await readBytes(control.original, 'src/module'), {
      status: 'ok',
      value: files['primary/binary']
    });
    assert.deepEqual(await readText(control.original, 'src/config'), { status: 'ok', value: '' });
    assert.deepEqual(await readText(control.original, 'bin/hello'), { status: 'ok', value: 'hello\n' });
    assert.deepEqual(
      installed.original.entries.flatMap(e => (e.executable ? [e.path] : [])),
      ['bin/hello', 'src/module']
    );
    assert.deepEqual(Object.keys(inspect.original.bodies), [
      '.agents/skills/primary/SKILL.md',
      '.agents/skills/primary/references/base.md'
    ]);
    assert.equal(inspect.uncertain, undefined);
    assert.deepEqual(Object.keys(report.original.bodies), ['AGENTS.md']);
    await write(entry, cases.replace("text:''", "text:'x'"));
    const revised = await plan({ cwd });
    assert.deepEqual(
      revised.trials.map((trial, i) => trial.key === trials[i].key),
      [false, false, true, true]
    );
    await write(entry, cases.replace("id:'report'", "id:'repair'"));
    await assert.rejects(plan({ cwd }), /Duplicate scenario.*repair/);
    await write(entry, 'export default []');
    await assert.rejects(plan({ cwd }), /Empty suite/);
  });

  test('rejects invalid and overlapping maps when declaring a scenario', async function declarations() {
    for (const fixtures of [
      { file: './input', 'file/data': './data' },
      { '../data': './file' },
      { '/file': { text: '' } },
      { 'a\\file': './input' },
      { file: { text: 'data', executable: 'false' } },
      { file: { text: 'data', path: 'x' } },
      { file: new URL('https://example.invalid/') },
      JSON.parse('{"__proto__":"./data"}')
    ])
      assert.throws(() => scenario('test', { fixtures }, [agent('luna', [])]), /fixtures|workspace path/i);
  });

  test('rejects aliases, secret sources, and conflicts with installed instructions', async function rejectSources(t) {
    const { cwd, write } = await project(t, {
      ...files,
      'acp-evals.config.mjs': config
        .replace('{defineConfig}', '{defineConfig,defineVerifier,defineScore}')
        .replace(
          'agents:{',
          `verifiers:[defineVerifier('check',{base:'original',hidden:'extra/secret',timeoutMs:1000,command:['node']},[defineScore('run',()=>true)])], agents:{`
        ),
      'extra/secret': 'hidden'
    });
    await assert.rejects(plan({ cwd }), /Hidden verifier/);
    await Promise.all([
      symlink('primary', join(cwd, 'alias')),
      symlink('../primary/binary', join(cwd, 'extra/link')),
      link(join(cwd, 'extra/secret'), join(cwd, 'alias.txt'))
    ]);
    for (const [source, expected] of [
      ['../extra/secret', /Hidden verifier/],
      ['../alias/binary', /symlink/],
      ['../extra/link', /symlink/],
      ['../alias.txt', /Hard-linked/],
      ['../acp-evals.config.mjs', /reserved/],
      ['./run.acp-evals.mjs', /reserved/]
    ]) {
      await write(entry, cases.replace("'../extra'", JSON.stringify(source)));
      await assert.rejects(plan({ cwd }), expected);
    }
    await write(
      entry,
      cases.replace("'.agents/skills/extra':'../extra'", "'.agents/skills/primary/other':{text:'extra'}")
    );
    await assert.rejects(plan({ cwd }), /collide/);
  });

  test('excludes the selected state root from discovery, broad staging and change queries', async function privateState(t) {
    const state = 'project/confidential';
    const { cwd, write } = await project(t, {
      'acp-evals.config.mjs': config,
      'AGENTS.md': 'Check the guide.',
      'project/guide': 'Public',
      'project/.gitignore': 'temp',
      'project/.env': 'token',
      'project/.ssh/config': 'private',
      'project/.codex/auth.json': 'private',
      'project/acp-evals.config.mjs': 'throw Error("project config")',
      [state + '/bad.acp-evals.mjs']: 'throw Error("private suite")',
      [state + '/SKILL.md']: 'private',
      [state + '/secret']: 'private',
      'changes.txt': state + '/bad.acp-evals.mjs',
      [entry]:
        definitions +
        `export default instructions('../AGENTS.md',[scenario('Do it',{fixtures:'../project'},agents)])`
    });
    const args = ['--plan', '--format', 'json'];
    const results = await Promise.all([
      execa(process.execPath, [cli, ...args, '--state', state], { cwd }),
      execa(process.execPath, [cli, ...args], { cwd, env: { ACP_EVALS_STATE: state } })
    ]);
    for (const { stdout } of results) {
      const { trials } = JSON.parse(stdout);
      assert.deepEqual(
        trials[0].staged.map(e => e.path),
        ['.gitignore', 'AGENTS.md', 'guide']
      );
    }
    const root = join(cwd, state);
    const changed = await plan({ cwd, root, changed: true, filesFrom: 'changes.txt' });
    assert.deepEqual(changed.changes, []);
    assert.deepEqual(changed.trials, []);
    await assert.rejects(plan({ cwd, root: cwd }), /private state/);
    for (const code of [
      "skill('../project/confidential/SKILL.md',[scenario('Check',agents)])",
      "instructions('../AGENTS.md',[scenario(promptFile('../project/confidential/secret'),agents)])",
      "instructions('../AGENTS.md',[scenario('Check',{fixtures:{user:'../project/confidential/secret'}},agents)])"
    ]) {
      await write(entry, definitions + 'export default ' + code);
      await assert.rejects(plan({ cwd, root }), /private state/);
    }
  });

  test('follows inline instructions without treating a staged skill as an unresolved external link', async function linked(t) {
    const mounted = cases.replace(
      "'docs':'../primary/material'",
      `
      'AGENTS.md':{text:'Read [extra](.agents/skills/extra/SKILL.md) and use \`routing\`.'}`
    );
    const { cwd, write } = await project(t, {
      ...files,
      [entry]: mounted,
      'extra/guide.md': 'helper',
      'routing/SKILL.md': 'consult the reference',
      'routing/guide.md': 'use routing',
      'other.txt': 'independent'
    });
    const options = { cwd, changed: true, filesFrom: 'changes.txt' };
    await write('changes.txt', 'other.txt');
    assert.deepEqual((await plan(options)).trials, []);
    await write('changes.txt', 'routing/guide.md');
    const { trials } = await plan(options);
    assert.deepEqual(
      trials.map(row => row.scenario.id),
      ['repair', 'repair']
    );
    for (const trial of trials) assert.match(trial.uncertain, /routing/);
    await write(entry, mounted.replace(' and use `routing`', ''));
    await write('changes.txt', 'extra/guide.md');
    const current = await plan(options);
    assert.deepEqual(
      current.trials.map(row => row.scenario.id),
      ['repair', 'repair']
    );
    for (const row of current.trials) assert.equal(row.uncertain, undefined);
  });

  test('maps changes to the exact consumers, including renamed instructions and secondary skills', async function selected(t) {
    const code = cases.replace(
      "'docs':'../primary/material'",
      "'docs':'../primary/material','AGENTS.md':'../policy.txt'"
    );
    const { cwd, write } = await project(t, {
      ...files,
      [entry]: code,
      'policy.txt': 'Read [routing](./routing/SKILL.md).',
      'routing/SKILL.md': 'Use this route.',
      'routing/references/guide.md': 'Instructions.'
    });
    for (const [path, ids] of [
      ['primary/binary', ['repair', 'repair']],
      ['primary/material/guide.md', ['repair', 'repair']],
      ['primary/references/base.md', ['repair', 'inspect']],
      ['routing/references/guide.md', ['repair', 'repair']],
      [entry, ['repair', 'repair', 'inspect', 'report']]
    ]) {
      await write('changes.txt', path);
      const { trials } = await plan({ cwd, changed: true, filesFrom: 'changes.txt' });
      assert.deepEqual(
        trials.map(row => row.scenario.id),
        ids,
        path
      );
      for (const row of trials) assert.ok(row.reasons.some(reason => reason.includes(path)));
    }
  });

  test('isolated deployments use only staged skills, and enabling delegation changes input identity', async function isolated(t) {
    const { cwd, write } = await project(t, {
      'AGENTS.md': 'Use `extra` for help.',
      'extra/SKILL.md': 'Helper',
      'changes.txt': 'extra/SKILL.md',
      [entry]: definitions + `export default instructions('../AGENTS.md',[scenario('Do it',agents)])`
    });
    const command = '"/path with spaces/codex-acp" "adapter with spaces.mjs"';
    const keys = new Set();
    for (const settings of [{}, { isolated: true }, { isolated: true, multiAgent: true }]) {
      const luna = { command, model: 'fixture', ...settings };
      await write('acp-evals.config.mjs', 'export default ' + JSON.stringify({ agents: { luna } }));
      const {
        trials: [trial]
      } = await plan({ cwd, changed: true, filesFrom: 'changes.txt' });
      assert.equal(trial.agent.harness, 'codex');
      assert.deepEqual(trial.agent.settings, settings);
      assert.equal(Boolean(trial.uncertain), !settings.isolated);
      keys.add(trial.key);
    }
    assert.equal(keys.size, 3);
    const target = { command: '"path/to/node" "adapter with spaces.mjs"', model: 'a' };
    assert.equal(defineConfig({ agents: { target } }).agents.target.harness, 'node');
    for (const overrides of [
      { isolated: true },
      { isolated: 'true' },
      { harness: 'codex', multiAgent: true }
    ])
      assert.throws(() => defineConfig({ agents: { target: { ...target, ...overrides } } }), /isolated/);
  });
});
