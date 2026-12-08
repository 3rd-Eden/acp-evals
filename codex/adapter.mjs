#!/usr/bin/env node
import { resolveAgentCommand, resolveBuiltInAgentLaunch } from 'acpx/agent-registry';
import { execa } from 'execa';
import { ephemeralCodexEnv } from './environment.mjs';

const adapter = resolveBuiltInAgentLaunch(resolveAgentCommand('codex'));
if (!adapter) throw new Error('Install npm or the official Codex ACP adapter.');

const result = await execa(adapter.command, [...adapter.args, ...process.argv.slice(2)], {
  env: ephemeralCodexEnv(), stdio: 'inherit', reject: false,
});
if (result.exitCode == null && result.shortMessage) console.error(result.shortMessage);
process.exitCode = result.exitCode ?? 1;
