import { createAcpRuntime, createAgentRegistry } from 'acpx/runtime';

const { harness, agentCommand, model, allowedTools, prompts } = JSON.parse(process.argv[2]);
let saved;
const runtime = createAcpRuntime({
  cwd: process.cwd(),
  agentRegistry: createAgentRegistry({ overrides: agentCommand ? { [harness]: agentCommand } : {} }),
  sessionStore: {
    async load() { return saved; },
    async save(record) { saved = record; },
  },
  permissionMode: 'approve-reads',
  nonInteractivePermissions: 'deny',
  onAcpMessage(direction, message) { process.stdout.write(JSON.stringify(message) + '\n'); },
});
try {
  const handle = await runtime.ensureSession({
    sessionKey: 'trial', agent: harness, mode: 'persistent', cwd: process.cwd(),
    sessionOptions: { model, allowedTools },
  });
  for (const [index, text] of prompts.entries()) {
    const turn = runtime.startTurn({ handle, text, mode: 'prompt', requestId: String(index + 1) });
    for await (const event of turn.events) { /* Drain events. The transport saves raw messages. */ }
    const result = await turn.result;
    if (result.status !== 'completed') throw new Error(JSON.stringify(result));
  }
} finally {
  await runtime.shutdown();
}
