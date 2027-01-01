// The orchestrator's turn: whether it works, waits or is done, and what T3 is told about that.
import type { DroidSessionNotification } from '@factory/droid-sdk';
import type { SessionUpdate, StateUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import type { Asker } from './dialogs.ts';
import { requestError, turnErrorCode } from './errors.ts';
import { redact } from './redact.ts';
import type { Listener, Thread } from './thread.ts';
import { turnUsage, type TurnUsage } from './usage.ts';

export type Stop = { stopReason: 'end_turn' | 'cancelled' } | { stopReason: 'error'; error: { code: number; message: string } };
export const DONE: Stop = { stopReason: 'end_turn' };
const CANCELLED: Stop = { stopReason: 'cancelled' };

export const failed = (message: string, code = -32603): Stop => ({ stopReason: 'error', error: { code, message: redact(message) } });

/**
 * `error` is what Droid said went wrong, which tells more than the reason. Droid also ends its turn when
 * the user declines an approval, which is no error.
 */
export const stopFor = (reason: string, error?: string): Stop =>
  reason === 'completed' || reason === 'permission_rejected'
    ? DONE
    : reason === 'cancelled'
      ? CANCELLED
      : failed(error ?? `Droid stopped: ${reason.replaceAll('_', ' ')}`, turnErrorCode(reason));

export const stateOf = (working: boolean, pending: number, stop: Stop) =>
  working ? { state: 'running' } : pending > 0 ? { state: 'requires_action' } : { state: 'idle', ...stop };

/** Droid calls a session idle while it waits for work of its own that it left running, such as a command. */
export const waits = (activity?: string, backgroundWork?: number) => activity === 'awaiting_background_work' && backgroundWork !== 0;

export class Turn implements Asker, Listener {
  readonly id: string;
  readonly #thread: Thread;
  readonly #busyAgents: () => string[];
  #controller = new AbortController();
  #working = false;
  #stop: Stop = DONE;
  /** The last error of this turn. */
  #error: string | undefined;
  #lastState = '';
  /** What was used since T3 last heard. T3 adds up every one it is sent, so it goes out once. */
  #usage: TurnUsage | undefined;
  #heldFor: Promise<unknown> | undefined;
  /**
   * The prompt the daemon has not recorded yet. An `idle` seen meanwhile belongs to earlier work,
   * and passing it on would end T3's new turn before it began.
   */
  #unrecorded: string | true | undefined;
  /** How many there were. What `run` began before the last one no longer says how a turn ends. */
  #prompts = 0;
  /** What Droid said of requests, maybe before it confirmed them: recorded, or never to run and how their turn ends. */
  readonly #recorded = new Set<string>();
  readonly #dropped = new Map<string, Stop>();
  /** What Droid said last. T3 hears something else while a prompt is on its way. */
  #atWork = false;
  #compacting = false;
  /** Droid is idle until something it left running wakes it. */
  #waits = false;
  /** An `idle` was held back since the last recorded prompt. */
  #heldIdle = false;
  /** Open questions and approvals of the orchestrator. */
  #pending = 0;
  /** T3 cancelled its turn; `told` once it heard that the turn is over. What Droid does from then on belongs to T3's next turn. */
  #cancelled: 'telling' | 'told' | undefined;
  #onTold: (() => void) | undefined;
  /** Called when Droid, once stopped, goes to work by itself or one of its agents needs the user. */
  #onWork: (() => void) | undefined;

  constructor(thread: Thread, busyAgents: () => string[]) {
    this.id = thread.id;
    this.#thread = thread;
    this.#busyAgents = busyAgents;
  }

  get working(): boolean {
    return this.#working;
  }

  /** Whether Droid is in a turn, whatever T3 was told. It takes messages in during that, and not while it compacts. */
  get inTurn(): boolean {
    return this.#atWork && !this.#compacting;
  }

  /** Aborted when T3 cancels, for prompts that block the orchestrator. */
  get stopped(): AbortSignal {
    return this.#controller.signal;
  }

  handle(n: DroidSessionNotification): void {
    switch (n.type) {
      case 'create_message':
        if (n.requestId === undefined) return;
        this.#recorded.add(n.requestId);
        this.#heldIdle = false;
        if (n.requestId === this.#unrecorded) this.#unrecorded = undefined;
        return;
      case 'droid_working_state_changed': {
        const begins = !this.#atWork && n.newState !== 'idle';
        this.#atWork = n.newState !== 'idle';
        this.#compacting = n.newState === 'compacting_conversation';
        this.#waits = waits(n.activity, n.backgroundWork);
        this.#heldIdle = !this.#atWork && this.#unrecorded !== undefined;
        if (!this.#heldIdle) this.#setWorking(this.#atWork, this.#stop);
        if (begins) this.wake();
        return;
      }
      case 'agent_turn_completed':
        this.#stop = stopFor(n.reason, this.#error);
        this.#error = undefined;
        this.#usage = turnUsage(n, this.#usage);
        return n.unstarted === true ? this.#drop(n.turnId, this.#stop) : undefined;
      case 'error': {
        const message = redact(n.message);
        if (n.unstarted === true) return this.#drop(n.turnId, failed(message));
        this.#error = message;
        return;
      }
      case 'queued_message_handed_back':
        return this.#drop(n.requestId, CANCELLED);
      case 'queued_messages_discarded':
        for (const id of n.drainedRequestIds ?? (n.messages ?? [n]).map((m) => m.requestId)) if (id !== undefined) this.#drop(id, CANCELLED);
        return;
      case 'user_message_settled':
        // Any other cause means that a turn has dealt with it.
        return this.#drop(n.requestId, n.cause === 'deleted' ? CANCELLED : this.#stop);
      case 'session_process_exited':
      case 'session_inactivity':
        return this.#exited(n.message);
      case 'session_closed':
        return this.#exited('This workstream was closed outside of T3. Your next message opens it again.');
      default:
        return;
    }
  }

  /** A prompt is about to be sent. */
  expectPrompt(): void {
    this.#unrecorded = true;
    this.#prompts += 1;
    this.#error = undefined;
  }

  /** The daemon took the prompt; it may already have recorded it, and even be done with it. */
  promptSent(requestId: string): void {
    // Over already, so there is nothing to wait for.
    if (!this.#working) return;
    this.#unrecorded = this.#recorded.has(requestId) ? undefined : requestId;
    const dropped = this.#dropped.get(requestId);
    if (dropped !== undefined) this.#drop(requestId, dropped);
    else if (this.#unrecorded === undefined && this.#heldIdle) this.end(this.#stop);
  }

  /** Droid will not run this prompt; an older one does not say which. When it works on something else, the turn goes on with that. */
  #drop(requestId: string | undefined, stop: Stop): void {
    if (requestId !== undefined) {
      this.#dropped.set(requestId, stop);
      const recorded = this.#unrecorded === undefined && this.#recorded.has(requestId);
      if (requestId !== this.#unrecorded && !recorded) return;
    }
    if (!this.#working) return;
    this.#unrecorded = undefined;
    if (!this.#atWork) this.end(stop);
  }

  /** Droid got the prompt as an answer to `asker`, which goes to work with it. */
  answered(asker: string): void {
    this.#unrecorded = undefined;
    if (asker !== this.id && !this.inTurn) this.end(DONE);
  }

  start(): void {
    this.#setWorking(true, DONE);
  }

  end(stop: Stop): void {
    this.#setWorking(false, stop);
  }

  /** The prompt never became a turn. What Droid did already goes on. */
  refuse(message: string, code: number): void {
    this.fail(message, code);
    if (this.#atWork) this.start();
  }

  fail(message: string, code?: number): void {
    this.#unrecorded = undefined;
    this.end(failed(message, code));
  }

  /** Droid went away, or the connection to it, and no `idle` follows. */
  lost(message: string, code?: number): void {
    this.#atWork = this.#waits = false;
    if (this.#working) this.fail(message, code);
    else this.report();
  }

  /** A prompt that is just being sent brings Droid back, or fails by itself. */
  #exited(message: string): void {
    if (this.#unrecorded === true) this.#atWork = this.#waits = false;
    else this.lost(message);
  }

  /**
   * Makes a turn of work that is no prompt. The daemon goes idle before it says that such work failed.
   * A turn the orchestrator began by itself meanwhile goes on.
   */
  async run(work: () => Promise<unknown>): Promise<void> {
    this.expectPrompt();
    this.start();
    this.#atWork = false;
    const prompts = this.#prompts;
    const over = () => prompts !== this.#prompts;
    try {
      await work();
      if (over()) return;
      this.#unrecorded = undefined;
      if (!this.inTurn) this.end(DONE);
    } catch (error) {
      if (over()) return;
      const { message, code } = requestError(error);
      this.fail(message, code);
      if (this.inTurn) this.start();
    }
  }

  /**
   * T3 ends its turn at once, though Droid may still work. T3 cancels for a message that comes meanwhile as well, and does
   * not send it before it hears this. `told` is called right after.
   */
  cancel(told: () => void): void {
    this.#closeCards();
    if (this.#cancelled === 'told') return;
    this.#cancelled = 'telling';
    this.#onTold = told;
    this.report();
  }

  #closeCards(): void {
    this.#controller.abort();
    this.#controller = new AbortController();
  }

  /** Droid stopped as well. Its own `idle` may come a little later. */
  interrupted(onWork: () => void): void {
    if (this.#cancelled === undefined) return;
    // Those that did not open yet.
    this.#closeCards();
    this.#unrecorded = undefined;
    this.#working = this.#atWork;
    this.#onWork = onWork;
  }

  /** There is something new for T3, also after a cancel that no message followed. */
  wake(): void {
    this.#onWork?.();
  }

  /** What Droid does belongs to a turn of T3 again. Returns false if it always did. */
  reopen(): boolean {
    if (this.#cancelled === undefined) return false;
    this.#cancelled = this.#onTold = this.#onWork = undefined;
    this.#lastState = '';
    if (this.#working) this.start();
    return true;
  }

  /** What the daemon says after a resume. T3 forgot what it knew, so the next `report` tells it either way. */
  restore(state: string, activity?: string): void {
    this.#working = this.#atWork = state !== 'idle';
    this.#compacting = state === 'compacting_conversation';
    this.#waits = waits(activity);
    this.forgetReport();
  }

  /** Replay can send state before T3 starts listening to live updates. */
  forgetReport(): void {
    this.#lastState = '';
  }

  /** T3 takes agents in only while a turn is open, so this one ends after `work`, unless it fails or is stopped. */
  holdOpen(work: Promise<unknown>): void {
    this.#heldFor = work;
    const release = () => {
      if (this.#heldFor !== work) return;
      this.#heldFor = undefined;
      this.report();
    };
    work.then(release, release);
  }

  /** The orchestrator goes idle with its question still open; T3 drops the question if told so. */
  addPending(change: 1 | -1): void {
    this.#pending += change;
    // T3 ends the turn on `idle` before it clears its "Action required" step, which then stays
    // open for good. `running` in between clears it.
    if (this.#pending === 0 && (!this.#working || this.#cancelled === 'telling')) this.#tell({ state: 'running' });
    this.report();
  }

  #setWorking(working: boolean, stop: Stop): void {
    // One that is left over belongs to work that did not end as a turn.
    if (working && !this.#working) this.#error = undefined;
    this.#working = working;
    this.#stop = working ? DONE : stop;
    this.report();
  }

  /** Tells T3 the state of the thread, with what goes on in the background, when it changed. */
  report(): void {
    if (this.#cancelled === undefined) {
      if (this.#heldFor !== undefined && !this.#working && this.#pending === 0 && this.#stop === DONE) return;
      return this.#tell(stateOf(this.#working, this.#pending, this.#stop));
    }
    // T3 does not end a turn that still has a card open.
    if (this.#cancelled === 'told' || this.#pending > 0) return;
    this.#lastState = '';
    this.#tell(stateOf(false, 0, CANCELLED));
    this.#cancelled = 'told';
    this.#onTold?.();
  }

  #tell(now: ReturnType<typeof stateOf>): void {
    const agents = this.#busyAgents().map((sessionId) => ({ type: 'subagent' as const, sessionId }));
    // T3 shows any terminal it knows nothing else of as a command that runs. Droid does not always say what it waits for.
    const own = this.#waits ? [{ type: 'terminal' as const, terminalId: 'background-work' }] : [];
    const state = { ...now, background: [...agents, ...own] } as StateUpdate;
    const key = JSON.stringify(state);
    if (key === this.#lastState) return;
    this.#lastState = key;
    const usage = state.state === 'idle' ? this.#usage : undefined;
    if (usage !== undefined) this.#usage = undefined;
    this.#thread.emit({ sessionUpdate: 'state_update', ...state, ...(usage === undefined ? {} : { usage }) } as SessionUpdate);
  }
}
