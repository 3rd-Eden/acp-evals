#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import { withSessionEnv } from './persistence.mjs';

// The separator keeps arbitrary acpx option values and prompt arguments intact.
const [harness, ...args] = process.argv.slice(2);
const split = args.indexOf('--');
if (!harness || split < 0) {
  console.error('Usage: acpx-session HARNESS [acpx options] -- [exec options and prompt]');
  process.exitCode = 2;
} else {
  const options = args.slice(0, split);
  if (!options.some(arg => arg === '--agent' || arg.startsWith('--agent='))) options.push(harness);
  const cli = fileURLToPath(import.meta.resolve('acpx'));
  const argv = [cli, ...options, 'exec', ...args.slice(split + 1)];
  const child = await withSessionEnv(harness, false, env => execa(process.execPath, argv, {
    env, stdio: 'inherit', reject: false,
  }));
  if (child.exitCode == null && child.shortMessage) console.error(child.shortMessage);
  process.exitCode = child.exitCode ?? 1;
}
