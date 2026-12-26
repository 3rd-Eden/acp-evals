import assert from 'node:assert/strict';
import { cp, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { score } from 'acp-evals';
import { evaluate } from 'acp-evals/testing';
import { execa } from 'execa';
import { project } from './plan-project.mjs';

const example = fileURLToPath(new URL('../../examples/parser', import.meta.url));
const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
const skill = '.agents/skills/simplify-query/SKILL.md';
const cases = 'skills/simplify-query/evals';
const valid = `export function tags(query) {
  return new URLSearchParams(query).getAll('tag').filter(value => value.startsWith('sale:'));
}`;
const broken = `export function tags(query) {
  const first = new URLSearchParams(query).get('tag');
  return first?.startsWith('sale:') ? [first] : [];
}`;

async function copyProject(t) {
  const { cwd, write } = await project(t, {});
  await cp(example, cwd, {
    recursive: true,
    filter: path => !['.acp-evals', 'node_modules', '.cache'].includes(basename(path))
  });

  return { cwd, write };
}

// Keep the example's scores, verifiers and budgets. Only the test peer can run here.
async function localProject(t, luna, astra) {
  const { cwd, write } = await copyProject(t);
  const targets = {};
  await Promise.all(
    [luna, astra].map(async function configure(scenario, i) {
      const id = i === 0 ? 'luna' : 'astra';
      const file = id + '.json';
      targets[id] = {
        command: `"${process.execPath}" "${peer}" "--scenario=${join(cwd, file)}"`,
        model: 'fixture',
        completeReadCoverage: true
      };
      await write(file, JSON.stringify({ ...scenario, reasoning: 'high' }));
    })
  );
  const config = 'acp-evals.config.mjs';
  const original = await readFile(join(cwd, config), 'utf8');
  await write('example.mjs', original);
  await write(
    config,
    `
    import config from './example.mjs';
    const targets = ${JSON.stringify(targets)};
    for (const id of Object.keys(config.agents)) Object.assign(config.agents[id], targets[id]);
    export default config;
  `
  );

  return { cwd, write };
}

async function report(cwd, args, expected = 0) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('ACP_EVAL')) delete env[key];
  const result = await execa(process.execPath, [cli, '--cwd', cwd, '--format', 'json', ...args], {
    env,
    extendEnv: false,
    reject: false,
    timeout: 60_000
  });
  assert.equal(result.exitCode, expected, result.stderr + result.stdout);

  return JSON.parse(result.stdout);
}

describe('parser project', { concurrency: true }, function parser() {
  test('plans 18 trials and stages only the requested resources', async function preview(t) {
    const { cwd, write } = await copyProject(t);
    await write('changed.txt', 'skills/simplify-query/references/forms.md\n');
    const [full, cleanup, changed] = await Promise.all([
      report(cwd, ['--plan']),
      report(cwd, ['cleanup', '--plan']),
      report(cwd, ['--changed', '--files-from', 'changed.txt', '--plan'])
    ]);
    assert.equal(full.summary.sessions, 18);
    assert.equal(full.summary.live, 0);
    assert.equal(full.summary.verifications, 32);
    assert.match(full.budget.blocked, /astra.*4/);
    const edits = full.trials.filter(row => row.scenario.id === 'cleanup');
    const installed = full.trials.filter(row => ['discovery', 'explicit'].includes(row.condition));
    assert.equal(edits.length, 12);
    assert.equal(installed.length, 12);
    assert.equal(installed.filter(row => row.scenario.id === 'lookup').length, 4);
    assert.deepEqual(
      cleanup.trials.map(row => row.id),
      edits.map(row => row.id)
    );
    for (const row of full.trials) {
      const files = row.staged.flatMap(entry => (entry.kind === 'file' ? [entry.path] : []));
      if (row.condition === 'present') {
        assert.deepEqual(files, ['AGENTS.md']);
        assert.equal(row.scores.length, 2);
      } else if (row.condition === 'absent') {
        assert.deepEqual(files, ['tags.mjs']);
        assert.ok(!row.scores.some(rule => rule.id.startsWith('skillUsed:')));
      } else {
        assert.deepEqual(files, [
          skill,
          '.agents/skills/simplify-query/VISION.md',
          '.agents/skills/simplify-query/references/forms.md',
          'tags.mjs'
        ]);
        assert.equal(row.prompts[0].includes(skill), row.condition === 'explicit');
      }
    }
    assert.deepEqual(
      changed.trials.map(row => row.id),
      installed.map(row => row.id)
    );
  });

  test('a source match alone cannot distinguish the first tag from all tags', async function source() {
    const original = await readFile(join(example, cases, 'fixtures/parser/tags.mjs'), 'utf8');
    const results = await Promise.all(
      [valid, broken, original].map(file =>
        evaluate(score('parser.platform'), { files: { 'tags.mjs': file } }, { cwd: example })
      )
    );
    assert.deepEqual(
      results.map(result => result.status),
      ['passed', 'passed', 'failed']
    );
  });

  test('regrades both release receipts without starting a session', async function release(t) {
    const receipt = { read: 'AGENTS.md', files: { 'receipt.md': '1.2.0' } };
    const { cwd, write } = await localProject(t, receipt, { files: { 'receipt.md': '1.1.0' } });
    const first = await report(cwd, ['release', '--live', '--max-sessions', '2']);
    assert.equal(first.summary.passed, 2);
    assert.equal(first.summary.live, 2);
    const suite = 'evals/release.acp-evals.mjs';
    const code = await readFile(join(cwd, suite), 'utf8');
    await write(
      suite,
      `import { defineScore } from 'acp-evals';\n` +
        code.replace(
          "exists('receipt.md')",
          "defineScore('version 1.2.0', ({file}) => file.trim() === '1.2.0', {file:'receipt.md'})"
        )
    );
    const revised = await report(cwd, ['release'], 1);
    assert.equal(revised.summary.sessions, 0);
    assert.equal(revised.summary.live, 0);
    assert.equal(revised.summary.replayed, 2);
    assert.deepEqual(
      revised.trials.map(row => row.recordingId),
      first.trials.map(row => row.recordingId)
    );
    assert.deepEqual(
      revised.trials.map(row => row.status),
      ['passed', 'failed']
    );
    assert.equal(revised.trials[1].scores.find(rule => rule.label === 'version 1.2.0').status, 'failed');
  });

  test('lookup bypasses the skill and keeps the original module while a skill read fails routing', async function lookup(t) {
    const { cwd } = await localProject(t, { read: 'tags.mjs' }, { read: skill });
    const result = await report(cwd, ['lookup', '--repeat', '1', '--live', '--max-sessions', '2'], 2);
    assert.deepEqual(
      result.trials.map(row => row.activation),
      ['ruled_out', 'observed']
    );
    assert.deepEqual(
      result.trials.map(row => row.scores.find(rule => rule.id === 'skillUsed:false').status),
      ['passed', 'failed']
    );
    for (const row of result.trials) {
      assert.equal(row.scores.find(rule => rule.id === 'onlyChanges:[]').status, 'passed');
      assert.ok(row.verifiers.every(item => item.status === 'unverified'));
    }
    assert.equal(result.summary.verified, 0);
    if (process.env.ACP_EVALS_TEST_DOCKER === '1') {
      const verified = await report(cwd, ['lookup', '--repeat', '1', '--verify'], 1);
      assert.equal(verified.summary.live, 0);
      assert.deepEqual(
        verified.trials.map(row => row.status),
        ['passed', 'failed']
      );
      assert.deepEqual(
        verified.trials[1].scores.flatMap(rule => (rule.status === 'failed' ? [rule.id] : [])),
        ['skillUsed:false']
      );
    }
  });

  test('Docker catches a dropped duplicate and reuses both verifier receipts after a score edit', {
    skip:
      process.env.ACP_EVALS_TEST_DOCKER !== '1' && 'Set ACP_EVALS_TEST_DOCKER=1 with the pinned Node image'
  }, async function behavior(t) {
    const { cwd, write } = await localProject(
      t,
      { read: skill, files: { 'tags.mjs': valid } },
      { read: skill, files: { 'tags.mjs': broken } }
    );
    const selection = ['cleanup', '--condition', 'discovery', '--repeat', '1'];
    const first = await report(cwd, [...selection, '--live', '--max-sessions', '2', '--verify'], 1);
    assert.equal(first.summary.verified, 4);
    assert.deepEqual(
      first.trials.map(row => row.status),
      ['passed', 'failed']
    );
    for (const row of first.trials) {
      assert.equal(row.activation, 'observed');
      assert.deepEqual(
        row.verifiers.map(item => item.id),
        ['syntax', 'sale-tags']
      );
      assert.deepEqual(
        row.scores.flatMap(rule => (rule.verifier !== 'sale-tags' ? [rule.status] : [])),
        ['passed', 'passed', 'passed', 'passed']
      );
    }
    assert.deepEqual(
      first.trials[1].scores.flatMap(rule => (rule.verifier === 'sale-tags' ? [rule.status] : [])),
      ['failed', 'failed']
    );

    const source = cases + '/scores.mjs';
    await write(
      source,
      `import { defineScore } from 'acp-evals';
      export const platform = defineScore('mentions getAll', ({file}) => file.includes('.getAll('), {id:'parser.platform', file:'tags.mjs'});`
    );
    const replay = await report(cwd, selection, 1);
    assert.equal(replay.summary.sessions, 0);
    assert.equal(replay.summary.verifications, 0);
    assert.equal(replay.summary.verified, 0);
    assert.deepEqual(
      replay.trials.map(row => row.recordingId),
      first.trials.map(row => row.recordingId)
    );
    assert.deepEqual(
      replay.trials.map(row => row.scores.find(rule => rule.id === 'parser.platform').status),
      ['passed', 'failed']
    );

    const verifiers = await readFile(join(cwd, 'verifiers.mjs'), 'utf8');
    await write('verifiers.mjs', verifiers.replaceAll("base: 'final'", "base: 'original'"));
    // The source rule still examines the final file. Only Docker sees the original.
    const control = await report(cwd, [...selection, '--agent', 'astra', '--verify'], 1);
    assert.equal(control.summary.live, 0);
    assert.equal(control.summary.verified, 2);
    assert.equal(control.trials[0].recordingId, first.trials[1].recordingId);
    assert.deepEqual(
      control.trials[0].scores.flatMap(rule => (rule.status === 'failed' ? [rule.id] : [])),
      ['parser.platform']
    );
    assert.deepEqual(
      control.trials[0].scores.flatMap(rule => (rule.verifier ? [rule.status] : [])),
      ['passed', 'passed', 'passed']
    );
  });
});
