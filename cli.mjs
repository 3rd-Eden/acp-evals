#!/usr/bin/env node
import { writeJsonFile } from './results.mjs';
import { countArgument, pricesSchema } from './schema.mjs';
import { trialFilters } from './selection.mjs';
import { readFileSync } from 'node:fs';
import { Argument, Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gradeSuiteResults, planIncremental, runSuiteWithFinalizer } from './suite.mjs';
import { iterateSuite } from './iteration.mjs';
import { replaySuite } from './replay.mjs';
import { buildReport, createConsoleReporter, exitStatus, renderTable } from './report.mjs';

function positive(value) {
  const count = countArgument.safeParse(value);
  if (!count.success) throw new InvalidArgumentError('Expected a positive integer.');
  return count.data;
}

function pathValue(value) {
  if (!value) throw new InvalidArgumentError('Expected a non-empty path.');
  return value;
}

function addFilters(command) {
  for (const { flag, metavar } of Object.values(trialFilters)) {
    command.option(`--${flag} <${metavar}>`, `Select by ${flag} (repeatable)`, (value, previous = []) => [
      ...previous, flag === 'repeat' ? positive(value) : value,
    ]);
  }
  return command;
}

function trialFilter(options) {
  const entries = Object.entries(trialFilters)
    .filter(([, { flag }]) => options[flag] !== undefined)
    .map(([key, { flag }]) => [key, options[flag]]);
  if (entries.length) return Object.fromEntries(entries);
}

async function loadExport(path, key) {
  const module = await import(pathToFileURL(resolve(path)).href);
  const value = module[key] ?? module.default;
  if (value === undefined) throw new Error(`${path} must export ${key} or a default export`);
  if (key === 'suite' && typeof value === 'function') {
    throw new Error(`${path} exports a suite factory. Call it with your configurations in a local module and export the returned suite object.`);
  }
  return value;
}

function readPrices(path) {
  if (!path) return;
  const source = readFileSync(path, 'utf8');
  let value;
  try {
    value = JSON.parse(source);
  } catch (error) {
    throw new Error(`invalid prices ${path}: ${error.message}`, { cause: error });
  }
  const prices = pricesSchema.safeParse(value);
  if (!prices.success) throw new Error(`invalid prices ${path}: ${prices.error.message}`);
  return prices.data;
}

function saveReport(directory, options) {
  const report = buildReport(directory, options);
  writeJsonFile(join(directory, 'report.json'), report);
  return report;
}

function present(report, stream, format, interrupted = false) {
  stream.write(format === 'json' ? JSON.stringify(report) + '\n' : renderTable(report));
  for (const item of report.observer_errors) process.stderr.write(`reporter error: ${item.error}\n`);
  return exitStatus({ signal: interrupted, cells: report.rows, suiteStatus: report.suite_status,
    gate: report.gates, observerErrors: report.observer_errors });
}

async function plan(suitePath, options) {
  const filter = trialFilter(options);
  const suite = await loadExport(suitePath, 'suite');
  const preview = planIncremental(suite, {
    resultRoot: options.baseline ?? options.out ?? join(tmpdir(), 'acp-evals-plan-' + randomUUID()),
    filter, prices: readPrices(options.prices),
  });
  if (options.format === 'json') console.log(JSON.stringify(preview));
  else {
    console.log('suite', preview.suite_id);
    console.log('selected', preview.selected);
    console.log('maximum', preview.maximum);
    console.log('case harness model mode repeat state reason');
    for (const cell of preview.cells) {
      console.log(cell.case_id, cell.harness, cell.model, cell.mode, cell.repeat, cell.state, cell.reason);
    }
    console.log('If recorded', preview.sessions, 'sessions', preview.prompts, 'prompts');
    console.log('Historical cost estimate', JSON.stringify(preview.estimate));
  }
  return 0;
}

async function iterate(suitePath, options) {
  const suite = await loadExport(suitePath, 'suite');
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  try {
    const result = await iterateSuite(suite, { baseline: options.baseline, filter: trialFilter(options),
      prices: readPrices(options.prices), resultRoot: options.out, record: options.record, signal: controller.signal });
    console.log(JSON.stringify(result, null, options.format === 'json' ? 0 : 2));
    if (controller.signal.aborted) return 130;
    if (!result.current) return 0;
    if (result.current.status !== 'completed' || result.current.setup_errors) return 2;
    return result.current.passed ? 0 : 1;
  } finally {
    process.off('SIGINT', interrupt);
  }
}

async function run(suitePath, options) {
  const filter = trialFilter(options);
  const suite = await loadExport(suitePath, 'suite');
  const reporter = options.reporter && await loadExport(options.reporter, 'reporter');
  if (options.reporter && typeof reporter?.log !== 'function') throw new Error('expected a Consola reporter with a log method');
  const prices = readPrices(options.prices);
  const directory = resolve(options.out);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  try {
    const report = await runSuiteWithFinalizer(suite, {
      resultRoot: directory, concurrency: options.concurrency, filter,
      signal: controller.signal, observer: createConsoleReporter(process.stderr, reporter),
    }, () => saveReport(directory, { filter, prices }));
    return present(report, process.stderr, 'text', controller.signal.aborted);
  } catch (error) {
    if (controller.signal.aborted) return 130;
    throw error;
  } finally {
    process.off('SIGINT', interrupt);
  }
}

async function grade(suitePath, options) {
  const filter = trialFilter(options);
  const suite = await loadExport(suitePath, 'suite');
  const directory = resolve(options.results);
  const prices = readPrices(options.prices);
  const report = await gradeSuiteResults(suite, { resultRoot: directory, filter },
    () => saveReport(directory, { filter, prices }));
  return present(report, process.stderr, 'text');
}

function report(directory, options) {
  const result = buildReport(resolve(directory), { filter: trialFilter(options), prices: readPrices(options.prices), baseline: options.baseline });
  return present(result, process.stdout, options.format);
}

async function main(argv) {
  let status = 0;
  const program = new Command()
    .name('acp-evals')
    .description('Plan, record, grade, replay, and report on ACP evaluations.')
    .addHelpText('after', `
Export a suite object as \`suite\` or the default export of a trusted local module.
Exit 0 when suite gates pass, 1 when quality or efficiency is unmet, 2 for invalid
configuration, missing required modes, incompatible graders or incomplete infrastructure,
and 130 after SIGINT.`)
    .exitOverride();
  const action = handler => async (path, options) => {
    status = await handler(path, options);
  };

  const suiteModule = () => new Argument('<suite>', 'Local suite module').argParser(pathValue);
  addFilters(program.command('plan').addArgument(suiteModule()).description('Print the selected trial matrix'))
    .option('--out <dir>', 'Result directory used to plan trial paths', pathValue)
    .addOption(new Option('--baseline <dir>', 'Compare with saved results').argParser(pathValue).conflicts('out'))
    .option('--prices <file>', 'Model token prices', pathValue)
    .addOption(new Option('--format <format>').choices(['json', 'text']).default('text'))
    .action(action(plan));
  addFilters(program.command('iterate').addArgument(suiteModule()).description('Preview or replay one development trial offline'))
    .requiredOption('--baseline <dir>', 'Saved suite directory', pathValue)
    .option('--record', 'Record one new development trial')
    .option('--out <dir>', 'New directory for --record', pathValue)
    .option('--prices <file>', 'Model token prices', pathValue)
    .addOption(new Option('--format <format>').choices(['json', 'text']).default('text'))
    .action(action(iterate));
  addFilters(program.command('record').addArgument(suiteModule()).description('Run the configured agent and record each trial before grading'))
    .requiredOption('--out <dir>', 'Result directory', pathValue)
    .option('--concurrency <n>', 'Maximum simultaneous trials', positive)
    .option('--reporter <module>', 'Custom reporter module', pathValue)
    .option('--prices <file>', 'Model token prices for estimated costs', pathValue)
    .action(action(run));
  addFilters(program.command('grade').addArgument(suiteModule()).description('Apply current assertions to saved trials'))
    .requiredOption('--results <dir>', 'Saved result directory', pathValue)
    .option('--prices <file>', 'Model token prices for estimated costs', pathValue)
    .action(action(grade));
  addFilters(program.command('replay').addArgument(suiteModule()).description('Regrade recorded model trials without changing their snapshots'))
    .requiredOption('--recordings <dir>', 'Recorded suite directory', pathValue)
    .addOption(new Option('--format <format>', 'Output format').choices(['json', 'text']).default('text'))
    .option('--prices <file>', 'Model token prices for estimated costs', pathValue)
    .action(action(async (path, options) => {
      const suite = await loadExport(path, 'suite');
      const report = await replaySuite(suite, { recordings: options.recordings, filter: trialFilter(options), prices: readPrices(options.prices) });
      return present(report, process.stdout, options.format);
    }));
  addFilters(program.command('report').addArgument(new Argument('<dir>', 'Saved result directory').argParser(pathValue)).description('Report on saved trials'))
    .option('--baseline <dir>', 'Compare with the same trials from an earlier instruction revision', pathValue)
    .addOption(new Option('--format <format>', 'Output format').choices(['json', 'text']).default('text'))
    .option('--prices <file>', 'Model token prices for estimated costs', pathValue)
    .action(action(report));

  await program.parseAsync(argv.length ? argv : ['--help'], { from: 'user' });
  return status;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof CommanderError)) process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof CommanderError && error.exitCode === 0 ? 0 : 2;
}
