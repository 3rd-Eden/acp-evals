// An unbilled stdio ACP peer for the package's integration tests.
// ACP_EVAL_MODE overrides the normal test session.
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

if (process.env.ACP_EVAL_LAUNCH_LOG) appendFileSync(process.env.ACP_EVAL_LAUNCH_LOG, `${process.pid}\n`);

const mode = process.env.ACP_EVAL_MODE;
const ordered = process.argv.includes('--order');
const scenarioPath = process.argv.find(arg => arg.startsWith('--scenario='))?.slice('--scenario='.length);
const scenario = scenarioPath ? JSON.parse(readFileSync(scenarioPath, 'utf8')) : null;
const model = scenario?.model ?? 'fixture';
const update = fields => console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
  sessionId: 'offline', update: fields,
} }));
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
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (readdirSync(dir).length >= need) return;
    await sleep(10);
  }
  throw new Error('barrier timed out');
}

async function waitForRelease() {
  if (!process.env.ACP_EVAL_HOLD) return;
  const release = process.env.ACP_EVAL_RELEASE;
  if (!release) throw new Error('ACP_EVAL_RELEASE is required when holding');
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (existsSync(release)) return;
    await sleep(10);
  }
  throw new Error('release timed out');
}

function spawnOwnedChild() {
  const pidPath = process.env.ACP_EVAL_PIDS;
  if (!pidPath) return;
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(pidPath, `${process.pid}\n${child.pid}\n`);
}

let workspace;
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result;
  switch (request.method) {
    case 'initialize':
      if (mode === 'error') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'initialize failed' } }));
        continue;
      }
      result = { protocolVersion: 1, agentCapabilities: {}, authMethods: [] };
      break;
    case 'session/new':
      workspace = request.params.cwd;
      result = { sessionId: 'offline', models: { currentModelId: model, availableModels: [{ modelId: model, name: model }] } };
      break;
    case 'session/set_model':
      result = {};
      break;
    case 'session/prompt':
      if (mode === 'early-exit') {
        process.stdout.write('{"jsonrpc":"2.0","id":');
        process.exit(0);
      }
      if (mode === 'delay') {
        await waitForBarrier();
        spawnOwnedChild();
        await waitForRelease();
      }
      if (mode !== 'no-activity') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Framework test turn ran.' } });
      if (scenario) {
        for (const directory of scenario.directories ?? []) {
          mkdirSync(join(workspace, directory), { recursive: true });
        }
        for (const [path, body] of Object.entries(scenario.files ?? {})) {
          const file = join(workspace, path);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, body);
        }
        for (const [path, target] of Object.entries(scenario.links ?? {})) {
          symlinkSync(target, join(workspace, path));
        }
        for (const fields of scenario.updates ?? []) update(fields);
        result = { stopReason: 'end_turn' };
        break;
      }
      if (ordered) {
        const text = JSON.stringify(request.params ?? {});
        if (text.includes('slow')) await sleep(700);
        writeFileSync(join(workspace, 'done.txt'), 'ok\n');
        result = { stopReason: 'end_turn' };
        break;
      }
      if (process.env.ACP_EVAL_READ_EVIDENCE) {
        const path = process.env.ACP_EVAL_READ_EVIDENCE;
        readFileSync(path, 'utf8');
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId: 'offline', update: { sessionUpdate: 'tool_call', toolCallId: 'observed-read',
            title: 'read', kind: 'read', locations: [{ path }], status: 'completed' },
        } }));
      }
      writeFileSync(join(workspace, 'release.txt'), existsSync(join(workspace, 'AGENTS.md')) ? 'api\nweb\n' : 'api, web, api');
      result = { stopReason: 'end_turn' };
      break;
    default:
      console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unknown method' } }));
      continue;
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
}
