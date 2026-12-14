import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTrial } from '../index.mjs';

export const localAgent = [process.execPath, join(import.meta.dirname, 'local-agent.mjs')].map(JSON.stringify).join(' ');
export const localConfiguration = { id: 'local', harness: 'local', model: 'fixture', agentCommand: localAgent };

// A test starts with one normal turn even if the calling shell configured a different peer.
export const peerDefaults = {
  ACP_EVAL_MODE: undefined, ACP_EVAL_BARRIER: undefined, ACP_EVAL_BARRIER_COUNT: undefined,
  ACP_EVAL_HOLD: undefined, ACP_EVAL_RELEASE: undefined, ACP_EVAL_PIDS: undefined, ACP_EVAL_DETACHED: undefined,
  ACP_EVAL_LAUNCH_LOG: undefined, ACP_EVAL_READ_EVIDENCE: undefined,
};

export async function captureTrial({
  root, name, model = 'fixture', mode = 'absent', files, links, directories, updates,
}) {
  const scenario = join(root, name + '.json');
  writeFileSync(scenario, JSON.stringify({ model, files, links, directories, updates }));
  const agentCommand = localAgent + ' ' + JSON.stringify('--scenario=' + scenario);
  let instructions;
  if (mode === 'explicit') {
    const source = join(root, name + '-skill');
    mkdirSync(source);
    writeFileSync(join(source, 'SKILL.md'), 'Framework test instruction.\n');
    instructions = { source, destination: '.agents/skills/framework' };
  } else if (mode === 'present') {
    const source = join(root, name + '-policy.txt');
    writeFileSync(source, 'Framework test instruction.\n');
    instructions = { source, destination: 'AGENTS.md' };
  }
  const result = join(root, name);
  await runTrial({ task: name, prompt: 'Run the framework test scenario.', harness: 'fixture',
    agentCommand, result, model, mode, instructions });
  return result;
}
