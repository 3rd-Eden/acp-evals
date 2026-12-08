const preload = '--import=' + new URL('./adapter-env.cjs', import.meta.url).href;

export function ephemeralCodexEnv() {
  const options = process.env.NODE_OPTIONS;
  if (options?.split(' ').includes(preload)) return {};
  return {
    ACP_EVALS_NODE_OPTIONS: options,
    NODE_OPTIONS: [options, preload].filter(Boolean).join(' '),
  };
}
