import { readFile, realpath } from 'node:fs/promises';
import { join, posix, relative, resolve, sep } from 'node:path';
import { execa } from 'execa';
import ts from 'typescript';
import { parseDocument } from 'yaml';
import { dataReads } from './data-reads.mjs';
import { assertPath } from './snapshots.mjs';
import { configPattern, ignored, suitePattern } from './discover.mjs';
import { reserved, skillResource } from './stage.mjs';

/** Read current paths and the comparison revision without checking out or importing historical files. */
async function query({ cwd, inState }, { since, filesFrom }) {
  const paths = new Set();
  if (filesFrom !== undefined) {
    const input = resolve(cwd, filesFrom);
    if (inState(input) || inState(await realpath(input)))
      throw new Error('Cannot read change list from private state');
    const list = await readFile(input, 'utf8');
    for (const line of list.split(/\r?\n/)) if (line) paths.add(assertPath(line));
    if (!paths.size) return { paths };
  }
  const git = async (...args) =>
    (
      await execa('git', args, {
        cwd,
        stripFinalNewline: false,
        env: { GIT_OPTIONAL_LOCKS: '0' }
      })
    ).stdout;
  let base;
  let prefix;
  try {
    prefix = (await git('rev-parse', '--show-prefix')).trimEnd();
    base = since
      ? (await git('merge-base', 'HEAD', '--', since)).trim()
      : (await git('rev-parse', '--verify', 'HEAD')).trim();
  } catch (error) {
    if (filesFrom !== undefined) return { paths };
    throw new Error(`Git change query failed. Supply --files-from or a valid revision: ${error.message}`, {
      cause: error
    });
  }
  if (filesFrom !== undefined && prefix) {
    for (const file of [...paths]) {
      paths.delete(file);
      if (file.startsWith(prefix)) paths.add(file.slice(prefix.length));
    }
  }
  if (filesFrom === undefined) {
    const diff = ['diff', '--no-ext-diff', '--name-only', '--no-renames', '--relative', '-z'];
    for (const text of await Promise.all([
      git(...diff, '--cached', base, '--', '.'),
      git(...diff, '--', '.'),
      git('ls-files', '--others', '--exclude-standard', '-z', '--', '.')
    ])) {
      for (const file of text.split('\0')) if (file) paths.add(assertPath(file));
    }
  }
  const inventory = await git('ls-tree', '-r', '-z', '--name-only', base, '--', '.');
  const history = {
    files: new Set(inventory.split('\0').filter(Boolean)),
    read: file => git('show', `${base}:${prefix}${file}`)
  };

  return { paths, history };
}

/** Limit a config edit to aliases only when all other source is unchanged. */
function agentEdits(before, after) {
  function aliases(text) {
    const source = ts.createSourceFile('config.ts', text, ts.ScriptTarget.Latest);
    const rows = new Map();
    let rest;
    for (const node of source.statements) {
      if (!ts.isExportAssignment(node)) continue;
      const value = node.expression;
      const config = ts.isCallExpression(value) ? value.arguments[0] : value;
      if (!config || !ts.isObjectLiteralExpression(config)) return;
      const property = config.properties.find(
        item => item.name && 'text' in item.name && item.name.text === 'agents'
      );
      if (
        !property ||
        !ts.isPropertyAssignment(property) ||
        !ts.isObjectLiteralExpression(property.initializer)
      )
        return;
      const agents = property.initializer;
      for (const item of agents.properties) {
        if (
          !ts.isPropertyAssignment(item) ||
          !('text' in item.name) ||
          !item.name.text ||
          rows.has(item.name.text)
        )
          return;
        rows.set(item.name.text, item.initializer.getText(source));
      }
      rest = text.slice(0, agents.pos) + text.slice(agents.end);
    }
    if (rest !== undefined) return { rows, rest };
  }
  const old = aliases(before);
  const current = aliases(after);
  if (!old || !current || old.rest !== current.rest || old.rows.size !== current.rows.size) return;
  const changed = new Set();
  for (const [id, value] of current.rows) {
    if (!old.rows.has(id)) return;
    if (old.rows.get(id) !== value) changed.add(id);
  }
  if (changed.size) return changed;
}

/** Build module and instruction edges from source alone. A path in the graph never grants staging permission. */
async function inventory(files, read, scanImports, { privateInputs, cwd }) {
  const modules = new Map();
  const verifiers = new Map();
  const skills = [...files].filter(path => posix.basename(path) === 'SKILL.md');
  const names = new Map();
  const markdown = new Map();
  for (const skill of skills) {
    const text = await read(skill);
    markdown.set(skill, text);
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    const declared = header && parseDocument(header[1]).get('name');
    for (const name of new Set([posix.basename(posix.dirname(skill)), declared])) {
      if (!name) continue;
      if (!names.has(name)) names.set(name, []);
      names.get(name).push(skill);
    }
  }

  return async function edges(path, inline = undefined, hidden = false) {
    const cache = hidden ? verifiers : modules;
    if (inline === undefined && cache.has(path)) return cache.get(path);
    const result = {
      data: new Set(),
      workingFiles: new Set(),
      links: new Set(),
      listed: new Set(),
      unresolved: [],
      mounted: [],
      fallback: []
    };
    if (inline === undefined) {
      cache.set(path, result);
      if (!files.has(path)) return result;
    }
    const dir = posix.dirname(path);
    if (inline === undefined && scanImports && /\.[cm]?[jt]sx?$/.test(path)) {
      const source = ts.createSourceFile(path, await read(path), ts.ScriptTarget.Latest, true);
      const fsImports = [];
      function visit(node) {
        let specifier;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
        if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
        ) {
          specifier = node.arguments[0];
          if (!specifier || !ts.isStringLiteralLike(specifier))
            result.fallback.push(`dynamic import in ${path}`);
        }
        if (specifier && ts.isStringLiteralLike(specifier)) {
          const spec = specifier.text;
          if (/^(?:node:)?fs(?:\/promises)?$/.test(spec)) fsImports.push(node);
          if (hidden && spec.startsWith('.')) {
            // The verifier runs beside the staged files, independent of its host directory.
            result.mounted.push(spec);
          } else if (spec.startsWith('.')) {
            const literal = spec.split(/[?#]/)[0];
            const exact = posix.join(dir, literal);
            const { resolvedModule } = ts.resolveModuleName(
              literal,
              path,
              { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true },
              { fileExists: file => files.has(file), readFile: () => undefined }
            );
            if (files.has(exact)) result.links.add(exact);
            if (resolvedModule) result.links.add(resolvedModule.resolvedFileName);
            else if (!files.has(exact)) result.fallback.push(`unresolved import ${spec} in ${path}`);
          } else if (spec.startsWith('#') || spec.startsWith('file:') || spec.startsWith('/')) {
            result.fallback.push(`unresolved import ${spec} in ${path}`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
      if (fsImports.length) dataReads(source, fsImports, cwd, hidden, result);
    } else if (inline !== undefined || /\.md$/i.test(path)) {
      const text = inline ?? markdown.get(path) ?? (await read(path));
      for (const link of text.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)|(?:^|[\s`])([\w./-]+\/SKILL\.md)\b/gm)) {
        const href = link[1] ?? link[2];
        if (href.includes('://')) continue;
        const target = posix.join(dir, href);
        const skill = posix.join(target, 'SKILL.md');
        if (files.has(target)) result.links.add(target);
        else if (files.has(skill)) result.links.add(skill);
        else if (target.endsWith('SKILL.md')) result.unresolved.push(href);
      }
      for (const target of result.links) {
        if (posix.basename(target) === 'SKILL.md') result.listed.add(target);
      }
      // AGENTS lists can be plain text. Ordinary prose in skill resources isn't a listing.
      const listed = new Set();
      for (const [, name] of text.matchAll(/(?:`|\$|^\s*[-*|]\s*)([\w.-]+)(?=`|\s|$|:)/gm)) listed.add(name);
      const namesInScope =
        inline !== undefined || posix.basename(path) === 'AGENTS.md'
          ? (text.match(/[\w.-]+/g) ?? [])
          : listed;
      for (const word of namesInScope) {
        const name = word.replace(/\.$/, '');
        const matches = names.get(name);
        if (!matches) continue;
        if (matches.length > 1) result.fallback.push(`ambiguous skill ${name} in ${path}`);
        for (const target of matches) {
          result.links.add(target);
          if (listed.has(name)) result.listed.add(target);
        }
      }
    }
    if (inline === undefined && posix.basename(path) === 'SKILL.md') {
      const prefix = dir === '.' ? '' : dir + '/';
      for (const file of files) {
        if (!file.startsWith(prefix) || file === path) continue;
        const parts = file.slice(prefix.length).split('/');
        if (parts.some(name => !skillResource(name))) continue;
        if (parts.some((_, i) => privateInputs.has(prefix + parts.slice(0, i + 1).join('/')))) continue;
        if (
          skills.some(
            other => other !== path && file.startsWith(posix.dirname(other) + '/') && other.startsWith(prefix)
          )
        )
          continue;
        result.links.add(file);
      }
    }

    return result;
  };
}

/** Attach change explanations before focus or explicit filters reduce the selected trial set. */
export async function affected(project, inputs, diagnostics, options) {
  const { paths, history } = options
    ? await query(project, options)
    : { paths: new Set(), history: undefined };
  const { cwd, configPath, paths: files, inState } = project;
  for (const set of history ? [paths, history.files] : [paths]) {
    for (const file of set) {
      if (
        file.split('/').some(part => ignored.has(part)) ||
        file.startsWith('plan/') ||
        inState(join(cwd, file))
      )
        set.delete(file);
    }
  }
  const changes = [...paths].sort();
  const scanImports = changes.length > 0;
  const read = path => readFile(join(cwd, path), 'utf8');
  const current = await inventory(files, read, scanImports, project);
  const old = scanImports && history && (await inventory(history.files, history.read, true, project));
  let agents;
  if (configPath && paths.has(configPath)) {
    if (history?.files.has(configPath))
      agents = agentEdits(await history.read(configPath), await read(configPath));
    if (!agents) diagnostics.add('Shared or unresolved config edit. Selecting every configuration.');
  }
  if (scanImports && !history)
    diagnostics.add('No Git history for path list. Using current dependencies and conservative fallbacks.');
  const global = [];
  const unassigned = new Set(changes.filter(path => !history && !files.has(path)));
  for (const file of paths) {
    if (suitePattern.test(file) && !files.has(file)) global.push(`deleted suite ${file}`);
    if (configPattern.test(file) && file !== configPath) global.push(`removed config ${file}`);
  }
  for (const [trial, { source, fixtures, promptFiles }] of inputs) {
    const fallback = new Set(global);
    const links = new Map();
    function direct(file, via = undefined) {
      if (file && !links.has(file)) links.set(file, via ? [file, via] : [file]);
    }
    if (scanImports) {
      direct(trial.suite);
      direct(configPath);
    }
    if (trial.condition !== 'absent') direct(source);
    if (scanImports) for (const file of promptFiles) direct(file);
    const verifiers = new Map();
    for (const rule of trial.rules) {
      const hidden = rule.verifier?.request.hidden;
      if (!scanImports || !hidden) continue;
      const path = relative(cwd, hidden).split(sep).join('/');
      if (!verifiers.has(path)) verifiers.set(path, new Set());
      verifiers.get(path).add(rule.verifier.request.cwd ?? '.');
      direct(path, rule.verifier.id);
    }
    const visibleSkills = new Set();
    const mountedPaths = new Map();
    const instructions = new Map();
    for (const { path, target, file, tree, literal } of fixtures) {
      if (literal) {
        if (posix.basename(target) === 'AGENTS.md') {
          const key = posix.join(posix.dirname(trial.suite), target);
          instructions.set(key, literal.text);
          mountedPaths.set(key, target);
          direct(key, trial.suite);
        }
        continue;
      }
      if (file) {
        if (paths.has(path)) direct(path, target);
      } else {
        const prefix = path ? path + '/' : '';
        for (const changed of paths) {
          if (changed.startsWith(prefix) && !changed.slice(prefix.length).split('/').some(reserved))
            direct(changed, path);
        }
      }
      for (const entry of tree.entries) {
        if (entry.kind !== 'file') continue;
        const mounted = file ? target : posix.join(target, entry.path);
        const original = file ? path : posix.join(path, entry.path);
        const name = posix.basename(mounted);
        if (name !== 'AGENTS.md' && name !== 'SKILL.md') continue;
        if (name === 'SKILL.md') visibleSkills.add(original);
        mountedPaths.set(original, mounted);
        direct(original, mounted);
        if (posix.basename(original) !== name || !files.has(original))
          instructions.set(original, Buffer.from(tree.bodies[entry.path], 'base64').toString('utf8'));
      }
    }
    for (let dir = posix.dirname(source); dir !== '.' && dir !== '/'; dir = posix.dirname(dir)) {
      const path = posix.join(dir, 'AGENTS.md');
      if (paths.has(path) && source !== path) direct(path);
    }
    if (paths.has('AGENTS.md') && source !== 'AGENTS.md') direct('AGENTS.md');
    const data = new Set();
    for (const [path, chain] of links) {
      if (paths.has(path) && (path !== configPath || !agents || agents.has(trial.agent.id))) {
        unassigned.delete(path);
        trial.reasons.push([...chain, trial.scenario.id].join(' → '));
      }
      for (const load of old ? [current, old] : [current]) {
        const inline = load === current ? instructions.get(path) : undefined;
        const edges = await load(path, inline, verifiers.has(path));
        if (scanImports) {
          for (const reason of edges.fallback) fallback.add(reason);
          for (const file of edges.workingFiles) {
            for (const dir of verifiers.get(path)) {
              if (posix.isAbsolute(file) || !Object.hasOwn(trial.original.bodies, posix.join(dir, file)))
                fallback.add(`unresolved file read in ${path}`);
            }
          }
          // File contents are opaque data. Never traverse them as code or instructions.
          for (const file of edges.data) {
            if (verifiers.has(path)) {
              if (!Object.hasOwn(trial.original.bodies, file))
                fallback.add(`unresolved file read in ${path}`);
            } else if (!files.has(file) && !history?.files.has(file)) {
              fallback.add(`unresolved file read in ${path}`);
            } else if (paths.has(file) && !data.has(file)) {
              data.add(file);
              unassigned.delete(file);
              trial.reasons.push([file, ...chain, trial.scenario.id].join(' → '));
            }
          }
          for (const spec of edges.mounted) {
            // Fixture and instruction edges already track each source. Only exact files prove a mount.
            const mounted = spec.slice(2);
            if (
              !spec.startsWith('./') ||
              /[%?#]/.test(spec) ||
              !Object.hasOwn(trial.original.bodies, mounted) ||
              inState(join(cwd, mounted))
            )
              fallback.add(`unresolved import ${spec} in ${path}`);
          }
          for (const link of edges.unresolved) {
            const mounted = mountedPaths.get(path) ?? posix.basename(path);
            const resolved = posix.join(posix.dirname(mounted), link);
            if (!Object.hasOwn(trial.original.bodies, resolved))
              fallback.add(`unresolved skill link in ${path}`);
          }
        }
        for (const target of edges.links) {
          if (!links.has(target)) links.set(target, [target, ...chain]);
          if (
            load === current &&
            !trial.agent.settings.isolated &&
            edges.listed.has(target) &&
            target !== source &&
            !visibleSkills.has(target)
          ) {
            trial.uncertain = `External skill availability unconfirmed: ${target}`;
            diagnostics.add(trial.uncertain);
          }
        }
      }
    }
    for (const reason of fallback) {
      diagnostics.add(`Conservative selection: ${reason}`);
      trial.reasons.push(`Conservative selection: ${reason}`);
    }
  }
  for (const file of unassigned) {
    const reason = `Conservative selection: no historical mapping for ${file}`;
    diagnostics.add(reason);
    for (const trial of inputs.keys()) trial.reasons.push(reason);
  }

  return changes;
}
