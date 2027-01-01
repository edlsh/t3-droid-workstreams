// What the parts of one T3 thread share: the way to T3, the daemon, and the saved record.
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DroidSessionNotification } from '@factory/droid-sdk';
import type { AgentContext, SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import type { Droid } from './daemon.ts';
import type { Catalog } from './options.ts';
import type { SavedSession, Store } from './state.ts';
import { StatusFile } from './status.ts';
import { T3Turn } from './t3-turn.ts';

/** How long after a cancel the connection may still end because T3 quits. */
const QUIT_MS = 1000;

export interface SessionDeps {
  droid: Droid;
  client: AgentContext;
  store: Store;
  catalog: Catalog;
  /** The user's home folder. */
  home: string;
  /** Where bridge state files live; defaults to `~/.local/state/t3-droid-workstreams`. */
  stateDir?: string | undefined;
  /** Extra instructions appended to the orchestrator's system prompt. */
  extraPrompt?: string | undefined;
  /** Whether the client can show a question form. */
  canAsk: boolean;
  /** Aborts when the connection to the client ends. */
  clientGone: AbortSignal;
}

/** A part that acts on some of a Droid session's notifications and ignores the rest. */
export interface Listener {
  handle(n: DroidSessionNotification): void;
}

export class Thread {
  readonly saved: SavedSession;
  readonly status: StatusFile;
  readonly t3: T3Turn;
  readonly #deps: SessionDeps;
  readonly #agents: () => SavedSession['agents'];
  readonly #onClose: (() => void)[] = [];
  #closed = false;
  /** What T3 is not told while it closes the thread, or has no turn for it. */
  #unsaid: (() => void)[] | undefined;
  #saveTimer: NodeJS.Timeout | undefined;

  constructor(deps: SessionDeps, saved: SavedSession, agents: () => SavedSession['agents']) {
    this.saved = saved;
    this.status = new StatusFile(deps.home, saved.id);
    this.#deps = deps;
    this.#agents = agents;
    this.t3 = new T3Turn(saved, { send: (update) => this.#send(update, saved.id), save: () => this.saveSoon() });
  }

  get id(): string {
    return this.saved.id;
  }

  get droid(): Droid {
    return this.#deps.droid;
  }

  get client(): AgentContext {
    return this.#deps.client;
  }

  get catalog(): Catalog {
    return this.#deps.catalog;
  }

  get home(): string {
    return this.#deps.home;
  }

  get stateDir(): string {
    return this.#deps.stateDir ?? join(this.#deps.home, '.local', 'state', 't3-droid-workstreams');
  }

  get extraPrompt(): string | undefined {
    return this.#deps.extraPrompt;
  }

  get canAsk(): boolean {
    return this.#deps.canAsk;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Nobody is left to answer a question. */
  get gone(): boolean {
    return this.#closed || this.#deps.clientGone.aborted;
  }

  /**
   * Whether a cancel from T3 is the user's. When T3 quits it cancels whatever is open as well, and only
   * the end of the connection, 1 to 5 ms later when measured, tells the two apart. A T3 that is merely
   * slow counts as staying: a question without a card would leave Droid waiting for good.
   */
  async clientStays(): Promise<boolean> {
    if (!this.gone) await sleep(QUIT_MS, undefined, { signal: this.#deps.clientGone }).catch(() => {});
    return !this.gone;
  }

  /** Tells T3 something about this thread, or about the agent `sessionId`. */
  emit(update: SessionUpdate, sessionId: string = this.id): void {
    // A notice waits for the next turn, also over that.
    if (this.#closed && update.sessionUpdate !== 'notice') return;
    if (sessionId === this.id) this.t3.pass(update);
    else this.#send(update, sessionId);
  }

  #send(update: SessionUpdate, sessionId: string): void {
    this.whenTold(() => void this.#deps.client.notify('session/update', { sessionId, update }).catch(() => {}));
  }

  /** T3 closes the thread, or already did. */
  get closing(): boolean {
    return this.#closed || this.#unsaid !== undefined;
  }

  /** For what is only right once T3 has heard everything so far: at once, later, or never when the thread closes. */
  whenTold(act: () => void): void {
    if (this.#unsaid === undefined) act();
    else this.#unsaid.push(act);
  }

  /**
   * The user pressed Stop. T3 waits for the thread to close, and ends its turn and all that is open in it when that is done. Told of
   * the end before, it would take whatever comes next for new work, and show that at work for good.
   */
  hush(): void {
    this.#unsaid ??= [];
  }

  /** The thread stays open after all. */
  speak(): void {
    const unsaid = this.#unsaid ?? [];
    this.#unsaid = undefined;
    if (!this.#closed) for (const act of unsaid) act();
  }

  save(used?: boolean): void {
    clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;
    this.saved.agents = this.#agents();
    this.saved.savedAt = Date.now();
    this.#deps.store.save(this.saved, used);
  }

  saveSoon(): void {
    // What came in after the thread was closed would count as seen, and T3 has not heard of it.
    this.#saveTimer ??= setTimeout(() => (this.#closed ? undefined : this.save()), 500).unref();
  }

  onClose(release: () => void): void {
    this.#onClose.push(release);
  }

  /** From here on T3 is told nothing. */
  close(): void {
    this.#closed = true;
    this.t3.close();
    for (const release of this.#onClose) release();
    this.status.detach();
  }
}
