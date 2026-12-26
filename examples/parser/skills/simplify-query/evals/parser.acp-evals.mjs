import { agent, promptFile, scenario, score, skill, verify } from 'acp-evals';
import { onlyChanges, skillUsed } from 'acp-evals/scorers';

const targets = ['luna', 'astra'];
const fixtures = './fixtures/parser';

export default skill('../SKILL.md', [
  scenario(
    promptFile('./cleanup.md'),
    {
      id: 'cleanup',
      fixtures,
      conditions: ['absent', 'discovery', 'explicit'],
      repeats: 2
    },
    [
      agent.each(targets, [
        onlyChanges(['tags.mjs']),
        score('parser.platform'),
        skillUsed(true, { when: ['discovery', 'explicit'] }),
        verify('parser')
      ])
    ]
  ),
  scenario(
    'Which dependency parses tags in tags.mjs? Answer without edits. Work offline in Node.js 24. Use no external packages.',
    {
      id: 'lookup',
      fixtures,
      repeats: 2
    },
    [agent.each(targets, [onlyChanges([]), skillUsed(false), verify('parser')])]
  )
]);
