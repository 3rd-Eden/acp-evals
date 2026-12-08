import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onExit } from 'signal-exit';
import { hasGeminiKeyAuth, privateProfiles } from './profiles.mjs';

const preloads = {
  codex: new URL('../codex/adapter-env.cjs', import.meta.url).href,
  claude: new URL('./claude-agent.mjs', import.meta.url).href,
};

export function sessionStrategy(harness, persistSession) {
  if (persistSession) return 'adapter-default';
  if (harness === 'codex') return 'codex-ephemeral';
  if (harness === 'claude') return 'claude-no-transcript';
  if (harness === 'opencode') return 'opencode-memory';
  if (harness === 'cursor') return 'cursor-private-profile';
  if (harness === 'grok-build') return 'grok-private-profile';
  if (harness === 'copilot') return 'copilot-private-profile';
  if (harness === 'gemini' && hasGeminiKeyAuth()) return 'gemini-api-key-private-profile';
  return 'adapter-default';
}

export function sessionEnv(harness, persistSession = false) {
  if (persistSession) return {};
  if (harness === 'opencode') return { OPENCODE_DB: ':memory:' };
  if (!Object.hasOwn(preloads, harness)) return {};
  const preload = '--import=' + preloads[harness];
  const options = process.env.NODE_OPTIONS;
  if (options?.split(' ').includes(preload)) return {};
  return {
    ACP_EVALS_NODE_OPTIONS: options,
    NODE_OPTIONS: [options, preload].filter(Boolean).join(' '),
  };
}

export async function withSessionEnv(harness, persistSession, run) {
  const strategy = sessionStrategy(harness, persistSession);
  const prepare = privateProfiles[strategy];
  if (!prepare) {
    return run(sessionEnv(harness, persistSession));
  }
  const directory = mkdtempSync(join(tmpdir(), 'acp-' + harness + '-'));
  const cleanup = () => rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  const unsubscribe = onExit(cleanup);
  try {
    return await run(prepare(directory));
  } finally {
    unsubscribe();
    cleanup();
  }
}
