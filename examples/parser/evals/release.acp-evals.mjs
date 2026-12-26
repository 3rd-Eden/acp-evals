import { agent, instructions, scenario } from 'acp-evals';
import { exists, onlyChanges } from 'acp-evals/scorers';

export default instructions('../AGENTS.md', [
  scenario('Prepare a release receipt for version 1.2.0', { id: 'release' }, [
    agent.each(['luna', 'astra'], [exists('receipt.md'), onlyChanges(['receipt.md'])])
  ])
]);
