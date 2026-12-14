import { constants, lstatSync, readFileSync } from 'node:fs';
import { withTempWorkspace } from '@openclaw/fs-safe/temp';
import { cp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildReport } from './report.mjs';
import { readSuiteResults, SUITE_WRITER_LOCK } from './results.mjs';
import { gradeSuiteResults } from './suite.mjs';

/**
 * Re-run a suite's current assertions against verified saved recordings in a disposable copy.
 * It makes no model calls. The source suite, grades, and workspace are left intact, and report
 * evidence paths stay relative to the recording directory.
 * @param {Parameters<typeof gradeSuiteResults>[0]} suite Current suite definition and graders.
 * @param {{recordings: string} & Pick<NonNullable<Parameters<typeof buildReport>[1]>, 'filter'|'prices'>} options
 *   Recorded results directory and optional trial filter and estimate rate table.
 * @returns {Promise<ReturnType<typeof buildReport>>} Regraded report with the current suite's gates.
 * @throws {Error} Results are busy, changed during copying, invalid, or incompatible with the current suite plan.
 */
export async function replaySuite(suite, options) {
  if (!options?.recordings) throw new Error('replay requires a recordings directory');
  const { recordings, filter, prices } = options;
  const source = await realpath(resolve(recordings));
  const lock = join(source, SUITE_WRITER_LOCK);
  const manifest = join(source, 'suite.json');
  const assertIdle = () => {
    if (lstatSync(lock, { throwIfNoEntry: false })) throw new Error(`suite results already have a writer at ${source}`);
  };
  assertIdle();
  readSuiteResults(source);
  const snapshot = readFileSync(manifest);
  return withTempWorkspace({ rootDir: tmpdir(), prefix: 'acp-replay-' }, async ({ dir: copy }) => {
    await cp(source, copy, {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
      filter: path => path !== lock,
    });
    assertIdle();
    if (!snapshot.equals(readFileSync(manifest)) || !snapshot.equals(readFileSync(join(copy, 'suite.json')))) {
      throw new Error(`suite results changed while copying ${source}`);
    }
    await gradeSuiteResults(suite, { resultRoot: copy, filter });
    return buildReport(copy, { filter, prices });
  });
}
