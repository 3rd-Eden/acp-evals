import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSecureFile } from '@openclaw/fs-safe/secure-file';
import { resolveSecureTempRoot } from '@openclaw/fs-safe/secure-temp-root';
import { withTempWorkspace } from '@openclaw/fs-safe/temp';
import { execa } from 'execa';
import { verifierRequest } from './definitions.mjs';
import { assertPath, materialize, validateSnapshot } from './snapshots.mjs';

// Pin the Node 24 Alpine index. Only the local daemon and this preinstalled image are trusted.
const image = 'node@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f';
// Docker Desktop can miss the short name. Keep the recorded image identity stable.
const dockerImage = 'docker.io/library/' + image;
const maxBuffer = 1024 * 1024;
const isolation = [
  '--pull=never',
  '--interactive',
  '--read-only',
  '--network=none',
  '--ipc=none',
  '--user=1000:1000',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--hostname=verifier',
  '--env=HOME=/tmp',
  '--log-driver=none',
  '--memory=256m',
  '--memory-swap=256m',
  '--cpus=1',
  '--pids-limit=64',
  '--ulimit=nofile=256:256',
  '--ulimit=fsize=8388608:8388608',
  '--ulimit=core=0:0',
  '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=16m,nr_inodes=4096'
];

// Keep hidden contents and the exact inputs behind the key private to this process.
const jobs = new WeakMap();

/**
 * Identify one verifier run without staging files or consulting Docker. Missing evidence is
 * unverified. Invalid requests, integrity failures and staging collisions reject preparation.
 */
export async function prepareVerification(request, recording) {
  const {
    base,
    command,
    timeoutMs,
    cwd = '.',
    hidden,
    overlay = [],
    stdin = ''
  } = verifierRequest.parse(request);
  if (command[0].startsWith('-') || command.some(arg => arg.includes('\0')))
    throw new Error('Invalid verifier command or argument');
  if (Buffer.byteLength(stdin) > maxBuffer || Buffer.byteLength(command.join('\0')) > 65536)
    throw new Error('Verifier stdin exceeds 1 MiB or command exceeds 64 KiB');

  let name;
  let buffer;
  if (hidden) {
    const filePath = hidden instanceof URL ? fileURLToPath(hidden) : hidden;
    name = assertPath(basename(filePath));
    try {
      ({ buffer } = await readSecureFile({
        filePath,
        permissions: { allowReadableByOthers: true },
        io: { maxBytes: 8 * 1024 * 1024, timeoutMs: 10000 }
      }));
    } catch (error) {
      if (error.code === 'not-found')
        return { status: 'unverified', reason: `Missing hidden verifier file ${name}` };
      throw error;
    }
  }

  const destinations = new Set(overlay.map(({ to }) => to));
  if (destinations.size !== overlay.length) throw new Error('Duplicate verifier overlay destination');
  for (const to of destinations) {
    if (to.split('/')[0] === name) throw new Error(`Hidden verifier file collision at ${name}`);
    for (let parent = posix.dirname(to); parent !== '.'; parent = posix.dirname(parent)) {
      if (destinations.has(parent)) throw new Error(`Verifier overlay collision at ${parent}`);
    }
  }

  const final = recording.evidence?.workspace;
  const source = base === 'original' ? recording.original : final;
  if (!source || (overlay.length && !final))
    return { status: 'unverified', reason: 'Missing verifier workspace' };

  validateSnapshot(source, { allowMissing: true });
  const entries = new Map(source.entries.map(entry => [entry.path, { ...entry }]));
  const bodies = Object.assign(Object.create(null), source.bodies);
  if (overlay.length) {
    if (source !== final) validateSnapshot(final, { allowMissing: true });
    const files = new Map(final.entries.map(entry => [entry.path, entry]));
    for (const { fromFinal, to } of overlay) {
      if (entries.has(to)) throw new Error(`Verifier overlay collision at ${to}`);
      const file = files.get(fromFinal);
      if (!file || (file.kind === 'file' && !Object.hasOwn(final.bodies, fromFinal)))
        return { status: 'unverified', reason: `Missing overlay file ${fromFinal}` };
      if (file.kind !== 'file') throw new Error(`Expected a regular overlay file at ${fromFinal}`);
      for (let parent = posix.dirname(to); parent !== '.'; parent = posix.dirname(parent)) {
        if (entries.has(parent)) {
          if (entries.get(parent).kind !== 'directory')
            throw new Error(`Verifier overlay collision at ${parent}`);
          break;
        }
        entries.set(parent, { kind: 'directory', path: parent });
      }
      entries.set(to, { ...file, path: to });
      bodies[to] = final.bodies[fromFinal];
    }
  }

  if (name) {
    if (entries.has(name)) throw new Error(`Hidden verifier file collision at ${name}`);
    const digest = createHash('sha256').update(buffer).digest('hex');
    entries.set(name, { kind: 'file', path: name, executable: false, digest });
    bodies[name] = buffer.toString('base64');
  }

  if (cwd !== '.' && entries.get(cwd)?.kind !== 'directory')
    throw new Error(`Expected a verifier directory at ${cwd}`);
  const manifest = [...entries.keys()].sort().map(path => entries.get(path));
  let bytes = 0;
  for (const { kind, path } of manifest) {
    if (kind !== 'file') continue;
    if (!Object.hasOwn(bodies, path))
      return { status: 'unverified', reason: `Missing recording body for ${path}` };
    bytes += Buffer.byteLength(bodies[path], 'base64');
  }
  if (manifest.length > 4096 || bytes > 32 * 1024 * 1024)
    throw new Error('Verifier workspace exceeds 4096 entries or 32 MiB');

  const inputs = {
    image,
    isolation,
    maxBuffer,
    base,
    cwd,
    command,
    stdin,
    timeoutMs,
    overlay,
    hidden: name,
    files: manifest.map(({ path, kind, executable, digest, target }) => [
      path,
      kind,
      executable,
      digest,
      target
    ])
  };
  const key = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
  const prepared = Object.freeze({ key });
  jobs.set(prepared, { tree: { entries: manifest, bodies }, cwd, command, stdin, timeoutMs });

  return prepared;
}

/**
 * Execute an authorized, locally prepared verifier in a disposable container. Only completed
 * processes yield receipts. Throw on cancellation, execution limits or infrastructure failure.
 * @param {{key: string}} prepared
 * @param {{signal?: AbortSignal}} [options]
 */
export async function runVerification(prepared, { signal } = {}) {
  const job = jobs.get(prepared);
  if (!job) throw new Error('Expected a locally prepared verifier');
  if (signal?.aborted) throw new DOMException('Verification cancelled', 'AbortError');
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    return { status: 'unverified', reason: 'Verification needs a local Unix Docker daemon' };

  // The system temp directory can be shared. Refuse an unsafe child instead of repairing its mode.
  const rootDir = resolveSecureTempRoot({
    fallbackPrefix: 'acp-verify',
    mkdirSync: fs.mkdirSync,
    descriptor: {
      ...fs,
      fchmodSync() {
        throw new Error('Verifier temporary directory must already have private permissions');
      }
    }
  });

  return withTempWorkspace({ rootDir, prefix: 'acp-verify-' }, async function verify({ dir }) {
    const docker = execa({
      cwd: dir,
      extendEnv: false,
      env: {
        PATH: '/usr/local/bin:/usr/bin:/bin',
        HOME: dir,
        DOCKER_CONFIG: dir,
        DOCKER_HOST: 'unix:///var/run/docker.sock'
      },
      timeout: 10000,
      killSignal: 'SIGKILL',
      verbose: 'none',
      maxBuffer,
      reject: false
    });
    const available = await docker('docker', ['image', 'inspect', '--format={{.Id}}', dockerImage], {
      cancelSignal: signal
    });
    if (signal?.aborted) throw new DOMException('Verification cancelled', 'AbortError');
    if (available.failed)
      return { status: 'unverified', reason: `Need local Docker with preinstalled ${image}` };

    const { tree, cwd, command, stdin, timeoutMs } = job;
    const work = join(dir, 'work');
    if (/[,"\r\n]/.test(work)) throw new Error('Unsafe Docker mount source');
    await mkdir(work, { mode: 0o700 });
    await materialize(tree, work);
    // Only the nested read-only tree is mounted. Its private 0700 parent stays on the host.
    await chmod(work, 0o755);
    for (const { kind, path, executable } of tree.entries) {
      if (kind !== 'symlink')
        await chmod(join(work, path), kind === 'directory' || executable ? 0o755 : 0o644);
    }
    if (signal?.aborted) throw new DOMException('Verification cancelled', 'AbortError');

    const name = 'acp-verify-' + randomUUID();
    try {
      const created = await docker('docker', [
        'create',
        ...isolation,
        '--name=' + name,
        '--mount=type=bind,src=' + work + ',dst=/work,readonly,bind-recursive=disabled',
        '--workdir=' + posix.join('/work', cwd),
        '--entrypoint=' + command[0],
        '--',
        dockerImage,
        ...command.slice(1)
      ]);
      if (signal?.aborted) throw new DOMException('Verification cancelled', 'AbortError');
      if (created.failed || created.stderr)
        throw new Error('Docker could not create the verifier with all isolation limits');

      const result = await docker('docker', ['start', '--attach', '--interactive', name], {
        cancelSignal: signal,
        timeout: timeoutMs,
        input: stdin,
        encoding: 'buffer',
        stripFinalNewline: false
      });
      if (signal?.aborted) throw new DOMException('Verification cancelled', 'AbortError');
      if (result.timedOut) throw new Error(`Verifier timed out after ${timeoutMs} ms`);
      if (result.isMaxBuffer) throw new Error('Verifier output exceeds 1 MiB per stream');

      // Docker also uses nonzero exits for its own failures. Confirm the program actually ran.
      const inspected = await docker('docker', ['container', 'inspect', '--format={{json .State}}', name]);
      if (signal?.aborted) throw new DOMException('Verification cancelled', 'AbortError');
      if (inspected.failed) throw new Error('Docker could not confirm the verifier exit');
      const state = JSON.parse(inspected.stdout);
      if (state.OOMKilled) throw new Error('Verifier exceeded its memory limit');
      if (state.Error || state.Status !== 'exited' || state.ExitCode !== result.exitCode || result.cause)
        throw new Error('Docker could not run the verifier command');
      const stdout = Buffer.from(result.stdout).toString('utf8');
      const stderr = Buffer.from(result.stderr).toString('utf8');

      return { key: prepared.key, verification: { code: state.ExitCode, stdout, stderr } };
    } finally {
      const removed = await docker('docker', ['container', 'remove', '--force', name]);
      if (removed.failed && !removed.stderr?.includes('No such container'))
        throw new Error(`Docker could not remove verifier container ${name}`);
    }
  });
}
