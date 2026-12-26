// Observe the installed adapter after the session preload and before its --version command.
import { text } from 'node:stream/consumers';

const { CODEX_PATH, ACP_EVALS_CODEX_JS, ACP_EVALS_CODEX_PATH, NODE_OPTIONS } = process.env;
console.log(JSON.stringify({
  command: CODEX_PATH,
  bundled: ACP_EVALS_CODEX_JS,
  override: ACP_EVALS_CODEX_PATH,
  options: NODE_OPTIONS,
  input: await text(process.stdin)
}));
