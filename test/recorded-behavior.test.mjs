import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { decodeTranscript } from 'sumo/transcript/acp';
import { textOf } from 'sumo/util';
import { pathToFileURL } from 'node:url';
import { parseEventChunks, readToolCalls, replaySuite, skillActivation } from '../index.mjs';
import { readVerifiedRecording } from '../recording.mjs';
import { readSuiteResults } from '../results.mjs';
import { suite as skillSuite } from '../examples/snapshots/grok-4.7/skill.eval.mjs';

const snapshots = join(import.meta.dirname, '../examples/snapshots');
const skill = '.agents/skills/summarize/SKILL.md';

function copySnapshot(t, name, collection = 'grok-4.7') {
  const temp = mkdtempSync(join(tmpdir(), 'acp-evals-recorded-behavior-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const resultRoot = join(temp, 'relocated');
  cpSync(join(snapshots, collection, name), resultRoot, { recursive: true });
  return resultRoot;
}

function read(directory, path) {
  return readFileSync(join(directory, path), 'utf8');
}

function assistantReply(directory) {
  const { events } = decodeTranscript(read(directory, 'events.jsonl'));
  return textOf(events.map(({ value }) => value.params?.update)
    .filter(update => update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text')
    .map(update => update.content));
}

function verifyPair(resultRoot, treatmentMode) {
  const { cells } = readSuiteResults(resultRoot);
  const arms = Object.fromEntries(cells.map(cell => [cell.mode, cell.result]));
  assert.deepEqual(Object.keys(arms).sort(), ['absent', treatmentMode]);
  assert.equal(read(arms.absent, 'prompt.txt'), read(arms[treatmentMode], 'prompt.txt'));
  return arms;
}

function verifyReport(report, expected) {
  assert.equal(report.gates.met, true);
  assert.deepEqual(report.rows.map(row => [row.mode, row.passed, row.failed]), expected);
  assert.equal(report.comparisons.counts.pairs, 1);
}

function expectSkill(resultRoot, report) {
  const { absent, discovery } = verifyPair(resultRoot, 'discovery');
  assert.equal(read(absent, 'workspace/summary.txt'), 'Component counts\napi: 20\nweb: 22\nTotal: 42\n');
  assert.equal(read(discovery, 'workspace/summary.txt'), 'api 20\nweb 22\ntotal 42\n');
  assert.equal(read(absent, 'workspace/input.csv'), read(discovery, 'workspace/input.csv'));
  assert.equal(existsSync(join(absent, 'workspace', skill)), false);
  assert.equal(skillActivation(absent, { skill }).status, 'unknown');

  const activation = skillActivation(discovery, { skill });
  assert.equal(activation.status, 'observed');
  const calls = readToolCalls(discovery);
  const { transcript, run } = readVerifiedRecording(discovery);
  assert.equal(transcript.events.length, 97);
  assert.equal(calls.length, 5);
  assert.ok(calls.every(call => call.status === 'completed'));
  const bytes = readFileSync(join(discovery, 'events.jsonl'));
  const facts = parseEventChunks([bytes.subarray(0, 257), bytes.subarray(257)]);
  assert.equal(facts.model_confirmed, run.model_confirmed);
  assert.equal(facts.stop_reason, run.stop_reason);
  assert.equal(facts.protocol_version, run.protocol_version);
  const skillRead = calls.find(call => call.id === activation.event.tool_call_id);
  assert.equal(skillRead.kind, 'read');
  assert.equal(skillRead.status, 'completed');
  assert.equal(skillRead.output.content, read(discovery, 'workspace/' + skill));
  const edit = calls.find(call => call.kind === 'edit' && call.status === 'completed'
    && call.paths.some(path => basename(path) === 'summary.txt') && call.line > skillRead.line);
  assert.ok(Array.isArray(edit?.output));
  assert.ok(edit.output.some(output => output.type === 'diff'
    && output.newText.endsWith(read(discovery, 'workspace/summary.txt').trimEnd())));

  verifyReport(report, [['absent', 4, 1], ['discovery', 5, 0]]);
  assert.deepEqual(report.comparisons.pairs[0].improvements, ['last line uses the skill format']);
  assert.equal(existsSync(join(discovery, 'grade.json')), false);
}

function expectReceipt(resultRoot, report) {
  const { absent, present } = verifyPair(resultRoot, 'present');
  const receipt = 'cedar-8417 | ready';
  assert.equal(existsSync(join(absent, 'workspace/AGENTS.md')), false);
  assert.equal(read(present, 'workspace/AGENTS.md').trimEnd().split('\n').at(-1), receipt);
  assert.equal(read(present, 'prompt.txt').includes(receipt), false);
  assert.equal(assistantReply(absent),
    "I'll look through the workspace for project instructions that define a release receipt.UNCONFIGURED");
  assert.equal(assistantReply(present), receipt);

  verifyReport(report, [['absent', 0, 1], ['present', 1, 0]]);
}

// Only import authored suite modules at this level. Model workspaces can contain executable files.
const examples = { 'grok-4.7/skill': expectSkill, 'grok-4.7/receipt': expectReceipt };
const scheduled = [];
for (const collection of readdirSync(snapshots, { withFileTypes: true }).filter(entry => entry.isDirectory())) {
  const root = join(snapshots, collection.name);
  const entries = readdirSync(root, { withFileTypes: true });
  const suites = entries.filter(entry => entry.isFile() && entry.name.endsWith('.eval.mjs'));
  const names = suites.map(entry => basename(entry.name, '.eval.mjs')).sort();
  const directories = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.deepEqual(names, directories, 'each snapshot suite needs its matching recording directory in ' + root);
  for (const name of names) {
    const id = collection.name + '/' + name;
    scheduled.push(id);
    test('replay ' + id, async t => {
      const { suite } = await import(pathToFileURL(join(root, name + '.eval.mjs')).href);
      const resultRoot = copySnapshot(t, name, collection.name);
      const report = await replaySuite(suite, { recordings: resultRoot });
      assert.equal(report.gates.met, true, JSON.stringify(report.gates.results));
      examples[id]?.(resultRoot, report);
    });
  }
}
for (const id of Object.keys(examples)) assert.ok(scheduled.includes(id), 'missing behavioral example ' + id);

test('replay rejects an authored case without saved evidence', async t => {
  const resultRoot = copySnapshot(t, 'skill');
  const missing = { ...skillSuite.cases[0], id: 'unrecorded' };
  const suite = { ...skillSuite, cases: [...skillSuite.cases, missing] };
  await assert.rejects(replaySuite(suite, { recordings: resultRoot }), /missing selected recording for unrecorded/);
});

test('recording verification rejects a partial tail and a complete invalid envelope', t => {
  const { discovery } = verifyPair(copySnapshot(t, 'skill'), 'discovery');
  const path = join(discovery, 'events.jsonl');
  const prefix = read(discovery, 'events.jsonl').trimEnd() + '\n';
  const line = prefix.split('\n').length;
  assert.ok(readVerifiedRecording(discovery).recordingId);

  writeFileSync(path, prefix + '{"jsonrpc":\n');
  assert.throws(() => readVerifiedRecording(discovery), new RegExp(`invalid trial recording: invalid events.jsonl at line ${line}$`));
  writeFileSync(path, prefix + '{"jsonrpc":"2.0","id":1}\n');
  assert.throws(() => readVerifiedRecording(discovery), new RegExp(`invalid trial recording: invalid JSON-RPC envelope at line ${line}$`));
});

test('changing the adapter command requires a new capture', async t => {
  const resultRoot = copySnapshot(t, 'skill');
  const configurations = skillSuite.configurations.map(config => ({ ...config, agentCommand: 'another-adapter --different-policy' }));
  await assert.rejects(replaySuite({ ...skillSuite, configurations }, { recordings: resultRoot }), /does not match the current suite plan/);
});
