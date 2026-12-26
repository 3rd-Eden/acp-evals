import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnGuarded } from '@a5omic/kill-tree';
import { withTempWorkspace } from '@openclaw/fs-safe/temp';
import { isPathInside } from '@openclaw/fs-safe/path';
import { readAcpTranscriptChunks } from 'sumo/transcript/acp';
import { sessionStrategy, withSessionEnv } from '../session/persistence.mjs';
import { skillActivity } from './activity.mjs';
import { materialize, snapshot } from './snapshots.mjs';
import { sessionRoot } from './temp-root.mjs';
import { readings, recordedTurns } from './transport/transcript.mjs';

export const defaultTimeoutMs = 330_000;
const launcher = fileURLToPath(new URL('./transport/session.mjs', import.meta.url));

/**
 * Run exactly one reserved trial with one disposable ACP session and a private copy of the input.
 * @param {Record<string, any>} trial
 * @param {{signal?: AbortSignal, root?: string}} [options] Private state root and cancellation.
 */
export async function capture(trial, { signal, root } = {}) {
  signal?.throwIfAborted();
  const { agent, prompts, original } = trial;
  const { harness, command, model, allowedTools, settings, timeoutMs = defaultTimeoutMs } = agent;
  if (!command || !model || !prompts.length) throw new Error('Missing agent command, model or prompts');

  let consumption;
  const attempt = withTempWorkspace(
    { rootDir: sessionRoot(), prefix: 'acp-trial-' },
    async function stage({ dir }) {
      const cwd = await realpath(dir);
      await materialize(original, cwd);
      signal?.throwIfAborted();

      const { code, transcript, usage, stop, home } = await withSessionEnv(
        harness,
        false,
        async function run(profile) {
          const env = { ...process.env, PWD: cwd, INIT_CWD: cwd };
          for (const key of Object.keys(env)) {
            if (key.startsWith('ACP_EVALS_') || key.startsWith('npm_package_')) delete env[key];
          }

          const started = performance.now();
          const timeout = AbortSignal.timeout(timeoutMs);
          const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
          const worker = spawnGuarded(process.execPath, [launcher], {
            cwd,
            env: { ...env, ...profile },
            stdio: ['pipe', 'pipe', 'ignore'],
            termination: { gracePeriodMs: 300, maxPasses: 10 }
          });
          const { child } = worker;
          const completed = once(child, 'close');
          const stream = readAcpTranscriptChunks(child.stdout, { allowTruncatedTail: true });
          /** @type {Promise<{survivors?: number[], error?: Error}> | undefined} */
          let cleanup;
          function cancel() {
            cleanup = worker
              .terminate({ abortSignal: AbortSignal.timeout(3_000) })
              .catch(function stopWorker(error) {
                child.kill('SIGKILL');

                return { error };
              });
          }
          stop.addEventListener('abort', cancel, { once: true });
          child.stdin.on('error', function earlyExit() {
            // An early launch failure closes the pipe. Report the child's status below.
          });
          child.stdin.end(
            JSON.stringify({ command, model, allowedTools, reasoning: settings?.reasoning, prompts })
          );
          let transcript;
          let code;
          try {
            [[code], transcript] = await Promise.all([completed, stream]);
          } finally {
            stop.removeEventListener('abort', cancel);
            if (!cleanup && child.exitCode === null && child.signalCode === null) cancel();
            const report = await cleanup;
            if (report?.error || report?.survivors?.length) {
              throw new Error('ACP process cleanup failed', { cause: report.error });
            }
          }

          const usage = readings(transcript, Math.round(performance.now() - started));

          return { code, transcript, usage, stop, home: profile.CODEX_HOME };
        },
        settings
      );

      const metadata = {
        sessionStrategy: sessionStrategy(harness, false, settings),
        protocolVersion: transcript.handshake?.protocolVersion ?? null,
        promptsStarted: transcript.turns.length
      };
      consumption = { usage, metadata };
      stop.throwIfAborted();
      if (code === 11) throw new Error(`Cannot start ACP session for ${harness}. Check command and login.`);
      if (code === 12)
        throw Object.assign(new Error(`ACP agent did not confirm requested model ${model}`), {
          retryable: false
        });
      if (code === 13)
        throw Object.assign(new Error(`Unsupported or unconfirmed reasoning setting ${settings.reasoning}`), {
          retryable: false
        });
      if (
        code !== 0 ||
        transcript.truncated ||
        transcript.turns.length !== prompts.length ||
        transcript.turns.some(
          turn => turn.status !== 'completed' || !turn.stopReason || turn.stopReason === 'cancelled'
        )
      ) {
        throw new Error(
          `Incomplete ACP conversation for ${harness} after ${metadata.promptsStarted} prompts`
        );
      }
      if (
        transcript.turns.some(
          turn => turn.model !== model || turn.sessionId !== transcript.turns[0].sessionId
        )
      ) {
        throw Object.assign(new Error(`ACP conversation changed session or did not confirm model ${model}`), {
          retryable: false
        });
      }

      const turns = recordedTurns(transcript);
      const calls = turns.flatMap(turn => turn.calls);
      const privatePaths = [
        home,
        root,
        process.env.ACP_EVALS_STATE,
        process.env.ACP_EVALS_TASK_FILE,
        ...(trial.rules ?? []).map(rule => rule.verifier?.request.hidden)
      ].filter(Boolean);
      for (const call of calls) {
        if (call.status !== 'completed') continue;
        for (const path of call.paths) {
          const base = call.terminal?.cwd ?? (typeof call.input?.cwd === 'string' ? call.input.cwd : '.');
          const target = resolve(cwd, base, path);
          if (
            target.split(sep).includes('.acp-evals') ||
            privatePaths.some(file => isPathInside(resolve(file), target))
          ) {
            throw Object.assign(new Error('Agent accessed private evaluator inputs'), { retryable: false });
          }
        }
      }
      const workspace = await snapshot(cwd);
      signal?.throwIfAborted();

      return {
        turns,
        reply: turns.at(-1).reply,
        calls,
        events: transcript.events.map(event => event.value),
        ...skillActivity(trial, turns, cwd),
        profilePath: home,
        usage,
        workspace,
        confirmedModel: model,
        metadata
      };
    }
  );

  // An AbortSignal can share one reason between attempts. Keep each attempt's consumption separate.
  return attempt.catch(function recordFailure(cause) {
    if (!consumption) throw cause;
    const error = new Error(cause?.message ?? 'ACP attempt interrupted', { cause });
    error.name = cause?.name ?? 'Error';
    throw Object.assign(error, consumption, { retryable: cause?.retryable });
  });
}
