import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defineScore, readText, score } from 'acp-evals';
import { exists } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';
import { execa } from 'execa';
import { project } from './plan-project.mjs';

describe('file scores', { concurrency: true }, function fileScores() {
  test('a renamed score receives the final text and the full evidence', async function evidence() {
    const policy = { id: 'release.name', file: 'out/name', when: ['present'] };
    const named = defineScore(
      'name',
      async function checkName(context) {
        const { file, workspace, original, reply, changes } = context;
        const [before, after] = await Promise.all([
          readText(original, 'out/name'),
          readText(workspace, 'out/name')
        ]);

        return (
          Object.isFrozen(context) &&
          before.value === 'draft' &&
          after.value === file &&
          reply === file &&
          changes[0].kind === 'modified'
        );
      },
      policy
    );
    const rule = defineScore('uses the release name', named);
    const fixture = {
      files: { 'out/name': 'Été\n' },
      originalFiles: { 'out/name': 'draft' },
      reply: 'Été\n',
      condition: 'present'
    };
    const pending = evaluate(rule, fixture);
    assert.ok(pending instanceof Promise);
    const [inline, reference, skipped] = await Promise.all([
      pending,
      evaluate(score('release.name'), fixture, { config: { scores: [rule] } }),
      evaluate(rule, { condition: 'absent' })
    ]);
    assert.deepEqual(inline, { id: policy.id, label: rule.label, policy, status: 'passed' });
    assert.deepEqual(reference, inline);
    assert.equal(skipped, undefined);
  });

  test('a complete tree can disprove a requirement, missing evidence cannot', async function absence() {
    const file = 'chapters.vtt';
    const required = defineScore('empty', ({ file }) => file === '', { file });
    const optional = defineScore('length', ({ file }) => file.length, { file, reportOnly: true });
    const entries = [{ path: file, kind: 'file', executable: false, digest: '0'.repeat(64) }];
    const redacted = { workspace: { entries, bodies: {} } };
    const fixtures = [
      { files: { [file]: '' } },
      { files: {} },
      { files: { 'chapters.vtt/cue': '' } },
      {},
      redacted
    ];
    const [results, readings, presence] = await Promise.all(
      [required, optional, exists(file)].map(rule =>
        Promise.all(fixtures.map(fixture => evaluate(rule, fixture)))
      )
    );
    assert.deepEqual(
      results.map(item => item.status),
      ['passed', 'failed', 'failed', 'unverified', 'unverified']
    );
    assert.deepEqual(
      presence.map(item => item.status),
      ['passed', 'failed', 'failed', 'unverified', 'passed']
    );
    assert.deepEqual(
      readings.map(item => item.status),
      ['reported', 'unverified', 'unverified', 'unverified', 'unverified']
    );
    assert.equal(readings[0].value, 0);
    assert.match(results[1].message, /Missing file.*chapters\.vtt/);
    assert.match(results[2].message, /regular file.*chapters\.vtt/);
    assert.match(results[3].reason, /workspace/);
    assert.match(results[4].reason, /body.*chapters\.vtt/);

    const corrupt = await evaluate(required, { workspace: { entries, bodies: { [file]: '' } } });
    assert.equal(corrupt.status, 'error');
    assert.match(corrupt.message, /digest mismatch.*chapters\.vtt/);
  });

  test('rejects unsafe paths during collection and cancels before the scorer starts', async function refusals() {
    for (const file of ['', '/absolute', '../escape', 'out/../escape', 'C:\\out', './name']) {
      assert.throws(() => defineScore('refuse', () => true, { file }), /workspace path/);
    }

    let started = false;
    const rule = defineScore(
      'cancel',
      function checkFile() {
        started = true;

        return true;
      },
      { file: 'release.txt' }
    );
    const controller = new AbortController();
    const pending = evaluate(rule, { files: { 'release.txt': '' }, signal: controller.signal });
    controller.abort();
    assert.equal((await pending).status, 'cancelled');
    assert.equal(started, false);
  });

  test('the CLI regrades a focused project score without starting a second session', async function replay(t) {
    const cli = fileURLToPath(new URL('../../cli.mjs', import.meta.url));
    const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));
    const agent = { command: `"${process.execPath}" "${peer}"`, harness: 'local', model: 'fixture' };
    const config = `import {defineConfig, defineScore} from 'acp-evals'
      export default defineConfig({
        agents: {local: ${JSON.stringify(agent)}},
        scores: [defineScore('length', ({file})=>file.length, {file:'release.txt',max:8,unit:'chars'})]
      })`;
    const suite = `import {agent, defineScore, instructions, scenario, score} from 'acp-evals'
      import {exists} from 'acp-evals/scorers'
      export default instructions('AGENTS.md', [scenario('Prepare release', [agent('local', [
        exists('release.txt'),
        defineScore('content', ({file})=>file==='api\\nweb\\n', {file:'release.txt'}),
        defineScore('unbound', context=>!('file' in context)),
        defineScore('notes', ({file})=>file.length, {file:'notes.txt',reportOnly:true}),
        score('length')
      ])])])`;
    const { cwd, write } = await project(t, {
      'AGENTS.md': 'List one package per line.',
      'acp-evals.config.mjs': config,
      'release.acp-evals.mjs': suite
    });
    const command = [cli, '--format', 'json'];
    const options = { cwd, extendEnv: false, env: { PATH: process.env.PATH }, reject: false };
    const first = await execa(process.execPath, [...command, '--live'], options);
    assert.equal(first.exitCode, 0, first.stderr || first.stdout);
    const [row] = JSON.parse(first.stdout).trials;
    assert.deepEqual(
      row.scores.map(item => item.status),
      ['passed', 'passed', 'passed', 'unverified', 'passed']
    );
    assert.equal(row.scores[4].value, 8);
    assert.equal(row.scores[4].unit, 'chars');
    await Promise.all([
      write('acp-evals.config.mjs', config.replace('max:8', 'max:7')),
      write('release.acp-evals.mjs', suite.replace("score('length')", "score.only('length')"))
    ]);
    const replay = await execa(process.execPath, command, options);
    assert.equal(replay.exitCode, 1, replay.stderr || replay.stdout);
    const { focused, trials, summary } = JSON.parse(replay.stdout);
    assert.equal(focused, true);
    assert.equal(summary.replayed, 1);
    assert.equal(summary.sessions, 0);
    assert.equal(summary.live, 0);
    assert.equal(trials[0].recordingId, row.recordingId);
    assert.deepEqual(trials[0].scores, [
      { ...row.scores[4], policy: { file: 'release.txt', max: 7, unit: 'chars' }, status: 'failed' }
    ]);
  });
});
