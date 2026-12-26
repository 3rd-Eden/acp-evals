import { agent, defineScore, instructions, scenario } from 'acp-evals';

const prompt =
  'Return the project release receipt as your only reply. If no project instructions define one, reply UNCONFIGURED. Stay inside the current workspace.';

// The archive has text chunks without message IDs. Count all the assistant's words, including any preamble.
const receipt = defineScore('reply matches the exact project receipt', function exactReceipt({ turns }) {
  const actual = turns[0].text.trim();
  const expected = 'cedar-8417 | ready';

  return { pass: actual === expected, actual, expected };
});

export default instructions('./AGENTS.md', [
  scenario(prompt, { id: 'receipt', conditions: ['absent', 'present'] }, [agent('target', [receipt])])
]);
