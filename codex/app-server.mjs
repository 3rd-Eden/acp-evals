#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { execa } from 'execa';

const env = { ...process.env };
const args = process.argv.slice(2);
const custom = env.ACP_EVALS_CODEX_PATH;
const command = custom || process.execPath;
const server = args[0] === 'app-server';
if (custom) env.CODEX_PATH = custom;
else {
  if (!env.ACP_EVALS_CODEX_JS) throw new Error('Missing Codex adapter runtime');
  args.unshift(env.ACP_EVALS_CODEX_JS);
  delete env.CODEX_PATH;
}
delete env.ACP_EVALS_CODEX_PATH;
delete env.ACP_EVALS_CODEX_JS;
delete env.ACP_EVALS_NODE;

async function* requests(input) {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    const message = JSON.parse(line);
    if (message.method === 'thread/start') {
      message.params = { ...message.params, ephemeral: true };
      yield JSON.stringify(message) + '\n';
    } else {
      yield line + '\n';
    }
  }
}

const child = execa(command, args, {
  env, extendEnv: false, reject: false, stdin: server ? 'pipe' : 'inherit', stdout: 'inherit', stderr: 'inherit',
});
if (server) {
  // A backend can exit before the adapter closes its input.
  const forward = pipeline(requests(process.stdin), child.stdin);
  forward.catch(error => {
    if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error(error.message);
      child.kill();
    }
  });
}
const result = await child;
process.stdin.destroy();
if (result.failed && !result.exitCode && result.shortMessage) console.error(result.shortMessage);
process.exitCode = result.exitCode ?? 1;
