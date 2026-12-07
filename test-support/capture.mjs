import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runTrial } from '../index.mjs';

export async function captureTrial({
  root, name, model = 'fixture', mode = 'absent', files, links, directories, updates,
}) {
  const scenario = join(root, name + '.json');
  writeFileSync(scenario, JSON.stringify({ model, files, links, directories, updates }));
  const agentCommand = [process.execPath, join(import.meta.dirname, 'local-agent.mjs'), '--scenario=' + scenario]
    .map(JSON.stringify).join(' ');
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
