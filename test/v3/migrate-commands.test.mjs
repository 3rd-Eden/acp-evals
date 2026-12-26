import assert from 'node:assert/strict';
import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { execa } from 'execa';
import pkg from '../../package.json' with { type: 'json' };
import { migrate } from '../../src/migrate.mjs';
import { project } from './plan-project.mjs';

// Only the wrapper's name changes. acpx owns its options and prompt arguments.
const revision = {
  binaries: { 'one-session': 'acpx-session' },
  argv: {
    '--mode': '--condition',
    '--configuration': '--agent',
    '--sample': '--repeat',
    '--spend': '--live',
    '--record-again': '--fresh',
    '--limit': '--max-sessions',
    '--execute': '--verify',
    '--storage': '--state',
    '--project': '--cwd',
    '--detail': '--verbose',
    '--grid': '--matrix',
    '--continuous': '--ci',
    '--affected': '--changed',
    '--base': '--since',
    '--paths': '--files-from',
    '--bundle': '--from',
    '--show': '--preview',
    '--exclude': '--omit',
    '--destination': '--out',
    '--starter': '--copy',
    '--before': '--source',
    '--after': '--target',
    '--save': '--write',
    '--output': '--format',
    '--estimate': '--plan',
    '--usage': '--help',
    '--release': '--version',
    show: 'inspect',
    share: 'export',
    diff: 'compare',
    select: 'promote',
    permit: 'grant',
    example: 'demo',
    upgrade: 'migrate'
  }
};

const bins = Object.fromEntries(
  Object.entries(pkg.bin).map(([name, path]) => [
    name,
    fileURLToPath(new URL('../../' + path, import.meta.url))
  ])
);
const peer = fileURLToPath(new URL('../../test-support/local-agent.mjs', import.meta.url));
const command = `"${process.execPath}" "${peer}"`;
const agents = { inspect: { command, harness: 'local', model: 'fixture' } };
const files = {
  'AGENTS.md': 'List one package per line.',
  'inputs.txt': 'AGENTS.md\n',
  'acp-evals.config.mjs': 'export default ' + JSON.stringify({ agents }),
  'release.acp-evals.mjs': `import {agent,instructions,scenario} from 'acp-evals'
    import {exists} from 'acp-evals/scorers'
    export default instructions('AGENTS.md',[
      scenario('Prepare release',{conditions:['present']},[agent('inspect',[exists('release.txt')])])
    ])`,
  'suite.mjs': "import {score} from 'acp-evals'; score('ready', () => true)"
};

async function execute(cwd, [bin, ...args], code = 0, task = undefined) {
  const env = { ...process.env, HOME: cwd };
  for (const key of Object.keys(env)) if (key.startsWith('ACP_EVAL')) delete env[key];
  if (task) env.ACP_EVALS_TASK = task;
  const result = await execa(process.execPath, [bins[bin], ...args], {
    cwd,
    env,
    extendEnv: false,
    timeout: 30_000,
    reject: false
  });
  assert.equal(result.exitCode, code, [bin, ...args, result.stderr, result.stdout].join(' '));

  const format = args.indexOf('--format');

  return format >= 0 && args[format + 1] === 'json' ? JSON.parse(result.stdout) : result;
}

test('migrated argv replays the same CLI decisions and effects on copies of two local attempts', async function commands(t) {
  const seed = await project(t, files);
  const local = ['acp-evals', '--live', '--format', 'json'];
  const first = (await execute(seed.cwd, local)).trials[0];
  const next = (await execute(seed.cwd, [...local, '--fresh'])).trials[0];
  assert.notEqual(first.recordingId, next.recordingId);
  const native = [
    ['acp-evals', '--help'],
    ['acp-evals', '--version'],
    ['acp-evals', 'grant', '--max-sessions', '2', '--format', 'json'],
    [
      'acp-evals',
      '--live',
      '--fresh',
      '--max-sessions',
      '2',
      '--verify',
      '--state',
      '.acp-evals',
      '--cwd',
      '.',
      '--verbose',
      '--matrix',
      '--plan'
    ],
    [
      'acp-evals',
      '--ci',
      '--changed',
      '--since',
      'main',
      '--agent=inspect',
      '--repeat',
      '1',
      '--files-from',
      'inputs.txt'
    ],
    ['acp-evals', 'export', '--agent', 'inspect', '--preview', '--omit', 'release.txt', '--format', 'json'],
    ['acp-evals', '--format', 'json', 'export', '--condition=present', '--out', 'compare'],
    ['acp-evals', 'inspect', 'compare', '--format', 'json'],
    ['acp-evals', '--changed', '--files-from', 'inputs.txt', '--from', 'compare', '--format', 'json'],
    ['acp-evals', 'compare', first.recordingId, next.recordingId, '--format', 'json'],
    ['acp-evals', 'promote', next.recordingId, '--format', 'json'],
    ['acp-evals', '--format', 'json', '--', 'release'],
    ['acp-evals', 'demo', '--condition', 'absent', '--format', 'json'],
    ['acp-evals', 'demo', '--copy', 'first replay', '--format', 'json'],
    [
      'acp-evals',
      'migrate',
      'suite.mjs',
      '--source',
      'draft',
      '--target',
      'v3',
      '--write',
      '--format',
      'json'
    ],
    [
      'acpx-session',
      'local',
      '--agent',
      command,
      '--format',
      'text',
      '--',
      '--',
      '--agent',
      'inspect',
      '--condition'
    ]
  ];
  const draft = [
    ['acp-evals', '--usage'],
    ['acp-evals', '--release'],
    ['acp-evals', 'permit', '--limit', '2', '--output', 'json'],
    [
      'acp-evals',
      '--spend',
      '--record-again',
      '--limit',
      '2',
      '--execute',
      '--storage',
      '.acp-evals',
      '--project',
      '.',
      '--detail',
      '--grid',
      '--estimate'
    ],
    [
      'acp-evals',
      '--continuous',
      '--affected',
      '--base',
      'main',
      '--configuration=inspect',
      '--sample',
      '1',
      '--paths',
      'inputs.txt'
    ],
    [
      'acp-evals',
      'share',
      '--configuration',
      'inspect',
      '--show',
      '--exclude',
      'release.txt',
      '--output',
      'json'
    ],
    ['acp-evals', '--output', 'json', 'share', '--mode=present', '--destination', 'compare'],
    ['acp-evals', 'show', 'compare', '--output', 'json'],
    ['acp-evals', '--affected', '--paths', 'inputs.txt', '--bundle', 'compare', '--output', 'json'],
    ['acp-evals', 'diff', first.recordingId, next.recordingId, '--output', 'json'],
    ['acp-evals', 'select', next.recordingId, '--output', 'json'],
    ['acp-evals', '--output', 'json', '--', 'release'],
    ['acp-evals', 'example', '--mode', 'absent', '--output', 'json'],
    ['acp-evals', 'example', '--starter', 'first replay', '--output', 'json'],
    ['acp-evals', 'upgrade', 'suite.mjs', '--before', 'draft', '--after', 'v3', '--save', '--output', 'json'],
    ['one-session', ...native.at(-1).slice(1)]
  ];
  const path = 'commands.json';
  const original = JSON.stringify(native, null, 2);
  const { cwd } = await project(t, { [path]: original });
  const source = join(cwd, path);
  assert.deepEqual([...new Set(native.map(row => row[0]))].sort(), Object.keys(bins).sort());
  const syntax = new Set(draft.flat().map(arg => arg.split('=')[0]));
  for (const spelling of Object.keys(revision.argv)) assert.ok(syntax.has(spelling), spelling);

  const inputs = [JSON.parse(await readFile(source, 'utf8'))];
  for (const [from, to, expected] of [
    ['v3', 'draft', JSON.stringify(draft, null, 2)],
    ['draft', 'v3', original]
  ]) {
    const options = { cwd, files: [path], from, to, revision };
    const preview = await migrate(options);
    assert.deepEqual(preview.unresolved, []);
    assert.deepEqual(preview.written, []);
    const write = { ...options, write: true };
    assert.deepEqual(await migrate(write), { ...preview, written: [path] });
    assert.equal(await readFile(source, 'utf8'), expected);
    assert.deepEqual(await migrate(write), { edits: [], unresolved: [], written: [] });
  }
  inputs.push(JSON.parse(await readFile(source, 'utf8')));
  const observations = [];
  for (const rows of inputs) {
    // Execute only the reviewed vectors, after confirming the executable and every argument.
    assert.deepEqual(rows, native);
    const [
      help,
      version,
      grant,
      plan,
      invalid,
      preview,
      save,
      inspect,
      replay,
      compare,
      promote,
      selected,
      demo,
      copy,
      apply,
      session
    ] = rows;
    const run = await project(t, files);
    const dir = run.cwd;
    await cp(join(seed.cwd, '.acp-evals'), join(dir, '.acp-evals'), { recursive: true });
    const [allowance, error, review, saved] = await Promise.all([
      execute(dir, grant),
      execute(dir, invalid, 2),
      execute(dir, preview),
      execute(dir, save)
    ]);
    assert.equal(allowance.maxSessions, 2);
    assert.ok(allowance.task);
    assert.match(error.stderr, /Choose either --since or --files-from/);
    assert.equal(
      review.recordings[0].workspace.find(entry => entry.path === 'release.txt').status,
      'omitted'
    );
    assert.equal(saved.path, join(dir, 'compare'));
    assert.equal(saved.recordings, 1);
    const [planned, bundle, replayed, pair] = await Promise.all([
      execute(dir, plan, 0, allowance.task),
      execute(dir, inspect),
      execute(dir, replay),
      execute(dir, compare)
    ]);
    assert.match(planned.stdout, /Plan · 1 session · 1 prompt · 0 verifications · 2 sessions available/);
    assert.equal(
      bundle.recordings[0].workspace.find(entry => entry.path === 'release.txt').text,
      'api\nweb\n'
    );
    assert.equal(replayed.summary.replayed, 1);
    assert.equal(replayed.trials[0].recordingId, first.recordingId);
    assert.equal(pair.matched[0].after.attempt, 2);
    const [pin, broken, edits, wrapped] = await Promise.all([
      execute(dir, promote),
      execute(dir, demo, 1),
      execute(dir, apply),
      execute(dir, session)
    ]);
    assert.equal(pin.recordingId, next.recordingId);
    assert.equal(broken.summary.failed, 1);
    assert.equal(broken.summary.live, 0);
    assert.deepEqual(edits.written, ['suite.mjs']);
    assert.equal(
      await readFile(join(dir, 'suite.mjs'), 'utf8'),
      files['suite.mjs'].replace('score}', 'defineScore as score}')
    );
    assert.match(wrapped.stdout, /Framework test turn ran/);
    const [after, usage, release] = await Promise.all([
      execute(dir, selected),
      execute(dir, help),
      execute(dir, version)
    ]);
    assert.match(usage.stdout, /--max-sessions/);
    assert.equal(release.stdout, pkg.version);
    assert.equal(after.trials[0].recordingId, next.recordingId);
    const starter = await execute(dir, copy);
    assert.equal(starter.directory, 'first replay');
    const copied = await readFile(join(dir, starter.suite), 'utf8');
    assert.match(copied, /timestamps/);

    observations.push({
      usage: usage.stdout,
      version: release.stdout,
      planned: planned.stdout,
      review,
      bundle,
      pair,
      pin,
      edits,
      starter,
      copied,
      reply: wrapped.stdout,
      error: error.stderr,
      summary: replayed.summary,
      demo: broken.summary
    });
  }

  assert.deepEqual(observations[1], observations[0]);
});

test('ambiguous argv prevents the entire migration, including otherwise safe rows', async function ambiguous(t) {
  const cases = [
    ['acpx-session', 'local', 'prompt'],
    ['acpx-session', '--', 'prompt'],
    ['acpx-session', 'local', '--', {}],
    ['acp-evals', '--agent', '--condition', 'present'],
    ['acp-evals', '--agent=a', '--configuration', 'b'],
    ['acp-evals', '--unknown', 'export'],
    ['acp-evals', '--cwd'],
    ['acp-evals', '--case', 'demo'],
    ['other', '--agent', 'local']
  ];
  const text =
    '[\n' + [...cases, ['acp-evals', '--plan']].map(row => JSON.stringify(row)).join(',\n') + '\n]';
  const file = 'argv.json';
  const { cwd } = await project(t, { [file]: text });
  const result = await migrate({ cwd, files: [file], from: 'v3', to: 'draft', revision, write: true });
  assert.deepEqual(
    result.unresolved.map(item => item.line),
    cases.map((_, i) => i + 2)
  );
  assert.ok(result.unresolved.every(item => item.action && item.column && item.reason));
  assert.deepEqual(result.written, []);
  assert.equal(await readFile(join(cwd, file), 'utf8'), text);
});

test('the shipped draft migration reports a missing selector value without consuming the next flag', async function missingValue(t) {
  const file = 'argv.json';
  const text = `[
  ["acp-evals", "--configuration", "inspect"],
  ["acp-evals", "--configuration", "--mode", "present"]
]`;
  const { cwd } = await project(t, { [file]: text });
  const result = await execute(
    cwd,
    ['acp-evals', 'migrate', file, '--source', 'draft', '--target', 'v3', '--write', '--format', 'json'],
    2
  );
  assert.deepEqual(result.written, []);
  assert.equal(result.unresolved.length, 1);
  assert.equal(result.unresolved[0].line, 3);
  assert.match(result.unresolved[0].reason, /--configuration/);
  assert.equal(await readFile(join(cwd, file), 'utf8'), text);
});
