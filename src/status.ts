// A small file about the thread for clients that can read it: T3's own server drops part of what the bridge sends.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface AgentStatus {
  id: string;
  title: string;
  state: 'working' | 'waiting' | 'idle' | 'failed' | 'stopped';
  /** The display name. */
  model?: string;
  effort?: string;
  archived?: true;
  error?: string;
}

export interface WaitingFor {
  kind: 'question' | 'approval';
  /** The one in `session/request_permission`. */
  toolCallId?: string;
  /** The texts as T3 got them. */
  questions?: string[];
}

export interface TaskStatus {
  id: string;
  title: string;
  /** Droid's own word for it. */
  status: string;
  stage?: string;
}

export interface Attention {
  path: string;
  heading?: string;
  note: string;
}

export interface Sections {
  /** Plan holds the thread, also when T3 does not show it as picked. */
  plan?: true;
  /** Where the workstream's shared documents are on this machine. */
  docsRoot?: string;
  agents?: readonly AgentStatus[];
  tasks?: readonly TaskStatus[];
  attention?: readonly Attention[];
}

const GAP_MS = 1000;
/** T3 cuts a file at 1 MiB, and a cut one no longer parses. */
const MAX_BYTES = 1_000_000;

/** Not under XDG_STATE_HOME: the client that reads it cannot see that variable. */
function statusPath(home: string, sessionId: string): string {
  if (!/^[\w-]+$/.test(sessionId)) throw new Error(`not a session id: ${sessionId}`);
  return join(home, '.local', 'state', 't3-droid-workstreams', 'status', `${sessionId}.json`);
}

export function removeStatus(home: string, sessionId: string): void {
  try {
    rmSync(statusPath(home, sessionId), { force: true });
  } catch (error) {
    console.error('could not delete the status file:', error);
  }
}

export class StatusFile {
  readonly #path: string;
  readonly #sections: Sections = {};
  readonly #waiting = new Map<string, WaitingFor>();
  #attached = false;
  #released = false;
  #dirty = false;
  #written = '';
  #failed = false;
  /** Runs until the next write is allowed. */
  #timer: NodeJS.Timeout | undefined;

  constructor(home: string, sessionId: string) {
    this.#path = statusPath(home, sessionId);
  }

  /** Replaces one section; undefined leaves it out. Cheap enough to call on every change. */
  set<K extends keyof Sections>(section: K, value: Sections[K]): void {
    this.#sections[section] = value;
    this.#changed();
  }

  /** What an agent waits for the user to do; undefined once it no longer does. */
  setWaiting(agentId: string, what: WaitingFor | undefined): void {
    if (what === undefined) this.#waiting.delete(agentId);
    else this.#waiting.set(agentId, what);
    this.#changed();
  }

  /** The bridge follows the workstream. Before this nothing is written: T3 opens threads it never uses. */
  attach(): void {
    // A start or resume can finish after T3 closed the thread, or deleted it and this file.
    if (this.#released) return;
    this.#attached = true;
    this.#changed();
  }

  /** The bridge lets go for good. Writes at once, since the process may be about to end. */
  detach(): void {
    this.#released = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#attached) return;
    this.#attached = false;
    this.#write();
  }

  #changed(): void {
    this.#dirty = true;
    if (this.#attached && this.#timer === undefined) this.#writeIn(0);
  }

  #writeIn(ms: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#dirty && this.#write()) this.#writeIn(GAP_MS);
    }, ms).unref();
  }

  /** False when there was nothing new to write. */
  #write(): boolean {
    this.#dirty = false;
    const content = this.#content();
    if (content === this.#written) return false;
    try {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      const temporary = `${this.#path}.${process.pid}.tmp`;
      writeFileSync(temporary, `{"v":1,"updatedAt":${Date.now()},${content.slice(1)}`, { mode: 0o600 });
      renameSync(temporary, this.#path);
      this.#written = content;
    } catch (error) {
      if (!this.#failed) console.error('could not write the status file:', error);
      this.#failed = true;
    }
    return true;
  }

  #content(): string {
    const { plan, docsRoot, agents, tasks, attention } = this.#sections;
    const all = {
      attached: this.#attached,
      plan,
      docsRoot,
      agents: agents?.map((agent) => ({ ...agent, waitingFor: this.#waiting.get(agent.id) })),
      tasks,
      attention,
    };
    // Whoever reads it hides what is missing, so losing a section is better than losing the file.
    for (const smaller of [all, { ...all, tasks: undefined }, { ...all, tasks: undefined, attention: undefined }]) {
      const content = JSON.stringify(smaller);
      if (Buffer.byteLength(content) < MAX_BYTES) return content;
    }
    return JSON.stringify({ attached: this.#attached, plan, docsRoot });
  }
}
