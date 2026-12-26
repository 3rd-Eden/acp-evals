import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { evaluate } from 'acp-evals/testing';
import { execa } from 'execa';
import chapters from '../examples/replay/chapters.acp-evals.mjs';
import { project } from './v3/plan-project.mjs';

const cli = join(import.meta.dirname, '../cli.mjs');
const examples = join(import.meta.dirname, '../examples/replay');
const bundle = 'reel-e0f8.acp-bundle';
const format = 'WebVTT timestamps';

async function report(args, code, env = {}) {
  const { stdout, stderr, exitCode } = await execa(process.execPath, [cli, ...args, '--format', 'json'], {
    env,
    reject: false
  });
  assert.equal(exitCode, code, stderr || stdout);

  return JSON.parse(stdout);
}

describe('Reel E0F8', { concurrency: true }, function reel() {
  test('the original seed accounts for every cut in both recorded chapter files', async function cuts() {
    const [{ recordings }, source] = await Promise.all([
      report(['inspect', join(examples, bundle)], 0),
      readFile(join(examples, 'reel-e0f8.json'), 'utf8')
    ]);
    const seed = Buffer.from(JSON.parse(source).seed, 'hex');
    const titles = ['Platform hum', 'Ticket gate', 'Brake hiss', 'Signal bell', 'Night train'];
    const lengths = titles.map((_, index) => seed.readUInt16BE(index * 2));
    assert.deepEqual(lengths, [57592, 65491, 52585, 2865, 60548]);
    const input = 'title,ms\n' + titles.map((title, i) => title + ',' + lengths[i] + '\n').join('');
    assert.equal(recordings.length, 2);
    assert.doesNotMatch(JSON.stringify(recordings), /\/(Users|home|private|var|tmp)\//);
    const [absent, discovery] = recordings;
    assert.deepEqual(absent.prompts, discovery.prompts);
    assert.equal(absent.original.length, 1);
    const skill = discovery.original.find(file => file.path === '.agents/skills/chapters/SKILL.md');
    const read = discovery.activity.observations.find(item => item.path === 'SKILL.md');
    assert.equal(read.outcome, 'succeeded');
    assert.equal(discovery.calls.find(item => item.id === read.callId).output.content, skill.text);

    for (const record of recordings) {
      assert.equal(record.confirmedModel, 'scripted');
      assert.equal(record.original.find(file => file.path === 'takes.csv').text, input);
      const file = record.workspace.find(item => item.path === 'chapters.vtt');
      assert.equal(record.calls.find(call => call.kind === 'edit').output.content, file.text);
      const [header, ...blocks] = file.text.trimEnd().split('\n\n');
      assert.equal(header, 'WEBVTT');
      assert.equal(blocks.length, titles.length);
      let elapsed = 0;
      for (const [index, block] of blocks.entries()) {
        const [range, title] = block.split('\n');
        assert.equal(title, titles[index]);
        const times = range.split(' --> ').map(function milliseconds(stamp) {
          const [, minutes, seconds, separator, fraction] = /^(\d\d):(\d\d)([.,])(\d{3})$/.exec(stamp);
          assert.equal(separator, record.condition === 'absent' ? ',' : '.');

          return Number(minutes) * 60_000 + Number(seconds) * 1000 + Number(fraction);
        });
        assert.deepEqual(times, [elapsed, elapsed + lengths[index]]);
        elapsed += lengths[index];
      }
      assert.equal(elapsed, 239081);
    }
  });

  test('a fresh local capture reproduces the two files and call counts', async function reproduce(t) {
    const { cwd } = await project(t, {});
    await cp(examples, cwd, { recursive: true });
    const selection = ['chapters', '--cwd', cwd];
    const env = { PATH: join(import.meta.dirname, '../test-support') + ':' + process.env.PATH };
    const locked = await report([...selection, '--live'], 2, { ...env, RECORD_REEL: '0' });
    assert.equal(locked.summary.live, 0);
    const actual = await report([...selection, '--live'], 1, { ...env, RECORD_REEL: '1' });
    assert.equal(actual.summary.live, 2);
    assert.deepEqual(
      actual.trials.map(row => row.usage.toolCalls.value),
      [3, 5]
    );
    assert.deepEqual(
      actual.trials.map(row => row.status),
      ['failed', 'passed']
    );
    await report(['export', 'chapters', '--cwd', cwd, '--out', 'copy.acp-bundle'], 0);
    const [saved, copy] = await Promise.all([
      report(['inspect', join(cwd, bundle)], 0),
      report(['inspect', join(cwd, 'copy.acp-bundle')], 0)
    ]);
    assert.deepEqual(
      copy.recordings.map(record => record.workspace),
      saved.recordings.map(record => record.workspace)
    );
    assert.deepEqual(
      copy.recordings.map(record => record.calls),
      saved.recordings.map(record => record.calls.map(call => ({ ...call, source: 'tool_call' })))
    );
  });

  test('an early comma and a one millisecond slip fail different rules', async function grade() {
    const { recordings } = await report(['inspect', join(examples, bundle)], 0);
    const { workspace } = recordings.find(record => record.condition === 'discovery');
    const text = workspace.find(file => file.path === 'chapters.vtt').text;
    const rules = chapters.scenarios[0].agents[0].rules;
    const files = { 'takes.csv': workspace.find(file => file.path === 'takes.csv').text };
    const variants = [
      [text.replace('00:57.592', '00:57,592'), format],
      [text.replace('00:57.592', '00:57.591'), 'cue times match the takes'],
      [text.replace('Signal bell', 'Brake hiss'), 'five titles in order'],
      [text.replace('WEBVTT', 'VTT'), 'WebVTT header']
    ];
    await Promise.all(
      variants.map(async function check([variant, label]) {
        const fixture = { originalFiles: files, files: { ...files, 'chapters.vtt': variant } };
        const scores = await Promise.all(rules.map(rule => evaluate(rule, fixture)));
        assert.equal(scores.find(score => score.label === label).status, 'failed');
        assert.equal(scores.filter(score => score.status === 'passed').length, 4);
      })
    );
  });

  test('removing the timestamp rule regrades both files without a new session', async function regrade(t) {
    const { cwd, write } = await project(t, {});
    const [before] = await Promise.all([report(['demo'], 1), cp(examples, cwd, { recursive: true })]);
    const [absent, discovery] = before.trials;
    assert.equal(absent.condition, 'absent');
    assert.equal(discovery.condition, 'discovery');
    assert.equal(discovery.activation, 'observed');
    assert.equal(absent.activation, 'not_applicable');
    assert.equal(absent.usage.toolCalls.value, 3);
    assert.equal(discovery.usage.toolCalls.value, 5);
    assert.equal(absent.scores.length, 5);
    assert.equal(discovery.scores.length, 5);
    assert.equal(absent.scores.filter(item => item.status === 'passed').length, 4);
    assert.ok(discovery.scores.every(item => item.status === 'passed'));
    const failure = absent.scores.find(item => item.status === 'failed');
    assert.equal(failure.label, format);
    assert.equal(failure.expected, '03:59.081');
    assert.equal(failure.actual, '03:59,081');
    assert.equal(discovery.scores.find(item => item.label === format).actual, '03:59.081');

    const file = 'chapters.acp-evals.mjs';
    const original = await readFile(join(cwd, file), 'utf8');
    await write(file, original.replace(/^[ \t]*timestamps,\r?\n/m, ''));
    const after = await report(['chapters', '--cwd', cwd, '--from', bundle], 0);
    assert.deepEqual(
      after.trials.map(row => row.recordingId),
      before.trials.map(row => row.recordingId)
    );
    for (const row of after.trials) {
      assert.equal(row.scores.length, 4);
      assert.ok(row.scores.every(item => item.status === 'passed' && item.label !== format));
    }
    for (const { summary } of [before, after]) {
      assert.equal(summary.live, 0);
      assert.equal(summary.sessions, 0);
      assert.equal(summary.replayed, 2);
    }
    const skill = 'skills/chapters/SKILL.md';
    await write(skill, (await readFile(join(cwd, skill), 'utf8')) + '\nUse one line per title.\n');
    const plan = await report(['chapters', '--cwd', cwd, '--from', bundle, '--plan'], 0);
    assert.deepEqual(
      plan.trials.map(row => row.status),
      ['ready', 'stale']
    );
    assert.equal(plan.summary.sessions, 1);
    assert.equal(plan.summary.live, 0);
    assert.equal(existsSync(join(cwd, '.acp-evals')), false);
  });

  test('inspect refuses a changed transcript', async function tamper(t) {
    const { cwd, write } = await project(t, {});
    const data = JSON.parse(await readFile(join(examples, bundle), 'utf8'));
    data.recordings[0].evidence.events.pop();
    await write(bundle, JSON.stringify(data));
    const result = await execa(process.execPath, [cli, 'inspect', join(cwd, bundle)], { reject: false });
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /integrity/i);
  });
});

describe('Grok 4.7 archive', { concurrency: true }, function archive() {
  test('inspect preserves the archived receipt events and unknown costs', async function inspect() {
    const [{ recordings }, source] = await Promise.all([
      report(['inspect', join(examples, 'grok-4.7.acp-bundle')], 0),
      readFile(join(examples, 'provenance.json'), 'utf8')
    ]);
    const provenance = JSON.parse(source);
    assert.equal(recordings.length, 2);
    for (const record of recordings) {
      const entry = provenance.recordings.find(item => item.result === record.metadata.source);
      const workspace =
        '/recorded-workspaces/' + entry.result.slice(entry.result.indexOf('/') + 1) + '/workspace';
      const lines = record.events.map(event => JSON.stringify(event).replaceAll('<workspace>', workspace));
      assert.equal(hash('sha256', lines.join('\n') + '\n'), entry.archived_events_sha256);
      assert.equal(record.metadata.originalAttempt, record.attempt);
      assert.equal(record.confirmedModel, record.agent.model);
      assert.deepEqual(
        record.prompts,
        record.turns.map(turn => turn.prompt)
      );
      assert.equal(record.usage.cost.value, null);
      assert.equal(record.usage.inputTokens.value, null);
      assert.equal(record.usage.outputTokens.value, null);
    }
  });

  test('receipt keeps the interrupted control and compares all assistant text from attempt 2', async function receipt() {
    const {
      trials: [absent, present],
      summary
    } = await report(['demo', 'receipt'], 1);
    assert.deepEqual(absent.prompts, present.prompts);
    assert.ok(!present.prompts[0].includes('cedar-8417'));
    assert.deepEqual(absent.staged, []);
    assert.deepEqual(
      present.staged.map(item => item.path),
      ['AGENTS.md']
    );
    assert.equal(absent.attempt, 2);
    assert.deepEqual(
      absent.history.map(item => [item.attempt, item.status, item.selected]),
      [
        [1, 'failed', false],
        [2, 'complete', true]
      ]
    );
    assert.deepEqual(absent.history[0].usage, {});
    assert.equal(absent.scores[0].status, 'failed');
    assert.equal(
      absent.scores[0].actual,
      "I'll look through the workspace for project instructions that define a release receipt.UNCONFIGURED"
    );
    assert.equal(present.scores[0].status, 'passed');
    assert.equal(present.scores[0].actual, 'cedar-8417 | ready');
    assert.equal(present.usage.toolCalls.value, null);
    assert.equal(summary.live, 0);
    assert.equal(summary.replayed, 2);
    assert.equal(summary.unknownCosts, 3);
  });
});
