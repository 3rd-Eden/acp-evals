import { copyFileSync, cpSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';

// Keep both discovery roots private. The adapter owns login and any token refresh.
function codex(directory, { multiAgent = false }) {
  const original = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'));
  const auth = join(original, 'auth.json');
  if (statSync(auth, { throwIfNoEntry: false })?.isFile()) {
    symlinkSync(auth, join(directory, 'auth.json'), 'file');
  }
  const tmp = join(directory, 'tmp');
  mkdirSync(tmp, { mode: 0o700 });
  writeFileSync(join(directory, 'config.toml'), [
    'web_search = "disabled"',
    '[features]',
    'apps = false',
    'multi_agent = ' + multiAgent,
    ''
  ].join('\n'), { mode: 0o600 });

  return {
    HOME: directory, CODEX_HOME: directory, USERPROFILE: directory,
    TMPDIR: tmp, TMP: tmp, TEMP: tmp
  };
}

// Copy writable settings into the private profile. Link resource directories so
// relative references inside plugins and policies keep their original meaning.
function settingsFrom(original, directory, names, copyDirectories = []) {
  for (const name of names) {
    const source = join(original, name);
    const stat = statSync(source, { throwIfNoEntry: false });
    if (stat?.isDirectory() && copyDirectories.includes(name)) {
      cpSync(source, join(directory, name), { recursive: true, verbatimSymlinks: true });
    } else if (stat?.isDirectory()) symlinkSync(source, join(directory, name), 'junction');
    else if (stat?.isFile()) copyFileSync(source, join(directory, name));
  }
}

function cursor(directory) {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const original = resolve(process.env.CURSOR_CONFIG_DIR?.trim() || (xdg ? join(xdg, 'cursor') : join(homedir(), '.cursor')));
  settingsFrom(original, directory, ['cli-config.json', 'acp-config.json', 'permissions.json', 'mcp.json', 'hooks.json',
    'rules', 'commands', 'agents', 'skills', 'skills-cursor', 'plugins', 'sandbox-policies']);

  return { CURSOR_CONFIG_DIR: directory };
}

function grok(directory) {
  const original = resolve(process.env.GROK_HOME || join(homedir(), '.grok'));
  settingsFrom(original, directory, ['config.toml', 'managed_config.toml', 'requirements.toml', 'trusted_folders.toml',
    'sandbox.toml', 'hooks-paths', 'disabled-hooks', 'managed-skills', 'skills', 'agents', 'rules', 'plugins',
    'personas', 'workflows', 'commands', 'hooks', 'hooks.json', 'AGENTS.md', 'GROK.md', 'lsp.json', 'mcp.json',
    'mcp_credentials.json'], ['hooks', 'disabled-hooks']);
  const env = { GROK_HOME: directory, GROK_LEADER_SOCKET: undefined, GROK_AGENT_HOST_LEADER_SOCKET: undefined, GROK_SESSION_ID: undefined };
  // The CLI resolves the account separately from conversation storage.
  const auth = join(original, 'auth.json');
  if (!process.env.GROK_AUTH_PATH && !process.env.GROK_AUTH && statSync(auth, { throwIfNoEntry: false })?.isFile()) env.GROK_AUTH_PATH = auth;

  return env;
}

function copilot(directory) {
  const original = resolve(process.env.COPILOT_HOME || join(homedir(), '.copilot'));
  settingsFrom(original, directory, ['config.json', 'permissions-config.json', 'mcp-config.json',
    'providers.json', 'copilot-instructions.md', 'instructions', 'agents', 'skills', 'hooks', 'installed-plugins']);
  const file = join(original, 'settings.json');
  let settings = statSync(file, { throwIfNoEntry: false }) ? readFileSync(file, 'utf8') : '{}';
  const errors = [];
  const value = parse(settings, errors, { allowTrailingComma: true });
  if (errors.length || !value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Copilot settings file');
  }
  // Both are user-only settings. Remote control can otherwise enable export.
  for (const key of ['remoteExport', 'remoteSessions']) {
    settings = applyEdits(settings, modify(settings, [key], false, {}));
  }
  writeFileSync(join(directory, 'settings.json'), settings, { mode: 0o600 });

  return { COPILOT_HOME: directory };
}

/** Check whether Gemini can use a private home without losing file-backed Google sign-in. */
export function hasGeminiKeyAuth() {
  if (!process.env.GEMINI_API_KEY || process.env.GOOGLE_GENAI_USE_GCA || process.env.GOOGLE_GENAI_USE_VERTEXAI) return false;
  const config = join(process.env.GEMINI_CLI_HOME || homedir(), '.gemini');
  try {
    for (const name of ['oauth_creds.json', 'google_accounts.json']) {
      if (statSync(join(config, name), { throwIfNoEntry: false })) return false;
    }
    const settings = join(config, 'settings.json');
    if (!statSync(settings, { throwIfNoEntry: false })) return true;
    const errors = [];
    const auth = parse(readFileSync(settings, 'utf8'), errors, { allowTrailingComma: true })?.security?.auth;

    return !errors.length && !auth?.useExternal && [auth?.selectedType, auth?.enforcedType]
      .every(type => type === undefined || type === 'gemini-api-key');
  } catch {
    return false;
  }
}

function gemini(directory) {
  const original = resolve(process.env.GEMINI_CLI_HOME || homedir());
  const config = join(directory, '.gemini');
  mkdirSync(config);
  settingsFrom(join(original, '.gemini'), config, ['settings.json', 'trustedFolders.json', 'GEMINI.md', '.env',
    'policies', 'skills', 'agents', 'commands', 'hooks', 'extensions']);
  mkdirSync(join(directory, '.agents'));
  settingsFrom(join(original, '.agents'), join(directory, '.agents'), ['skills']);

  return { GEMINI_CLI_HOME: directory };
}

export const privateProfiles = {
  'codex-isolated': codex,
  'cursor-private-profile': cursor,
  'grok-private-profile': grok,
  'copilot-private-profile': copilot,
  'gemini-api-key-private-profile': gemini,
};
