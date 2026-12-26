// One process per attempt keeps provider profile settings and cancellation local.
// Only ACP envelopes go to stdout. Exit codes carry diagnostics without adapter logs.
import { text } from 'node:stream/consumers';
import { createAcpRuntime, createAgentRegistry, isRequestedModelUnsupportedError } from 'acpx/runtime';

const { command, model, reasoning, allowedTools, prompts } = JSON.parse(await text(process.stdin));
const cwd = process.cwd();
let launched = false;
/** @type {import('acpx/runtime').AcpSessionRecord | undefined} */
let saved;
const runtime = createAcpRuntime({
  cwd,
  agentRegistry: createAgentRegistry({ overrides: { trial: command } }),
  sessionStore: {
    async load() {
      return saved;
    },
    async save(record) {
      saved = record;
    }
  },
  processLifecycle: {
    onBeforeSpawn() {
      if (launched) throw new Error('An interrupted trial requires a new reservation');
      launched = true;
    }
  },
  permissionMode: 'approve-reads',
  nonInteractivePermissions: 'deny',
  onAcpMessage(_direction, message) {
    process.stdout.write(JSON.stringify(message) + '\n');
  }
});

let stage = 11;
let reasoningId;
try {
  const handle = await runtime.ensureSession({
    sessionKey: 'trial',
    agent: 'trial',
    mode: 'persistent',
    cwd,
    sessionOptions: { model, allowedTools }
  });

  if (reasoning !== undefined) {
    stage = 13;
    const options = saved?.acpx?.config_options ?? [];
    const setting =
      options.find(option => option.category === 'thought_level') ??
      options.find(option =>
        ['thought_level', 'reasoning_effort', 'reasoning', 'effort', 'thinking'].includes(option.id)
      );
    if (!setting) throw new Error('No reasoning control');
    reasoningId = setting.id;
    if (setting.currentValue !== reasoning) {
      const response = await runtime.setConfigOption({ handle, key: setting.id, value: reasoning });
      if (
        !response?.configOptions?.some(
          option => option.id === setting.id && option.currentValue === reasoning
        )
      ) {
        throw new Error('Unconfirmed reasoning control');
      }
    }
  }

  for (let index = 0; index <= prompts.length; index++) {
    stage = 12;
    const status = await runtime.getStatus({ handle });
    if (status.models?.currentModelId !== model) throw new Error('Unconfirmed model');
    stage = 13;
    if (
      reasoningId &&
      saved.acpx.config_options?.find(option => option.id === reasoningId)?.currentValue !== reasoning
    ) {
      throw new Error('Reasoning changed');
    }
    if (index === prompts.length) break;

    stage = 14;
    const turn = runtime.startTurn({
      handle,
      text: prompts[index],
      mode: 'prompt',
      requestId: String(index + 1)
    });
    for await (const _event of turn.events) {
      // The wire observer keeps the raw evidence, including setup and controls.
    }
    const result = await turn.result;
    if (result.status !== 'completed') throw new Error('Incomplete prompt');
  }
} catch (error) {
  process.exitCode =
    isRequestedModelUnsupportedError(error) || isRequestedModelUnsupportedError(error.cause) ? 12 : stage;
} finally {
  await runtime.shutdown();
}
