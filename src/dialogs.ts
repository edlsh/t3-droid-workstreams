// Questions and approvals: asks T3 on behalf of a Droid session and brings the answer back.
import { setTimeout as sleep } from 'node:timers/promises';
import { ConnectionError, type AskUserRequestParams, type AskUserResult, type DroidSession, type RequestPermissionRequestParams } from '@factory/droid-sdk';
import type { CreateElicitationResponse } from '@agentclientprotocol/sdk/experimental/v2';
import { describeApproval } from './approvals.ts';
import { answersIn, permissionAnswer, permissionOptions, questionAnswers, questionForm, questionText } from './forms.ts';
import type { OpenQuestions } from './state.ts';
import type { WaitingFor } from './status.ts';
import type { Thread } from './thread.ts';

/** The session that asks: the orchestrator or one of its agents. */
export interface Asker {
  readonly id: string;
  /** Unset for the orchestrator. */
  readonly title?: string;
  /** Aborts when the user stops the work that asked. */
  readonly stopped?: AbortSignal;
  /** A dialog opened or closed. */
  addPending(change: 1 | -1): void;
  /** Its question was answered, which sets it going again. */
  start(): void;
}

/** How long Stop waits for Droid to note down that its questions were dismissed. */
const DISMISS_MS = 1000;
const CANNOT_ASK = 'The user cannot see this question here. Ask it in your reply if you need the answer.';

type Questions = AskUserRequestParams['questions'];

interface QueuedQuestions {
  /** The same each time Droid asks them. */
  toolCallId: string;
  questions: Questions;
  /** Aborts when Droid takes the questions back, or someone answers them elsewhere. */
  signal: AbortSignal;
  respond(result: AskUserResult): Promise<void>;
}

const aborted = (signal: AbortSignal) => new Promise<undefined>((resolve) => signal.addEventListener('abort', () => resolve(undefined), { once: true }));

// A Stop from before the question is not about this question.
const currentStop = ({ stopped }: Asker) => (stopped?.aborted ? undefined : stopped);

export class Dialogs {
  readonly #thread: Thread;
  /** What each session waits for, oldest first. */
  readonly #waiting = new Map<string, WaitingFor[]>();
  /** Takes back the card about a tool call. */
  readonly #cards = new Map<string, AbortController>();
  /** The questions still open in Droid, shown or not. */
  readonly #questions = new Map<string, { answer(result: AskUserResult): Promise<void>; dismiss(): Promise<void> }>();
  /** Set while a message is taken for an answer. No card opens before that is settled: it could be the one just answered. */
  #taking: Promise<void> | undefined;
  /** Aborts when the connection to the daemon ends, and is new for the next one. */
  #connection = new AbortController();

  constructor(thread: Thread) {
    this.#thread = thread;
  }

  /** The handlers a connection to the asker's session needs. */
  handlers(from: Asker) {
    return {
      permissionHandler: (params: RequestPermissionRequestParams) => this.#approve(from, params),
      askUserHandler: (params: AskUserRequestParams) => this.#ask(from, params),
      // Without this one Droid waits for every answer, so it hears at once that nobody can give one.
      ...(this.#thread.canAsk ? { nonBlockingAskUserHandler: (request: QueuedQuestions) => this.#askQueued(from, request) } : {}),
    };
  }

  /** Takes a card back once its call was approved, declined or answered elsewhere, such as in the Factory app. */
  follow(session: DroidSession): void {
    session.onNotification((n) => {
      const settled = n.type === 'permission_resolved' ? n.toolUseIds : n.type === 'tool_result' ? [n.toolUseId] : [];
      for (const id of settled) this.#cards.get(id)?.abort();
    });
  }

  /** Aborts when the connection that is in use now ends. */
  get lost(): AbortSignal {
    return this.#connection.signal;
  }

  /** Closes every card: no answer can reach Droid any more. It asks again on the next connection. */
  connectionLost(): void {
    this.#connection.abort();
    this.#connection = new AbortController();
  }

  /**
   * For Stop: dismisses every open question, or Droid would ask it again with the next message. Call it before the
   * sessions are let go. Never rejects: a question that could not be dismissed may come back.
   */
  async dismissQuestions(): Promise<void> {
    const failed = (error: unknown) => console.error('could not dismiss a question:', error);
    const all = Promise.all([...this.#questions.values()].map(({ dismiss }) => dismiss().catch(failed)));
    // T3 closes all its cards.
    this.#note([]);
    await Promise.race([all, sleep(DISMISS_MS, undefined, { ref: false })]);
  }

  /**
   * T3 cannot answer a card from before it was restarted. It sends the answer to the orchestrator as a message instead, for an
   * agent's question too. Gives that to the question when nothing else can be meant: one card alone reads like that, and Droid
   * still has it open. `ready` connects to the session that asked. Returns that session, or undefined for any other message.
   */
  async takeAnswer(text: string, ready: (asker: string) => Promise<unknown>): Promise<string | undefined> {
    const meant = (this.#thread.saved.asked ?? []).flatMap(({ id, by, questions }) => {
      const result = answersIn(questions, text);
      return result === undefined ? [] : [{ id, by, result }];
    });
    if (meant.length !== 1) return undefined;
    const { id, by, result } = meant[0]!;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#taking = promise;
    try {
      await ready(by);
      const failed = (error: unknown) => void console.error('could not pass on an answer:', error);
      const passed = await this.#questions.get(id)?.answer(result).then(() => true, failed);
      return passed ? by : undefined;
    } finally {
      this.#taking = undefined;
      resolve();
    }
  }

  /** A question Droid holds its turn for. */
  async #ask(from: Asker, { toolCallId, questions }: AskUserRequestParams): Promise<AskUserResult> {
    // Not a dismissal, which would end Droid's turn.
    if (!this.#thread.canAsk) return { answers: questions.map(({ index, question }) => ({ index, question, answer: CANNOT_ASK })) };
    const response = await this.#wait(from, { kind: 'question', questions: questions.map(questionText) }, () =>
      this.#card([toolCallId], (taken) => this.#form(from, questions, [taken])),
    );
    return response === undefined ? { cancelled: true, answers: [] } : questionAnswers(questions, response, true);
  }

  /** A question Droid goes on without; the answer can start a new turn. */
  #askQueued(from: Asker, request: QueuedQuestions): void {
    const { questions, signal } = request;
    const id = `${from.id} ${request.toolCallId}`;
    const others = () => (this.#thread.saved.asked ?? []).filter((q) => q.id !== id);
    // The request may have ended while the thread held back updates after a cancel.
    if (signal.aborted) {
      if (!(signal.reason instanceof ConnectionError)) this.#note(others());
      return;
    }
    const dismissed = new AbortController();
    const answer = async (result: AskUserResult) => {
      await request.respond(result);
      // The daemon says so a moment later. A dismissal is only noted down and starts nothing.
      if (result.cancelled !== true) from.start();
    };
    const dismiss = () => {
      dismissed.abort();
      return answer({ cancelled: true, answers: [] });
    };
    this.#questions.set(id, { answer, dismiss });
    this.#note([...others(), { id, by: from.id, questions }]);
    const withdrawn = AbortSignal.any([signal, dismissed.signal]);
    const over = () => {
      this.#questions.delete(id);
      // Without the connection it stays open, and T3 may go on showing it.
      if (!(signal.reason instanceof ConnectionError)) this.#note(others());
    };
    signal.addEventListener('abort', over, { once: true });
    void this.#wait(from, { kind: 'question', questions: questions.map(questionText) }, async () => {
      await Promise.race([this.#thread.t3.begun, aborted(withdrawn)]);
      const stopped = currentStop(from);
      const lost = this.lost;
      let retry = false;
      while (!withdrawn.aborted && !lost.aborted && !stopped?.aborted) {
        const response = await this.#form(from, questions, [withdrawn], retry);
        if (response === undefined) return;
        const result = questionAnswers(questions, response, false);
        try {
          await answer(result);
          return;
        } catch {
          // The SDK keeps a rejected request live without calling the handler again.
          retry = true;
        }
      }
    }).catch((error: unknown) => console.error('could not answer a question:', error));
  }

  #note(asked: OpenQuestions[]): void {
    this.#thread.saved.asked = asked;
    this.#thread.saveSoon();
  }

  #form(from: Asker, questions: Questions, withdrawn: AbortSignal[], retry = false): Promise<CreateElicitationResponse | undefined> {
    return this.#answer(
      from,
      withdrawn,
      (cancellationSignal) =>
        this.#thread.client.request(
          'elicitation/create',
          {
            mode: 'form',
            sessionId: from.id,
            message: from.title ? `${from.title} has a question` : 'The orchestrator has a question',
            requestedSchema: questionForm(questions, retry ? ['Answer not recorded. Please try again.', from.title].filter(Boolean).join(' · ') : from.title),
          },
          { cancellationSignal },
        ),
      ({ action }) => action === 'cancel',
    );
  }

  async #approve(from: Asker, params: RequestPermissionRequestParams) {
    const { title, text, files } = describeApproval(params.toolUses, from.title, this.#thread.saved.cwd);
    const options = permissionOptions(params.options);
    const calls = params.toolUses.map(({ toolUse }) => toolUse.id);
    const toolCallId = calls[0] ?? 'approval';
    const response = await this.#wait(from, { kind: 'approval', toolCallId }, () =>
      this.#card(calls, (taken) =>
        this.#answer(
          from,
          [taken],
          (cancellationSignal) =>
            this.#thread.client.request(
              'session/request_permission',
              {
                sessionId: from.id,
                title,
                description: text,
                options,
                subject: {
                  type: 'tool_call',
                  toolCall: {
                    toolCallId,
                    title,
                    // Lets T3 accept edits by itself when it is set to, and nothing else.
                    kind: files === undefined ? 'execute' : 'edit',
                    // T3 shows this one field, whatever the kind.
                    rawInput: { command: text },
                    // T3 fills in what is missing from the call's own row, so these are never left out.
                    locations: (files ?? []).map((path) => ({ path })),
                    content: [],
                  },
                },
              },
              { cancellationSignal },
            ),
          ({ outcome }) => outcome.outcome === 'cancelled',
        ),
      ),
    );
    return response === undefined ? ('cancel' as const) : permissionAnswer(options, response.outcome);
  }

  /** Lets T3 and the status file know that `from` waits for the user for as long as `work` takes. */
  async #wait<T>(from: Asker, what: WaitingFor, work: () => Promise<T>): Promise<T> {
    const all = this.#waiting.get(from.id) ?? [];
    this.#waiting.set(from.id, all);
    all.push(what);
    this.#thread.status.setWaiting(from.id, all[0]);
    from.addPending(1);
    try {
      return await work();
    } finally {
      all.splice(all.indexOf(what), 1);
      this.#thread.status.setWaiting(from.id, all[0]);
      from.addPending(-1);
    }
  }

  /** Makes the signal it passes abort when one of the calls is settled without us. */
  async #card<T>(calls: string[], work: (taken: AbortSignal) => Promise<T>): Promise<T> {
    const card = new AbortController();
    for (const id of calls) this.#cards.set(id, card);
    try {
      return await work(card.signal);
    } finally {
      for (const id of calls) if (this.#cards.get(id) === card) this.#cards.delete(id);
    }
  }

  /**
   * What the user answers, or undefined when nobody waits for an answer any more. An error of T3 is no answer, so it is asked
   * again. Never settles once T3 is gone: that answer would be ours and not the user's, and the daemon asks again on reattach.
   */
  async #answer<T>(from: Asker, withdrawn: AbortSignal[], request: (signal: AbortSignal) => Promise<T>, isCancel: (answer: T) => boolean): Promise<T | undefined> {
    const stopped = currentStop(from);
    const signal = AbortSignal.any([this.#connection.signal, ...withdrawn, ...(stopped ? [stopped] : [])]);
    if (signal.aborted) return undefined;
    const answered = async () => {
      let failed = false;
      while (true) {
        await this.#taking;
        // T3 says no by itself to all that comes while it closes the thread or its turn.
        await new Promise<void>((resolve) => this.#thread.whenTold(resolve));
        if (signal.aborted) return undefined;
        const answer = await request(signal).catch((error: unknown) => {
          if (!failed && !signal.aborted) console.error('T3 could not ask the user, trying again:', error);
          failed = true;
          return undefined;
        });
        if (answer !== undefined && !isCancel(answer)) return answer;
        // Takes a second, which is also the pause before the next try.
        if (!(await this.#thread.clientStays())) return new Promise<never>(() => {});
        if (answer !== undefined) return answer;
      }
    };
    return Promise.race([aborted(signal), answered()]);
  }
}
