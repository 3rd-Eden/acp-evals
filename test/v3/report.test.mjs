import assert from 'node:assert/strict';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { project } from './plan-project.mjs';

const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const reel = fileURLToPath(new URL('../../examples/replay/', import.meta.url));

async function report(args, code, cwd) {
  const { stdout, stderr, exitCode } = await execa(process.execPath, [cli, ...args], {
    cwd,
    reject: false,
    env: { ACP_EVALS_TASK: undefined, ACP_EVALS_STATE: undefined, NO_COLOR: '1' }
  });
  assert.equal(exitCode, code, [args.join(' '), stdout, stderr].join('\n'));
  assert.equal(stderr, '');
  if (args.includes('json')) return JSON.parse(stdout);
  for (const line of stdout.split('\n')) assert.ok(line.length <= 80, line);
  assert.doesNotMatch(stdout, /Explicit filters|\u001b/u);

  return stdout;
}

describe('terminal reports', { concurrency: 3 }, function reports() {
  test('compares the chapters and their tool calls without counting scores as trials', async function chapters() {
    const [tree, matrix, discovery, data] = await Promise.all([
      report(['demo'], 1),
      report(['demo', '--matrix'], 1),
      report(['demo', '--condition', 'discovery'], 0),
      report(['demo', '--format', 'json'], 1)
    ]);
    assert.match(tree, /absent +failed · 4\/5 checks · 3 tool calls/);
    assert.match(tree, /discovery +passed · 5\/5 checks · 5 tool calls/);
    assert.match(matrix, /Score +│ absent +│ discovery/);
    assert.match(matrix, /WebVTT timestamps +│ 0\/1 +│ 1\/1/);
    assert.match(matrix, /Checks +│ 4\/5 +│ 5\/5/);
    assert.match(matrix, /Trials +│ 0\/1 +│ 1\/1/);
    assert.match(matrix, /Tool calls +│ 3 +│ 5/);
    assert.deepEqual(
      data.trials.map(row => row.status),
      ['failed', 'passed']
    );
    assert.equal(data.exitCode, 1);
    for (const output of [tree, matrix]) {
      assert.match(output, /WebVTT timestamps · chapters.vtt/);
      assert.match(output, /expected "03:59\.081" · received "03:59,081"/);
      assert.ok(output.includes(data.trials[0].recordingId));
      assert.match(output, /2 recordings replayed · 0 live sessions/);
      assert.match(output, /Partial coverage · 2 trials selected · 2 excluded/);
    }
    assert.match(discovery, /passed · 5\/5 checks · 5 tool calls/);
    assert.match(discovery, /Partial coverage · 1 trial selected · 3 excluded/);
    assert.doesNotMatch(discovery, /absent|failed/);
  });

  test('keeps failed attempts and shows the requested and confirmed models on demand', async function receipt() {
    const [tree, details] = await Promise.all([
      report(['demo', 'receipt'], 1),
      report(['demo', 'receipt', '--verbose'], 1)
    ]);
    assert.match(tree, /attempt 1 · failed · Capture failed/);
    assert.match(tree, /attempt 2 · complete · selected\s+for replay/);
    assert.doesNotMatch(tree, /reasoning_effort/);
    assert.match(details, /requested grok-4\.7/);
    assert.match(details, /confirmed grok-4\.7/);
  });

  test('keeps failures, grader errors and missing evidence distinct in CI', async function checks(t) {
    const { cwd, write } = await project(t, {});
    await cp(reel, cwd, { recursive: true });
    const suite = 'chapters.acp-evals.mjs';
    const source = await readFile(join(cwd, suite), 'utf8');
    await write(
      suite,
      source.replace(
        '      timestamps,',
        `
      defineScore('separator', () => ({
        pass: false, message: 'Use a period.', expected: '.', actual: ',', lines: [3]
      }), { id: 'cue.separator', file: 'chapters.vtt' }),
      defineScore('tool order', () => ({ status: 'unverified', reason: 'Missing start time' })),
      defineScore('parse', () => { throw Error('Cannot load parser') }),
      defineScore('warnings', () => 0, { reportOnly: true }),
    `
      )
    );
    const args = ['chapters', '--ci', '--condition', 'absent', '--from', 'reel-e0f8.acp-bundle'];
    const [tree, matrix, data] = await Promise.all([
      report(args, 2, cwd),
      report([...args, '--matrix'], 2, cwd),
      report([...args, '--format', 'json'], 2, cwd)
    ]);
    for (const output of [tree, matrix]) {
      assert.match(output, /error · 4\/5 checks/);
      assert.match(output, /failed · separator · cue.separator · chapters.vtt/);
      assert.match(output, /Use a period\. · expected "\." · received "," · evidence lines 3/);
      assert.match(output, /unverified · tool order\s+Missing start time/);
      assert.match(output, /error · parse\s+Cannot load parser/);
      assert.match(output, /reported · warnings\s+0/);
    }
    assert.equal(data.summary.errors, 1);
    assert.match(matrix, /Trials +│ 1 error/);
    assert.match(matrix, /tool order +│ 1 unverified/);
  });

  test('paginates targets and distinguishes reasoning, skips and unselected scores', async function matrixPlan(t) {
    const target = { command: process.execPath, model: 'private-model-'.repeat(5) };
    const agents = {
      luna: target,
      'extra-long-project-alias': { ...target, optional: true, command: 'no-such-acp-command' },
      other: target
    };
    const { cwd } = await project(t, {
      'acp-evals.config.mjs': 'export default ' + JSON.stringify({ agents }),
      'AGENTS.md': 'Write one file.',
      'release.acp-evals.mjs': `
        import { agent, instructions, scenario } from 'acp-evals'
        import { exists } from 'acp-evals/scorers'
        export default instructions('AGENTS.md', [
          scenario('Prepare release', { repeats: 2 }, [
            agent('luna', { reasoning: 'low' }, [exists('one.txt')]),
            agent('luna', { reasoning: 'high' }, [exists('one.txt')]),
            agent('extra-long-project-alias', [exists('notes.txt')]),
            agent('other', [exists('other.txt')])
          ])
        ])
      `
    });
    const matrix = await report(['--matrix', '--plan'], 0, cwd);
    assert.match(matrix, /luna@low +│ luna@high +│ extra-long/);
    assert.match(matrix, /one.txt exists +│ 2 missing +│ 2 missing +│ —/);
    assert.match(matrix, /notes.txt exists +│ — +│ — +│ 2 skipped/);
    assert.match(matrix, /Score +│ other/);
    assert.match(matrix, /other.txt exists +│ 2 missing/);
    assert.doesNotMatch(matrix, /private-model-/);
    assert.match(matrix, /6 sessions · 6 prompts/);
    assert.match(matrix, /New session costs unknown/);
  });

  test('locates invalid declarations and offers recovery without a stack or schema dump', async function diagnostics(t) {
    const { cwd, write } = await project(t, {});
    const run = execa({ cwd, reject: false });
    const [empty, typo] = await Promise.all([
      run(process.execPath, [cli, '--plan']),
      run(process.execPath, [cli, 'demo', 'chapterz'])
    ]);
    assert.match(empty.stderr, /acp-evals demo --condition discovery/);
    assert.match(typo.stderr, /--plan.*\.only/);
    for (const ext of ['mjs', 'ts']) {
      const file = 'evals/bad alias.acp-evals.' + ext;
      await write(file, "import {agent} from 'acp-evals'\nconst name = ''\nexport default agent(name, [])");
      const { exitCode, stderr, stdout } = await run(process.execPath, [cli, '--plan']);
      assert.equal(exitCode, 2);
      assert.equal(stdout, '');
      assert.ok(stderr.includes(file + ':3:') || (ext === 'ts' && stderr.includes(file + ' ·')), stderr);
      assert.match(stderr, /agent\(\).*Expected non-blank text/);
      assert.doesNotMatch(stderr, /invalid_format|tsx-namespace|node:internal|\n +at /);
      await write(
        file,
        "import {instructions, scenario, agent} from 'acp-evals'\nexport default instructions('AGENTS.md', [scenario('Run', [agent('luna', [])])])"
      );
    }
  });
});
