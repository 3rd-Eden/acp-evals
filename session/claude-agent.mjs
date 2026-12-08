// acpx can start the official adapter through npm or a configured command.
// Apply the SDK option at its ACP input, after acpx has supplied its own options.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

function isClaudeAdapter(script) {
  if (!script || !existsSync(script)) return false;
  const entry = realpathSync(script);
  let manifest;
  try {
    manifest = createRequire(entry).resolve('@agentclientprotocol/claude-agent-acp/package.json');
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return false;
    throw error;
  }
  const bin = JSON.parse(readFileSync(manifest, 'utf8')).bin['claude-agent-acp'];
  return entry === realpathSync(resolve(dirname(manifest), bin));
}

async function* requests(input) {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    let message;
    try { message = JSON.parse(line); } catch { /* Let the adapter handle invalid input. */ }
    if (message?.method === 'session/new' && message.params) {
      const meta = message.params._meta ??= {};
      const claude = meta.claudeCode ??= {};
      claude.options = { ...claude.options, persistSession: false };
      yield Buffer.from(JSON.stringify(message) + '\n');
    } else {
      yield Buffer.from(line + '\n');
    }
  }
}

if (isClaudeAdapter(process.argv[1])) {
  if (process.env.ACP_EVALS_NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = process.env.ACP_EVALS_NODE_OPTIONS;
  delete process.env.ACP_EVALS_NODE_OPTIONS;
  if (!process.argv.slice(2).includes('--cli')) {
    const input = Readable.from(requests(process.stdin), { objectMode: false });
    Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  }
}
