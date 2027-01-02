// The agents of a workstream: who there is, what each one is doing, and the timeline T3 shows for it.
import { ConnectionError, type DroidSession, type DroidSessionNotification, type SessionMessage } from '@factory/droid-sdk';
import type { StateUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import { spawnPrompt } from './checkpoint.ts';
import type { Droid } from './daemon.ts';
import type { Asker } from './dialogs.ts';
import { attempt, isGone, isNotRunning, retry } from './errors.ts';
import { docsFolder } from './folder.ts';
import { messagesSince, writtenText, type Phase } from './history.ts';
import type { Attachments } from './prompts.ts';
import { redact } from './redact.ts';
import type { Review } from './reviews.ts';
import type { SavedAgent } from './state.ts';
import type { AgentStatus } from './status.ts';
import type { Listener, Thread } from './thread.ts';
import type { ToolHooks } from './tools.ts';
import { Translator } from './translate.ts';
import { DONE, failed, stateOf, stopFor, waits, type Stop } from './turn.ts';

/** How far back to look for the calls whose results come next. */
const CALLS_BEFORE = 50;

/** What T3 0.1.18 tells a thread about work it saw running before it restarted, or before this bridge exited. */
const LOST_WORK = /(?<=^|\n\n)Note: ([^\n]+?), and this background work was cancelled before it finished\.[^\n]*((?:\n- [^\n]*)+)/;
/** T3 puts this between its own notes and what the user typed. */
const TYPED = '\n\nUser message:\n';

/** What the user typed, without T3's note about cancelled work. Undefined when T3 adds anything else that Droid has to read. */
export function typedAlone(prompt: string): string | undefined {
  if (prompt.endsWith('</workspace_folders>')) return undefined;
  const typed = prompt.indexOf(TYPED);
  return typed >= 0 && prompt.slice(0, typed).replace(LOST_WORK, '') === '' ? prompt.slice(typed + TYPED.length) : prompt;
}

type Workstream = Awaited<ReturnType<Droid['unstable']['workstreams']['list']>>[number];
type Opened = Awaited<ReturnType<Droid['sessions']['listOpened']>>[number];

const isWorking = (state: string, activity?: string, backgroundWork?: number) => state !== 'idle' || waits(activity, backgroundWork);

export interface RosterHooks {
  /** Opens a connection to an agent's session. `isOver` says when nobody waits for it any more. */
  connect(agent: Agent, isOver: () => boolean): Promise<DroidSession>;
  /** Someone gave an agent work. */
  sent(agent: Agent): void;
  phase(): Phase;
  /** An agent's session said something. */
  heard(agent: Agent, n: DroidSessionNotification): void;
  /** An agent asked the user to look at a document. */
  review(review: Review): void;
  /** An agent's state changed, which can change the state of the thread. */
  changed(): void;
}

interface AgentHooks extends Pick<ToolHooks, 'onSpawn' | 'onSend' | 'onRename' | 'onArchive' | 'onReview'> {
  titleOf(id: string): string | undefined;
  /** Its state, or what else the status file says about it. */
  changed(): void;
  /** It started or finished a helper of its own. */
  helper(n: DroidSessionNotification): void;
}

interface Told {
  text: string;
  /** Unset once T3 has seen it on the agent's timeline. */
  messageId?: string;
}

interface Sent {
  callId: string;
  text: string;
  /** Whether T3 has it: `maybe` when it was sent in an earlier life of this bridge. */
  shown: 'yes' | 'maybe' | 'no';
}

export class Agent implements Asker, Listener {
  readonly id: string;
  title: string;
  /** The agent that started this one; unset for the orchestrator. */
  parent: Agent | undefined;
  /** The call that started it, and what it was asked to do. */
  readonly origin: { callId?: string | undefined; prompt?: string | undefined } = {};
  /** What the orchestrator sent it after that, oldest first. */
  readonly sends: Sent[] = [];
  /** Messages from T3 that it has not taken up yet. */
  readonly told: Told[] = [];
  working = false;
  /** How its last turn ended. */
  stop: Stop = DONE;
  archived = false;
  model: string | undefined;
  effort: string | undefined;
  /** The newest message T3 was sent, or -1. */
  lastSeq = -1;
  /** When, in ms, this bridge last heard or read what it did. A lost connection says nothing, so later is unknown. */
  seenAt: number | undefined;
  /** Until when, in ms, `stop` is right, although T3 may not have seen all of the work before that. */
  stoppedAt: number | undefined;
  /** Whether T3 missed something, as far as one can tell without reading it. */
  news: 'none' | 'maybe' | 'sure' = 'none';
  /** Set while this bridge follows the agent. */
  session: DroidSession | undefined;
  /** Nobody could follow it, so it may be at work without this bridge knowing. */
  unfollowed = false;
  phase: Phase = 'live';
  readonly translator: Translator;
  readonly #thread: Thread;
  readonly #hooks: AgentHooks;
  #controller = new AbortController();
  /** T3 ignores traffic of an agent it has not been told about. */
  #announced = false;
  /** Open questions and approvals. */
  #pending = 0;
  #error: { turnId?: string; message: string } | undefined;

  constructor(id: string, title: string, thread: Thread, hooks: (agent: Agent) => AgentHooks) {
    this.id = id;
    this.title = title;
    this.#thread = thread;
    this.#hooks = hooks(this);
    const { onSpawn, onSend, onRename, onArchive, onReview, titleOf } = this.#hooks;
    this.translator = new Translator(
      {
        emit: (update) => {
          if (this.phase === 'replay') return;
          this.introduce();
          thread.emit(update, id);
        },
        worker: true,
        cwd: thread.saved.cwd,
        docs: () => docsFolder(thread),
        ...{ onSpawn, onSend, onRename, onArchive, onReview },
      },
      titleOf,
    );
  }

  get announced(): boolean {
    return this.#announced;
  }

  get busy(): boolean {
    return this.working || this.#pending > 0;
  }

  /** Aborts when it is stopped, for the questions it left open. Work after that gets a new one. */
  get stopped(): AbortSignal {
    return this.#controller.signal;
  }

  get status(): AgentStatus {
    const { id, title, working, stop, effort } = this;
    const model = this.#thread.catalog.models.find((m) => m.id === this.model)?.displayName ?? this.model;
    const state = this.#pending > 0 ? 'waiting' : working ? 'working' : stop.stopReason === 'error' ? 'failed' : stop.stopReason === 'cancelled' ? 'stopped' : 'idle';
    return {
      id,
      title,
      state,
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined || effort === 'none' ? {} : { effort }),
      ...(this.archived ? { archived: true } : {}),
      ...(state === 'failed' && stop.stopReason === 'error' ? { error: stop.error.message } : {}),
    };
  }

  handle(n: DroidSessionNotification): void {
    const now = Date.now();
    this.#thread.whenTold(() => (this.seenAt = now));
    switch (n.type) {
      case 'create_message':
        this.#thread.whenTold(() => {
          // It can come in while the history that has it already is being read.
          if ((n.message.seq ?? Infinity) <= this.lastSeq) return;
          this.#received(n.message);
          this.#saw(n.message);
        });
        this.#thread.saveSoon();
        break;
      case 'droid_working_state_changed':
        this.setWorking(isWorking(n.newState, n.activity, n.backgroundWork));
        break;
      case 'agent_turn_completed': {
        const sameTurn = this.#error?.turnId === undefined || n.turnId === undefined || this.#error.turnId === n.turnId;
        this.#ended(stopFor(n.reason, sameTurn ? this.#error?.message : undefined), n.unstarted === true);
        this.#error = undefined;
        break;
      }
      case 'error':
        this.#error = { turnId: n.turnId, message: redact(n.message) };
        this.#ended(failed(this.#error.message), n.unstarted === true);
        break;
      case 'session_process_exited':
        // A helper's process also ends when it is done.
        if (this.working) this.#ended(failed(redact(n.message)), true);
        break;
      case 'session_closed':
        if (this.working) this.#ended(stopFor('cancelled'), true);
        else this.halt();
        break;
      case 'session_title_updated':
        // The others are Droid's own guesses; the title came with the agent.
        if (n.updateType === undefined || n.updateType === 'manual_rename') this.rename(n.title);
        break;
      case 'settings_updated':
        this.uses(n.settings.modelId, n.settings.reasoningEffort);
        break;
      case 'child_session_available':
      case 'child_session_settled':
        this.#hooks.helper(n);
        break;
    }
    this.translator.handle(n);
  }

  #saw(m: SessionMessage, useSettings = true): void {
    this.lastSeq = Math.max(this.lastSeq, m.seq ?? 0);
    if (useSettings) this.uses(m.modelId, m.reasoningEffort);
  }

  uses(model: string | null | undefined, effort: string | null | undefined): void {
    if (model == null || (model === this.model && (effort ?? undefined) === this.effort)) return;
    this.model = model;
    this.effort = effort ?? undefined;
    this.#hooks.changed();
  }

  rename(title: string): void {
    if (title === this.title) return;
    this.title = title;
    if (this.#announced) this.announce();
    this.#thread.saveSoon();
    this.#hooks.changed();
  }

  start(): void {
    this.setWorking(true);
  }

  setWorking(working: boolean): void {
    if (working && this.stopped.aborted) this.#controller = new AbortController();
    if (this.working === working) return;
    this.working = working;
    if (working) {
      this.stop = DONE;
      this.#error = undefined;
    }
    this.announce();
    this.#hooks.changed();
  }

  /** A turn ended. Droid mostly says `idle` right after that, but not when the turn never began. */
  #ended(stop: Stop, idle: boolean): void {
    const changed = JSON.stringify(stop) !== JSON.stringify(this.stop);
    this.stop = stop;
    if (stop.stopReason === 'cancelled') this.#controller.abort();
    if (this.working) {
      if (idle) this.setWorking(false);
    } else if (changed) {
      this.announce();
      this.#hooks.changed();
    }
  }

  /** The session that started it with the Task tool says how it went. */
  settle(status: string): void {
    this.unfollowed = false;
    const known = status === 'completed' || status === 'cancelled' || this.stop.stopReason !== 'error';
    this.#ended(known ? stopFor(status) : this.stop, true);
  }

  /** T3 would show it at work for good: nobody would hear that it is done. */
  lose(): void {
    this.unfollowed = true;
    if (this.working) this.#ended(failed('Lost sight of this agent. It may still be running.'), true);
  }

  /** The same before T3 has heard of it. */
  drop(): void {
    this.unfollowed = true;
    this.working = false;
  }

  /** The user stopped it. */
  halt(): void {
    if (this.unfollowed) {
      this.unfollowed = false;
      this.#ended(stopFor('cancelled'), true);
    } else if (!this.working && this.#pending > 0) this.stop = stopFor('cancelled');
    this.#controller.abort();
  }

  addPending(change: 1 | -1): void {
    this.#pending += change;
    if (change === 1 || this.#announced) this.announce();
    this.#hooks.changed();
  }

  /** T3 was closed, or the connection to the daemon was: both start over. */
  forget(): void {
    this.#announced = false;
    if (this.unfollowed) {
      this.unfollowed = false;
      this.working = true;
      this.stop = DONE;
    }
    this.disconnected();
  }

  /** Its connection is gone, or no longer of use. */
  disconnected(): void {
    this.#error = undefined;
    const { session } = this;
    if (session === undefined) return;
    this.session = undefined;
    // One connection to the daemon cannot open a session twice.
    session.detach().catch(() => {});
    // Droid asks again over the new connection.
    this.#controller.abort();
    this.#controller = new AbortController();
  }

  // --- what T3 is told ------------------------------------------------------

  /** Tells T3 the agent's title and state. */
  announce(): void {
    if (!this.#announced) return this.introduce();
    this.#thread.emit(
      {
        sessionUpdate: 'subagent_update',
        sessionId: this.id,
        title: this.title,
        capabilities: { cancel: {} },
        state: stateOf(this.working, this.#pending, this.stop) as StateUpdate,
      },
      this.parent?.id,
    );
  }

  /**
   * Tells T3 about the agent before anything it does. T3 knows an agent's timeline by the first message
   * it hears of, so after each resume that has to be the one that started it, or there are two timelines.
   */
  introduce(): void {
    if (this.#announced) return;
    this.#announced = true;
    this.parent?.introduce();
    this.announce();
    this.origin.callId ??= this.id;
    this.#prompted(this.origin.callId, this.origin.prompt ?? this.title);
    // T3 takes every prompt for the start of new work.
    if (!this.working) this.announce();
  }

  /** A message it got, which T3 shows as a prompt in its timeline. */
  prompt(messageId: string, text: string): void {
    this.introduce();
    if (messageId !== this.origin.callId) this.#prompted(messageId, text);
  }

  #prompted(messageId: string, text: string): void {
    this.#thread.emit({ sessionUpdate: 'session_message', messageId, senderSessionId: this.parent?.id ?? this.#thread.id, recipientSessionId: this.id, content: [{ type: 'text', text }] }, this.id);
  }

  /** Whether this is what it was started with. That has the id of the session, except for a helper; only hidden context comes before it. */
  #starts(m: SessionMessage): boolean {
    return m.id === this.id || (m.seq !== undefined && m.seq <= 1);
  }

  /** Shows a message that came neither through T3 nor from the orchestrator: from another agent or the Factory app. */
  #received(m: SessionMessage): void {
    const text = writtenText(m);
    if (text === undefined || this.#starts(m) || m.sender?.kind === 'orchestrator' || m.sender?.kind === 'work-update') return;
    const told = this.told.findIndex((sent) => sent.text === text);
    // It takes them up in order.
    if (told >= 0) {
      const sent = this.told[told]!;
      this.told.splice(0, told + 1);
      // The notification can beat the receipt.
      if (sent.messageId !== undefined) this.prompt(sent.messageId, text);
    } else this.prompt(m.id, m.sender?.kind === 'agent' ? `From ${m.sender.title ?? 'another agent'}:\n\n${text}` : text);
  }

  /** Shows what it did since T3 last heard of it. `messages` can start earlier, `working` says whether it goes on. */
  catchUp(messages: readonly SessionMessage[], working: boolean): void {
    const { news: expected } = this;
    this.news = 'none';
    const first = messages.find((m) => this.#starts(m) && writtenText(m) !== undefined);
    if (first !== undefined) this.origin.prompt ??= writtenText(first);
    const news = messages.filter((m) => (m.seq ?? 0) > this.lastSeq);
    this.phase = 'replay';
    for (const m of messages.slice(0, messages.length - news.length)) this.translator.message(m);
    this.phase = 'missed';
    if (working) {
      this.setWorking(true);
      this.introduce();
    } else if (!this.unfollowed && news.some((m) => this.stoppedAt === undefined || m.createdAt > this.stoppedAt)) this.stop = DONE;
    // The open session's settings are newer than its history. Older handles may omit them.
    const useMessageSettings = this.session?.settings?.modelId == null;
    const delivered = this.#delivered(news);
    for (const m of news) {
      const sent = delivered.get(m);
      if (sent === undefined) this.#thread.whenTold(() => this.#received(m));
      else if (sent.shown !== 'yes') this.#show(sent);
      this.translator.message(m);
      this.#thread.whenTold(() => this.#saw(m, useMessageSettings));
    }
    // These still wait for it to finish something.
    const queued = this.sends.filter((s) => s.shown === 'no');
    for (const sent of queued) this.#show(sent);
    this.phase = 'live';
    if (!working && this.working) this.setWorking(false);
    else if (news.length > 0 || queued.length > 0 || expected === 'sure') this.announce();
  }

  #show(sent: Sent): void {
    sent.shown = 'yes';
    this.prompt(sent.callId, sent.text);
  }

  /** Which message is which send. Droid may put a header before the text, and one text can be sent twice. */
  #delivered(news: readonly SessionMessage[]): Map<SessionMessage, Sent> {
    const found = new Map<SessionMessage, Sent>();
    let left = this.sends.length;
    for (const m of [...news].reverse()) {
      const text = m.sender?.kind === 'orchestrator' ? writtenText(m)?.trimEnd() : undefined;
      if (text === undefined) continue;
      const at = this.sends.findLastIndex((s, i) => i < left && text.endsWith(s.text.trimEnd()));
      if (at < 0) continue;
      found.set(m, this.sends[at]!);
      left = at;
    }
    return found;
  }
}

export class Roster implements Listener {
  readonly #thread: Thread;
  readonly #hooks: RosterHooks;
  readonly #agents = new Map<string, Agent>();
  readonly #attaching = new Map<string, Promise<void>>();
  /** A helper may finish before its attachment drains the final messages. */
  readonly #settling = new Map<string, string>();
  readonly #reading = new Map<string, Promise<void>>();
  /** Those to visit. */
  readonly #due = new Set<Agent>();
  #visiting: Promise<void> | undefined;
  /** Messages of the user on their way to an agent. */
  readonly #telling = new Map<Promise<unknown>, () => void>();
  /** Counts resumes. What began before the last one is of no use after it. */
  #round = 0;

  constructor(thread: Thread, hooks: RosterHooks) {
    this.#thread = thread;
    this.#hooks = hooks;
    this.#load(thread.saved.agents);
  }

  /** Whether it looks for what the agents did while nobody listened. */
  get catchingUp(): boolean {
    return this.#visiting !== undefined;
  }

  get all(): Agent[] {
    return [...this.#agents.values()];
  }

  get(id: string): Agent | undefined {
    return this.#agents.get(id);
  }

  /** The agent with this id, new to the roster or not. */
  add(id: string, title: string): Agent {
    const known = this.#agents.get(id);
    if (known !== undefined) return known;
    const agent = new Agent(id, title, this.#thread, (by) => ({
      titleOf: (other) => (other === this.#thread.saved.orchestratorId ? 'the orchestrator' : this.#agents.get(other)?.title),
      changed: () => this.#changed(),
      helper: (n) => this.handle(n, by),
      onSpawn: (spawned) => this.spawned(spawned, by),
      onSend: (sent) => this.sent(sent, by),
      onRename: (renamed) => this.renamed(renamed),
      onArchive: (archived) => this.archived(archived, by),
      onReview: (review) => (by.phase === 'replay' ? undefined : this.#hooks.review({ ...review, agent: by.id })),
    }));
    this.#agents.set(id, agent);
    return agent;
  }

  #changed(): void {
    this.#publish();
    if (this.#hooks.phase() === 'live') this.#hooks.changed();
  }

  #publish(): void {
    this.#thread.status.set('agents', this.all.map((a) => a.status));
  }

  // --- remembering them -----------------------------------------------------

  /** What to keep of the agents in the saved session. */
  toSave(): SavedAgent[] {
    return this.all.map(({ id, title, lastSeq, origin, parent, seenAt, stoppedAt, working, unfollowed, news, stop, archived, model, effort, told }) => ({
      id,
      title,
      lastSeq,
      ...(origin.callId === undefined ? {} : { callId: origin.callId }),
      ...(parent === undefined ? {} : { parentId: parent.id }),
      seenAt: seenAt ?? 0,
      ...(stoppedAt === undefined ? {} : { stoppedAt }),
      // Also one whose end T3 has yet to hear of.
      ...(working || unfollowed || news === 'sure' ? { working: true } : {}),
      ...(stop === DONE || unfollowed ? {} : { stop }),
      ...(archived ? { archived } : {}),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(told.length === 0 ? {} : { told: told.map(({ text, messageId }) => messageId === undefined ? text : { text, messageId }) }),
    }));
  }

  #load(saved: readonly SavedAgent[]): void {
    for (const s of saved) {
      const agent = this.add(s.id, s.title);
      agent.lastSeq = s.lastSeq;
      agent.origin.callId = s.callId;
      agent.seenAt = s.seenAt ?? this.#thread.saved.savedAt ?? 0;
      agent.stoppedAt = s.stoppedAt;
      agent.working = s.working === true;
      agent.stop = s.stop ?? DONE;
      agent.archived = s.archived === true;
      agent.model = s.model;
      agent.effort = s.effort;
      agent.told.push(...(s.told ?? []).map((sent) => typeof sent === 'string' ? { text: sent } : { ...sent }));
    }
    for (const { id, parentId } of saved) if (parentId !== undefined) this.#agents.get(id)!.parent = this.#agents.get(parentId);
    this.#publish();
  }

  // --- what the orchestrator does with them ---------------------------------

  /** `by` is the agent that did it; unset for the orchestrator. */
  #phase(by: Agent | undefined): Phase {
    return by === undefined ? this.#hooks.phase() : by.phase;
  }

  spawned({ id, title, prompt, callId }: { id: string; title: string; prompt: string; callId: string }, by?: Agent): void {
    const isNew = !this.#agents.has(id);
    const agent = this.add(id, title);
    if (isNew) agent.parent = by;
    agent.origin.callId ??= callId;
    agent.origin.prompt = prompt;
    const phase = this.#phase(by);
    if (phase === 'missed') this.#missed(agent);
    else if (phase === 'replay' && isNew) this.#due.add(agent);
    if (phase !== 'live') return;
    agent.start();
    this.#thread.saveSoon();
    this.#thread.whenTold(() => void this.attach(agent, true));
  }

  sent({ to, text, callId }: { to: string; text: string; callId: string }, by?: Agent): void {
    if (to === this.#thread.saved.orchestratorId) return;
    const agent = this.add(to, 'Agent');
    const phase = this.#phase(by);
    // A message brings an archived agent back.
    agent.archived = false;
    // One from another agent is shown when it arrives, since that agent may be read later than this one.
    if (by === undefined) agent.sends.push({ callId, text, shown: phase === 'live' ? 'yes' : phase === 'missed' ? 'no' : 'maybe' });
    if (phase === 'missed') this.#missed(agent);
    if (phase !== 'live') return;
    if (by === undefined) agent.prompt(callId, text);
    this.#changed();
    this.#hooks.sent(agent);
    this.#thread.whenTold(() => void this.attach(agent, true));
  }

  /** Someone started it or wrote to it while nobody listened. */
  #missed(agent: Agent): void {
    agent.news = 'sure';
    if (agent.session === undefined) this.#due.add(agent);
  }

  renamed({ id, title }: { id: string; title: string }): void {
    this.add(id, title).rename(title);
  }

  archived({ id }: { id: string }, by?: Agent): void {
    const agent = this.#agents.get(id);
    if (agent === undefined) return;
    agent.archived = true;
    if (this.#phase(by) !== 'live') return;
    if (!agent.working) this.#release(agent);
    this.#thread.saveSoon();
    this.#changed();
  }

  /** Helpers that a session starts with its Task tool. */
  handle(n: DroidSessionNotification, by?: Agent): void {
    if (n.type === 'child_session_available') {
      const title = n.description ?? n.subagentType ?? 'Subagent';
      const known = this.#agents.get(n.childSessionId);
      if (known === undefined) return this.spawned({ id: n.childSessionId, title, prompt: title, callId: n.toolUseId ?? n.childSessionId }, by);
      // The Task tool can also resume one that was done.
      if (!this.#settling.delete(known.id) && known.session !== undefined) return;
      known.start();
      this.#thread.whenTold(() => void this.attach(known, true));
    } else if (n.type === 'child_session_settled') {
      const agent = this.#agents.get(n.childSessionId);
      if (agent === undefined) return;
      if (this.#attaching.has(agent.id)) this.#settling.set(agent.id, n.status);
      else this.#settle(agent, n.status);
    }
  }

  #settle(agent: Agent, status: string): void {
    agent.settle(status);
    this.#release(agent);
  }

  // --- what the user does with them -----------------------------------------

  /** Hands a message to an agent this bridge follows; T3 shows it in that agent's timeline. */
  tell(agent: Agent, session: DroidSession, text: string, messageId: string, attachments: Attachments = {}): Promise<unknown> {
    if (this.#thread.closing) return Promise.reject(new Error('The workstream was stopped.'));
    const pending: Told = { text, messageId };
    agent.told.push(pending);
    this.#thread.saveSoon();
    const withdrawn = Promise.withResolvers<never>();
    const telling = (async () => {
      let receipt;
      try {
        const sent = Object.keys(attachments).length === 0 ? session.queueMessage(text) : session.queueMessage(text, attachments);
        receipt = await Promise.race([sent, withdrawn.promise]);
      } catch (error) {
        if (error instanceof ConnectionError) {
          // A missing receipt can detach just this handle. The prompt may still run.
          if (agent.session === session) {
            agent.disconnected();
            agent.lose();
          }
          throw new Error('Droid did not confirm the message. Check whether it ran before sending it again.');
        }
        const index = agent.told.indexOf(pending);
        if (index >= 0) agent.told.splice(index, 1);
        this.#thread.saveSoon();
        throw error;
      }
      this.#thread.whenTold(() => {
        if (this.#thread.closed || !agent.told.includes(pending)) return;
        agent.prompt(messageId, text);
        delete pending.messageId;
        this.#thread.saveSoon();
      });
      return receipt;
    })();
    this.#telling.set(telling, () => {
      if (agent.session === session) agent.disconnected();
      withdrawn.reject(new ConnectionError('Droid did not confirm the message before Stop.'));
    });
    const done = () => void this.#telling.delete(telling);
    telling.then(done, done);
    return telling;
  }

  withdrawPending(): void {
    for (const withdraw of this.#telling.values()) withdraw();
  }

  /** The agents that have a message of the user but did not begin with it, once Droid has all that are on their way. */
  async told(): Promise<string[]> {
    await Promise.allSettled(this.#telling.keys());
    return this.all.filter((a) => a.told.length > 0).map((a) => a.id);
  }

  /**
   * Corrects T3's note about cancelled work. The agents went on without T3, and an orchestrator that
   * believes the note has them do everything twice.
   */
  async correct(prompt: string): Promise<string> {
    const typed = prompt.indexOf(TYPED);
    const notes = typed < 0 ? prompt : prompt.slice(0, typed);
    const found = LOST_WORK.exec(notes);
    if (found === null) return prompt;
    const [note, cause, work] = found;
    const after = notes.slice(found.index + note.length);
    // Without a typed message T3 adds nothing but these. Anything else is a user quoting the note.
    if (typed < 0 && (found.index > 0 || !/^(?:$|\n\nContinue where you left off\.|\n\n<workspace_folders>)/.test(after))) return prompt;

    const open = new Map((await this.#opened()).map((s) => [s.id, s]));
    const now = work!.replace(/^- subagent: .*\(id (\S+)\)$/gm, (line, callId: string) => {
      const agent = this.all.find((a) => a.origin.callId === callId);
      if (agent === undefined) return line;
      const state = open.get(agent.id);
      return `- ${agent.title} (session ${agent.id}) is ${state !== undefined && isWorking(state.workingState, state.activity) ? 'still working' : 'not working any more'}.`;
    });
    const told = `Note: ${cause}, but this work does not depend on that. An agent that is still working goes on with what it was asked, so do not start it again or send it the same work. Look at what any other one did before you repeat its work:${now}`;
    return prompt.slice(0, found.index) + told + prompt.slice(found.index + note.length);
  }

  /** The whole workstream was stopped, also those whose own word on that did not get here. */
  stopped(): void {
    for (const agent of this.all) {
      if (agent.working) agent.settle('cancelled');
      agent.stoppedAt = Date.now();
    }
  }

  async stop(agent: Agent): Promise<void> {
    let ended = false;
    try {
      // Not over a new connection: that would start a process for an agent that has none.
      await (agent.session?.interrupt() ?? this.#thread.droid.sessions.interrupt(agent.id));
    } catch (error) {
      if (!isNotRunning(error) && !isGone(error)) {
        console.error(`could not stop agent ${agent.id}:`, error);
        throw new Error(`Could not reach ${agent.title}.`);
      }
      ended = true;
    }
    if (ended) {
      if (agent.working) agent.settle('cancelled');
      agent.stoppedAt = Date.now();
    }
    agent.halt();
  }

  // --- following them -------------------------------------------------------

  /** Follows an agent. `sync` also reads what it did, and whether it finished, before we were listening. */
  attach(agent: Agent, sync: boolean): Promise<void> {
    const round = this.#round;
    const under = this.#attaching.get(agent.id);
    if (under !== undefined) return under;
    if (agent.session !== undefined || this.#thread.closed) return Promise.resolve();
    const attaching: Promise<void> = this.#attach(agent, sync || agent.seenAt !== undefined)
      .catch((error: unknown) => {
        console.error(`could not follow agent ${agent.id}:`, error);
        if (round !== this.#round) return;
        this.#release(agent);
        agent.lose();
        this.#thread.emit({ sessionUpdate: 'notice', severity: 'warning', title: `Cannot follow ${agent.title}`, description: 'It keeps running, but its steps will not show here.' });
      })
      .finally(() => {
        if (this.#attaching.get(agent.id) !== attaching) return;
        this.#attaching.delete(agent.id);
        const status = this.#settling.get(agent.id);
        if (status !== undefined) {
          this.#settling.delete(agent.id);
          this.#settle(agent, status);
        }
      });
    this.#attaching.set(agent.id, attaching);
    return attaching;
  }

  async #attach(agent: Agent, sync: boolean): Promise<void> {
    const round = this.#round;
    await this.#reading.get(agent.id);
    const isOver = () => this.#thread.closed || round !== this.#round;
    const session = await this.#hooks.connect(agent, isOver);
    if (isOver()) return session.detach();
    agent.unfollowed = false;
    const early: DroidSessionNotification[] = [];
    let ready = false;
    const hear = (n: DroidSessionNotification) => {
      attempt(`take in ${n.type} of agent ${agent.id}`, () => {
        agent.handle(n);
        this.#hooks.heard(agent, n);
      });
      if (n.type === 'session_closed') this.#release(agent);
    };
    session.onNotification((n) => {
      if (agent.session !== session) return;
      if (ready) hear(n);
      else early.push(n);
    });
    agent.session = session;
    // Not on every handle: an older droid leaves them out.
    agent.uses(session.settings?.modelId, session.settings?.reasoningEffort);
    if (sync) {
      const since = Date.now();
      const state = (await this.#opened()).find((s) => s.id === agent.id);
      const messages = await this.#read(agent);
      if (agent.session !== session || this.#thread.closed) return;
      // What it said last about its state is newer than the list.
      const last = early.findLast((n) => n.type === 'droid_working_state_changed');
      const working = last?.type === 'droid_working_state_changed' ? isWorking(last.newState, last.activity, last.backgroundWork) : state !== undefined && isWorking(state.workingState, state.activity);
      // A new agent is not idle but about to begin.
      agent.catchUp(messages, working || (agent.working && last === undefined && messages.length === 0));
      this.#thread.whenTold(() => (agent.seenAt = since));
    }
    ready = true;
    for (const n of early) if (!sync || n.type !== 'droid_working_state_changed') hear(n);
    void this.#visit();
  }

  #opened(): Promise<Opened[]> {
    return retry('see which sessions are open', () => this.#thread.droid.sessions.listOpened());
  }

  async #read(agent: Agent): Promise<SessionMessage[]> {
    const { droid, saved: { checkpoint, orchestratorId } } = this.#thread;
    const { callId } = agent.origin;
    if (agent.origin.prompt === undefined && agent.parent === undefined && agent.lastSeq >= 0 && callId && checkpoint && orchestratorId) {
      const prompt = await retry('read worker instructions', () => spawnPrompt(droid, orchestratorId, checkpoint, callId));
      agent.origin.prompt ??= prompt;
    }
    // Without the call that started it, only its own first message tells what it was asked.
    const [since, before] = agent.origin.prompt === undefined ? [-1, 0] : [agent.lastSeq, CALLS_BEFORE];
    return retry(`read agent ${agent.id}`, () => messagesSince(this.#thread.droid, agent.id, since, before));
  }

  /** Stops following an agent and leaves it running. */
  #release(agent: Agent): void {
    const { session } = agent;
    if (session === undefined) return;
    agent.session = undefined;
    session.detach().catch(() => {});
  }

  /** Before a resume: T3 starts over, and connections from before are of no use. */
  letGo(): void {
    this.#startOver();
    for (const agent of this.all) agent.forget();
  }

  /** The connection to the daemon is gone. The next resume finds out how the agents are. */
  connectionLost(): void {
    this.#startOver();
    for (const agent of this.all) {
      agent.disconnected();
      if (!agent.working) continue;
      if (agent.announced) agent.lose();
      else agent.drop();
    }
  }

  #startOver(): void {
    this.#round += 1;
    this.#attaching.clear();
    this.#settling.clear();
    this.#reading.clear();
    this.#due.clear();
    this.#visiting = undefined;
  }

  /** Takes over what the daemon says about them after a resume. T3 hears of it in `catchUp`. */
  meet(listed: Workstream['agents'], opened: readonly Opened[]): void {
    const modified = new Map(listed.map((s) => [s.id, s.modifiedTime.getTime()]));
    for (const { id, title, archivedTime } of listed) {
      const agent = this.add(id, title ?? 'Agent');
      agent.title = title ?? agent.title;
      agent.archived = archivedTime !== undefined;
    }
    const { orchestratorId } = this.#thread.saved;
    const open = new Map(opened.map((s) => [s.id, s]));
    // The list has neither agents that said nothing yet nor those that other agents started.
    const find = (s: Opened | undefined): void => {
      if (s === undefined || s.id === orchestratorId || this.#agents.has(s.id)) return;
      const { id, title, tags, parentSessionId = '' } = s;
      find(open.get(parentSessionId));
      const parent = this.#agents.get(parentSessionId);
      if (parent === undefined && parentSessionId !== orchestratorId && !tags?.some((t) => t.metadata?.missionId === orchestratorId)) return;
      this.add(id, title ?? 'Agent').parent = parent;
    };
    for (const s of opened) find(s);
    for (const agent of this.all) {
      const state = open.get(agent.id);
      const working = state !== undefined && isWorking(state.workingState, state.activity);
      // One T3 has never shown is news as a whole, unless it was put away before T3 came along. Of one
      // that is not listed there is no telling.
      const changed = agent.lastSeq < 0 ? !agent.archived : (modified.get(agent.id) ?? Infinity) > (agent.seenAt ?? 0);
      agent.news = (agent.working || agent.news === 'sure') && !working ? 'sure' : changed ? 'maybe' : 'none';
      agent.working = working;
    }
    this.#publish();
  }

  /** Shows what the agents did while nobody listened. */
  catchUp(): Promise<void> {
    // T3 shows these as interrupted until it hears of them. The rest have to be read for their first prompt.
    for (const agent of this.all) if (agent.working && agent.origin.prompt !== undefined) agent.introduce();
    for (const agent of this.all) this.#due.add(agent);
    return this.#visit();
  }

  /**
   * Follows those of the due agents that are open. The others stay closed, since attaching would start a
   * process for each one ever spawned.
   */
  #visit(): Promise<void> {
    if (this.#visiting !== undefined) return this.#visiting;
    if (this.#due.size === 0 || this.#thread.closed) return Promise.resolve();
    const round = this.#round;
    const over = () => this.#thread.closed || round !== this.#round;
    this.#visiting = (async () => {
      try {
        // Reading one can turn up more of them.
        while (this.#due.size > 0) {
          const agents = [...this.#due].sort((a, b) => Number(b.working) - Number(a.working));
          this.#due.clear();
          const open = new Set((await this.#opened()).map((s) => s.id));
          // One at a time: a workstream can have dozens, and a busy daemon drops connections.
          for (const agent of agents) {
            if (over()) return;
            if (open.has(agent.id) && (!agent.archived || agent.working)) await this.attach(agent, true);
            if (agent.news !== 'none') await this.#look(agent);
          }
          if (over()) return;
        }
      } catch (error) {
        console.error('could not catch up with the agents:', error);
        if (over()) return;
        for (const agent of this.all) if (agent.working && agent.session === undefined && !this.#attaching.has(agent.id)) agent.lose();
      }
      this.#visiting = undefined;
    })();
    return this.#visiting;
  }

  /** Reads an agent without following it. */
  async #look(agent: Agent): Promise<void> {
    if (agent.session !== undefined || this.#attaching.has(agent.id)) return;
    const round = this.#round;
    const looking: Promise<void> = (async () => {
      const since = Date.now();
      const messages = await this.#read(agent);
      if (this.#thread.closed || round !== this.#round) return;
      agent.catchUp(messages, false);
      this.#thread.whenTold(() => (agent.seenAt = since));
      this.#thread.saveSoon();
      this.#changed();
    })()
      .catch((error: unknown) => console.error(`could not read agent ${agent.id}:`, error))
      .finally(() => {
        if (this.#reading.get(agent.id) === looking) this.#reading.delete(agent.id);
      });
    this.#reading.set(agent.id, looking);
    await looking;
  }
}
