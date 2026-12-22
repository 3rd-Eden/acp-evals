// An unbilled stdio ACP peer for the package's integration tests.
// ACP_EVAL_MODE overrides the normal test session.
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, RequestError } from '@agentclientprotocol/sdk';
import { waitUntil } from 'sumo/util';
import { z } from 'zod';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

if (process.env.ACP_EVAL_LAUNCH_LOG) appendFileSync(process.env.ACP_EVAL_LAUNCH_LOG, `${process.pid}\n`);

const mode = process.env.ACP_EVAL_MODE;
const ordered = process.argv.includes('--order');
const scenarioPath = process.argv.find(arg => arg.startsWith('--scenario='))?.slice('--scenario='.length);
const scenario = scenarioPath ? JSON.parse(readFileSync(scenarioPath, 'utf8')) : null;
const model = scenario?.model ?? 'fixture';
if (mode && !['delay', 'error', 'early-exit', 'no-activity'].includes(mode)) {
  console.error(`unknown ACP_EVAL_MODE ${mode}`);
  process.exit(2);
}

async function waitForBarrier() {
  const dir = process.env.ACP_EVAL_BARRIER;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, String(process.pid)), 'prompt');
  const need = Number(process.env.ACP_EVAL_BARRIER_COUNT ?? 2);
  await waitUntil(() => readdirSync(dir).length >= need, { timeoutMs: 10_000 });
}

async function waitForRelease() {
  if (!process.env.ACP_EVAL_HOLD) return;
  const release = process.env.ACP_EVAL_RELEASE;
  if (!release) throw new Error('ACP_EVAL_RELEASE is required when holding');
  await waitUntil(() => existsSync(release), { timeoutMs: 15_000 });
}

function spawnOwnedChild() {
  const pidPath = process.env.ACP_EVAL_PIDS;
  if (!pidPath) return;
  const detached = process.env.ACP_EVAL_DETACHED === '1' && process.platform !== 'win32';
  const script = "process.on('SIGTERM', () => {}); setTimeout(() => {}, 15_000)";
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore', detached });
  writeFileSync(pidPath, `${process.pid}\n${child.pid}\n`);
}

let workspace;
const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const peer = agent({ name: 'acp-evals-fixture' })
  .onRequest('initialize', () => {
    if (mode === 'error') throw RequestError.internalError(undefined, 'initialize failed');
    return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
  })
  .onRequest('session/new', ({ params }) => {
    workspace = params.cwd;
    return { sessionId: 'offline', models: { currentModelId: model, availableModels: [{ modelId: model, name: model }] } };
  })
  .onRequest('session/set_model', z.unknown(), () => ({}))
  .onRequest('session/prompt', async ({ params, client }) => {
    if (mode === 'early-exit') {
      // This test must interrupt the wire record before the SDK can finish it.
      process.stdout.write('{"jsonrpc":"2.0","id":');
      process.exit(0);
    }
    if (mode === 'delay') {
      await waitForBarrier();
      spawnOwnedChild();
      await waitForRelease();
    }
    const updates = mode === 'no-activity' ? [] : [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Framework test turn ran.' } },
    ];
    if (scenario) {
      for (const directory of scenario.directories ?? []) mkdirSync(join(workspace, directory), { recursive: true });
      for (const [path, body] of Object.entries(scenario.files ?? {})) {
        const file = join(workspace, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, body);
      }
      for (const [path, target] of Object.entries(scenario.links ?? {})) symlinkSync(target, join(workspace, path));
      updates.push(...scenario.updates ?? []);
    } else if (ordered) {
      if (params.prompt.some(block => block.text?.includes('slow'))) await sleep(700);
      writeFileSync(join(workspace, 'done.txt'), 'ok\n');
    } else {
      const path = process.env.ACP_EVAL_READ_EVIDENCE;
      if (path) {
        readFileSync(path, 'utf8');
        updates.push({ sessionUpdate: 'tool_call', toolCallId: 'observed-read',
          title: 'read', kind: 'read', locations: [{ path }], status: 'completed' });
      }
      writeFileSync(join(workspace, 'release.txt'), existsSync(join(workspace, 'AGENTS.md')) ? 'api\nweb\n' : 'api, web, api');
    }
    for (const update of updates) await client.notify('session/update', { sessionId: params.sessionId, update });
    return { stopReason: scenario?.stopReason ?? 'end_turn', ...(scenario?.usage && { _meta: { usage: scenario.usage } }) };
  });
await peer.connect(stream).closed;
