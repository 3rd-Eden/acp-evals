const preloads = {
  codex: new URL('../codex/adapter-env.cjs', import.meta.url).href,
  claude: new URL('./claude-agent.mjs', import.meta.url).href,
};

export function sessionStrategy(harness, persistSession) {
  if (persistSession) return 'adapter-default';
  if (harness === 'codex') return 'codex-ephemeral';
  if (harness === 'claude') return 'claude-no-transcript';
  if (harness === 'opencode') return 'opencode-memory';
  return 'adapter-default';
}

export function sessionEnv(harness, persistSession = false) {
  if (sessionStrategy(harness, persistSession) === 'adapter-default') return {};
  if (harness === 'opencode') return { OPENCODE_DB: ':memory:' };
  const preload = '--import=' + preloads[harness];
  const options = process.env.NODE_OPTIONS;
  if (options?.split(' ').includes(preload)) return {};
  return {
    ACP_EVALS_NODE_OPTIONS: options,
    NODE_OPTIONS: [options, preload].filter(Boolean).join(' '),
  };
}
