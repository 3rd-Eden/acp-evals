import { basename, relative, resolve, sep } from 'node:path';

const interpreters =
  /^(?:node(?:js)?|python(?:\d+(?:\.\d+)?)?|ruby|perl|sh|bash|zsh|php|bun|tsx)(?:\.exe)?$/i;

/** Attribute actions once against staged files, then select the installed skill's evidence. */
export function skillActivity(trial, turns, cwd) {
  const { agent, original, skillRoot } = trial;
  const workspace = { observations: [], coverage: [] };
  const resources = new Set();
  for (const entry of original.entries) {
    if (entry.kind === 'file') resources.add(entry.path);
  }

  for (const [index, { stopReason, calls }] of turns.entries()) {
    const turn = index + 1;
    let complete = agent.completeReadCoverage === true && stopReason === 'end_turn';
    const unresolved = new Set();
    for (const { id, kind, paths, input, output, status, lines, terminal } of calls) {
      if (kind !== 'read' && kind !== 'execute') continue;
      const base = resolve(cwd, terminal?.cwd ?? (typeof input?.cwd === 'string' ? input.cwd : '.'));
      const rejected = output?.rejected === true || status === 'rejected';
      let targets = new Set(paths.map(path => resolve(base, path)));
      let exitCode = null;
      let outcome = 'unknown';

      // A compound command may fail after printing a complete resource. Match
      // staged text and a bounded path independently, without interpreting shell syntax.
      const command = input?.argv ?? input?.command;
      const native = kind === 'read' && targets.size === 1 && command == null;
      if (!native && !rejected && (terminal?.output || complete)) {
        const finished = status === 'completed' || status === 'failed';
        const printed = finished && terminal?.output?.replaceAll('\r\n', '\n');
        const inputs = [command, input?.args].flat().filter(arg => typeof arg === 'string');
        const bounded = ' ' + inputs.join(' ').replace(/[\s'";&|]/g, ' ') + ' ';
        for (const path of resources) {
          const file = resolve(cwd, path);
          const local = relative(base, file);
          const names = [file, local, '.' + sep + local];
          const mentions = names.some(name => name && bounded.includes(' ' + name + ' '));
          if (!mentions && !targets.has(file)) continue;
          // A candidate with inconclusive output also cannot prove bypass.
          unresolved.add(path);
          const body = original.bodies?.[path];
          if (!printed || !body) continue;
          const expected = Buffer.from(body, 'base64').toString('utf8').replaceAll('\r\n', '\n').trim();
          if (expected.length < 64 || expected.includes('\uFFFD') || !printed.includes(expected)) continue;
          unresolved.delete(path);
          workspace.observations.push({
            action: 'read',
            path,
            turn,
            callId: id,
            lines,
            outcome: 'succeeded',
            exitCode: null
          });
        }
      }

      if (kind === 'read') {
        if (rejected) outcome = 'rejected';
        else if (status === 'failed' || output?.error != null) outcome = 'failed';
        else if (status === 'completed') outcome = 'succeeded';
        if (!native) {
          complete = false;
          continue;
        }
      } else {
        // Only use a structured launch. An outer shell's exit never proves
        // execution or success of a command somewhere inside its argument.
        const argv =
          input?.argv ??
          (Array.isArray(input?.command)
            ? input.command
            : Array.isArray(input?.args)
              ? [input.command, ...input.args]
              : null);
        if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === 'string')) continue;
        const script = interpreters.test(basename(argv[0])) ? argv[1] : argv[0];
        if (!script || script.startsWith('-')) continue;
        targets = new Set([resolve(base, script)]);
        const code = output?.exitCode ?? output?.exit_code ?? terminal?.exitCode;
        if (rejected) outcome = 'rejected';
        else if (Number.isSafeInteger(code) && code >= 0 && ['completed', 'failed'].includes(status)) {
          exitCode = code;
          outcome = code === 0 ? 'succeeded' : 'failed';
        } else if (output?.launched === true || (Number.isSafeInteger(output?.pid) && output.pid > 0)) {
          outcome = 'started';
        }
      }

      for (const target of targets) {
        const path = relative(cwd, target).split(sep).join('/');
        if (!resources.has(path)) continue;
        if (kind === 'read' && outcome === 'unknown') unresolved.add(path);
        workspace.observations.push({ action: kind, path, turn, callId: id, lines, outcome, exitCode });
      }
    }
    for (const path of resources) {
      workspace.coverage.push({ action: 'read', path, turn, complete: complete && !unresolved.has(path) });
    }
  }

  const activity = { observations: [], coverage: [], workspace };
  if (!skillRoot || trial.condition === 'absent') return { activity, activation: 'not_applicable' };
  const prefix = skillRoot + '/';
  for (const field of ['observations', 'coverage']) {
    for (const item of workspace[field]) {
      if (item.path.startsWith(prefix))
        activity[field].push({ ...item, path: item.path.slice(prefix.length) });
    }
  }
  const observed = activity.observations.some(
    item => item.action === 'read' && item.path === 'SKILL.md' && item.outcome === 'succeeded'
  );
  const ruledOut =
    turns.length > 0 &&
    resources.has(prefix + 'SKILL.md') &&
    activity.coverage.every(item => item.path !== 'SKILL.md' || item.complete);

  return { activity, activation: observed ? 'observed' : ruledOut ? 'ruled_out' : 'unknown' };
}
