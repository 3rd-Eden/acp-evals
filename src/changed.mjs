import { readFile, realpath } from 'node:fs/promises';
import { join, posix, relative, resolve, sep } from 'node:path';
import { execa } from 'execa';
import ts from 'typescript';
import { parseDocument } from 'yaml';
import { registrationImports } from './registration-imports.mjs';
import { dataReads } from './data-reads.mjs';
import { assertPath } from './snapshots.mjs';
import {
  configPattern,
  ignored,
  reserved,
  selectedResource,
  skillResource,
  suitePattern
} from './input-paths.mjs';

function excluded(file, cwd, inState) {
  return (
    file.split('/').some(part => ignored.has(part)) || file.startsWith('plan/') || inState(join(cwd, file))
  );
}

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
  const run = execa({ cwd, stripFinalNewline: false, env: { GIT_OPTIONAL_LOCKS: '0' } });
  const git = async (...args) => (await run('git', args)).stdout;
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
  const files = new Set(inventory.split('\0').filter(Boolean));
  const skills = new Map();
  for (const file of files) {
    if (excluded(file, cwd, inState)) files.delete(file);
    else if (posix.basename(file) === 'SKILL.md' && !/[\r\n]/.test(prefix + file))
      skills.set(file, undefined);
  }

  // Batch skill reads for name lookup and explicit links, leaving other blobs lazy.
  if (paths.size && skills.size) {
    const input = Array.from(skills.keys(), file => `${base}:${prefix}${file}\n`).join('');
    const { stdout } = await run('git', ['cat-file', '--batch'], { input, encoding: 'buffer' });
    const bytes = Buffer.from(stdout.buffer, stdout.byteOffset, stdout.byteLength);
    let offset = 0;
    for (const file of skills.keys()) {
      const header = bytes.indexOf(10, offset);
      const blob = /^\w+ blob (\d+)$/.exec(bytes.toString('ascii', offset, header));
      if (!blob) throw new Error(`Missing historical skill: ${file}`);
      const end = header + 1 + Number(blob[1]);
      if (bytes[end] !== 10) throw new Error(`Incomplete historical skill: ${file}`);
      skills.set(file, bytes.toString('utf8', header + 1, end));
      offset = end + 1;
    }
  }
  const history = { files, read: file => skills.get(file) ?? git('show', `${base}:${prefix}${file}`) };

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
async function inventory(files, read, paths, { privateInputs, cwd, configPath, config }, configText) {
  const caches = { module: new Map(), instruction: new Map(), hidden: new Map() };
  const skills = [...files].filter(path => posix.basename(path) === 'SKILL.md');
  const names = new Map();
  const markdown = new Map();
  for (const skill of skills) {
    // Private copies remain available by path. Only public skills contribute names.
    const directories = skill.split('/').slice(0, -1);
    if (privateInputs.has(skill) || !directories.every(skillResource)) continue;
    if (directories.some((_, i) => files.has(posix.join(...directories.slice(0, i), 'SKILL.md')))) continue;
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

  return async function edges(path, role, inline = undefined) {
    const cache = caches[role];
    const hidden = role === 'hidden';
    if (inline === undefined && cache.has(path)) return cache.get(path);
    const result = {
      data: new Set(),
      workingFiles: new Set(),
      links: new Set(),
      registered: [],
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
    if (role !== 'instruction' && /\.[cm]?[jt]sx?$/.test(path)) {
      const source = ts.createSourceFile(path, await read(path), ts.ScriptTarget.Latest, true);
      const scoped =
        role === 'module' && path === configPath && source.text === configText
          ? registrationImports(source, config)
          : undefined;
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
            const reason = `unresolved import ${spec} in ${path}`;
            if (!spec.startsWith('./') || /[%?#]/.test(spec)) result.fallback.push(reason);
            else result.mounted.push({ file: spec.slice(2), reason });
          } else if (spec.startsWith('.')) {
            const literal = spec.split(/[?#]/)[0];
            const exact = posix.join(dir, literal);
            const { resolvedModule } = ts.resolveModuleName(
              literal,
              path,
              { allowJs: true, moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true },
              { fileExists: file => files.has(file), readFile: () => undefined }
            );
            const ids = scoped?.get(node);
            const targets = new Set();
            if (files.has(exact)) targets.add(exact);
            if (resolvedModule) targets.add(resolvedModule.resolvedFileName);
            if (!targets.size) result.fallback.push(`unresolved import ${spec} in ${path}`);
            for (const target of targets) {
              if (ids) result.registered.push({ target, ids });
              else result.links.add(target);
            }
          } else if (spec.startsWith('#') || spec.startsWith('file:') || spec.startsWith('/')) {
            result.fallback.push(`unresolved import ${spec} in ${path}`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
      if (fsImports.length) dataReads(source, fsImports, cwd, hidden, result);
      if (hidden) {
        const reason = `unresolved file read in ${path}`;
        for (const file of result.data) result.mounted.push({ file, reason });
        for (const file of result.workingFiles) {
          if (posix.isAbsolute(file)) result.fallback.push(reason);
          else result.mounted.push({ file, reason, relativeToCwd: true });
        }
      }
    } else if (role === 'instruction') {
      const text = inline ?? markdown.get(path) ?? (await read(path));
      // A code span can name a skill or contain an example command with placeholder arguments.
      const links = /\]\(([^\s)#]+)(?:#[^)]*)?\)|`([^`\n]+)`|(?:^|\s)([\w./-]+\/SKILL\.md)\b/gm;
      for (const [, link, code, bare] of text.matchAll(links)) {
        if (code && !/^[\w./-]+\/SKILL\.md$/.test(code)) {
          for (const [, argument] of code.matchAll(/(?:^|\s)([\w./-]+\/SKILL\.md)\b/g)) {
            const file = posix.join(dir, argument);
            if (files.has(file)) result.links.add(file);
          }
          continue;
        }
        const href = link ?? code ?? bare;
        if (href.includes('://')) continue;
        const target = posix.join(dir, href);
        const skill = posix.join(target, 'SKILL.md');
        if (files.has(target)) {
          if (posix.basename(target) === 'SKILL.md') result.links.add(target);
          // Files in this skill are covered by resource selection below, including private exclusions.
          else if (
            paths.has(target) &&
            (posix.basename(path) !== 'SKILL.md' || posix.relative(dir, target).startsWith('../')) &&
            href.split('/').every(skillResource) &&
            !privateInputs.has(target)
          )
            result.data.add(target);
        } else if (files.has(skill)) result.links.add(skill);
        else if (target.endsWith('SKILL.md')) {
          const name = posix.dirname(href);
          const matches = !link && names.get(name);
          if (!matches) result.unresolved.push(href);
          else {
            if (matches.length > 1) result.fallback.push(`ambiguous skill ${name} in ${path}`);
            for (const match of matches) result.links.add(match);
          }
        }
      }
      for (const target of result.links) result.listed.add(target);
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
    if (role === 'instruction' && inline === undefined && posix.basename(path) === 'SKILL.md') {
      const prefix = dir === '.' ? '' : dir + '/';
      for (const file of paths) {
        if (!files.has(file) || !file.startsWith(prefix) || file === path) continue;
        const parts = file.slice(prefix.length).split('/');
        if (parts.some(name => !skillResource(name))) continue;
        if (parts.some((_, i) => privateInputs.has(prefix + parts.slice(0, i + 1).join('/')))) continue;
        if (
          skills.some(
            other => other !== path && file.startsWith(posix.dirname(other) + '/') && other.startsWith(prefix)
          )
        )
          continue;
        result.data.add(file);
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
  for (const file of paths) {
    if (excluded(file, cwd, inState)) paths.delete(file);
  }
  const changes = [...paths].sort();
  const scanImports = changes.length > 0;
  const read = path => readFile(join(cwd, path), 'utf8');
  // Only an identical historical config can use the current registry positions.
  const configText = scanImports && configPath ? await read(configPath) : undefined;
  const current = await inventory(files, read, paths, project, configText);
  const old =
    scanImports && history && (await inventory(history.files, history.read, paths, project, configText));
  let agents;
  if (configPath && paths.has(configPath)) {
    if (history?.files.has(configPath)) agents = agentEdits(await history.read(configPath), configText);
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
  for (const [trial, input] of inputs) {
    const { source, fixtures, promptFiles, resources, excludedResources, generatedResources } = input;
    const fallback = new Set(global);
    const dir = posix.dirname(source);
    const prefix = dir === '.' ? '' : dir + '/';
    // Keep the shared source graph intact. A link or import cannot opt an omitted sibling back in.
    function visible(file, chain) {
      if (!trial.skillRoot || !chain.includes(source) || file === source || !file.startsWith(prefix))
        return true;
      if (selectedResource(file, excludedResources)) return false;
      if (!resources) return true;
      const path = file.slice(prefix.length);

      return (
        selectedResource(path, resources) &&
        path.split('/').every(name => !name.startsWith('.') && skillResource(name))
      );
    }
    const roots = { module: new Map(), hidden: new Map(), instruction: new Map() };
    const reported = new Set();
    function record(file, chain) {
      if (!paths.has(file) || reported.has(file)) return;
      if (file === configPath && agents && !agents.has(trial.agent.id)) return;
      reported.add(file);
      unassigned.delete(file);
      trial.reasons.push([...chain, trial.scenario.id].join(' → '));
    }
    function direct(file, role = 'data', via = undefined) {
      const chain = via ? [file, via] : [file];
      record(file, chain);
      if (role !== 'data' && !roots[role].has(file)) roots[role].set(file, chain);
    }
    if (scanImports) {
      direct(trial.suite, 'module');
      if (configPath) direct(configPath, 'module');
    }
    if (trial.condition !== 'absent') {
      direct(source, 'instruction');
      for (const file of generatedResources ?? []) direct(file, 'data', source);
    }
    if (scanImports) for (const file of promptFiles) direct(file);
    const verifiers = new Map();
    const finalFiles = new Set();
    if (scanImports) {
      for (const { policy, verifier } of trial.rules) {
        if (policy.file) finalFiles.add(policy.file);
        const request = verifier?.request;
        if (!request?.hidden) continue;
        const path = relative(cwd, request.hidden).split(sep).join('/');
        if (!verifiers.has(path)) verifiers.set(path, new Set());
        verifiers.get(path).add(request);
        direct(path, 'hidden', verifier.id);
      }
    }
    const visibleSkills = new Set();
    const mountedPaths = new Map();
    const instructions = new Map();
    for (const { path, target, file, tree, literal } of fixtures) {
      if (literal) {
        if (['AGENTS.md', 'SKILL.md'].includes(posix.basename(target))) {
          const key = posix.join(posix.dirname(trial.suite), target);
          instructions.set(key, literal.text);
          mountedPaths.set(key, target);
          direct(key, 'instruction', trial.suite);
        }
        continue;
      }
      if (file) {
        if (paths.has(path)) direct(path, 'data', target);
      } else {
        const prefix = path ? path + '/' : '';
        for (const changed of paths) {
          if (changed.startsWith(prefix) && !changed.slice(prefix.length).split('/').some(reserved))
            direct(changed, 'data', path);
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
        direct(original, 'instruction', mounted);
        if (posix.basename(original) !== name || !files.has(original))
          instructions.set(original, Buffer.from(tree.bodies[entry.path], 'base64').toString('utf8'));
      }
    }
    for (let dir = posix.dirname(source); dir !== '.' && dir !== '/'; dir = posix.dirname(dir)) {
      const path = posix.join(dir, 'AGENTS.md');
      if (paths.has(path) && source !== path) direct(path);
    }
    if (paths.has('AGENTS.md') && source !== 'AGENTS.md') direct('AGENTS.md');
    // A module may also be staged as data. Walk each role and revision independently so
    // a new import cannot pull an unrelated historical file into the runner's graph.
    for (const load of old ? [current, old] : [current]) {
      for (const [role, entries] of Object.entries(roots)) {
        const links = new Map(entries);
        for (const [path, chain] of links) {
          const inline = role === 'instruction' && load === current ? instructions.get(path) : undefined;
          const edges = await load(path, role, inline);
          if (scanImports) {
            for (const reason of edges.fallback) fallback.add(reason);
            if (role === 'hidden') {
              // A shared check can run on different copies. Each request must account for every input.
              for (const { base, cwd: dir = '.', overlay = [] } of verifiers.get(path)) {
                for (const mount of edges.mounted) {
                  const file = mount.relativeToCwd ? posix.join(dir, mount.file) : mount.file;
                  if (!inState(join(cwd, file))) {
                    if (Object.hasOwn(trial.original.bodies, file)) continue;
                    const declared =
                      (base === 'final' && finalFiles.has(file)) || overlay.some(item => item.to === file);
                    if (declared && !project.privateInputs.has(file) && !file.split('/').some(reserved))
                      continue;
                  }
                  fallback.add(mount.reason);
                }
              }
            } else {
              // File contents are opaque data. Never traverse them as code or instructions.
              for (const file of edges.data) {
                if (!visible(file, chain)) continue;
                if (!files.has(file) && !history?.files.has(file))
                  fallback.add(`unresolved file read in ${path}`);
                else if (paths.has(file)) record(file, [file, ...chain]);
              }
            }
            for (const link of edges.unresolved) {
              const mounted = mountedPaths.get(path) ?? posix.basename(path);
              const resolved = posix.join(posix.dirname(mounted), link);
              if (!Object.hasOwn(trial.original.bodies, resolved))
                fallback.add(`unresolved skill link in ${path}`);
            }
          }
          const targets = edges.registered.length ? new Set(edges.links) : edges.links;
          for (const { target, ids } of edges.registered) {
            if (ids.some(id => input.registrations.has(id))) targets.add(target);
          }
          for (const target of targets) {
            if (!visible(target, chain)) continue;
            if (!links.has(target)) {
              const next = [target, ...chain];
              links.set(target, next);
              record(target, next);
            }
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
