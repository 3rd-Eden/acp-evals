import { dirname, relative, resolve } from 'node:path';
import { root } from '@openclaw/fs-safe';
import ts from 'typescript';
import { upgradeSuite } from './migrate-suite.mjs';
import { reviseApi, reviseArguments } from './migrate-api.mjs';

const draft = {
  'acp-evals': { score: 'defineScore' },
  argv: { '--mode': '--condition', '--configuration': '--agent' }
};

/**
 * Plan a source migration without loading project code. With --write, apply a clean plan.
 * The v2 upgrade creates siblings only. Source revisions edit selected files in place.
 * Revision tables map proposed export names to their v3 counterparts.
 */
export async function migrate({ cwd = process.cwd(), files, from, to, write = false, revision = draft }) {
  if (
    !['v2', 'draft', 'v3'].includes(from) ||
    !['draft', 'v3'].includes(to) ||
    (from === 'v2' && to !== 'v3')
  ) {
    throw new Error('Choose v2 to v3, draft to v3 or v3 to draft.');
  }
  if (!files?.length) throw new Error('Name at least one source file.');
  const project = await root(cwd, { symlinks: 'reject', hardlinks: 'reject', mkdir: false });
  const result = { edits: [], unresolved: [], written: [] };
  const pending = new Map();
  const agents = new Map();
  const options = {
    allowJs: true,
    checkJs: true,
    types: [],
    noLib: true,
    noResolve: true,
    target: ts.ScriptTarget.Latest
  };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

  for (const file of new Set(files.map(path => relative(cwd, resolve(cwd, path))))) {
    const location = { file, line: 1, column: 1 };
    if (!/\.(?:[cm]?[jt]s|json)$/.test(file)) {
      result.unresolved.push({
        ...location,
        reason: 'Unsupported source format',
        action: 'Use an ESM module or JSON argv array.'
      });
      continue;
    }
    let input;
    try {
      input = await project.read(file);
    } catch (error) {
      result.unresolved.push({
        ...location,
        reason: error.message,
        action: 'Use a regular file under --cwd, with no symlinks or hard links.'
      });
      continue;
    }
    const mode = input.stat.mode & 0o777;
    const json = file.endsWith('.json');
    let text;
    try {
      text = decoder.decode(input.buffer);
      if (json) JSON.parse(text);
    } catch (error) {
      result.unresolved.push({
        ...location,
        reason: error.message,
        action: 'Check the source path, encoding and syntax. Use a regular UTF-8 file under --cwd.'
      });
      continue;
    }
    if (from === to) continue;
    const edits = [];
    const replacements = [];
    const source = json
      ? ts.parseJsonText(file, text)
      : ts.createSourceFile(file, text, options.target, true);
    function report(node, reason, action) {
      const { line, character } = source.getLineAndCharacterOfPosition(
        typeof node === 'number' ? node : node.getStart(source)
      );

      return { file, line: line + 1, column: character + 1, reason, action };
    }
    const refuse = (node, reason, action) => result.unresolved.push(report(node, reason, action));
    function change(node, after, reason) {
      const before = node.getText(source);
      if (before === after) return;
      edits.push({ ...report(node, reason, `Replace ${before} with ${after}`), before, after });
      replacements.push({ start: node.getStart(source), end: node.end, after });
    }
    if (json) {
      if (from === 'v2') {
        refuse(
          0,
          'V2 CLI selectors and authorization differ',
          'Compare the old plan and select a v3 filter with --plan.'
        );
        continue;
      }
      reviseArguments({ source, from, revision, change, refuse });
    } else {
      const host = ts.createCompilerHost(options);
      host.getSourceFile = name => (name === file ? source : undefined);
      const program = ts.createProgram([file], options, host);
      const errors = [
        ...program.getSyntacticDiagnostics(source),
        ...program.getSemanticDiagnostics(source).filter(({ code }) => [2300, 2440, 2451].includes(code))
      ];
      for (const error of errors) {
        refuse(
          error.start ?? 0,
          ts.flattenDiagnosticMessageText(error.messageText, ' '),
          'Resolve the conflicting binding or invalid syntax first.'
        );
      }
      if (errors.length) continue;
      const checker = program.getTypeChecker();
      if (from === 'v2') {
        if (/\.acp-evals\.(?:mjs|js|ts)$/.test(file)) continue;
        const target = file.replace(/\.eval\.(mjs|js|ts)$/, '.acp-evals.$1');
        const upgraded = upgradeSuite({
          source,
          checker,
          agents,
          cwd,
          dir: dirname(resolve(cwd, file)),
          refuse,
          report,
          edits
        });
        if (!upgraded) continue;
        if (target === file) {
          refuse(0, 'Unexpected v2 filename', 'Use a .eval.mjs, .eval.js or .eval.ts entry.');
          continue;
        }
        pending.set(target, {
          text: upgraded,
          edits: [
            ...edits,
            report(
              0,
              'V3 discovers default suite exports',
              `Create ${target}. Compare both offline plans, staged inputs and checks before any new recording. V2 recordings cannot replay.`
            )
          ]
        });
        continue;
      }
      reviseApi({ source, checker, from, revision, change, refuse });
    }
    if (!edits.length) continue;
    let output = text;
    for (const { start, end, after } of replacements.sort((a, b) => b.start - a.start)) {
      output = output.slice(0, start) + after + output.slice(end);
    }
    pending.set(file, { text: output, original: text, mode, edits });
  }

  if (agents.size && pending.size) {
    const file = 'acp-evals.config.mjs';
    const config = JSON.stringify({ agents: Object.fromEntries(agents) }, null, 2);
    pending.set(file, {
      text: `import { defineConfig } from 'acp-evals';\n\nexport default defineConfig(${config});\n`,
      edits: [
        {
          file,
          line: 1,
          column: 1,
          reason: 'V3 resolves agent aliases in project config',
          action: 'Create project config. Verify commands, ACP overrides, models and limits before live runs.'
        }
      ]
    });
    for (const other of ['acp-evals.config.js', 'acp-evals.config.ts']) {
      if (await project.exists(other))
        result.unresolved.push({
          file: other,
          line: 1,
          column: 1,
          reason: 'Existing project config',
          action: 'Merge the migrated aliases manually in one config.'
        });
    }
  }

  for (const [file, { text, original, edits }] of pending) {
    const location = { file, line: 1, column: 1 };
    if (file.endsWith('.json')) JSON.parse(text);
    else {
      const parsed = ts.transpileModule(text, {
        fileName: file,
        compilerOptions: { target: options.target },
        reportDiagnostics: true
      });
      if (parsed.diagnostics.length) {
        result.unresolved.push({
          ...location,
          reason: ts.flattenDiagnosticMessageText(parsed.diagnostics[0].messageText, ' '),
          action: 'Review the generated syntax before migrating.'
        });
        continue;
      }
    }
    let existing;
    try {
      if (original !== undefined || (await project.exists(file))) existing = await project.readBytes(file);
    } catch (error) {
      result.unresolved.push({
        ...location,
        reason: error.message,
        action: 'Review the destination and rerun the dry run.'
      });
      continue;
    }
    if (existing?.equals(Buffer.from(text))) {
      pending.delete(file);
      continue;
    }
    if (original === undefined && existing) {
      result.unresolved.push({
        ...location,
        reason: 'Destination already exists',
        action: 'Merge the changes without overwriting it.'
      });
      continue;
    }
    if (original !== undefined && !existing?.equals(Buffer.from(original))) {
      result.unresolved.push({
        ...location,
        reason: 'Source changed during migration',
        action: 'Review the source and rerun the dry run.'
      });
      continue;
    }
    result.edits.push(...edits);
  }
  if (write && !result.unresolved.length) {
    for (const [file, { text, original, mode }] of pending) {
      if (original === undefined) await project.create(file, text);
      else await project.write(file, text, { mode });
      result.written.push(file);
    }
  }

  return result;
}
