// Stopping a workstream, and archiving it, which is how Droid ends one for good.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Droid } from './daemon.ts';
import { isBusy, isGone, isNotRunning } from './errors.ts';

const ATTEMPTS = 3;
/** How long a session that is still busy gets before the next attempt to archive it. */
const SETTLE_MS = 300;
const STOP_MS = 6000;
/** How long one session may keep Stop from going on with the others. */
const ANSWER_MS = 1000;
const TOO_SLOW = 'Droid did not stop in time. Some of the work may still go on.';

/** Rejects when `work` takes longer than `ms`. It goes on all the same. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  const timer = new AbortController();
  const late = sleep(ms, undefined, { signal: timer.signal }).then(() => {
    throw new Error(TOO_SLOW);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    timer.abort();
  }
}

/** A session that ended by itself meanwhile is as good as stopped. */
export async function unlessOver(work: Promise<void>): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (!isNotRunning(error) && !isGone(error)) throw error;
  }
}

const interrupt = (droid: Droid, id: string): Promise<void> => unlessOver(droid.sessions.interrupt(id));

/** The sessions of a workstream as the daemon knows them, so also those this bridge never opened. */
async function survey(droid: Droid, id: string) {
  const [workstreams, opened] = await Promise.all([droid.unstable.workstreams.list({ includeArchived: true }), droid.sessions.listOpened()]);
  const agents = workstreams.find((w) => w.id === id)?.agents ?? [];
  const ours = new Set([id, ...agents.map((a) => a.id)]);
  // What an agent started is listed under that agent and not under the workstream. The set grows while this walks it.
  for (const parent of ours) for (const s of opened) if (s.parentSessionId === parent) ours.add(s.id);
  const archived = new Set(agents.filter((a) => a.archivedTime !== undefined).map((a) => a.id));
  return {
    open: opened.filter((s) => ours.has(s.id)),
    /** All but the orchestrator that are not archived yet. */
    agents: [...ours].filter((s) => s !== id && !archived.has(s)),
  };
}

export interface StopOptions {
  signal?: AbortSignal;
  pending?(call: Promise<void>): void;
  /** Sessions that have a message but may not have begun with it. Droid calls those idle. */
  told?: readonly string[];
  /** Closes a session that is done but for its background commands. When one of those ends, Droid sets an open session going again. */
  close?(id: string): Promise<void>;
}

/**
 * Stops the orchestrator and its agents, and archives nothing. One that cannot be stopped does not keep
 * the others going, and is tried again. Rejects when something still works after a while.
 */
export async function stopWorkstream(droid: Droid, id: string, { told = [], close, signal, pending }: StopOptions = {}): Promise<void> {
  const deadline = Date.now() + STOP_MS;
  const unseen = new Set(told);
  for (;;) {
    signal?.throwIfAborted();
    const { open } = await survey(droid, id);
    const inTurn = open.filter((s) => s.workingState !== 'idle').map((s) => s.id);
    const waiting = open.filter((s) => s.workingState === 'idle' && s.activity !== undefined).map((s) => s.id);
    const busy = [...new Set([...unseen, ...inTurn, ...waiting])];
    let quiet = inTurn.length === 0 && unseen.size === 0;
    let failure: unknown;
    const each = async (ids: readonly string[], act: (id: string) => Promise<void>) => {
      signal?.throwIfAborted();
      const one = (s: string) => {
        const call = act(s);
        pending?.(call);
        return within(ANSWER_MS, call).then(() => unseen.delete(s), (error: unknown) => ((failure ??= error), (quiet = false)));
      };
      await Promise.all(ids.map(one));
    };
    const agents = (ids: readonly string[]) => ids.filter((s) => s !== id);
    const orchestrator = (ids: readonly string[]) => ids.filter((s) => s === id);

    // The orchestrator first, so that it does not start another agent.
    await each(orchestrator(busy), (s) => interrupt(droid, s));
    await each(agents(busy), (s) => interrupt(droid, s));
    if (quiet && close !== undefined) {
      // And last here: what fails before that leaves the thread with an orchestrator it can use.
      await each(agents(waiting), (s) => unlessOver(close(s)));
      if (quiet) await each(orchestrator(waiting), (s) => unlessOver(close(s)));
    }
    if (quiet) return;
    if (Date.now() > deadline) throw failure ?? new Error(TOO_SLOW);
    // Again until all is quiet: an agent can start just as its orchestrator is stopped.
    await sleep(100);
  }
}

async function archive(droid: Droid, id: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      // Background commands survive an interrupt, and only `force` gets past them.
      await droid.sessions.archive(id, attempt === ATTEMPTS ? { force: true } : {});
      return;
    } catch (error) {
      if (isGone(error)) return;
      if (!isBusy(error) || attempt === ATTEMPTS) throw error;
    }
    await interrupt(droid, id);
    await sleep(SETTLE_MS);
  }
}

/**
 * Archives the agents and then the orchestrator; the Factory app can bring them back. Archiving the orchestrator
 * alone would leave the processes of its agents running. Call `stopWorkstream` first: archiving hides what still works.
 * When an agent cannot be archived the others still are, and it rejects with the workstream still listed.
 */
export async function archiveWorkstream(droid: Droid, id: string): Promise<void> {
  const { agents } = await survey(droid, id);
  const results = await Promise.allSettled(agents.map((agent) => archive(droid, agent)));
  const failed = results.find((r) => r.status === 'rejected');
  if (failed !== undefined) throw failed.reason;
  await archive(droid, id);
}
