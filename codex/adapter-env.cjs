// acpx can launch the adapter through npm or through a project-specific command.
// Set its documented CODEX_PATH here, where its own bundled CLI can be resolved.
const { existsSync, realpathSync } = require('node:fs');
const { createRequire } = require('node:module');
const { join } = require('node:path');

function configureAdapter() {
  const script = process.argv[1];
  if (!script || !existsSync(script)) return;
  const entry = realpathSync(script);
  const fromAdapter = createRequire(entry);
  let adapter;
  try {
    adapter = fromAdapter.resolve('@agentclientprotocol/codex-acp');
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return;
    throw error;
  }
  if (entry !== realpathSync(adapter)) return;

  // Restore the caller's Node options before starting Codex and its tools.
  if (process.env.ACP_EVALS_NODE_OPTIONS === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = process.env.ACP_EVALS_NODE_OPTIONS;
  delete process.env.ACP_EVALS_NODE_OPTIONS;
  if (process.env.CODEX_PATH) {
    process.env.ACP_EVALS_CODEX_PATH = process.env.CODEX_PATH;
    delete process.env.ACP_EVALS_CODEX_JS;
  } else {
    process.env.ACP_EVALS_CODEX_JS = fromAdapter.resolve('@openai/codex/bin/codex.js');
    delete process.env.ACP_EVALS_CODEX_PATH;
  }
  const windows = process.platform === 'win32';
  if (windows) process.env.ACP_EVALS_NODE = process.execPath;
  process.env.CODEX_PATH = join(__dirname, windows ? 'app-server.cmd' : 'app-server.mjs');
}
configureAdapter();
