import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Create an isolated project that imports this checkout through the package exports. */
export async function project(t, files) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'acp-evals-project-')));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'node_modules'));
  await symlink(
    fileURLToPath(new URL('../..', import.meta.url)),
    join(cwd, 'node_modules/acp-evals'),
    'junction'
  );
  async function write(path, text) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), text);
  }
  await Promise.all(Object.entries(files).map(([path, text]) => write(path, text)));

  return { cwd, write };
}

export const config = `import {defineConfig} from 'acp-evals'
export default defineConfig({agents:{
  luna: {command:'codex-acp', model:'model-a'},
  astra: {command:'codex-acp', model:'model-b',reasoning:'high',budget:{sessions:4}}
}})`;
