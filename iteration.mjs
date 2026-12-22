import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isPathInside } from '@openclaw/fs-safe/path';
import { planIncremental, runSuite } from './suite.mjs';
import { replaySuite } from './replay.mjs';
import { buildReport } from './report.mjs';
import { writeJsonFile } from './results.mjs';

/**
 * Inspect one development trial. Only record:true can start an adapter.
 * @param {Parameters<typeof runSuite>[0]} suite
 * @param {{baseline:string, resultRoot?:string, record?:boolean, signal?:AbortSignal} &
 *   Pick<Parameters<typeof planIncremental>[1], 'filter'|'prices'>} options
 */
export async function iterateSuite(suite, { baseline, filter, record = false, resultRoot, prices, signal }) {
  if (!baseline || filter?.cases?.length !== 1 || !(filter.models?.length === 1 || filter.configurations?.length === 1)) {
    throw new Error('Select one case and one model or configuration and supply a baseline');
  }
  if (typeof record !== 'boolean' || record !== Boolean(resultRoot)) throw new Error('Use --record and --out NEW_DIR together');
  const scope = { ...filter, repeats: filter.repeats ?? [1] };
  const plan = planIncremental(suite, { resultRoot: baseline, filter: scope, prices });
  if (plan.selected !== 1) throw new Error('Select exactly one trial. Specify the mode, configuration and repeat.');
  const [trial] = plan.cells;
  const preview = { purpose: 'development', suite_id: plan.suite_id, trial, sessions_if_recorded: 1,
    prompts_if_recorded: trial.prompts, estimate: trial.historical_cost };
  let report;
  if (record) {
    const out = resolve(resultRoot);
    const parent = realpathSync(dirname(out));
    if (isPathInside(resolve(baseline), out) || (existsSync(baseline) && isPathInside(realpathSync(baseline), parent))) {
      throw new Error('Save the iteration outside the baseline');
    }
    mkdirSync(out, { mode: 0o700 });
    writeJsonFile(join(out, 'iteration.json'), preview);
    await runSuite(suite, { resultRoot: out, filter: scope, signal });
    report = buildReport(out, { filter: scope, prices });
  } else if (trial.state === 'reusable') {
    report = await replaySuite(suite, { recordings: baseline, filter: scope, prices });
  } else {
    return { ...preview, action: 'preview', current: null };
  }
  const row = report.rows.find(item => item.id === trial.id);
  const current = { status: row.status, checks: row.checks, diagnostics: row.diagnostics, error: row.execution_error,
    grader_revision: row.grader_revision, evidence: row.evidence, setup_errors: row.grader_setup_errors,
    passed: row.status === 'completed' && row.graded && !row.failed && !row.grader_setup_errors };
  const changes = row.checks.map(check => ({
    id: check.id, before: trial.baseline?.checks.find(old => old.id === check.id)?.outcome ?? null,
    after: check.passed ? 'passed' : 'failed',
  }));
  const result = { ...preview, action: record ? 'record' : 'replay', current, changes,
    same_grader: !!trial.baseline?.grader_revision && trial.baseline.grader_revision === row.grader_revision };
  if (record) writeJsonFile(join(resultRoot, 'iteration.json'), result);
  return result;
}
