// One T3 thread: puts its parts together and passes them what T3 asks for.
import { randomUUID } from 'node:crypto';
import { ConnectionError, type DroidSession } from '@factory/droid-sdk';
import { RequestError, type AvailableCommand, type ContentBlock, type PromptResponse, type SessionConfigOption } from '@agentclientprotocol/sdk/experimental/v2';
import { archiveWorkstream, stopWorkstream, unlessOver, within } from './archive.ts';
import { Commands, parseCommand } from './commands.ts';
import { Dialogs, type Asker } from './dialogs.ts';
import { requestError, retry } from './errors.ts';
import { docsFolder, SharedFolder } from './folder.ts';
import { History } from './history.ts';
import { McpServers } from './mcp.ts';
import { Notices } from './notices.ts';
import { Plan } from './plan.ts';
import { PlanMode } from './planmode.ts';
import { T3_NOTE, titleFrom, toDroidPrompt, type Mode } from './prompts.ts';
import { Reviews } from './reviews.ts';
import { Roster, typedAlone } from './roster.ts';
import { Settings } from './settings.ts';
import type { SavedSession } from './state.ts';
import { Thread, type SessionDeps } from './thread.ts';
import { Translator } from './translate.ts';
import { failed, Turn } from './turn.ts';
import { Usage } from './usage.ts';

/** T3 gives up on a Stop after 10 s, and then shows the thread at work. */
const STOP_MS = 8000;

/**
 * T3 cancels its turn for a message that comes while Droid works, and sends the message 30 to 150 ms later, which
 * grows with the size of the project. Its Stop button does not cancel but closes the thread.
 */
const STEER_MS = 2000;

/** Allow for a reconnect, leaving time to save and detach before the CLI exits at 3 s. */
const LET_GO_MS = 1500;

/** Waits for `work`, but no longer than until `signal` aborts, and then rejects. */
async function unless<T>(signal: AbortSignal, work: Promise<T> | undefined): Promise<T | undefined> {
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([work, promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export class WorkstreamSession {
  readonly #thread: Thread;
  readonly #turn: Turn;
  readonly #roster: Roster;
  readonly #dialogs: Dialogs;
  readonly #history: History;
  readonly #commands: Commands;
  readonly #settings: Settings;
  readonly #translator: Translator;
  readonly #planMode: PlanMode;
  readonly #usage: Usage;
  readonly #mcp: McpServers;
  readonly #notices: Notices;
  readonly #reviews: Reviews;
  /** Messages on their way to the orchestrator, and what takes each one back when the user stops. */
  readonly #sending = new Map<AbortController, Promise<void>>();
  /** Only one message at a time can be waiting for the daemon to confirm it. */
  #withdraw: (() => void) | undefined;
  /** Set while it is unclear whether T3 wants a stop. No message goes out before that is settled. */
  #held: Promise<void> | undefined;
  /** Settles `#held`. Set from a cancel on until a message follows or Droid is stopped. */
  #decide: (() => void) | undefined;
  #starting: Promise<DroidSession> | undefined;
  /** Unset until the workstream starts or the thread has joined it, and again once the connection is lost. */
  #orchestrator: DroidSession | undefined;
  #joining: Promise<void> | undefined;
  /** Runs while T3 may cancel for a message that is about to come. */
  #cancelTimer: NodeJS.Timeout | undefined;
  #interrupting: Promise<void> | undefined;
  /** Gets the connection to the daemon back if it is lost. Set by the first cancel. */
  #connected: () => Promise<unknown> = async () => {};
  /** How often T3 cancelled. A message from before that is not the one its turn is for. */
  #cancels = 0;
  /** Rejects T3's open prompt, whose message may still go out. */
  readonly #answers = new Set<(reason: Error) => void>();

  constructor(deps: SessionDeps, saved: SavedSession, mcp = new McpServers()) {
    const thread: Thread = new Thread(deps, saved, () => roster.toSave());
    const phase = () => this.#history.phase;
    const turn = new Turn(thread, () => roster.all.filter((a) => a.busy).map((a) => a.id));
    const roster: Roster = new Roster(thread, {
      connect: (agent, isOver) =>
        planMode.join(agent, () =>
          retry(`follow agent ${agent.id}`, async () => {
            if (isOver()) throw RequestError.requestCancelled();
            return this.#connect(agent.id, agent);
          }),
        ),
      sent: (agent) => settings.woken(agent.id),
      phase,
      heard: (agent, n) => {
        usage.agent(agent.id, n);
        reviews.handle(n, agent.id);
      },
      review: (review) => reviews.asked(review),
      changed: () => turn.report(),
    });
    const plan = new Plan(thread, phase);
    const usage = new Usage(thread);
    const reviews = new Reviews(thread, phase);
    const notices = new Notices(thread);
    const folder = new SharedFolder(thread);
    const warn = (title: string, description: string) => notices.warn(title, description);
    const planMode = new PlanMode(thread, roster, warn);
    const settings = new Settings(thread, roster, planMode, warn);
    const translator = new Translator(
      {
        emit: (update) => (this.#history.silent ? undefined : thread.emit(update)),
        cwd: saved.cwd,
        docs: () => docsFolder(thread),
        showUserMessages: true,
        onSpawn: (agent) => roster.spawned(agent),
        onSend: (message) => roster.sent(message),
        onRename: (agent) => roster.renamed(agent),
        onArchive: (agent) => roster.archived(agent),
        onTask: (task) => plan.set(task),
        onTaskDeleted: (id) => plan.delete(id),
        onReview: (review) => reviews.asked(review),
      },
      (id) => roster.get(id)?.title,
    );
    const listeners = [folder, settings, plan, notices, reviews, turn, translator, roster, usage];
    this.#thread = thread;
    this.#turn = turn;
    this.#roster = roster;
    this.#usage = usage;
    this.#dialogs = new Dialogs(thread);
    this.#notices = notices;
    this.#reviews = reviews;
    this.#history = new History(thread, { turn, roster, plan, folder, translator, usage, listeners });
    this.#commands = new Commands(thread, {
      turn,
      roster,
      folder,
      orchestrator: () => this.#orchestrator,
      options: () => this.options,
      autonomy: () => settings.inForce,
      whyNot: (agent) => planMode.whyNot(agent.id),
      stopping: (agent) => planMode.stopping(agent.id),
      checkAgentEffort: () => settings.checkAgentEffort(),
    });
    this.#settings = settings;
    this.#planMode = planMode;
    this.#mcp = mcp;
    this.#translator = translator;
  }

  get id(): string {
    return this.#thread.id;
  }

  get options(): SessionConfigOption[] {
    return this.#settings.options;
  }

  /** Unset until the first prompt starts the workstream. */
  get orchestratorId(): string | undefined {
    return this.#thread.saved.orchestratorId;
  }

  /** The workstream goes on, but this thread is not connected to it. */
  get #cut(): boolean {
    return this.orchestratorId !== undefined && this.#orchestrator === undefined;
  }

  /** Whether there is anything a Stop would have to stop, also when Droid only just hears of it. */
  get begun(): boolean {
    return this.orchestratorId !== undefined || this.#sending.size > 0;
  }

  get commands(): AvailableCommand[] {
    return this.#commands.available;
  }

  /** T3 takes the commands from this alone, and only once the session is open. */
  announceCommands(): void {
    this.#commands.announce();
  }

  has(sessionId: string): boolean {
    return sessionId === this.id || this.#roster.get(sessionId) !== undefined;
  }

  // --- what T3 asks for ---------------------------------------------------

  /** `ready` is the connection to the daemon, if that is not there yet. */
  async prompt(blocks: readonly ContentBlock[], ready?: Promise<unknown>): Promise<PromptResponse> {
    clearTimeout(this.#cancelTimer);
    this.#decide?.();
    // The first message can still be on its way when T3 cancels for the second, and both have to arrive.
    const waits = Promise.all([ready, this.#interrupting, ...this.#sending.values()]).then(() => this.#held);
    const stopping = new AbortController();
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#sending.set(stopping, promise);
    const over = () => {
      this.#sending.delete(stopping);
      resolve();
    };
    const cancels = this.#cancels;
    const current = () => cancels === this.#cancels;
    const messageId = randomUUID();
    const prompt = toDroidPrompt(blocks);
    const work = this.#prompt(blocks, prompt, messageId, stopping.signal, current, over, waits)
      .catch((error: unknown) => {
        // T3 has no turn any more that would show it.
        if (stopping.signal.aborted) this.#notices.unsent(prompt.text);
        else if (!current() || this.#thread.closing) this.#notices.unsent(prompt.text, requestError(error, this.id).message);
        throw error;
      })
      .finally(over);
    // T3 sends the message it cancelled for only once this one is answered.
    const cancelled = Promise.withResolvers<never>();
    this.#answers.add(cancelled.reject);
    try {
      await Promise.race([work, cancelled.promise]);
    } finally {
      this.#answers.delete(cancelled.reject);
    }
    return { messageId };
  }

  /** Settles once Droid has the message, or never gets it. `current` says whether T3's turn is still the one for it. */
  async #prompt(
    blocks: readonly ContentBlock[],
    { text, attachments, mode }: ReturnType<typeof toDroidPrompt>,
    messageId: string,
    stopped: AbortSignal,
    current: () => boolean,
    over: () => void,
    waits: Promise<unknown>,
  ): Promise<void> {
    const isHeard = () => current() && !stopped.aborted && !this.#thread.closing;
    try {
      await unless(stopped, waits);
    } finally {
      if (current() && !stopped.aborted) this.#goOn();
    }
    const command = parseCommand(text);
    if (command === undefined) this.#turn.expectPrompt();
    if (current()) this.#thread.t3.prompted(command === undefined);
    this.#history.goLive();
    // T3 knows its message by this, but only in the turn that is for it. In another it would show it again.
    if (current()) this.#thread.emit({ sessionUpdate: 'user_message', messageId, content: [...blocks] });
    if (command !== undefined) {
      try {
        // Only this one gives anyone work. A stop must not wait for Droid to take a setting, or fail with it.
        if (command.name === 'tell') await this.#settings.beforePrompt(isHeard);
      } catch (error) {
        if (stopped.aborted) throw error;
        const failure = requestError(error, this.id);
        // T3 shows the reason only when its turn ends with it. The orchestrator may have begun a turn of its own, which goes on.
        const goesOn = this.#turn.working;
        this.#turn.start();
        this.#turn.end(failed(failure.message, failure.code));
        if (goesOn) this.#turn.start();
        throw failure;
      }
      await unless(stopped, this.#held);
      over();
      return this.#commands.run(command, attachments);
    }

    this.#turn.start();
    try {
      const typed = Object.keys(attachments).length > 0 || this.#planMode.begins ? undefined : typedAlone(text);
      const asker = typed === undefined ? undefined : await unless(stopped, this.#dialogs.takeAnswer(typed, (id) => unless(stopped, this.#ready(id, isHeard, stopped))));
      if (asker !== undefined) return this.#turn.answered(asker);
      if (this.#orchestrator === undefined && !this.#cut) await unless(stopped, this.#started(text));
      // After the start: the user can pick something else while that runs.
      await unless(stopped, this.#limit(isHeard));
      // Lost again since it was joined. A new workstream would leave the old one behind.
      const orchestrator = this.#orchestrator;
      if (orchestrator === undefined) throw new Error('The connection to the droid daemon was lost.');
      const corrected = (await unless(stopped, this.#roster.correct(text)))!;
      // The limits of Plan count from the next step on, so a command that runs already has to be stopped.
      if (this.#planMode.begins && this.#turn.inTurn) await unless(stopped, unlessOver(orchestrator.interrupt()));
      await unless(stopped, this.#held);
      const notice = this.#planMode.notice ?? this.#settings.notice;
      if (notice !== undefined) this.#thread.emit({ sessionUpdate: 'notice', severity: 'info', ...notice });
      const message = this.#withMode(corrected, mode);
      this.#history.prompted(message);
      const withdrawn = Promise.withResolvers<void>();
      this.#withdraw = () => {
        // Detaching prevents the SDK from sending a prompt it has not dispatched yet.
        if (this.#orchestrator === orchestrator) this.#letGo();
        void orchestrator.detach().catch(() => {});
        withdrawn.resolve();
      };
      let receipt;
      try {
        receipt = await Promise.race([orchestrator.queueMessage(message, attachments), withdrawn.promise]);
      } catch (error) {
        // Droid did not confirm it in time. The SDK detaches the handle then, and says so nowhere else.
        if (error instanceof ConnectionError && this.#orchestrator === orchestrator) this.#letGo();
        throw error;
      } finally {
        this.#withdraw = undefined;
      }
      if (receipt === undefined) {
        this.#notices.warn('Droid did not confirm your message', `Check whether it ran before sending it again:\n\n${text.slice(0, 500)}`);
        return;
      }
      const { requestId } = receipt;
      this.#planMode.told();
      this.#settings.told();
      if (mode !== undefined) this.#thread.saved.mode = mode.name;
      this.#thread.saveSoon();
      this.#notices.sent(requestId, text);
      this.#turn.promptSent(requestId);
    } catch (error) {
      if (stopped.aborted) throw error;
      const failure = requestError(error, this.id);
      if (isHeard()) this.#thread.t3.settled();
      // Without a connection nobody would hear when the work ends.
      if (this.#orchestrator === undefined) this.#turn.lost(failure.message, failure.code);
      else this.#turn.refuse(failure.message, failure.code);
      throw failure;
    }
  }

  /** Gives Droid what the user picked, or rejects while someone may do more than that. */
  async #limit(isHeard: () => boolean): Promise<void> {
    await this.#settings.beforePrompt(isHeard);
    if (isHeard()) this.#thread.t3.settled();
    this.#planMode.check(isHeard());
  }

  /** For an answer to the session `id`, which can go to work with it. */
  async #ready(id: string, isHeard: () => boolean, stopped: AbortSignal): Promise<void> {
    await this.#limit(isHeard);
    const agent = this.#roster.get(id);
    if (agent !== undefined) await this.#roster.attach(agent, true);
    // While T3 may be stopping the turn, an answer could set Droid going for nothing.
    await unless(stopped, this.#held);
  }

  /** Says so when T3 enters or leaves a mode such as Plan. */
  #withMode(text: string, mode: Mode | undefined): string {
    const parts = [text];
    if (mode !== undefined && mode.name !== (this.#thread.saved.mode ?? 'default')) parts.push(`(Interaction mode is now "${mode.name}": ${mode.instructions})`);
    if (this.#planMode.note !== undefined) parts.push(this.#planMode.note);
    return parts.join('\n\n');
  }

  async cancel(sessionId: string, connected: () => Promise<unknown>): Promise<void> {
    const agent = this.#roster.get(sessionId);
    if (agent !== undefined) return this.#roster.stop(agent);
    this.#connected = connected;
    // T3 has a turn open for a message that still waits here.
    if (this.#answers.size > 0) this.#goOn();
    this.#cancels += 1;
    this.#turn.cancel(() => {
      this.#thread.hush();
      this.#translator.repeat();
    });
    // An error, because the message may be taken back: after any other answer T3 would not send its folders again.
    for (const answer of this.#answers) answer(RequestError.requestCancelled());
    if (this.#decide === undefined) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.#held = promise;
      this.#decide = () => {
        this.#decide = undefined;
        resolve();
      };
    }
    this.#awaitMessage();
  }

  #awaitMessage(): void {
    clearTimeout(this.#cancelTimer);
    this.#cancelTimer = setTimeout(() => {
      this.#interrupting = this.#interrupt().finally(() => (this.#interrupting = undefined));
    }, STEER_MS).unref();
  }

  /** No message came, so T3 meant what it said. It hears the rest with its next turn: for anything now it would open one. */
  async #interrupt(): Promise<void> {
    this.takeBack();
    this.#decide?.();
    try {
      await this.#interruptOrchestrator();
    } catch (error) {
      console.error('could not cancel:', error);
      if (this.#turn.working) return this.#goOn();
    }
    this.#turn.interrupted(() => this.#goOn());
  }

  /** Droid works on when the connection to it is lost, which can be before this or meanwhile. */
  async #interruptOrchestrator(): Promise<void> {
    const id = this.orchestratorId;
    if (id === undefined) return;
    try {
      // A handle waits for the prompt's answer before interrupting, possibly past the CLI's exit.
      if (this.#withdraw !== undefined) {
        this.#withdraw();
        return await unlessOver(this.#thread.droid.sessions.interrupt(id));
      }
      if (this.#orchestrator !== undefined) return await this.#orchestrator.interrupt();
    } catch (error) {
      console.error('could not cancel, trying again:', error);
      // The SDK fails what is under way just before the bridge hears that the connection is lost.
      await new Promise(setImmediate);
    }
    // Once we let go, a retry could interrupt a new turn in the same workstream.
    if (this.#thread.closed) return;
    await this.#connected();
    if (!this.#thread.closed) await unlessOver(this.#thread.droid.sessions.interrupt(id));
  }

  /** T3 hears about the thread again, first what it missed since it cancelled. */
  #goOn(): void {
    if (this.#turn.reopen()) this.#thread.speak();
  }

  async setOption(configId: string, value: unknown): Promise<SessionConfigOption[]> {
    // T3 passes on what the user picked before the message it cancelled for, and Droid can take long with that.
    if (this.#decide !== undefined) clearTimeout(this.#cancelTimer);
    try {
      return await this.#settings.set(configId, value);
    } finally {
      if (this.#decide !== undefined) this.#awaitMessage();
    }
  }

  /** Opens the thread as it was saved; `replay` asks for its history. A workstream that runs has yet to be joined. */
  resume(replay: boolean): void {
    // T3 asks for Plan again when it still wants it, and could not turn off what it did not turn on.
    delete this.#thread.saved.config.plan;
    if (replay) this.#history.expectReplay();
    if (this.orchestratorId !== undefined) return;
    this.#history.endReplay();
    this.#turn.report();
  }

  /** Droid could not be reached in time, so T3 gets what was saved. */
  openAsSaved(): void {
    this.#history.endReplay();
    this.#settings.answered();
  }

  /**
   * Joins the workstream, unless the thread is connected to it: after `resume`, and before a prompt once
   * the connection was lost. A failure changes nothing, so it can be tried again.
   */
  async join(): Promise<void> {
    if (!this.#cut || this.#thread.closed) return;
    this.#joining ??= this.#join(this.orchestratorId!).finally(() => (this.#joining = undefined));
    await this.#joining;
  }

  async #join(id: string): Promise<void> {
    try {
      const orchestrator = await this.#history.resume(
        id,
        () => this.#planMode.open(() => this.#connect(id, this.#turn)),
        (session) => {
          this.#listen(session);
          this.#settings.follow(session);
        },
      );
      if (orchestrator === undefined) return;
      this.#orchestrator = orchestrator;
      this.#thread.status.attach();
      this.#usage.resumed();
      void this.#commands.refresh(id);
    } catch (error) {
      this.#settings.letGo();
      throw error;
    }
  }

  /** Every session handle is detached by now. The workstream goes on, and the next prompt joins it again. */
  connectionLost(error: Error): void {
    this.#letGo();
    this.#roster.connectionLost();
    this.#dialogs.connectionLost();
    this.#turn.lost(error.message);
  }

  /** The connection to the orchestrator is of no more use, so the next prompt makes one. */
  #letGo(): void {
    this.#orchestrator = undefined;
    this.#settings.letGo();
  }

  /** For when T3 closes the thread: it hears nothing more, unless `work` fails and the thread stays open. */
  async quietly<T>(work: () => Promise<T>): Promise<T> {
    clearTimeout(this.#cancelTimer);
    this.#thread.hush();
    this.#turn.reopen();
    try {
      return await work();
    } catch (error) {
      this.#thread.speak();
      throw error;
    }
  }

  /** Stops the orchestrator and all its agents. The thread stays open, so a Stop that failed can be tried again. */
  async stop(connected: () => Promise<unknown>, pending: (call: Promise<void>) => void): Promise<void> {
    clearTimeout(this.#cancelTimer);
    this.#thread.t3.stopped();
    this.takeBack();
    // A close after cancel can also be an explicit Stop. Do not block it on the cancelled prompt.
    if (this.#decide !== undefined) this.#withdraw?.();
    this.#decide?.();
    const lifetime = new AbortController();
    try {
      await within(STOP_MS, this.#stop(connected, lifetime.signal, pending));
    } finally {
      lifetime.abort();
    }
  }

  async #stop(connected: () => Promise<unknown>, signal: AbortSignal, pending: (call: Promise<void>) => void): Promise<void> {
    // Give an in-flight message a chance to arrive before interrupting it. If the
    // receipt stalls, detach first so the SDK cannot dispatch it after Stop.
    const delivered = Promise.all([this.#roster.told(), ...this.#sending.values()]);
    const timer = setTimeout(() => {
      this.#withdraw?.();
      this.#roster.withdrawPending();
    }, 500);
    const [told] = await delivered.finally(() => clearTimeout(timer));
    signal.throwIfAborted();
    const id = this.orchestratorId;
    if (id === undefined) return;
    // A message can wait there since before the bridge was started, or the connection was lost.
    if (this.#turn.working || this.#thread.saved.prompts !== undefined) told.push(id);
    await connected();
    signal.throwIfAborted();
    await this.#dialogs.dismissQuestions();
    signal.throwIfAborted();
    await stopWorkstream(this.#thread.droid, id, { told, signal, pending, close: (session) => this.#close(session, signal) });
    signal.throwIfAborted();
    this.#roster.stopped();
    this.#history.stopped();
  }

  /** Ends a session in Droid. The next message brings it back. */
  async #close(id: string, signal: AbortSignal): Promise<void> {
    const agent = this.#roster.get(id);
    const held = id === this.orchestratorId ? this.#orchestrator : agent?.session;
    // The SDK lets go of a session it closes, also when that fails.
    if (id === this.orchestratorId) this.#letGo();
    else if (agent !== undefined) agent.session = undefined;
    // One connection cannot open a session twice, and a handle that was let go of closes nothing.
    const session = this.#thread.closed || held === undefined ? await this.#thread.droid.sessions.resume(id) : held;
    if (signal.aborted) return session.detach();
    await session.close();
  }

  /** Keeps back every message that Droid does not have yet. */
  takeBack(): void {
    this.#commands.withdraw();
    for (const stopping of this.#sending.keys()) stopping.abort(RequestError.requestCancelled());
  }

  /** Holds back what is not sent yet until `decided`, which also stops the thread if it has to be. */
  hold(decided: Promise<void>): void {
    this.#held = decided;
  }

  /** Lets go without stopping anything, except after a cancel: `close()` on a handle would end the workstream. */
  async detach({ save = true } = {}): Promise<void> {
    if (this.#thread.closed) return;
    // The message that T3 cancelled for went to another provider, which now works in the same folder.
    if (this.#decide !== undefined) this.#interrupting = this.quietly(() => this.#interrupt());
    // Droid drops what it has not read then, and a closed thread would not hear of it.
    if (this.#interrupting !== undefined) await within(LET_GO_MS, this.#interrupting).catch((error: unknown) => console.error('could not cancel:', error));
    if (save) this.save();
    this.#thread.close();
    await Promise.allSettled(this.#roster.all.map((a) => a.session?.detach()));
    if (this.#sending.size > 0) {
      // When T3 quits, what the user sent last still has to reach Droid.
      await Promise.all(this.#sending.values());
      if (save) this.save();
    }
    await this.#orchestrator?.detach().catch(() => {});
  }

  /** A late start still needs cleanup. Detach already waited as long as it could for an interrupt. */
  async settled(): Promise<void> {
    await Promise.allSettled([this.#starting]);
  }

  save(): void {
    this.#thread.save();
  }

  // --- the workstream -------------------------------------------------------

  /** One workstream, also for messages that come while it starts. */
  #started(goal: string): Promise<DroidSession> {
    return (this.#starting ??= this.#start(goal).catch((error: unknown) => {
      this.#starting = undefined;
      throw error;
    }));
  }

  async #start(goal: string): Promise<DroidSession> {
    const { saved, droid } = this.#thread;
    // T3 can stop this and open the thread again before Droid is done, and gives up a thread that is not there.
    this.#thread.save(true);
    const orchestrator = await this.#planMode.open(() =>
      droid.unstable.workstreams.start({
        cwd: saved.cwd,
        title: titleFrom(goal),
        ...this.#settings.forStart(),
        ...this.#sessionOptions(this.#turn),
        ...this.#mcp.forStart(T3_NOTE, this.#thread.extraPrompt),
      }),
    );
    if (this.#thread.closed && this.#sending.size === 0) {
      // Its message was taken back and its thread is closed or deleted, so nobody would ever use it.
      await orchestrator.detach();
      await archiveWorkstream(droid, orchestrator.id).catch((error: unknown) => console.error('could not archive an unused workstream:', error));
      throw RequestError.requestCancelled();
    }
    this.#orchestrator = orchestrator;
    this.#dialogs.follow(orchestrator);
    this.#listen(orchestrator);
    this.#settings.follow(orchestrator, true);
    saved.orchestratorId = orchestrator.id;
    this.save();
    this.#thread.status.attach();
    void this.#commands.refresh(orchestrator.id);
    return orchestrator;
  }

  /** Opens a connection to a session that exists, the orchestrator's or an agent's. */
  async #connect(id: string, asker: Asker): Promise<DroidSession> {
    const { droid, saved } = this.#thread;
    const options = this.#sessionOptions(asker);
    const session = id === saved.orchestratorId ? await this.#mcp.join(droid, id, options) : await droid.sessions.resume(id, { ...options, ...this.#mcp.forAgent() });
    this.#dialogs.follow(session);
    this.#reviews.joined(id);
    return session;
  }

  /** What every connection to a Droid session is opened with. */
  #sessionOptions(asker: Asker) {
    const handlers = this.#dialogs.handlers(asker);
    // A card that opens while T3 has no turn would start one there. False when what asks was stopped or lost meanwhile.
    const canOpen = async () => {
      const { stopped } = asker;
      const { lost } = this.#dialogs;
      await this.#thread.t3.begun;
      this.#turn.wake();
      await new Promise<void>((resolve) => this.#thread.whenTold(resolve));
      return stopped?.aborted !== true && !lost.aborted;
    };
    const permissionHandler: typeof handlers.permissionHandler = async (params) => {
      if (await this.#planMode.refuses(asker.id, params)) return 'cancel';
      // Plan can begin while it waits.
      if (!(await canOpen()) || (await this.#planMode.refuses(asker.id, params))) return 'cancel';
      return handlers.permissionHandler(params);
    };
    const askUserHandler: typeof handlers.askUserHandler = async (params) => {
      return (await canOpen()) ? handlers.askUserHandler(params) : { cancelled: true, answers: [] };
    };
    const queued = handlers.nonBlockingAskUserHandler;
    const nonBlockingAskUserHandler: typeof queued = queued && ((request) => this.#thread.whenTold(() => queued(request)));
    return { ...handlers, permissionHandler, askUserHandler, ...(nonBlockingAskUserHandler ? { nonBlockingAskUserHandler } : {}) };
  }

  #listen(orchestrator: DroidSession): void {
    orchestrator.onNotification((n) => {
      // The SDK detaches the handle then.
      if (n.type === 'session_closed' && this.#orchestrator === orchestrator) this.#letGo();
      this.#history.deliver(n);
      void this.#mcp.check(n, orchestrator);
    });
  }
}
