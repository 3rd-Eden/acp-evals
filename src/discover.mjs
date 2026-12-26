import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { createRequire, findSourceMap } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { walkSync } from '@nodelib/fs.walk';
import { isPathInside } from '@openclaw/fs-safe/path';
import { register } from 'tsx/esm/api';
import { register as registerCommonJS } from 'tsx/cjs/api';
import { z } from 'zod';
import { configPattern, ignored, suitePattern } from './input-paths.mjs';
import * as definitions from './definitions.mjs';

/** URLs retain the defining module's base. Other paths belong to the declaring suite or config. */
export function sourcePath(dir, source) {
  return resolve(dir, source instanceof URL ? fileURLToPath(source) : source);
}

/** Load trusted project defaults without importing suites or touching a provider. */
export async function loadConfig(cwd = process.cwd()) {
  return (await discover(cwd, { configOnly: true })).config;
}

/** Collect trusted default exports in a fresh import namespace for each plan. */
export async function discover(directory, { configOnly = false, root = '.acp-evals' } = {}) {
  const cwd = await realpath(directory);
  let state = resolve(directory, root);
  try {
    state = await realpath(state);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = resolve(cwd, relative(directory, state));
  }
  const inState = path => isPathInside(state, path);
  if (inState(cwd)) throw new Error('Project directory cannot be inside private state');
  const configs = (await readdir(cwd)).filter(name => configPattern.test(name));
  if (configs.length > 1) throw new Error(`Choose one acp-evals config: ${configs.join(', ')}`);
  const [configPath] = configs;
  const paths = new Set();
  const nestedProjects = [];
  const suites = [];
  if (!configOnly) {
    for (const { path, name } of walkSync(cwd, {
      followSymbolicLinks: false,
      deepFilter: entry =>
        !ignored.has(entry.name) && entry.path !== join(cwd, 'plan') && !inState(entry.path),
      entryFilter: entry => entry.dirent.isFile() && !inState(entry.path)
    })) {
      const file = relative(cwd, path).split(sep).join('/');
      // Another config owns suite discovery, but its files can still be dependencies of this project.
      if (file !== name && configPattern.test(name)) nestedProjects.push(file.slice(0, -name.length));
      paths.add(file);
    }
  }

  const { cache } = createRequire(import.meta.url);
  const commonEntries = new Set();
  const namespace = randomUUID();
  const scope = register({ namespace });
  const common = registerCommonJS({ namespace });
  try {
    async function readDefault(path) {
      const file = join(cwd, path);
      const stat = await lstat(file);
      if (inState(file) || !stat.isFile() || stat.nlink !== 1)
        throw new Error(`Expected a regular project file outside private state: ${path}`);
      if (!cache[file]) commonEntries.add(file);
      const url = pathToFileURL(file).href;
      let loaded;
      try {
        loaded = await scope.import(url, import.meta.url);
      } catch (cause) {
        // Only show a location from the actual declaration file. ESM uses a
        // file URL, while a source-mapped JS or TS frame can use a native path.
        const frames = cause instanceof Error ? (cause.stack?.split('\n    at ').slice(1) ?? []) : [];
        const frame = frames.find(line => line.includes(url) || line.includes(file));
        // An older runtime can report generated coordinates for transformed code.
        const original =
          file.endsWith('.mjs') ||
          findSourceMap(file) ||
          (file.endsWith('.ts') && process.sourceMapsEnabled && !frame?.includes('?'));
        const location = original ? (frame?.match(/(:\d+:\d+)\)?$/u)?.[1] ?? '') : '';
        const module = new URL('./definitions.mjs', import.meta.url);
        const declaration = frames.find(
          line => line.includes(module.href) || line.includes(fileURLToPath(module))
        );
        const name = declaration?.split(' ')[0];
        const factory = name && Object.hasOwn(definitions, name) ? `${name}() · ` : '';
        const message =
          cause instanceof z.ZodError ? z.prettifyError(cause) : String(cause?.message ?? cause);
        throw new Error(`${path}${location} · ${factory}${message}`, { cause });
      }
      const value = loaded.default?.__esModule ? loaded.default.default : loaded.default;
      if (!value) throw new Error(`Missing default export in ${path}`);

      return value;
    }

    const config = definitions.defineConfig(configPath ? await readDefault(configPath) : {});
    for (const verifier of config.verifiers) {
      if ('request' in verifier && verifier.request.hidden) {
        verifier.request.hidden = sourcePath(cwd, verifier.request.hidden);
      }
    }
    for (const path of [...paths].sort()) {
      if (!suitePattern.test(path) || nestedProjects.some(prefix => path.startsWith(prefix))) continue;
      const value = await readDefault(path);
      const items = Array.isArray(value) ? value : [value];
      if (!items.length) throw new Error(`Empty suite array in ${path}`);
      const ids = new Set();
      for (const suite of items) {
        if (!['skill', 'instructions'].includes(suite?.kind) || !suite.scenarios?.length) {
          throw new Error(`Expected default export of skill() or instructions() in ${path}`);
        }
        // Validate the final exported values even if a helper edited a declaration after construction.
        const scenarios = suite.scenarios.map(item => ({
          ...item,
          options: definitions.scenarioOptions.parse(item.options)
        }));
        const options =
          suite.kind === 'skill' ? definitions.skillOptions.parse({ resources: suite.resources }) : {};
        suites.push({
          path,
          suite: { ...suite, ...options, scenarios },
          ids,
          fixtures: new Map(),
          fixtureInputs: new Set()
        });
      }
    }

    return { cwd, configPath, config, suites, paths, inState };
  } finally {
    // Node's CommonJS relative-resolution cache may retain imports from a retired tsx namespace.
    for (const key of Object.keys(cache)) {
      if (commonEntries.has(key) || key.endsWith('?namespace=' + namespace)) delete cache[key];
    }
    common.unregister();
    await scope.unregister();
  }
}
