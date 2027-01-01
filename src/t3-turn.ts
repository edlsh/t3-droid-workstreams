// The turn T3 has open. Outside one it drops notices, and starts an empty turn to show anything else in.
import type { SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import type { SavedSession } from './state.ts';

export type Notice = Extract<SessionUpdate, { sessionUpdate: 'notice' }>;

/**
 * When the orchestrator goes to work by itself, T3 opens a turn for that some time later and tells nobody.
 * Meanwhile it keeps plans and messages for that turn, but drops notices.
 */
const STARTING_MS = 5000;

/** `open`: T3 takes plans and messages. `pause`: its turn is about to end, or to wait for the user. */
export type Moment = 'open' | 'pause';

export interface T3TurnHooks {
  send(update: SessionUpdate): void;
  /** The notices that wait are in the saved session. */
  save(): void;
}

export class T3Turn {
  readonly #saved: SavedSession;
  readonly #hooks: T3TurnHooks;
  /** `ready` takes notices too. */
  #stage: 'closed' | 'starting' | 'ready' = 'closed';
  /** T3 follows work it did not ask for only after a prompt, and no longer after Stop. */
  #follows = false;
  readonly #first = Promise.withResolvers<void>();
  /** Settles with T3's first prompt. While T3 still opens the thread, it answers a question or an approval with an error. */
  readonly begun: Promise<void> = this.#first.promise;
  #timer: NodeJS.Timeout | undefined;
  #answer: { id: string; text: string } | undefined;
  readonly #listeners: Record<Moment, ((failure?: string) => void)[]> = { open: [], pause: [] };

  constructor(saved: SavedSession, hooks: T3TurnHooks) {
    this.#saved = saved;
    this.#hooks = hooks;
  }

  /** T3 takes plans and messages. */
  get open(): boolean {
    return this.#stage !== 'closed';
  }

  /** The newest message of this turn, which is what T3 leaves visible once the turn is over. */
  get answer(): { id: string; text: string } | undefined {
    return this.#answer;
  }

  /** `failure` is the error that T3 is about to be told the turn failed with. */
  when(moment: Moment, listener: (failure?: string) => void): void {
    this.#listeners[moment].push(listener);
  }

  /** T3 sent a prompt, which it does with its turn already open. With `isAsking`, notices wait until `settled`. */
  prompted(isAsking = false): void {
    this.#follows = true;
    this.#first.resolve();
    if (!isAsking) this.#enter('ready');
    else if (this.#stage !== 'ready') this.#enter('starting');
  }

  /** The agents were asked once more to take what was picked, which can make a notice about them wrong. */
  settled(): void {
    if (this.#stage === 'starting') this.#enter('ready');
  }

  /** The user pressed Stop. T3 ends its turn before it says so, and ignores what follows. */
  stopped(): void {
    this.#follows = false;
    this.close();
  }

  close(): void {
    clearTimeout(this.#timer);
    this.#stage = 'closed';
    this.#answer = undefined;
  }

  /** Every update about the thread itself passes here on its way to T3. */
  pass(update: SessionUpdate): void {
    if (update.sessionUpdate === 'notice') return this.#notice(update as Notice);
    if (update.sessionUpdate !== 'state_update') {
      this.#read(update);
      return this.#hooks.send(update);
    }
    const { state } = update;
    if (this.open && state !== 'running') this.#tell('pause', (update as { error?: { message: string } }).error?.message);
    this.#hooks.send(update);
    if (state === 'idle') this.close();
    else if (state === 'running' && this.#follows && !this.open) this.#enter('starting');
  }

  /** Takes back a notice that still waits, because it no longer matters. */
  withdraw(title: string): void {
    const waiting = this.#saved.notices ?? [];
    const left = waiting.filter((n) => n.title !== title);
    if (left.length === waiting.length) return;
    this.#saved.notices = left;
    this.#hooks.save();
  }

  #notice(notice: Notice): void {
    if (this.#stage === 'ready') return this.#hooks.send(notice);
    const waiting = (this.#saved.notices ??= []);
    if (waiting.some((n) => n.title === notice.title && n.description === notice.description)) return;
    waiting.push(notice);
    this.#hooks.save();
  }

  #enter(stage: 'starting' | 'ready'): void {
    const opens = !this.open;
    clearTimeout(this.#timer);
    this.#stage = stage;
    if (opens) this.#answer = undefined;
    if (stage === 'starting') this.#timer = setTimeout(() => this.#enter('ready'), STARTING_MS).unref();
    else if (this.#saved.notices?.length) {
      for (const notice of this.#saved.notices.splice(0)) this.#hooks.send(notice);
      this.#hooks.save();
    }
    if (opens) this.#tell('open');
  }

  #tell(moment: Moment, failure?: string): void {
    for (const listener of this.#listeners[moment]) listener(failure);
  }

  #read(update: SessionUpdate): void {
    if (update.sessionUpdate === 'agent_message_chunk') {
      const { messageId: id, content } = update as { messageId: string; content: { text?: string } };
      const before = this.#answer?.id === id ? this.#answer.text : '';
      this.#answer = { id, text: before + (content.text ?? '') };
    } else if (update.sessionUpdate === 'agent_message') {
      const { messageId: id, content } = update as { messageId: string; content?: readonly { text?: string }[] };
      const text = (content ?? []).map((c) => c.text ?? '').join('');
      // Without a text the message was taken back.
      if (text !== '') this.#answer = { id, text };
      else if (this.#answer?.id === id) this.#answer = undefined;
    }
  }
}
