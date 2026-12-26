import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveSecureTempRoot } from '@openclaw/fs-safe/secure-temp-root';
import { tempWorkspace } from '@openclaw/fs-safe/temp';
import { waitUntil } from 'sumo/util';
import { capture } from '../../src/capture.mjs';
import { readText, snapshot } from '../../src/snapshots.mjs';
import { ranScript, readReference } from '../../src/scorers.mjs';

const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));

async function setup(t, scenario, agent = {}) {
  const temp = await tempWorkspace({
    rootDir: resolveSecureTempRoot({ fallbackPrefix: 'acp-evals-tests' }),
    prefix: 'eval-peer-'
  });
  t.after(() => temp.cleanup());
  const file = await temp.writeJson('scenario.json', scenario);

  return {
    original: { entries: [], bodies: {} },
    agent: {
      harness: 'fixture',
      command: `"${process.execPath}" "${peer}" "--scenario=${file}"`,
      model: 'fixture',
      ...agent
    },
    prompts: ['prepare the release']
  };
}

test('two turns share a single configured session, separate answers and preserve zero usage', async function conversation(t) {
  const trial = await setup(
    t,
    {
      reasoning: 'low',
      usage: { inputTokens: 7, outputTokens: 0, toolCalls: 0 },
      turns: [
        [
          { sessionUpdate: 'usage_update', used: 13, size: 256, cost: { amount: 0.1, currency: 'USD' } },
          {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'final',
            content: { type: 'text', text: 'ready' }
          }
        ],
        [
          { sessionUpdate: 'usage_update', used: 7, size: 256, cost: { amount: 0.2, currency: 'USD' } },
          {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'final',
            content: { type: 'text', text: 'all ' }
          },
          {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'final',
            content: { type: 'text', text: 'done' }
          }
        ]
      ]
    },
    { settings: { reasoning: 'high' }, allowedTools: ['Read'] }
  );
  trial.prompts.push('and the follow-up');
  const pending = capture(trial);
  assert.ok(pending instanceof Promise);
  const run = await pending;
  assert.equal(run.confirmedModel, 'fixture');
  assert.equal(run.events.filter(event => event.method === 'session/new').length, 1);
  const created = run.events.find(event => event.method === 'session/new');
  assert.deepEqual(created.params._meta.claudeCode.options.allowedTools, ['Read']);
  assert.ok(!existsSync(created.params.cwd));
  const choice = run.events.find(event => event.method === 'session/set_config_option');
  assert.equal(choice.params.value, 'high');
  assert.equal(
    run.events.find(event => event.id === choice.id && event.result).result.configOptions[0].currentValue,
    'high'
  );
  assert.deepEqual(
    run.turns.map(turn => turn.prompt),
    trial.prompts
  );
  assert.deepEqual(
    run.turns.map(turn => turn.reply),
    ['ready', 'all done']
  );
  assert.equal(run.turns[1].text, 'Framework test turn ran.all done');
  assert.equal(run.reply, 'all done');
  assert.equal(run.usage.inputTokens.value, 14);
  assert.equal(run.usage.peakContextTokens.value, 13);
  assert.equal(run.usage.outputTokens.value, 0);
  assert.equal(run.usage.toolCalls.value, 0);
  assert.equal(run.usage.cost.value, 0.2);
  assert.equal(run.usage.cost.unit, 'USD');
  assert.ok(run.usage.durationMs.value > 0);
  assert.equal(run.activation, 'not_applicable');
});

test('unsupported models and unsupported or ignored reasoning never reach the prompt', async function unsupportedSettings(t) {
  await Promise.all(
    [
      [{}, { model: 'missing' }, /model/],
      [{}, { settings: { reasoning: 'high' } }, /reasoning/],
      [{ reasoning: 'low', ignoreSetting: true }, { settings: { reasoning: 'high' } }, /reasoning/]
    ].map(async function checkFailure([scenario, agent, reason]) {
      const trial = await setup(t, scenario, agent);
      await assert.rejects(capture(trial), function beforePrompt(error) {
        assert.match(error.message, reason);
        assert.equal(error.metadata.promptsStarted, 0);
        assert.equal(error.usage.cost.value, null);

        return true;
      });
    })
  );
});

async function skill(t, scenario, agent) {
  const temp = await tempWorkspace({
    rootDir: resolveSecureTempRoot({ fallbackPrefix: 'acp-evals-tests' }),
    prefix: 'eval-skill-'
  });
  t.after(() => temp.cleanup());
  const dir = join(temp.dir, 'skill');
  await Promise.all([
    mkdir(join(dir, 'scripts'), { recursive: true }),
    mkdir(join(dir, 'references'), { recursive: true })
  ]);
  await Promise.all([
    writeFile(join(dir, 'SKILL.md'), 'Use the release checker'),
    writeFile(join(dir, 'references', 'rules.md'), 'Include a receipt'),
    writeFile(
      join(dir, 'scripts', 'check.mjs'),
      "import { writeFileSync } from 'node:fs'; writeFileSync('receipt.txt', 'ok');"
    )
  ]);
  const trial = await setup(t, scenario, agent);

  return { ...trial, original: await snapshot(temp.dir), skillRoot: 'skill', condition: 'discovery' };
}

test('recorded reads and a real interpreter launch remain attributable after relocation', async function activity(t) {
  const trial = await skill(t, {
    read: 'skill/SKILL.md',
    script: 'skill/scripts/check.mjs',
    updates: [
      {
        sessionUpdate: 'tool_call',
        title: 'read',
        toolCallId: 'ref',
        kind: 'read',
        rawInput: { path: 'skill/references/rules.md' }
      },
      { sessionUpdate: 'tool_call_update', toolCallId: 'ref', status: 'completed' }
    ]
  });
  const run = JSON.parse(JSON.stringify(await capture(trial)));
  assert.equal(run.activation, 'observed');
  assert.equal(run.usage.toolCalls.value, 3);
  assert.equal(run.usage.inputTokens.value, null);
  assert.equal(run.usage.cost.value, null);
  assert.equal((await readText(run.workspace, 'receipt.txt')).value, 'ok');
  assert.equal((await readText(trial.original, 'receipt.txt')).status, 'missing');

  const launch = await ranScript('scripts/check.mjs', { exitCode: 0 })(run);
  assert.equal(launch.pass, true);
  assert.equal(run.events[launch.lines[0] - 1].params.update.toolCallId, 'run-0');
  const read = await readReference('references/rules.md')(run);
  assert.equal(read.pass, true);
  assert.deepEqual(
    read.lines.map(line => run.events[line - 1].params.update.sessionUpdate),
    ['tool_call', 'tool_call_update']
  );
});

test('rejections, duplicate basenames, shell pipelines and partial reads cannot establish success', async function incompleteActions(t) {
  const trial = await skill(
    t,
    {
      updates: [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I used SKILL.md' } },
        {
          sessionUpdate: 'tool_call',
          title: 'read',
          kind: 'read',
          toolCallId: 'other',
          status: 'completed',
          locations: [{ path: 'other/SKILL.md' }]
        },
        {
          sessionUpdate: 'tool_call',
          title: 'read',
          kind: 'read',
          toolCallId: 'ref',
          status: 'failed',
          rawInput: { path: 'skill/references/rules.md' },
          rawOutput: { rejected: true }
        },
        {
          sessionUpdate: 'tool_call',
          title: 'run',
          kind: 'execute',
          toolCallId: 'chain',
          status: 'completed',
          rawInput: { command: 'sh', args: ['-c', 'node skill/scripts/check.mjs | cat'] },
          rawOutput: { exitCode: 0 }
        },
        {
          sessionUpdate: 'tool_call',
          title: 'read',
          kind: 'read',
          toolCallId: 'pending',
          status: 'pending',
          rawInput: { path: 'skill/SKILL.md' }
        }
      ]
    },
    { completeReadCoverage: true }
  );
  const run = await capture(trial);
  assert.equal(run.activation, 'unknown');
  assert.equal(run.reply, null);
  assert.deepEqual(
    run.activity.observations.map(item => item.outcome),
    ['rejected', 'unknown']
  );
  assert.equal((await readReference('references/rules.md')(run)).pass, false);
  assert.equal((await ranScript('scripts/check.mjs')(run)).status, 'unverified');
});

test('only explicit coverage of complete turns can rule out a read', async function coverage(t) {
  const trial = await skill(t, { acpRead: 'skill/references/rules.md' });
  const [unobserved, covered] = await Promise.all([
    capture(trial),
    capture({ ...trial, agent: { ...trial.agent, completeReadCoverage: true } })
  ]);
  assert.equal(unobserved.activation, 'unknown');
  assert.equal(covered.activation, 'ruled_out');
  assert.equal(covered.calls[0].source, 'fs/read_text_file');
  assert.deepEqual(
    covered.activity.workspace.observations.map(item => item.path),
    ['skill/references/rules.md']
  );
  const read = await readReference('references/rules.md')(unobserved);
  assert.equal(read.pass, true);
  assert.equal(unobserved.events[read.lines[0] - 1].method, 'fs/read_text_file');
});

test('cancellation stops a pending peer and its detached descendant', {
  timeout: 20_000
}, async function cancellation(t) {
  const temp = await tempWorkspace({
    rootDir: resolveSecureTempRoot({ fallbackPrefix: 'acp-evals-tests' }),
    prefix: 'eval-hold-'
  });
  t.after(() => temp.cleanup());
  const pids = join(temp.dir, 'pids');
  const trial = await setup(t, { pids, detached: true, waitFor: join(temp.dir, 'release') });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const pending = assert.rejects(
    capture(trial, { signal: controller.signal }),
    error => error.name === 'AbortError' && error.metadata.promptsStarted === 1
  );
  await waitUntil(() => existsSync(pids), { timeoutMs: 10_000 });
  const launched = (await readFile(pids, 'utf8')).trim().split('\n').map(Number);
  controller.abort();
  await pending;
  assert.equal(launched.length, 2);
  for (const pid of launched) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('completed shell calls cannot use hidden checks as input', async function privateCommand(t) {
  const hidden = fileURLToPath(import.meta.url);
  const trial = await setup(t, {
    updates: [
      {
        sessionUpdate: 'tool_call',
        title: 'Run command',
        kind: 'execute',
        toolCallId: 'shell',
        status: 'completed',
        locations: [{ path: hidden }]
      }
    ]
  });
  trial.rules = [{ verifier: { request: { hidden } } }];
  await assert.rejects(capture(trial), { message: /private evaluator/, retryable: false });

  trial.rules = [];
  assert.equal((await capture(trial)).calls[0].kind, 'execute');
});

test('private evaluator reads and protocol drift invalidate the attempt before a follow-up', async function invalidAttempt(t) {
  const hidden = fileURLToPath(import.meta.url);
  const privateTrial = await setup(t, {
    updates: [
      {
        sessionUpdate: 'tool_call',
        title: 'read',
        kind: 'read',
        toolCallId: 'private',
        status: 'completed',
        locations: [{ path: hidden }]
      }
    ]
  });
  privateTrial.rules = [{ verifier: { request: { hidden } } }];
  const drift = await setup(
    t,
    {
      reasoning: 'low',
      updates: [
        {
          sessionUpdate: 'config_option_update',
          configOptions: [
            {
              type: 'select',
              id: 'reasoning_effort',
              category: 'thought_level',
              name: 'Reasoning',
              currentValue: 'low',
              options: [
                { name: 'low', value: 'low' },
                { name: 'high', value: 'high' }
              ]
            }
          ]
        }
      ]
    },
    { settings: { reasoning: 'high' } }
  );
  drift.prompts.push('continue');
  await Promise.all([
    assert.rejects(capture(privateTrial), /private evaluator/),
    assert.rejects(
      capture(drift),
      error => /reasoning/.test(error.message) && error.metadata.promptsStarted === 1
    )
  ]);
});

test('abort before launch, timeout and missing harness return distinct diagnoses', async function preflight(t) {
  const trial = await setup(t, {});
  await Promise.all([
    assert.rejects(capture(trial, { signal: AbortSignal.abort() }), { name: 'AbortError' }),
    assert.rejects(capture({ ...trial, agent: { ...trial.agent, timeoutMs: 1 } }), { name: 'TimeoutError' }),
    assert.rejects(
      capture({ ...trial, agent: { ...trial.agent, command: './no-such-harness' } }),
      /Cannot start ACP session/
    )
  ]);
});
