import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { root } from '@openclaw/fs-safe';
import { isPathInside, isUnsafeDeviceReadPath, splitSafeRelativePath } from '@openclaw/fs-safe/path';

const suite = 'chapters.acp-evals.mjs';
const bundle = 'reel-e0f8.acp-bundle';
const files = [
  suite,
  bundle,
  'reel-e0f8.json',
  'fixtures/takes.csv',
  'skills/chapters/SKILL.md',
  'reel.config.mjs'
];

/** Copy only the offline chapters project. Reject existing paths before writing any file. */
export async function copyDemo(name) {
  const packageDir = resolve(import.meta.dirname, '..');
  const [directory, nested] = splitSafeRelativePath(name);
  // Use one direct child so mkdir can claim it exclusively. Keep the printed command safe to paste.
  if (
    !directory ||
    nested ||
    !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_. -]*$/u.test(directory) ||
    /[ .]$/.test(directory) ||
    isUnsafeDeviceReadPath(directory, { platform: 'win32' })
  ) {
    throw new Error('Give --copy one new directory name here, such as regrade.');
  }
  if (isPathInside(packageDir, process.cwd())) {
    throw new Error('Run demo --copy from your project outside the acp-evals package.');
  }

  const source = await root(packageDir, { hardlinks: 'reject', symlinks: 'reject' });
  const target = await root(process.cwd(), { mutationSymlinks: 'reject', mkdir: true });
  const contents = await Promise.all(files.map(file => source.readBytes('examples/replay/' + file)));
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error(`${directory} already exists. Choose a new directory for --copy.`);
  }
  for (const [index, file] of files.entries()) {
    const path = file === 'reel.config.mjs' ? 'acp-evals.config.mjs' : file;
    await target.create(`${directory}/${path}`, contents[index]);
  }

  const argument = directory.includes(' ') ? `"${directory}"` : directory;

  return {
    directory,
    suite: `${directory}/${suite}`,
    command: `npx acp-evals --cwd ${argument} --from ${bundle}`
  };
}
