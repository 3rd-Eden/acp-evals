import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { loadConfig } from '../../src/discover.mjs';
import { plan } from '../../src/plan.mjs';
import { config, project } from './plan-project.mjs';

describe('trusted project discovery', { concurrency: true }, function cases() {
  for (const ext of ['mjs', 'js', 'ts']) {
    test(`a nested ${ext} config owns its suites while linked skills remain visible`, async function nested(t) {
      const suite = `import {instructions, scenario, agent} from 'acp-evals'
        export default instructions('./AGENTS.md',[scenario('Prepare a receipt',[agent('luna',[])])])`;
      const { cwd, write } = await project(t, {
        'apps/demo-old/release.acp-evals.mjs': suite,
        'apps/demo-old/AGENTS.md': 'See [review](../demo/skills/review/SKILL.md).',
        [`apps/demo/acp-evals.config.${ext}`]: config,
        'apps/demo/AGENTS.md': 'Review a release.',
        'apps/demo/skills/review/SKILL.md': 'Check version.',
        'apps/demo/check.acp-evals.mjs': suite,
        'apps/demo/sub/acp-evals.config.mjs': 'throw Error("nested config")',
        'apps/demo/sub/deep/private.acp-evals.mjs': 'throw Error("nested suite")',
        'apps/other/acp-evals.config.js': 'throw Error("sibling config")',
        'apps/other/private.acp-evals.js': 'throw Error("sibling suite")',
        'changes.txt': 'apps/demo/skills/review/SKILL.md'
      });
      const parent = await plan({ cwd });
      assert.deepEqual(
        parent.trials.map(trial => trial.suite),
        ['apps/demo-old/release.acp-evals.mjs']
      );
      assert.match(parent.trials[0].blocked, /luna/);
      const child = await plan({ cwd: join(cwd, 'apps/demo') });
      assert.deepEqual(
        child.trials.map(trial => trial.suite),
        ['check.acp-evals.mjs']
      );
      assert.equal(child.trials[0].blocked, undefined);
      await write('acp-evals.config.mjs', config);
      const changed = await plan({ cwd, changed: true, filesFrom: 'changes.txt' });
      assert.deepEqual(
        changed.trials.map(trial => trial.suite),
        ['apps/demo-old/release.acp-evals.mjs']
      );
      assert.match(changed.trials[0].reasons[0], /SKILL\.md.*AGENTS\.md/);
    });

    test(`loads ${ext} defaults and observes edits to imports between plans`, async function refreshImports(t) {
      const defs = `export const prompt${ext === 'ts' ? ':string' : ''}='prepare a receipt'`;
      const { cwd, write } = await project(t, {
        'AGENTS.md': 'Save a receipt.',
        [`acp-evals.config.${ext}`]: config,
        [`evals/content.${ext}`]: defs,
        [`evals/release.acp-evals.${ext}`]: `
          import {instructions, scenario, agent} from 'acp-evals'
          import {prompt} from './content.${ext}'
          export const ignored = instructions('../AGENTS.md',[scenario('Ignore me',[agent('unknown',[])])])
          export default instructions('../AGENTS.md',[scenario(prompt,[agent('luna',[])])])`,
        '.acp-evals/bad.acp-evals.mjs': 'throw Error()',
        'plan/bad.acp-evals.mjs': 'throw Error()'
      });
      const pending = loadConfig(cwd);
      assert.ok(pending instanceof Promise);
      assert.equal((await pending).agents.astra.budget.sessions, 4);
      const first = await plan({ cwd });
      assert.deepEqual(
        first.trials.map(trial => trial.prompts),
        [['prepare a receipt']]
      );
      await write(`evals/content.${ext}`, defs.replace('prepare', 'read'));
      const second = await plan({ cwd });
      assert.deepEqual(
        second.trials.map(trial => trial.prompts),
        [['read a receipt']]
      );
      assert.notEqual(first.trials[0].scenario.id, second.trials[0].scenario.id);
    });
  }

  test('lists missing setup before execution and rejects misspelled aliases after setup', async function checkAliases(t) {
    const { cwd, write } = await project(t, {
      'AGENTS.md': 'Save a receipt.',
      'missing.acp-evals.mjs': `
        import {instructions,scenario,agent,score} from 'acp-evals'
        export default instructions('./AGENTS.md',[scenario('Prepare',[agent('lunaa',[score('receipt')])])])`
    });
    const first = await plan({ cwd });
    assert.equal(first.trials[0].agent.id, 'lunaa');
    assert.match(first.trials[0].blocked, /lunaa.*receipt/);
    await write('acp-evals.config.mjs', config);
    await assert.rejects(plan({ cwd }), /Unknown agent "lunaa"/);
    await write('acp-evals.config.ts', config);
    await assert.rejects(plan({ cwd }), /Choose one/);
  });
});
