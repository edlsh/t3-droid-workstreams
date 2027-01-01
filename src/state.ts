// What must outlive the bridge process: which workstream an ACP session is, and how far T3 has seen it.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AskUserRequestParams } from '@factory/droid-sdk';
import { wantsPlan, type Config } from './options.ts';
import type { Task } from './plan.ts';
import type { Refusal } from './planmode.ts';
import type { Review } from './reviews.ts';
import type { Notice } from './t3-turn.ts';
import type { Stop } from './turn.ts';

export interface SavedAgent {
  id: string;
  title: string;
  /** The newest of its messages T3 was sent, or -1. */
  lastSeq: number;
  /** The first message T3 knows its timeline by, normally the call that started it. */
  callId?: string;
  /** The agent that started it; unset for the orchestrator. */
  parentId?: string;
  /** Until when, in ms, the bridge knows what it did. */
  seenAt?: number;
  /** Until when, in ms, `stop` is right, also for work that T3 has not seen. */
  stoppedAt?: number;
  /** It was at work when this was saved. */
  working?: true;
  /** How its last turn ended, unless it ended well. */
  stop?: Stop;
  archived?: true;
  model?: string;
  effort?: string;
  /** Strings were already shown. Unconfirmed messages keep their timeline IDs until shown. */
  told?: (string | { text: string; messageId: string })[];
}

/** What the user of a T3 thread knows of its autonomy, so that each notice comes once. */
export interface KnownAutonomy {
  /** The level that the last message went out at, and the pick it had then. */
  level?: string;
  picked?: string;
  /** T3 may show the pick no more. `told` once a message went out like that. */
  hidden?: 'new' | 'told';
  /** The model was changed since the last message. */
  switched?: true;
}

/** What an agent had when Plan began, where that was less than the rest had. */
export interface Own {
  level?: string;
  /** For a helper also null, for all tools. */
  tools?: string[] | null;
}

/** The warning that an agent did not take what the user picked. */
export interface Warned {
  title: string;
  pick: string;
  /** It said that the agent may do more than was picked. */
  above: boolean;
}

/** Questions of one card that Droid has no answer to yet. */
export interface OpenQuestions {
  id: string;
  /** The T3 session that asks. */
  by: string;
  questions: AskUserRequestParams['questions'];
}

export interface SavedSession {
  id: string;
  /** The T3 thread this was last open in, once known. */
  threadId?: string;
  cwd: string;
  config: Config;
  autonomy?: KnownAutonomy;
  /** Unset until the first prompt starts the workstream. */
  orchestratorId?: string;
  /** The newest orchestrator message T3 was sent, or -1. */
  lastSeq: number;
  checkpoint?: import('./checkpoint.ts').Checkpoint;
  /** Calls after `lastSeq` whose results T3 was sent. */
  results?: string[];
  /** Prompts from T3 that the orchestrator has not taken up yet. */
  prompts?: string[];
  agents: SavedAgent[];
  /** The agents that did not take what the user picked, once a message went out or was held back. `above`: those that might do more then. */
  named?: { pick: string; agents: string[]; above?: string[] };
  /** Who did not take the last Plan or level. All others may have been changed elsewhere since. */
  behind?: Refusal[];
  /** By agent id. There is one warning for each pick, and one that still waits can be taken back. */
  warned?: Record<string, Warned>;
  /** By session id. Ending Plan gives nobody more than this. */
  own?: Record<string, Own>;
  /** When this was saved, in ms. */
  savedAt?: number;
  tasks: Task[];
  /** What each session of the workstream cost so far, in Factory credits. */
  credits?: Record<string, number>;
  /** Sessions started with the Task tool, whose cost is in that of the session that started them. */
  helpers?: string[];
  /** By session, what its last call before a compaction reported about its context, until the next call. */
  outdated?: Record<string, string>;
  /** Where the workstream's shared documents are, once known. */
  docsRoot?: string;
  /** Documents Droid asked the user to look at, and still does. */
  reviews?: Review[];
  /** What T3 may still show a card for, also after it was restarted. */
  asked?: OpenQuestions[];
  /** Notices that wait for T3's next turn. */
  notices?: Notice[];
  /** The T3 interaction mode the orchestrator was last told about; unset is the default one. */
  mode?: string;
  /** The orchestrator was last told that Plan is on. */
  planned?: true;
}

const ID = /^[0-9a-f-]{36}$/i;
/** A bridge renames its temporary file within milliseconds, so one this old was left by a bridge that died. */
const ABANDONED_MS = 60_000;
const LOCK_WAIT_MS = 2_000;

function clearDeadOwner(lock: string): void {
  try {
    const [owner] = readdirSync(lock);
    if (owner !== undefined) {
      const pid = Number(owner.split('-')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) return;
      try {
        process.kill(pid, 0);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return;
      }
      // A concurrent reaper may already have made way for another owner. Only remove the dead one's unique marker.
      rmdirSync(join(lock, owner));
    }
    rmdirSync(lock);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

/** Publishing a nonempty directory cannot replace another nonempty one, even when two bridges reclaim a dead owner's lock. */
function withLock(path: string, change: () => void): void {
  const lock = `${path}.lock`;
  const owner = `${process.pid}-${randomUUID()}`;
  const claim = `${lock}.${owner}`;
  const deadline = performance.now() + LOCK_WAIT_MS;
  mkdirSync(claim, { mode: 0o700 });
  try {
    mkdirSync(join(claim, owner));
    for (;;) {
      try {
        renameSync(claim, lock);
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${lock}`);
        clearDeadOwner(lock);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    try {
      change();
    } finally {
      renameSync(lock, claim);
    }
  } finally {
    rmSync(claim, { recursive: true, force: true });
  }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What we changed since `before`, and for the rest what is on disk. */
function mergeFields<T extends object>(ours: T, theirs: T, before: T | undefined): T {
  const merged = { ...theirs, ...ours };
  if (before === undefined) return merged;
  for (const key of Object.keys(merged) as (keyof T)[]) {
    const from = same(ours[key], before[key]) ? theirs : ours;
    if (key in from) merged[key] = from[key];
    else delete merged[key];
  }
  return merged;
}

function mergeById<T extends { id: string }>(ours: readonly T[], theirs: readonly T[], before: readonly T[] = []): T[] {
  const byId = (items: readonly T[], id: string) => items.find((item) => item.id === id);
  const merged = theirs.map((item) => {
    const own = byId(ours, item.id);
    return own === undefined ? item : mergeFields(own, item, byId(before, item.id));
  });
  return [...merged, ...ours.filter((item) => byId(theirs, item.id) === undefined)];
}

function merge(ours: SavedSession, theirs: SavedSession, before: SavedSession | undefined): SavedSession {
  // Another T3 thread took it over, and reads the rest from the daemon.
  if (theirs.threadId !== ours.threadId && theirs.threadId !== before?.threadId) return theirs;
  const ofThread = theirs.threadId === undefined || theirs.threadId === ours.threadId ? [ours, theirs] : [ours];
  const seen = (id: string) => Math.max(...ofThread.map((s) => s.agents.find((a) => a.id === id)?.lastSeq ?? -1));
  const dropped = (id: string) => before?.tasks.some((t) => t.id === id) && (!ours.tasks.some((t) => t.id === id) || !theirs.tasks.some((t) => t.id === id));
  return {
    ...mergeFields(ours, theirs, before),
    lastSeq: Math.max(...ofThread.map((s) => s.lastSeq)),
    // Never fewer: a thread whose resume failed has not looked at its agents yet.
    agents: mergeById(ours.agents, theirs.agents, before?.agents).map((a) => ({ ...a, lastSeq: seen(a.id) })),
    tasks: mergeById(ours.tasks, theirs.tasks, before?.tasks).filter((t) => !dropped(t.id)),
  };
}

const items = <T extends { id: string }>(value: unknown): T[] => (Array.isArray(value) ? value.filter((v) => typeof v?.id === 'string') : []);

function parse(text: string, id: string): SavedSession | undefined {
  let saved: Partial<SavedSession> | null;
  try {
    saved = JSON.parse(text) as Partial<SavedSession> | null;
  } catch {
    return undefined;
  }
  if (typeof saved?.cwd !== 'string' || typeof saved.config?.model !== 'string' || typeof saved.config.autonomy !== 'string') return undefined;
  return {
    ...saved,
    id,
    cwd: saved.cwd,
    config: saved.config,
    lastSeq: typeof saved.lastSeq === 'number' ? saved.lastSeq : -1,
    agents: items(saved.agents),
    tasks: items(saved.tasks),
  };
}

/** Notes the T3 thread it is opened in. One imported after another was deleted has seen nothing of the agents. */
export function openIn(threadId: string | undefined, saved: SavedSession): SavedSession {
  if (threadId === undefined || threadId === saved.threadId) return saved;
  const noted = { ...saved, threadId };
  if (saved.threadId === undefined) return noted;
  delete noted.prompts;
  delete noted.notices;
  delete noted.autonomy;
  delete noted.asked;
  delete noted.named;
  delete noted.warned;
  // The other thread's pick is not on screen here, so the level that Droid has counts. A Plan stays: to end it would allow more.
  const { picked, pending, ...config } = saved.config;
  if (!wantsPlan(config)) {
    delete config.unapplied;
    delete noted.behind;
  }
  noted.config = config;
  // T3 keeps the old timelines marked as deleted. Reusing their first message would open those instead.
  noted.agents = saved.agents.map(({ told, ...agent }) => ({ ...agent, callId: `${agent.id}:${threadId}`, lastSeq: -1, seenAt: 0 }));
  return noted;
}

/**
 * One file per session. T3 runs a bridge process per thread, and for a moment two for the same one, as
 * when it replaces a bridge or deletes a thread from its settings. So a save keeps what others wrote.
 */
export class Store {
  readonly #dir: string;
  /** Each session as this process last read or wrote it, to tell its own changes from those of others. */
  readonly #known = new Map<string, SavedSession>();

  constructor(dir: string) {
    this.#dir = dir;
    this.#sweep();
  }

  #path(id: string): string {
    return join(this.#dir, `${id}.json`);
  }

  #files(): string[] {
    try {
      return readdirSync(this.#dir);
    } catch {
      return [];
    }
  }

  #sweep(): void {
    for (const file of this.#files().filter((f) => f.endsWith('.tmp'))) {
      const path = join(this.#dir, file);
      try {
        if (Date.now() - statSync(path).mtimeMs > ABANDONED_MS) rmSync(path);
      } catch {
        // Another bridge was faster.
      }
    }
  }

  #discard(temporary: string): void {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // The next bridge sweeps it up.
    }
  }

  /** The file as it is, or undefined when there is none. */
  #text(id: string): string | undefined {
    try {
      return readFileSync(this.#path(id), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  #parse(id: string, text: string): SavedSession | undefined {
    const saved = parse(text, id);
    if (saved !== undefined) return saved;
    const path = this.#path(id);
    console.error(`${path} is damaged; keeping it as ${id}.json.damaged`);
    writeFileSync(`${path}.damaged`, text, { mode: 0o600 });
    return undefined;
  }

  #read(id: string): SavedSession | undefined {
    try {
      const text = this.#text(id);
      return text === undefined ? undefined : this.#parse(id, text);
    } catch (error) {
      console.error(`could not read session ${id}:`, error);
      return undefined;
    }
  }

  load(id: string): SavedSession | undefined {
    const saved = ID.test(id) ? this.#read(id) : undefined;
    if (saved === undefined) this.#known.delete(id);
    else this.#known.set(id, structuredClone(saved));
    return saved;
  }

  /** Whether anything is saved under this id, also when `load` cannot read it. */
  has(id: string): boolean {
    return ID.test(id) && [this.#path(id), `${this.#path(id)}.damaged`].some((path) => existsSync(path));
  }

  /**
   * Never throws: a full disk must not end a turn. `used` is whether the thread got a message: T3 also
   * opens sessions just to read their options, and of those there is nothing to keep.
   */
  save(session: SavedSession, used = session.orchestratorId !== undefined): void {
    const { id } = session;
    const before = this.#known.get(id);
    if (before === undefined && !used) return;
    const path = this.#path(id);
    const temporary = `${path}.${process.pid}.tmp`;
    try {
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      withLock(path, () => {
        const text = this.#text(id);
        // The thread was deleted, here or by another bridge.
        if (text === undefined && before !== undefined) return;
        const theirs = text === undefined ? undefined : this.#parse(id, text);
        // Flushed, or a power cut can leave the renamed file empty.
        writeFileSync(temporary, JSON.stringify(theirs === undefined ? session : merge(session, theirs, before)), { mode: 0o600, flush: true });
        renameSync(temporary, path);
        this.#known.set(id, structuredClone(session));
      });
    } catch (error) {
      console.error(`could not save session ${id}:`, error);
      this.#discard(temporary);
    }
  }

  /** What this process knew of it stays known, so that a late save does not bring it back. */
  remove(id: string): void {
    if (!ID.test(id)) return;
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const path = this.#path(id);
    withLock(path, () => {
      rmSync(path, { force: true });
      rmSync(`${path}.damaged`, { force: true });
    });
  }

  /** ACP session id by orchestrator id; the one saved last when there are several. */
  byOrchestrator(): Map<string, string> {
    const newest = new Map<string, SavedSession>();
    for (const file of this.#files()) {
      const id = file.endsWith('.json') ? file.slice(0, -5) : '';
      const saved = ID.test(id) ? this.#read(id) : undefined;
      if (!saved?.orchestratorId) continue;
      if ((newest.get(saved.orchestratorId)?.savedAt ?? -1) < (saved.savedAt ?? 0)) newest.set(saved.orchestratorId, saved);
    }
    return new Map([...newest].map(([orchestratorId, saved]) => [orchestratorId, saved.id]));
  }
}
