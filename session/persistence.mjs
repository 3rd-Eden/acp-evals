import { tempWorkspaceSync } from '@openclaw/fs-safe/temp';
import { onExit } from 'signal-exit';
import { sessionRoot } from '../src/temp-root.mjs';
import { hasGeminiKeyAuth, privateProfiles } from './profiles.mjs';

const preloads = {
  codex: new URL('../codex/adapter-env.cjs', import.meta.url).href,
  claude: new URL('./claude-agent.mjs', import.meta.url).href,
};

/** Identify the profile or adapter settings in effect for this harness. */
export function sessionStrategy(harness, persistSession, { isolated = false, multiAgent = false } = {}) {
  if (isolated && (harness !== 'codex' || persistSession)) throw new Error('Isolation requires ephemeral Codex');
  if (multiAgent && !isolated) throw new Error('multiAgent requires isolated Codex');
  if (persistSession) return 'adapter-default';
  if (harness === 'codex') return isolated ? 'codex-isolated' : 'codex-ephemeral';
  if (harness === 'claude') return 'claude-no-transcript';
  if (harness === 'opencode') return 'opencode-memory';
  if (harness === 'cursor') return 'cursor-private-profile';
  if (harness === 'grok-build') return 'grok-private-profile';
  if (harness === 'copilot') return 'copilot-private-profile';
  if (harness === 'gemini' && hasGeminiKeyAuth()) return 'gemini-api-key-private-profile';

  return 'adapter-default';
}

/** Build the environment overrides for agents using adapter-level session isolation. */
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

/** Run one session with its own environment and clean up any private profile afterward. */
export async function withSessionEnv(harness, persistSession, run, settings = {}) {
  const strategy = sessionStrategy(harness, persistSession, settings);
  const env = sessionEnv(harness, persistSession);
  const prepare = privateProfiles[strategy];
  if (!prepare) return run(env);
  const profile = tempWorkspaceSync({ rootDir: sessionRoot(), prefix: 'acp-' + harness + '-' });
  const unsubscribe = onExit(function removeProfile() {
    profile.cleanup();
  });
  try {
    return await run({ ...env, ...prepare(profile.dir, settings) });
  } finally {
    unsubscribe();
    profile.cleanup();
  }
}
