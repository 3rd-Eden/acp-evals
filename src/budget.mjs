import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pLimit from 'p-limit';
import { z } from 'zod';

/** @typedef {{task?: string, maxSessions?: number, fresh?: boolean}} BudgetOptions */

/** A selection refused before dispatch, with the budget observed at that decision. */
export class BudgetDenied extends Error {
  constructor(budget) {
    super(budget.blocked);
    this.budget = budget;
  }
}

const missingTask = 'Missing task allowance. Ask the host for a valid grant in this state directory.';
const capacity = { sessions: z.int().nonnegative(), concurrency: z.int().positive() };
const grant = z.object({
  ...capacity,
  agents: z.record(z.string(), z.object({ ...capacity, retries: z.int().nonnegative() }))
});

function commandLimit(maxSessions = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 0) {
    throw new RangeError('--max-sessions must be a non-negative integer');
  }

  return maxSessions;
}

function openLedger(root, { create = false, readOnly = false } = {}) {
  const path = join(root, 'budget-v3.sqlite');
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = lstatSync(root, { throwIfNoEntry: false });
  if (!dir) return;
  if (!dir.isDirectory()) throw new Error('Expected a state directory without symlinks');

  if (create) {
    try {
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }

  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (!file) {
      if (!suffix) return;
      continue;
    }
    if (!file.isFile() || file.nlink !== 1 || (process.platform !== 'win32' && file.mode & 0o077)) {
      throw new Error('Expected private budget files (0600) without links');
    }
  }

  // Node 22 and 24 emit this synchronously on first load, including during JSON CLI output.
  const { emitWarning } = process;
  let sqlite;
  try {
    process.emitWarning = function warn(message, type, ...args) {
      if (
        type === 'ExperimentalWarning' &&
        message === 'SQLite is an experimental feature and might change at any time'
      )
        return;
      emitWarning.call(process, message, type, ...args);
    };
    sqlite = process.getBuiltinModule('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }

  const db = new sqlite.DatabaseSync(path, { readOnly });
  try {
    // Rollback journals keep inspection read-only. WAL can create sidecars even for readers.
    db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version === 1) return db;
    if (version !== 0) throw new Error('Unsupported budget ledger version');
    if (!create) {
      db.close();

      return;
    }
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, policy TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS jobs (
        id INTEGER PRIMARY KEY,
        task TEXT NOT NULL,
        key TEXT NOT NULL,
        agent TEXT NOT NULL,
        pid INTEGER CHECK (pid > 0),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        recording TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_task ON jobs(task);
      CREATE UNIQUE INDEX IF NOT EXISTS in_progress ON jobs(key) WHERE pid IS NOT NULL;
      PRAGMA user_version=1;
      COMMIT;
    `);

    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// No lookups, captures or other asynchronous work inside SQLite transactions.
function reserve(db, change) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = change();
    db.exec('COMMIT');

    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Issue a private task ID. Retain the original ceilings across commands, never the ID or agent credentials.
 * @param {{maxSessions?: number}} [options] Optional host ceiling for the lifetime of the task.
 */
export async function issueTask(root, config, options = {}) {
  const { maxSessions } = options;
  const id = randomUUID();
  const policy = grant.parse({
    sessions: Math.min(config.taskBudget.sessions, commandLimit(maxSessions)),
    concurrency: config.taskBudget.concurrency,
    agents: Object.fromEntries(Object.entries(config.agents).map(([name, agent]) => [name, agent.budget]))
  });
  const db = openLedger(root, { create: true });
  try {
    db.prepare('INSERT INTO grants VALUES (?, ?)').run(
      createHash('sha256').update(id).digest('hex'),
      JSON.stringify(policy)
    );

    return id;
  } finally {
    db.close();
  }
}

function allowance(db, config, trials, task) {
  const id = task === undefined ? randomUUID() : createHash('sha256').update(task).digest('hex');
  let original;
  if (task !== undefined) {
    const row = db?.prepare('SELECT policy FROM grants WHERE id=?').get(id);
    if (!row) return { blocked: missingTask };
    original = grant.parse(JSON.parse(row.policy));
  }

  const agents = new Map();
  for (const { agent, key } of trials) {
    // SQLite text returned by Node can truncate at a NUL or replace lone surrogates.
    if (agent.id.includes('\0') || !agent.id.isWellFormed() || key.includes('\0') || !key.isWellFormed()) {
      return { blocked: 'Invalid agent ID or trial key for the budget ledger' };
    }
    if (original && !Object.hasOwn(original.agents, agent.id)) {
      return { blocked: `Agent ${agent.id} is outside this task allowance` };
    }
    const { budget } = agent;
    const issued = original?.agents[agent.id] ?? budget;
    const configured = config.agents[agent.id]?.budget ?? budget;
    agents.set(agent.id, {
      sessions: Math.min(budget.sessions, configured.sessions, issued.sessions),
      concurrency: Math.min(budget.concurrency, configured.concurrency, issued.concurrency),
      retries: Math.min(budget.retries, configured.retries, issued.retries)
    });
  }

  return {
    id,
    sessions: Math.min(config.taskBudget.sessions, original?.sessions ?? Infinity),
    concurrency: Math.min(config.taskBudget.concurrency, original?.concurrency ?? Infinity),
    agents
  };
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;

    return false;
  }
}

function usage(db, id, writable = false) {
  const agents = new Map();
  const active = new Map();
  let spent = 0;
  let running = 0;
  const rows =
    db
      ?.prepare(`
      SELECT * FROM jobs WHERE task=? AND pid IS NULL
      UNION ALL SELECT * FROM jobs WHERE pid IS NOT NULL
    `)
      .all(id) ?? [];
  for (const row of rows) {
    const live = alive(row.pid);
    if (live) active.set(row.key, row.id);
    if (row.pid && !live && writable) db.prepare('UPDATE jobs SET pid=NULL WHERE id=?').run(row.id);
    if (row.task !== id) continue;

    // Queued first starts hold capacity. A crash forfeits only actual dispatches.
    const charge = row.attempts || Number(live);
    const busy = Number(live && row.attempts > 0);
    const agent = agents.get(row.agent) ?? { spent: 0, running: 0 };
    agent.spent += charge;
    agent.running += busy;
    agents.set(row.agent, agent);
    spent += charge;
    running += busy;
  }

  return { spent, running, agents, active };
}

function blockedBy(policy, usage, trials, command) {
  if (trials.length > command) return `--max-sessions allows ${command} new sessions. Focus the selection.`;
  const requested = new Map();
  for (const { agent } of trials) {
    const count = (requested.get(agent.id) ?? 0) + 1;
    requested.set(agent.id, count);
    const left = policy.agents.get(agent.id).sessions - (usage.agents.get(agent.id)?.spent ?? 0);
    if (count > left)
      return `agents.${agent.id}.budget.sessions has ${Math.max(left, 0)} left. Focus the selection.`;
  }
  const left = policy.sessions - usage.spent;
  if (trials.length > Math.max(0, left))
    return `taskBudget.sessions has ${Math.max(left, 0)} left. Focus the selection.`;
}

function reportBudget(policy, state, trials, command, blocked) {
  const inProgress = [];
  for (const { key } of trials) {
    if (state.active.has(key)) inProgress.push(key);
  }

  return {
    blocked,
    remaining: Math.max(0, Math.min(command, policy.sessions - state.spent)),
    inProgress
  };
}

/**
 * Report command and task headroom for missing or fresh trials without creating or changing state.
 * @param {BudgetOptions} [options] Omit task for one standalone invocation.
 */
export async function inspectBudget(root, config, trials, options = {}) {
  const { task, maxSessions } = options;
  const command = commandLimit(maxSessions);
  const db = openLedger(root, { readOnly: true });
  try {
    const policy = allowance(db, config, trials, task);
    if (policy.blocked) return { blocked: policy.blocked, remaining: 0, inProgress: [] };
    const state = usage(db, policy.id);
    const needed = trials.filter(({ key }) => !state.active.has(key));

    return reportBudget(policy, state, trials, command, blockedBy(policy, state, needed, command));
  } finally {
    db?.close();
  }
}

/**
 * Reserve the whole selection before dispatch. Lookups and captures return persisted recording IDs.
 * Joined results cost zero attempts here. Only a rejected capture can consume a retry.
 * @param {BudgetOptions & {signal?: AbortSignal, lookup: Function, execute: Function}} options
 */
export async function runBudgeted(root, config, trials, options) {
  const { task, maxSessions, fresh, signal, lookup, execute } = options;
  let remaining = commandLimit(maxSessions);
  signal?.throwIfAborted();
  const db = openLedger(root, { create: task === undefined });
  try {
    const policy = allowance(db, config, trials, task);
    if (policy.blocked) throw new BudgetDenied({ blocked: policy.blocked, remaining: 0, inProgress: [] });

    const reuse = new Map();
    const active = new Map();
    let latest = 0;
    if (!fresh) {
      // Remember owners before yielding. Even a failed owner can finish while lookup is pending.
      const snapshot = db.prepare(
        'SELECT id, key, pid FROM jobs WHERE pid IS NOT NULL UNION ALL SELECT max(id), NULL, NULL FROM jobs'
      );
      for (const row of snapshot.all()) {
        latest = Math.max(latest, Number(row.id));
        if (alive(row.pid)) active.set(row.key, row.id);
      }

      await Promise.all(
        trials.map(async function findRecording(trial) {
          if (active.has(trial.key)) return;
          const value = await lookup(trial);
          if (value) reuse.set(trial.key, value);
        })
      );
    }

    signal?.throwIfAborted();
    const own = reserve(db, function admit() {
      const state = usage(db, policy.id, true);
      const overlaps = fresh
        ? state.active
        : db
            .prepare('SELECT key, id FROM jobs WHERE id>? ORDER BY id')
            .all(latest)
            .map(row => [row.key, row.id]);
      for (const [key, id] of overlaps) {
        if (!active.has(key)) active.set(key, id);
      }

      const needed = trials.filter(({ key }) => !reuse.has(key) && !active.has(key));
      const blocked = blockedBy(policy, state, needed, remaining);
      if (blocked) throw new BudgetDenied(reportBudget(policy, state, trials, remaining, blocked));
      remaining -= needed.length;
      const insert = db.prepare('INSERT INTO jobs(task,key,agent,pid) VALUES (?,?,?,?)');
      const jobs = new Map();
      for (const { key, agent } of needed) {
        jobs.set(key, insert.run(policy.id, key, agent.id, process.pid).lastInsertRowid);
      }

      return jobs;
    });

    const shared = pLimit(policy.concurrency);
    const queues = new Map();
    for (const [id, agent] of policy.agents) queues.set(id, pLimit(agent.concurrency));

    async function capture(trial, id, result) {
      const limits = policy.agents.get(trial.agent.id);
      try {
        while (!signal?.aborted) {
          const start = reserve(db, function charge() {
            const state = usage(db, policy.id, true);
            if (result.attempts) {
              // A retry retains its concurrency slot but must buy another session.
              const blocked = blockedBy(policy, state, [trial], remaining);
              if (blocked) return { blocked };
              remaining--;
            } else if (
              state.running >= policy.concurrency ||
              (state.agents.get(trial.agent.id)?.running ?? 0) >= limits.concurrency
            ) {
              return;
            }

            db.prepare('UPDATE jobs SET attempts=attempts+1 WHERE id=?').run(id);

            return { ready: true };
          });
          if (!start) {
            await delay(25);
            continue;
          }
          if (start.blocked) {
            result.error += ' Retry blocked by ' + start.blocked;
            break;
          }

          result.attempts++;
          try {
            result.value = await execute(trial);
          } catch (error) {
            result.error = error?.message ?? String(error);
            if (signal?.aborted || error?.name === 'AbortError' || error?.retryable === false) break;
            const published = fresh ? null : await lookup(trial);
            if (published) {
              result.value = published;
              delete result.error;
              break;
            }
            if (result.attempts > limits.retries) break;
            continue;
          }
          delete result.error;

          return result;
        }
        if (signal?.aborted) Object.assign(result, { cancelled: true, error: 'Cancelled' });

        return result;
      } finally {
        db.prepare('UPDATE jobs SET pid=NULL, recording=? WHERE id=?').run(result.value ?? null, id);
      }
    }

    const results = await Promise.allSettled(
      trials.map(async function dispatch(trial) {
        const { key, agent } = trial;
        const id = own.get(key);
        const result = { key, attempts: 0, joined: !id };
        if (reuse.has(key)) return { ...result, value: reuse.get(key) };
        if (id) return queues.get(agent.id)(() => shared(capture, trial, id, result));

        const receipt = db.prepare('SELECT pid, recording FROM jobs WHERE id=?');
        while (!signal?.aborted) {
          const row = receipt.get(active.get(key));
          if (row.recording) return { ...result, value: row.recording };
          if (!alive(row.pid)) {
            const value = fresh ? null : await lookup(trial);

            return value
              ? { ...result, value }
              : { ...result, error: 'Joined capture failed or was interrupted' };
          }
          await delay(25);
        }

        return { ...result, cancelled: true, error: 'Cancelled' };
      })
    );

    return results.map(function completed(result) {
      if (result.status === 'rejected') throw result.reason;

      return result.value;
    });
  } finally {
    db?.close();
  }
}
