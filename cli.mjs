#!/usr/bin/env node
import { Console } from 'node:console';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import { z } from 'zod';
import pkg from './package.json' with { type: 'json' };
import { compare, render } from './src/report.mjs';

function value(input, previous = undefined) {
  if (previous !== undefined) throw new InvalidArgumentError('Supply this option once.');
  if (!input.trim() || input.startsWith('-')) {
    throw new InvalidArgumentError('Expected a non-empty value. Prefix paths starting with "-" with "./".');
  }

  return input;
}

function positive(input, previous = undefined) {
  if (!/^[1-9]\d*$/.test(input) || !Number.isSafeInteger(Number(input))) {
    throw new InvalidArgumentError('Expected a positive integer.');
  }

  return Number(value(input, previous));
}

const program = new Command()
  .name('acp-evals')
  .version(pkg.version)
  .description(
    'Replay recorded agent trials in a trusted project. Filter by suite, scenario, prompt or trial ID.'
  )
  .exitOverride()
  .showHelpAfterError('Run acp-evals --help for usage. Preview a selection with --plan.')
  .enablePositionalOptions()
  .hook('preSubcommand', function scope(parent, command) {
    // Even flags before a subcommand must belong to it. Never inherit live permissions.
    for (const option of parent.options) {
      const key = option.attributeName();
      const input = parent.getOptionValue(key);
      if (input === undefined) continue;
      if (!command.options.some(item => item.attributeName() === key)) {
        throw new Error(`${option.long} is unavailable for ${command.name()}`);
      }
      command.setOptionValue(key, input);
    }
  })
  .addHelpText(
    'after',
    `
Examples
  acp-evals demo --condition discovery   # replay a passing example
  acp-evals demo                         # includes a recorded failure, exit 1
  npx acp-evals demo --copy regrade      # create an editable offline example
  acp-evals release --plan
  acp-evals release --live --max-sessions 2
  acp-evals release --agent luna --condition present --repeat 1
  acp-evals --changed --files-from changed.txt --plan
  acp-evals export release --preview

Only run trusted local suites and config. Even --plan imports project code.
Replay needs no provider. --live can spend money. --verify runs project
checks in Docker. With --from, only an explicit --verify can run those
local checks against bundle files. --live is unavailable with --from.
The host can set ACP_EVALS_TASK to a grant ID for all delegated processes.
Exit 0 for success, 1 for failed checks, 2 for incomplete work or errors,
130 for cancellation.`
  );

const controller = new AbortController();
const { signal } = controller;

function output(options, data, text) {
  const result = options.format === 'json' ? JSON.stringify(data) : stripVTControlCharacters(text());
  process.stdout.write(result + '\n');
}

function project(options) {
  const cwd = resolve(options.cwd ?? '.');
  const state = options.state ?? process.env.ACP_EVALS_STATE ?? '.acp-evals';
  if (!state.trim()) throw new Error('Supply a non-empty ACP_EVALS_STATE directory.');

  return { ...options, cwd, root: resolve(cwd, state), task: process.env.ACP_EVALS_TASK, signal };
}

async function evaluate(options) {
  const progress =
    process.stderr.isTTY &&
    options.format !== 'json' &&
    setTimeout(function waiting() {
      const work = options.plan
        ? 'Planning'
        : options.live
          ? 'Running authorized trials'
          : 'Reviewing evidence';
      process.stderr.write(work + '…\n');
    }, 1000);
  try {
    const { run } = await import('./src/run.mjs');
    const report = await run(options);
    output(options, report, () => render(report, options));
    process.exitCode = report.exitCode;
  } finally {
    if (progress) clearTimeout(progress);
  }
}

const demo = program
  .command('demo')
  .description('Replay the scripted chapters example offline. Use demo receipt for the Grok recording.')
  .argument('[filter]', 'example to replay', value)
  .option('--copy <directory>', 'copy the chapters example to a new directory here without running it', value)
  .action(async function replay(filter, options) {
    if (options.copy) {
      if (filter || Object.keys(options).some(key => key !== 'copy' && key !== 'format')) {
        throw new Error('Use demo --copy <directory> alone or with --format. Apply filters during replay.');
      }
      const { copyDemo } = await import('./src/demo.mjs');
      const result = await copyDemo(options.copy);
      output(options, result, () =>
        [
          `Copied the chapters example to ${result.directory}.`,
          `To regrade, remove the line with “timestamps,” from ${result.suite}.`,
          result.command
        ].join('\n')
      );

      return;
    }
    const cwd = fileURLToPath(new URL('./examples/replay/', import.meta.url));
    await evaluate({
      ...options,
      cwd,
      from: resolve(cwd, filter === 'receipt' ? 'grok-4.7.acp-bundle' : 'reel-e0f8.acp-bundle'),
      filter: filter ?? 'chapters',
      signal
    });
  });

program
  .argument('[filter]', 'substring to select', value)
  .option('--from <bundle>', 'use only this bundle with trusted local graders', value)
  .option('--live', 'allow new model sessions for missing or stale trials')
  .option('--fresh', 'request new attempts with --live, or preview with --plan')
  .option('--max-sessions <n>', 'limit new sessions including retries, or preview the cap', positive)
  .option('--verify', 'allow isolated Docker verification of untrusted output')
  .action(async function runSelection(filter, options) {
    if (options.from && (options.live || options.fresh || options.maxSessions)) {
      throw new Error(
        '--from is read-only. Remove --live, --fresh and --max-sessions. Check the selection with --plan.'
      );
    }
    if ((options.fresh || options.maxSessions) && !options.live && !options.plan) {
      throw new Error('--fresh and --max-sessions require --live or --plan.');
    }
    await evaluate({ ...project(options), filter });
  });

const share = program
  .command('export')
  .description('Review or write selected recordings. Inspect private data before sharing.')
  .argument('[filter]', 'substring to select', value)
  .option('--preview', 'show prompts, tools, files and receipts without writing')
  .option('--out <file>', 'create a new private bundle', value)
  .option('--omit <paths...>', 'omit file bodies only. Copies can remain in transcripts and grades.')
  .action(async function shareSelection(filter, options) {
    if (Boolean(options.preview) === Boolean(options.out))
      throw new Error('Choose --preview or --out <file>.');
    const settings = project(options);
    const { run } = await import('./src/run.mjs');
    const { makeBundle, describeBundle, writeBundle, readRecording } = await import('./src/store.mjs');
    const report = await run({ ...settings, filter, plan: true });
    const missing = report.trials.filter(trial => !trial.recordingId);
    if (missing.length || !report.trials.length || report.exitCode) {
      const details = missing.map(trial => `${trial.id} (${trial.reason ?? trial.status})`);
      throw new Error(
        `Export needs a complete recording for every selected trial. Narrow the filter or check --plan.\n${[...report.diagnostics, ...details].join('\n')}`
      );
    }

    const records = [];
    for (const trial of report.trials) records.push(await readRecording(settings.root, trial.recordingId));
    const bundle = await makeBundle(settings.root, records, { omit: options.omit });
    if (options.preview) {
      const preview = await describeBundle(bundle);
      output(options, preview, () => JSON.stringify(preview, null, 2));

      return;
    }
    const path = resolve(settings.cwd, options.out);
    signal.throwIfAborted();
    await writeBundle(path, bundle);
    output(
      options,
      { path, recordings: records.length, omissions: bundle.omissions },
      () =>
        `Wrote ${records.length} recording${records.length === 1 ? '' : 's'} to ${path}. Review with acp-evals inspect before sharing.`
    );
  });

const inspect = program
  .command('inspect')
  .description('Check integrity and review bundle contents without loading any project code.')
  .argument('<bundle>', 'bundle file', value)
  .action(async function inspectData(file, options) {
    const { readBundle, describeBundle } = await import('./src/store.mjs');
    const review = await describeBundle(await readBundle(resolve(options.cwd ?? '.', file)));
    output(options, review, () => JSON.stringify(review, null, 2));
  });

const pin = program
  .command('promote')
  .description('Select an existing completed attempt for future replay of its exact inputs.')
  .argument('<recording-id>', 'local recording ID', value)
  .action(async function pinAttempt(id, options) {
    const { promote } = await import('./src/store.mjs');
    const record = await promote(project(options).root, id);
    const { trialId, key, attempt } = record;
    output(
      options,
      { recordingId: id, trialId, key, attempt },
      () => `Selected ${id} for ${trialId} · attempt ${attempt}`
    );
  });

const diff = program
  .command('compare')
  .description('Compare two bundles or two local recording IDs without executing project code.')
  .argument('<before>', 'bundle path or ID', value)
  .argument('<after>', 'bundle path or ID', value)
  .action(async function compareAttempts(before, after, options) {
    const { cwd, root } = project(options);
    const inputs = [before, after];
    const local = inputs.map(item => z.uuid().safeParse(item).success);
    if (local[0] !== local[1]) throw new Error('Compare two bundle files or two recording IDs.');
    const { readBundle, readRecording, grades } = await import('./src/store.mjs');
    const [left, right] = await Promise.all(
      inputs.map(async function evidence(input) {
        if (!local[0]) return readBundle(resolve(cwd, input));
        const record = await readRecording(root, input);
        const results = await grades(root, record);

        return { recordings: [record], grades: results.map(grade => ({ recordingId: input, grade })) };
      })
    );
    const { data, lines } = compare(left, right);
    output(options, data, () => lines.join('\n'));
  });

const grant = program
  .command('grant')
  .description('Issue one host allowance. Pass the printed ID to workers in ACP_EVALS_TASK.')
  .requiredOption('--max-sessions <n>', 'ceiling shared across all commands and retries', positive)
  .action(async function grantTask(options) {
    if (process.env.ACP_EVALS_TASK !== undefined) {
      throw new Error('A delegated process cannot issue another grant. Ask the host for an allowance.');
    }
    const { cwd, root, maxSessions } = project(options);
    const { loadConfig } = await import('./src/discover.mjs');
    const { issueTask } = await import('./src/budget.mjs');
    const config = await loadConfig(cwd);
    if (!Object.keys(config.agents).length)
      throw new Error('Configure agents in acp-evals.config.mjs before granting sessions.');
    signal.throwIfAborted();
    const task = await issueTask(root, config, { maxSessions });
    output(options, { task, maxSessions: Math.min(config.taskBudget.sessions, maxSessions) }, () => task);
  });

program
  .command('migrate')
  .description('Preview source edits without loading suites. Keep the original v2 checkout for comparison.')
  .argument('<files...>', 'source files relative to --cwd')
  .addOption(
    new Option('--source <revision>', 'input syntax').choices(['v2', 'draft', 'v3']).makeOptionMandatory()
  )
  .addOption(
    new Option('--target <revision>', 'output syntax').choices(['draft', 'v3']).makeOptionMandatory()
  )
  .option('--write', 'apply resolved edits, including in-place draft/v3 changes')
  .action(async function transform(files, options) {
    for (const file of files) value(file);
    const { migrate } = await import('./src/migrate.mjs');
    signal.throwIfAborted();
    const result = await migrate({
      cwd: resolve(options.cwd ?? '.'),
      files,
      from: options.source,
      to: options.target,
      write: options.write
    });
    output(options, result, function reportMigration() {
      const lines = [options.write ? 'Migration' : 'Preview · no writes'];
      for (const [label, items] of [
        ['Edit', result.edits],
        ['Unresolved', result.unresolved]
      ]) {
        for (const item of items)
          lines.push(`${label} ${item.file}:${item.line}:${item.column} · ${item.reason} · ${item.action}`);
      }
      for (const file of result.written) lines.push(`Wrote ${file}`);
      if (options.write && result.unresolved.length && !result.written.length)
        lines.push('No files written.');
      if (lines.length === 1) lines.push('No changes needed.');

      return lines.join('\n');
    });
    if (result.unresolved.length) process.exitCode = 2;
  });

for (const command of [program, ...program.commands]) {
  command.addOption(
    new Option('--format <format>', 'output format (default tree)').choices(['tree', 'json'])
  );
  if (command !== demo) command.option('--cwd <dir>', 'project directory for relative paths', value);
}
for (const command of [program, share, grant, pin, diff]) {
  command.option('--state <dir>', 'private storage (default ACP_EVALS_STATE or .acp-evals)', value);
}
for (const command of [program, demo]) {
  command
    .option('--plan', 'list trials and estimate work without launching agents or verifiers')
    .option('--matrix', 'compare scores across agents')
    .option('--verbose', 'include score details and recording history');
}
for (const command of [program, demo, share]) {
  command.addOption(
    new Option('--condition <name>', 'select a condition').choices([
      'present',
      'absent',
      'discovery',
      'explicit'
    ])
  );
}
for (const command of [program, share]) {
  command
    .option('--agent <id>', 'select a configured alias', value)
    .option('--repeat <n>', 'select a one-based sample', positive)
    .option('--ci', 'block committed .only focus')
    .option('--changed', 'select affected trials (default Git changes since HEAD)')
    .option('--since <rev>', 'include changes from the merge base with --changed', value)
    .option('--files-from <file>', 'supply newline-separated changed paths with --changed', value);
}

// Keep console output from trusted suites and graders off the report stream.
globalThis.console = new Console({ stdout: process.stderr });
// Use the original declaration line for suites that tsx transforms at load time.
process.setSourceMapsEnabled(true);

function cancel() {
  controller.abort();
  process.exitCode = 130;
}

// Keep these listeners through cleanup. A once listener disappears before
// signal-exit checks whether to re-raise the signal for a private profile.
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);
try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode ? 2 : 0;
  else {
    process.exitCode = 2;
    let message = String(error?.message ?? error);
    if (error instanceof z.ZodError) message = z.prettifyError(error);
    else if (message === 'No *.acp-evals.mjs, .js or .ts suites discovered')
      message += '.\nUse --cwd to select a project or try acp-evals demo --condition discovery.';
    else if (message === 'No trials match the selected filters and focus')
      message += '.\nRemove the filters and run --plan. Check for .only in the suite.';
    else if (message.startsWith('Unknown agent "'))
      message += '.\nUse an alias from acp-evals.config.mjs, .js or .ts.';
    console.error('acp-evals: %s', stripVTControlCharacters(message));
  }
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
  if (signal.aborted) process.exitCode = 130;
}
