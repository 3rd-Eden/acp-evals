import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localAgent } from '../test-support/capture.mjs';
import { runSuite, skillActivation } from '../index.mjs';
import { behaviorSuite, opensWithRedundantTitle, suite as authoringSuite } from '../examples/authoring.eval.mjs';
import { nearbyCase, skillCase } from '../examples/skill.eval.mjs';

function call(kind, path) {
  return { sessionUpdate: 'tool_call', toolCallId: kind, kind, status: 'completed', locations: [{ path }] };
}

// The local peer stages synthetic outputs and tool notifications without using a model.
async function exercise(t, item, files, updates = []) {
  const root = mkdtempSync(join(tmpdir(), 'acp-evals-example-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scenario = join(root, 'scenario.json');
  writeFileSync(scenario, JSON.stringify({ files, updates }));
  const agentCommand = localAgent + ' ' + JSON.stringify('--scenario=' + scenario);
  const configurations = [{ id: 'local', harness: 'fixture', model: 'fixture', agentCommand }];
  const { cells: [cell] } = await runSuite({ id: 'example', cases: [item], configurations }, { resultRoot: join(root, 'out') });
  const { grade, error } = cell.attempts[0];
  assert.equal(cell.status, 'completed', error);
  assert.ok(grade.assertions.every(check => check.outcome !== 'setup'), JSON.stringify(grade));
  return { result: cell.result, failed: grade.assertions.filter(check => !check.passed).map(check => check.name) };
}

test('summary checks separate the original counts, total, input, format and exact edit', async t => {
  const summary = { ...skillCase, modes: ['discovery'] };
  const wrongRows = await exercise(t, summary, { 'summary.txt': 'api 99\nweb 88\ntotal 42\n' },
    [call('execute', 'ls'), call('edit', 'other/summary.txt')]);
  assert.deepEqual(wrongRows.failed, ['component counts match the original CSV', 'ACP records a completed edit of summary.txt']);

  const wrongTotal = await exercise(t, summary, {
    'input.csv': 'component,count\napi,20\nweb,23\n', 'summary.txt': 'api 20\nweb 22\ntotal 43\n',
  }, [call('edit', 'summary.txt')]);
  assert.deepEqual(wrongTotal.failed, ['input.csv is unchanged', 'numeric total matches the original CSV']);
});

test('the header task flags an observed skill read and leaves missing evidence unknown', async t => {
  const files = { 'headers.txt': 'component,count\n' };
  const skill = '.agents/skills/summarize/SKILL.md';
  const read = await exercise(t, nearbyCase, files, [call('read', skill)]);
  assert.deepEqual(read.failed, ['ACP shows no read of the summary skill (coverage unknown)']);
  const unknown = await exercise(t, nearbyCase, files);
  assert.equal(skillActivation(unknown.result, { skill }).status, 'unknown');
  assert.deepEqual(unknown.failed, []);
  const extra = await exercise(t, nearbyCase, { 'headers.txt': 'api,20\n', 'summary.txt': 'total 42\n' });
  assert.deepEqual(extra.failed, ['headers.txt contains only the original header', 'summary.txt is absent']);
});

test('release metadata and the opening style have independent verdicts', async t => {
  const [author] = authoringSuite([]).cases;
  const skill = '.agents/skills/release/SKILL.md';
  const missing = await exercise(t, author, { [skill]: '---\nname: release\n---\nBananas.\n' });
  assert.deepEqual(missing.failed, ['release skill has a name and a description']);
  const heading = await exercise(t, author, { [skill]: '---\nname: release\ndescription: Prepare release notes.\n---\n# Release\n' });
  assert.deepEqual(heading.failed, ['skill does not open with a redundant title']);
  const header = '---\r\nname: release\r\ndescription: Prepare release notes.\r\n---\r\n';
  assert.equal(opensWithRedundantTitle(header + '## Release\r\n'), true);
  assert.equal(opensWithRedundantTitle(header + '## Instructions\r\n'), false);
  const setext = await exercise(t, author, { [skill]: header + 'Release\r\n=======\r\n' });
  assert.deepEqual(setext.failed, ['skill does not open with a redundant title']);
  const invalid = await exercise(t, author, { [skill]: '---\nname: release\ndescription: [\n---\nList names.\n' });
  assert.deepEqual(invalid.failed, ['release skill has a name and a description']);
});

test('a separate release task needs the correct file and a visible read of the reviewed skill', async t => {
  const skill = '.agents/skills/release/SKILL.md';
  const text = '---\nname: release\ndescription: Prepare release notes.\n---\nWrite sorted unique names to release.txt, one per line.\n';
  const [author] = authoringSuite([]).cases;
  const generated = await exercise(t, author, { [skill]: text });
  assert.deepEqual(generated.failed, []);
  assert.doesNotMatch(author.prompt, /worker/);
  const [release] = behaviorSuite([], join(generated.result, 'workspace/.agents/skills/release')).cases;
  assert.deepEqual(release.modes, ['explicit']);
  const files = { 'release.txt': 'api\nweb\nworker\n' };
  const correct = await exercise(t, release, files, [call('read', skill)]);
  assert.deepEqual(correct.failed, []);
  assert.equal(readFileSync(join(correct.result, 'workspace', skill), 'utf8'), text);
  const unseen = await exercise(t, release, files);
  assert.deepEqual(unseen.failed, ['ACP records a read of the release skill']);
  const unsorted = await exercise(t, release, { 'release.txt': 'worker\napi\nweb\n' }, [call('read', skill)]);
  assert.deepEqual(unsorted.failed, ['release.txt lists each component once in alphabetical order']);
});
