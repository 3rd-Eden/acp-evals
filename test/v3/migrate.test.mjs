import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, readdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { evaluate } from 'acp-evals/testing';
import { migrate } from '../../src/migrate.mjs';
import { project } from './plan-project.mjs';
import { instructions, skill } from './migrate-sources.mjs';

const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const run = promisify(execFile);

describe('offline suite migration', { concurrency: true }, function migration() {
  test('preserves both v2 matrices, literal prompts, target settings and strict outcomes without replacing originals', async function matrix(t) {
    const input = {
      'AGENTS.md': 'List one package per line.',
      'parser/SKILL.md': 'Use the platform parser.',
      'evals/release.eval.mjs': instructions,
      'parser.eval.mjs': skill
    };
    const { cwd } = await project(t, input);
    const argv = [
      cli,
      'migrate',
      'evals/release.eval.mjs',
      'parser.eval.mjs',
      '--source',
      'v2',
      '--target',
      'v3',
      '--format',
      'json',
      '--cwd',
      cwd
    ];
    const preview = JSON.parse((await run(process.execPath, argv)).stdout);
    assert.deepEqual(preview.unresolved, []);
    assert.deepEqual(preview.written, []);
    assert.ok(preview.edits.some(edit => edit.action.includes('absent, explicit, discovery')));
    assert.ok(
      preview.edits.every(
        ({ line, column, file, reason, action }) => line > 0 && column > 0 && file && reason && action
      )
    );
    assert.deepEqual(await readdir(join(cwd, 'evals')), ['release.eval.mjs']);
    const applied = JSON.parse((await run(process.execPath, [...argv, '--write'])).stdout);
    assert.deepEqual(applied.edits, preview.edits);
    assert.deepEqual(applied.written, [
      'evals/release.acp-evals.mjs',
      'parser.acp-evals.mjs',
      'acp-evals.config.mjs'
    ]);
    await Promise.all(
      Object.entries(input).map(async ([name, text]) =>
        assert.equal(await readFile(join(cwd, name), 'utf8'), text)
      )
    );
    const repeated = JSON.parse((await run(process.execPath, [...argv, '--write'])).stdout);
    assert.deepEqual(repeated, { edits: [], unresolved: [], written: [] });
    const previewPlan = await run(process.execPath, [
      cli,
      '--cwd',
      cwd,
      '--format',
      'json',
      '--plan',
      '--max-sessions',
      '20'
    ]).catch(error => error);
    assert.equal(previewPlan.code, 2);
    const { trials, summary, budget } = JSON.parse(previewPlan.stdout);
    assert.match(budget.blocked, /taskBudget.sessions/);
    assert.equal(summary.sessions, 20);
    assert.equal(summary.prompts, 28);
    assert.equal(summary.live, 0);
    const cells = trials.map(function cell({ scenario, agent, condition, repeat, prompts, scores, staged }) {
      const expected =
        scenario.id === 'cleanup'
          ? [
              condition === 'explicit'
                ? 'Use the skill at .agents/skills/parser/SKILL.md. Preserve repeated tags.'
                : 'Preserve repeated tags.'
            ]
          : ['Prepare a receipt.\n', 'Confirm.'];
      assert.deepEqual(prompts, expected);
      assert.equal(agent.model, agent.id === 'luna' ? 'luna-1' : 'astra-2');
      assert.equal(agent.harness, 'codex');
      assert.deepEqual(
        scores.map(score => score.id),
        scenario.id === 'cleanup' ? ['routing'] : ['packages', 'receipt']
      );
      assert.deepEqual(
        staged.flatMap(entry => (entry.kind === 'file' ? [entry.path] : [])),
        condition === 'absent'
          ? []
          : [scenario.id === 'cleanup' ? '.agents/skills/parser/SKILL.md' : 'AGENTS.md']
      );

      return [scenario.id, agent.id, condition, repeat];
    });
    const expected = [];
    for (const agent of ['luna', 'astra'])
      for (const repeat of [1, 2]) {
        for (const mode of ['absent', 'present']) expected.push(['release', agent, mode, repeat]);
        for (const mode of ['absent', 'explicit', 'discovery'])
          expected.push(['cleanup', agent, mode, repeat]);
      }
    assert.deepEqual(cells.sort(), expected.sort());
    const suite = (await import(pathToFileURL(join(cwd, 'evals/release.acp-evals.mjs')))).default;
    const [packages, receipt] = suite.scenarios[0].agents[0].rules;
    const outcomes = await Promise.all([
      evaluate(packages, { files: { 'release.txt': 'api\nweb\n' } }),
      evaluate(packages, { files: { 'release.txt': 'api\nweb' } }),
      evaluate(packages, { files: {} }),
      evaluate(packages),
      evaluate(receipt, { turns: [{ reply: 'no' }, { reply: 'ready\n' }] }),
      evaluate(receipt, { turns: [{ reply: 'ready' }, { reply: 'no' }] })
    ]);
    assert.deepEqual(
      outcomes.map(result => result.status),
      ['passed', 'failed', 'error', 'unverified', 'passed', 'failed']
    );
    assert.equal(outcomes[1].message, 'Check the package list');
    assert.equal(outcomes[1].expected, 'api\nweb\n');
  });

  test('keeps explicit modes, per-case repeats and renamed fixture paths when a v2 suite mixes instruction types', async function mixed(t) {
    const source = `import * as assert from 'node:assert/strict'
const checks = {ready: ({turns}) => assert.equal(turns[0].reply, 'ready')}
const cases = [
  {id:'files', prompt:'Report.', modes:['present'], fixtures:{'input.txt':'data/in.txt'}, checks,
   instructions:{source:'AGENTS.md',destination:'AGENTS.md'}},
  {id:'cleanup', prompt:'Check tags.', modes:['discovery'], repeats:1, checks,
   instructions:{source:'parser',destination:'.agents/skills/parser'}}
]
export const suite = {
  id:'mixed', repeats:2, cases,
  configurations:[{id:'one',harness:'codex',model:'test',allowedTools:[]}]
}`;
    const { cwd } = await project(t, {
      'AGENTS.md': 'List one package per line.',
      'parser/SKILL.md': 'Respect repeated tags.',
      'data/in.txt': 'api, web, api',
      'evals/mixed.eval.mjs': source
    });
    const result = await migrate({ cwd, files: ['evals/mixed.eval.mjs'], from: 'v2', to: 'v3', write: true });
    assert.deepEqual(result.unresolved, []);
    const { stdout } = await run(process.execPath, [cli, '--cwd', cwd, '--format', 'json', '--plan']);
    const { trials } = JSON.parse(stdout);
    assert.deepEqual(
      trials.map(row => [row.scenario.id, row.condition, row.repeat]),
      [
        ['files', 'present', 1],
        ['files', 'present', 2],
        ['cleanup', 'discovery', 1]
      ]
    );
    assert.deepEqual(
      trials[0].staged.map(entry => entry.path),
      ['AGENTS.md', 'input.txt']
    );
    const config = (await import(pathToFileURL(join(cwd, 'acp-evals.config.mjs')))).default;
    assert.deepEqual(config.agents.one.allowedTools, []);
    assert.match(config.agents.one.command, /codex-acp/);
  });

  test('reports unsupported behavior, existing files and custom checks without partially applying the batch', async function unsupported(t) {
    const input = {
      'valid.eval.mjs': skill,
      'valid.acp-evals.mjs': '// edited elsewhere',
      'gated.eval.mjs': skill.replace(
        "id: 'parser'",
        "id: 'parser', gates: {quality:{allowFailure:['absent']}}"
      ),
      'dynamic.eval.mjs': skill.replace("id: 'cleanup'", 'id: findCase()'),
      'helper.eval.mjs': skill.replace("assert.equal(turns[0].reply, 'clean')", 'spawnSync(turns[0].reply)'),
      'factory.eval.mjs': 'export function suite(configurations) { throw new Error("never import me") }'
    };
    const { cwd } = await project(t, input);
    const { unresolved, written } = await migrate({
      cwd,
      files: Object.keys(input).filter(name => name.endsWith('.eval.mjs')),
      from: 'v2',
      to: 'v3',
      write: true
    });
    assert.deepEqual(written, []);
    assert.deepEqual(unresolved.map(item => item.file).sort(), [
      'dynamic.eval.mjs',
      'factory.eval.mjs',
      'gated.eval.mjs',
      'helper.eval.mjs',
      'valid.acp-evals.mjs'
    ]);
    assert.match(unresolved.find(item => item.file === 'helper.eval.mjs').action, /verifier/);
    assert.deepEqual((await readdir(cwd)).sort(), [...Object.keys(input), 'node_modules'].sort());
    assert.equal(await readFile(join(cwd, 'valid.acp-evals.mjs'), 'utf8'), input['valid.acp-evals.mjs']);
  });

  test('rewrites constructor bindings in both directions while retaining aliases, shadowing, comments and references', async function roundTrip(t) {
    const draft = `﻿import { score as rule, score, score /* local */ as defineScore } from 'acp-evals'
import * as api from 'acp-evals'
import {score as other} from 'another-package'
const obj = {score: () => 'score', rule: () => 0}
const shadow = (rule: () => unknown, api: typeof obj) => [rule(), api.score()]
const ready = rule('ready', async ({reply}) => reply === 'ready')
const second = score('other', () => true)
const fourth = defineScore('fourth', () => true)
const third = api./* preserve */score('third', () => true)
obj.rule()
other('not ours')
throw new Error('never load')
`.replaceAll('\n', '\r\n');
    const native = draft
      .replace('score as rule, score', 'defineScore as rule, defineScore as score')
      .replace('score /* local */', 'defineScore /* local */')
      .replace('preserve */score', 'preserve */defineScore');
    const refs = `import {score} from 'acp-evals'
import {evaluate} from 'acp-evals/testing'
export const nested = [[score.only('release')]]
await evaluate(score('release'), {files:{}})
`;
    const earlier = '["acp-evals", "release", "--configuration", "luna", "--mode=present", "--", "--mode"]';
    const current = '["acp-evals", "release", "--agent", "luna", "--condition=present", "--", "--mode"]';
    const { cwd } = await project(t, { 'checks.ts': draft, 'test.mjs': refs, 'argv.json': earlier });
    const files = ['checks.ts', 'test.mjs', 'argv.json'];
    for (const [from, to, expected, args] of [
      ['draft', 'v3', native, current],
      ['v3', 'draft', draft, earlier]
    ]) {
      const pending = migrate({ cwd, files, from, to, write: true });
      assert.ok(pending instanceof Promise);
      const result = await pending;
      assert.deepEqual(result.unresolved, []);
      assert.deepEqual(result.written, ['checks.ts', 'argv.json']);
      assert.deepEqual(await Promise.all(files.map(name => readFile(join(cwd, name), 'utf8'))), [
        expected,
        refs,
        args
      ]);
      assert.deepEqual(await migrate({ cwd, files, from, to, write: true }), {
        edits: [],
        unresolved: [],
        written: []
      });
    }
  });

  test('leaves unsafe files unchanged with actionable locations and a failing CLI exit status', async function ambiguous(t) {
    const input = {
      'bad.mjs': String.raw`import { score } from 'acp-evals'
import * as api from 'acp-evals'
const a = score(computed, () => true)
const b = api['score']('x')
const c = wrap(score)
const d = await import('acp-evals')
const e = api.agent.each([target()], [])
const f = api.scenario('ask', {id: id()}, [])
const g = api.sc\u006fre('escaped', () => true)
`,
      'mixed.js': `import {score} from 'acp-evals'; score('x', () => true); score('x')`,
      'conflict.ts': `import {score} from 'acp-evals'; const score = 'already bound'`,
      'argv.json': '["acp-evals","--case","cleanup"]',
      'safe.mjs': `import {score} from 'acp-evals'; score('unchanged', ()=>true)`
    };
    const { cwd } = await project(t, input);
    await symlink('safe.mjs', join(cwd, 'alias.mjs'));
    const result = await run(process.execPath, [
      cli,
      'migrate',
      ...Object.keys(input),
      'alias.mjs',
      '--source',
      'draft',
      '--target',
      'v3',
      '--write',
      '--cwd',
      cwd,
      '--format',
      'json'
    ]).catch(error => error);
    assert.equal(result.code, 2);
    const { unresolved, written } = JSON.parse(result.stdout);
    assert.deepEqual(written, []);
    assert.deepEqual(
      unresolved.flatMap(item => (item.file === 'bad.mjs' ? [item.line] : [])),
      [3, 4, 5, 6, 7, 8, 9]
    );
    assert.deepEqual(
      new Set(unresolved.map(item => item.file)),
      new Set(['bad.mjs', 'mixed.js', 'conflict.ts', 'argv.json', 'alias.mjs'])
    );
    assert.ok(unresolved.every(({ line, column, reason, action }) => line && column && reason && action));
    await Promise.all(
      Object.entries(input).map(async ([file, text]) =>
        assert.equal(await readFile(join(cwd, file), 'utf8'), text)
      )
    );
  });
});
