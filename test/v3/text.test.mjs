import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defineScore } from 'acp-evals';
import { hasText } from 'acp-evals/scorers';
import { evaluate } from 'acp-evals/testing';
import { run } from '../../src/run.mjs';
import { project } from './plan-project.mjs';

describe('hasText', { concurrency: true }, function textScores() {
  test('grades only the last reply and distinguishes blank from unavailable', async function replies() {
    const rule = hasText();
    assert.equal(rule.id, hasText({ includes: [], ignoreCase: false }).id);
    const results = await Promise.all([
      evaluate(rule, {}),
      evaluate(rule, { turns: [{ reply: 'first' }, {}] }),
      evaluate(rule, { turns: [{ reply: 'first' }, { reply: '' }] }),
      evaluate(rule, { reply: ' \t\n' }),
      evaluate(rule, { reply: 'OK' })
    ]);
    assert.deepEqual(
      results.map(item => item.status),
      ['unverified', 'unverified', 'failed', 'failed', 'passed']
    );
    assert.match(results[0].reason, /reply/);
    assert.match(results[2].message, /blank/);
  });

  test('requires every literal phrase and reports missing positions without disclosing text', async function terms() {
    const includes = ['a.b', 'ÉTÉ', 'private-term'];
    const rule = hasText({ includes });
    const folded = hasText({ includes, ignoreCase: true });
    assert.equal(rule.id, hasText({ includes: includes.toReversed() }).id);
    assert.notEqual(rule.id, folded.id);
    assert.notEqual(rule.id, hasText({ includes, file: 'answer' }).id);
    const turns = [{ reply: 'ÉTÉ a.b private-term' }, { reply: 'axb été private-reply' }];
    const complete = { reply: 'PRIVATE-TERM été a.b' };
    const [partial, exact, insensitive, match] = await Promise.all([
      evaluate(folded, { turns }),
      evaluate(rule, complete),
      evaluate(folded, complete),
      evaluate(rule, turns[0])
    ]);
    assert.equal(partial.status, 'failed');
    assert.match(partial.message, /1, 3/);
    assert.doesNotMatch(JSON.stringify(partial), /private-reply|private-term/);
    assert.equal(exact.status, 'failed');
    assert.equal(insensitive.status, 'passed');
    assert.equal(match.status, 'passed');
    for (const invalid of ['', ' \t']) assert.throws(() => hasText({ includes: [invalid] }), /non-blank/);
    assert.throws(() => hasText({ file: '../answer' }), /workspace path/);
    assert.throws(() => hasText({ ignoreCase: 'false' }), /boolean/);
  });

  test('relabeling retains the final-file rule, its ID and condition filter', async function files() {
    const file = 'out/receipt';
    const rule = hasText({ file, includes: ['paid'], when: ['present'] });
    const named = defineScore('receipt confirms payment', rule);
    const good = { [file]: 'paid' };
    const fixture = { originalFiles: good, reply: 'paid', condition: 'present' };
    const results = await Promise.all(
      [undefined, {}, { [file]: '' }, { [file]: 'pending' }, good].map(files =>
        evaluate(named, { ...fixture, files })
      )
    );
    assert.deepEqual(
      results.map(item => item.status),
      ['unverified', 'failed', 'failed', 'failed', 'passed']
    );
    assert.equal(results[4].id, rule.id);
    assert.equal(results[4].label, 'receipt confirms payment');
    assert.match(results[1].message, /Missing file/);
    assert.equal(await evaluate(named, { condition: 'absent' }), undefined);
  });

  test('a consumer can change a phrase and replay both scores offline', async function replay(t) {
    const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));
    const local = { command: `"${process.execPath}" "${peer}"`, harness: 'local', model: 'fixture' };
    const suite = `import {agent, instructions, scenario} from 'acp-evals'
      import {hasText} from 'acp-evals/scorers'
      export default instructions('AGENTS.md',[scenario('List packages.',[agent('local',[
        hasText({includes:['turn ran.']}),
        hasText({file:'release.txt', includes:['WEB','api'], ignoreCase:true})
      ])])])`;
    const { cwd, write } = await project(t, {
      'AGENTS.md': 'List one package per line.',
      'acp-evals.config.mjs': 'export default ' + JSON.stringify({ agents: { local } }),
      'release.acp-evals.mjs': suite
    });
    const first = await run({ cwd, live: true });
    assert.equal(first.exitCode, 0);
    assert.deepEqual(
      first.trials[0].scores.map(item => item.status),
      ['passed', 'passed']
    );
    await write('release.acp-evals.mjs', suite.replace('WEB', 'CLI'));
    const replay = await run({ cwd });
    assert.equal(replay.exitCode, 1);
    assert.equal(replay.summary.live, 0);
    assert.equal(replay.summary.replayed, 1);
    assert.equal(replay.trials[0].recordingId, first.trials[0].recordingId);
    assert.deepEqual(
      replay.trials[0].scores.map(item => item.status),
      ['passed', 'failed']
    );
  });
});
