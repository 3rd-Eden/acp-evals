import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { project } from './plan-project.mjs';

const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const entry = 'parser/evals/parse.acp-evals.mjs';
const definitions = `import {agent,instructions,scenario,skill,promptFile} from 'acp-evals'
const agents = [agent('editor', [])]
`;
const files = {
  'acp-evals.config.mjs': `import {defineConfig, defineVerifier, defineScore} from 'acp-evals'
    export default defineConfig({
      agents:{editor:{command:'codex-acp', model:'editor-v1',reasoning:'high',timeoutMs:80000,budget:{sessions:1}}},
      verifiers:[defineVerifier('tags', {
        command:['node'], base:'final', hidden:'parser/references/answers', timeoutMs:1000
      }, [defineScore('run',()=>true)])]
    })`,
  'parser/SKILL.md': 'Read [the guide](references/guide.md) and [the appendix](extra.md).',
  'parser/references/guide.md': 'Keep duplicate tags.',
  'parser/references/answers': 'private',
  'parser/references/prompt': 'Fix the parser.',
  'parser/references/tests/check.js': 'private',
  'parser/references/nested/SKILL.md': 'another skill',
  'parser/scripts/fix.mjs': 'export const fix = true',
  'parser/scripts/fix.mjs.bak': 'extra',
  'parser/extra.md': 'Other advice.',
  'AGENTS.md': 'Keep the original order.',
  'other.acp-evals.mjs':
    definitions +
    `export default instructions('AGENTS.md', [
    scenario(promptFile('parser/references/prompt'), {
      id:'other',fixtures:{'guide.md':'parser/references/guide.md'}
    },agents)
  ])`
};

async function preview(cwd, ...args) {
  const { stdout } = await execa(process.execPath, [cli, '--plan', '--format', 'json', ...args], { cwd });

  return JSON.parse(stdout);
}

describe('participant inputs', { concurrency: true }, function inputs() {
  test('keeps each installation, control and changed-file query scoped to its suite', async function selected(t) {
    const { cwd, write } = await project(t, {
      ...files,
      'parser/references/.private': 'private',
      [entry]:
        definitions +
        `export default [
        skill('../SKILL.md',{resources:['references','scripts/fix.mjs','optional/guide.md']},[
          scenario('Fix the tags.',{id:'limited',conditions:['discovery','explicit','absent']},agents)
        ]),
        skill('../SKILL.md',{resources:[]},[scenario('Review.',{id:'bare'},agents)]),
        skill('../SKILL.md',[scenario('Check the code.',{id:'implicit'},agents)]),
        skill('../SKILL.md',[
          scenario('Read the copy.', {id:'copy',fixtures:{'copy.md':'../references/guide.md'}},agents),
          scenario('Review again.', {id:'plain'},agents)
        ])
      ]`,
      'refs.txt': 'parser/references/guide.md',
      'extra.txt': 'parser/extra.md',
      'backup.txt': 'parser/scripts/fix.mjs.bak'
    });
    const [initial, refs, extra, backup] = await Promise.all([
      preview(cwd),
      ...['refs.txt', 'extra.txt', 'backup.txt'].map(file => preview(cwd, '--changed', '--files-from', file))
    ]);
    const [other, discovery, explicit, absent, bare, implicit, copy, plain] = initial.trials.map(row =>
      row.staged.map(item => item.path)
    );
    const root = '.agents/skills/parser';
    const skill = ['.agents', '.agents/skills', root, root + '/SKILL.md'];
    assert.deepEqual(other, ['AGENTS.md', 'guide.md']);
    assert.deepEqual(discovery, [
      ...skill,
      root + '/references',
      root + '/references/guide.md',
      root + '/scripts',
      root + '/scripts/fix.mjs'
    ]);
    assert.deepEqual(explicit, discovery);
    assert.deepEqual(absent, []);
    assert.deepEqual(bare, skill);
    assert.ok(implicit.includes(root + '/references/guide.md'));
    assert.ok(!implicit.some(path => /prompt|answers/.test(path)));
    assert.deepEqual(
      plain,
      implicit.filter(path => path !== root + '/references/guide.md')
    );
    assert.deepEqual(copy, [...plain, 'copy.md']);
    assert.deepEqual(
      refs.trials.map(row => row.scenario.id),
      ['other', 'limited', 'limited', 'implicit', 'copy']
    );
    for (const result of [extra, backup]) {
      assert.deepEqual(
        result.trials.map(row => row.scenario.id),
        ['implicit', 'copy', 'plain']
      );
    }
    await write('parser/references/guide.md', 'Keep every tag in order.');
    const revised = await preview(cwd);
    assert.deepEqual(
      revised.trials.map((row, i) => row.key !== initial.trials[i].key),
      [true, true, true, false, false, true, true, false]
    );
  });

  test('installs generated files only with the skill and keys each installed version', async function bundled(t) {
    const suite =
      definitions +
      `export default skill('../SKILL.md',{resources:[
        'references', 'scripts/fix.mjs',
        {path:'scripts/check.mjs', text:'console.log("café")', executable:true},
        {path:'generated/help.txt', text:''}
      ]},[
        scenario('Fix the tags.',{id:'fix',conditions:['discovery','explicit','absent']},agents),
        scenario('Explain.',{id:'explain'},agents)
      ])`;
    const checker = 'parser/scripts/check.mjs';
    const { cwd, write } = await project(t, { ...files, [entry]: suite, [checker]: 'source only' });
    const first = await preview(cwd, 'parse.acp-evals');
    const [discovery, explicit, absent, explain] = first.trials;
    const root = '.agents/skills/parser/';
    assert.deepEqual(explicit.staged, discovery.staged);
    assert.deepEqual(explain.staged, discovery.staged);
    assert.deepEqual(absent.staged, []);
    assert.deepEqual(
      discovery.staged.map(item => item.path),
      [
        '.agents',
        '.agents/skills',
        '.agents/skills/parser',
        root + 'SKILL.md',
        root + 'generated',
        root + 'generated/help.txt',
        root + 'references',
        root + 'references/guide.md',
        root + 'scripts',
        root + 'scripts/check.mjs',
        root + 'scripts/fix.mjs'
      ]
    );
    for (const [file, text, executable] of [
      ['scripts/check.mjs', 'console.log("café")', true],
      ['generated/help.txt', '', false]
    ]) {
      const path = root + file;
      const digest = createHash('sha256').update(text).digest('hex');
      assert.deepEqual(
        discovery.staged.find(item => item.path === path),
        { path, kind: 'file', digest, executable }
      );
    }
    assert.equal(await readFile(join(cwd, checker), 'utf8'), 'source only');
    await assert.rejects(readFile(join(cwd, 'parser/generated/help.txt')), { code: 'ENOENT' });

    await write(checker, 'different source');
    const keys = first.trials.map(row => row.key);
    const same = await preview(cwd, 'parse.acp-evals');
    assert.deepEqual(
      same.trials.map(row => row.key),
      keys
    );
    for (const revision of [
      suite.replace('café', 'coffee'),
      suite.replace('executable:true', 'executable:false')
    ]) {
      await write(entry, revision);
      const next = await preview(cwd, 'parse.acp-evals');
      assert.deepEqual(
        next.trials.map((row, i) => row.key !== keys[i]),
        [true, true, false, true]
      );
    }
  });

  test('tracks generated paths without following stale disk imports or links', async function selection(t) {
    const { cwd } = await project(t, {
      ...files,
      [entry]:
        definitions +
        `export default skill('../SKILL.md',{resources:[
          {path:'scripts/check.mjs',text:'export const version = 1'},
          {path:'manual.md',text:'Current guide.'},
          {path:'generated/help.txt',text:'Help'}
        ]},[scenario('Review.',{id:'review',conditions:['discovery','explicit','absent']},agents)])`,
      'parser/scripts/check.mjs': 'import(variable)',
      'parser/manual.md': '[Old skill](obsolete/SKILL.md)',
      'changed.txt': 'parser/scripts/check.mjs\nparser/generated/help.txt'
    });
    const result = await preview(cwd, '--changed', '--files-from', 'changed.txt');
    assert.deepEqual(
      result.trials.map(row => row.condition),
      ['discovery', 'explicit']
    );
    for (const trial of result.trials) {
      assert.deepEqual(trial.reasons.sort(), [
        'parser/generated/help.txt → parser/SKILL.md → review',
        'parser/scripts/check.mjs → parser/SKILL.md → review'
      ]);
    }
  });

  test('refuses generated files at private or unsafe destinations', async function unsafe(t) {
    const { cwd, write } = await project(t, files);
    await Promise.all([
      symlink('../../', join(cwd, 'parser/scripts/outside')),
      link(join(cwd, 'parser/extra.md'), join(cwd, 'parser/scripts/linked'))
    ]);
    for (const [path, error] of [
      ['references/answers', /Private skill resource/],
      ['references/prompt', /Private skill resource/],
      ['references/guide.md', /Private skill resource/],
      ['references/nested/new', /Nested skill resource/],
      ['scripts/outside', /resource symlink/],
      ['scripts/outside/other.txt', /resource symlink/],
      ['scripts/linked', /regular file/],
      ['scripts', /regular file/],
      ['scripts/fix.mjs/child', /directory/]
    ]) {
      await write(
        entry,
        definitions +
          `export default skill('../SKILL.md',{resources:[{path:'${path}',text:'new'}]},[
            scenario('Review.',{fixtures:{'copy.md':'../references/guide.md'}},agents)
          ])`
      );
      await assert.rejects(preview(cwd), error, path);
    }
  });

  test('rejects direct private paths, nested skills and symlinks before installing public resources', async function privateFiles(t) {
    const { cwd, write } = await project(t, files);
    await symlink('../../', join(cwd, 'parser/scripts/outside'));
    for (const [resource, error] of [
      ['references/answers', /Private skill resource/],
      ['references/prompt', /Private skill resource/],
      ['references/nested', /Nested skill resource/],
      ['scripts/outside/other.txt', /resource symlink/],
      ['scripts', /Unsafe snapshot symlink/]
    ]) {
      await write(
        entry,
        definitions +
          `export default skill('../SKILL.md',{resources:['${resource}']},[scenario('Review.',agents)])`
      );
      await assert.rejects(preview(cwd), error);
    }
  });

  test('overrides only the scenario session limit and retains the shared alias budget', async function limit(t) {
    const suite =
      definitions +
      `export default skill('../SKILL.md',[
      scenario(['Fix the tags.','Explain.'],{timeoutMs:600_000},agents),
      scenario('Read the guide.',agents)
    ])`;
    const { cwd, write } = await project(t, { ...files, [entry]: suite });
    const first = await preview(cwd, 'parse.acp-evals');
    const [slow, fast] = first.trials;
    assert.equal(slow.agent.timeoutMs, 600_000);
    assert.deepEqual({ ...slow.agent, timeoutMs: 80_000 }, fast.agent);
    assert.equal(fast.agent.id, 'editor');
    assert.deepEqual(fast.agent.settings, { reasoning: 'high' });
    assert.match(first.budget.blocked, /agents.editor.budget.sessions/);
    await write(entry, suite.replace('600_000', '80_000'));
    const next = await preview(cwd, 'parse.acp-evals');
    assert.equal(next.trials[0].id, slow.id);
    assert.notEqual(next.trials[0].key, slow.key);
    assert.equal(next.trials[1].key, fast.key);
    await write(entry, suite.replace('{timeoutMs:600_000},', ''));
    const inherited = await preview(cwd, 'parse.acp-evals');
    assert.equal(inherited.trials[0].key, next.trials[0].key);
    await write('acp-evals.config.mjs', files['acp-evals.config.mjs'].replace('timeoutMs:80000,', ''));
    const defaults = await preview(cwd, 'parse.acp-evals');
    assert.equal(defaults.trials[0].agent.timeoutMs, 330_000);
  });
});
