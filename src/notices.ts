// What T3 is told about the thread as a whole: its title, and problems worth a notice.
import type { DroidSessionNotification } from '@factory/droid-sdk';
import { redact } from './redact.ts';
import type { Listener, Thread } from './thread.ts';

const RETRYING: Record<string, string> = {
  overloaded: 'The model is overloaded',
  rate_limited: 'The model limits how often Droid may ask',
  timeout: 'The model takes too long to answer',
  network: 'The connection to the model failed',
  empty_response: 'The model answered with nothing',
};

const MAX_QUOTE = 500;
const quote = (text: string): string => (text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE)}…` : text);

const signIn = (server: string): string => `Sign in to ${server}`;
const SIGN_IN_FAILED = 'Try signing in to this MCP server again in droid.';

export class Notices implements Listener {
  readonly #thread: Thread;
  /** Servers the user was asked to sign in to; Droid repeats itself at every start. */
  readonly #asked = new Set<string>();
  /** The user's messages that Droid has not taken in yet, by request. Agents have theirs in the same queue. */
  readonly #queued = new Map<string, string>();
  /** Requests that Droid took in, possibly before it confirmed them. */
  readonly #taken = new Set<string>();
  /** Requests that Droid gave up on without the bridge knowing them, and why: an agent's, or not confirmed yet. */
  readonly #lost = new Map<string, string | undefined>();
  /** The notice about retries in this turn. */
  #retrying: string | undefined;
  /** An error waits for the end of its turn: when the turn fails, T3 shows the error with that. */
  #error: string | undefined;

  constructor(thread: Thread) {
    this.#thread = thread;
    // Older bridges queued the server's failure text, which may quote credentials.
    for (const notice of thread.saved.notices ?? []) {
      if (/^Signing in to .* failed$/s.test(notice.title)) notice.description = SIGN_IN_FAILED;
    }
    thread.t3.when('pause', (failure) => {
      // The SDK puts words of its own before the error of a call that failed, such as `/compact`.
      if (this.#error !== undefined && failure?.includes(this.#error)) this.#error = undefined;
      this.#settle();
    });
  }

  /** A warning for the user. T3 shows notices only during a turn, so one that comes earlier waits for it. */
  warn(title: string, description: string): void {
    this.#thread.emit({ sessionUpdate: 'notice', severity: 'warning', title, description });
  }

  /** Droid has a message of the user, which may have to wait. */
  sent(requestId: string, text: string): void {
    if (this.#taken.has(requestId)) return;
    this.#queued.set(requestId, text);
    if (this.#lost.has(requestId)) this.#lose([requestId], this.#lost.get(requestId));
  }

  /** The bridge did not get a message of the user to Droid, and T3 does not show that by itself. */
  unsent(text: string, reason?: string): void {
    this.#missed([text], reason === undefined ? undefined : redact(reason));
    // The thread may be closed already, or never have been saved.
    this.#thread.save(true);
  }

  handle(n: DroidSessionNotification): void {
    switch (n.type) {
      case 'create_message':
        if (n.requestId === undefined) return;
        this.#taken.add(n.requestId);
        this.#queued.delete(n.requestId);
        return;
      case 'session_title_updated':
        return this.#thread.emit({ sessionUpdate: 'session_info_update', title: n.title, updatedAt: new Date().toISOString() });
      case 'error': {
        const message = redact(n.message);
        if (message !== this.#error) this.#settle();
        this.#error = message;
        if (!this.#thread.t3.open) this.#settle();
        // The turn fails with it right away.
        else if (n.unstarted === true) this.#error = undefined;
        return;
      }
      case 'agent_turn_completed':
        if (this.#retrying !== undefined) this.#thread.t3.withdraw(this.#retrying);
        this.#retrying = undefined;
        if (n.reason !== 'completed') this.#error = undefined;
        return this.#settle();
      case 'llm_retry':
        if (this.#retrying !== undefined) return;
        this.#retrying = RETRYING[n.reason] ?? 'The model did not answer';
        return this.#thread.emit({ sessionUpdate: 'notice', severity: 'info', title: this.#retrying, description: 'Droid tries again by itself.' });
      case 'mcp_status_changed':
        for (const server of n.servers) {
          // Most servers of an organization were never signed in to, which is no problem of this thread.
          if (server.status === 'failed' && server.requiresAuth === true && server.hasAuthTokens === true) this.#signIn(server.name);
          else if (server.status === 'connected') this.#signedIn(server.name);
        }
        return;
      case 'mcp_auth_required':
        return this.#signIn(n.serverName);
      case 'mcp_auth_completed':
        this.#signedIn(n.serverName);
        if (n.outcome === 'failed') this.warn(`Signing in to ${n.serverName} failed`, SIGN_IN_FAILED);
        return;
      case 'queued_messages_discarded':
        // Without any request it repeats a message that is handed back, for clients that do not know the other notification.
        if (n.drainedRequestIds?.length !== 0) this.#lose((n.messages ?? [n]).flatMap((m) => m.requestId ?? []));
        return;
      case 'queued_message_handed_back':
        return this.#lose([n.requestId], n.message === undefined ? undefined : redact(n.message));
      default:
        return;
    }
  }

  #settle(): void {
    if (this.#error === undefined) return;
    this.#thread.emit({ sessionUpdate: 'notice', severity: 'error', title: 'Droid error', description: redact(this.#error) });
    this.#error = undefined;
  }

  #signIn(server: string): void {
    if (this.#asked.has(server)) return;
    this.#asked.add(server);
    this.warn(signIn(server), `Droid cannot use its tools until you do. Run in a terminal: droid mcp auth ${/^[\w.-]+$/.test(server) ? server : JSON.stringify(server)}`);
  }

  #signedIn(server: string): void {
    this.#asked.delete(server);
    this.#thread.t3.withdraw(signIn(server));
  }

  /** Droid will not run these. Those of the user are worth a word. */
  #lose(requestIds: readonly string[], reason?: string): void {
    const texts: string[] = [];
    for (const id of requestIds) {
      const text = this.#queued.get(id);
      if (text === undefined) this.#lost.set(id, reason);
      else texts.push(text);
      this.#queued.delete(id);
    }
    if (texts.length > 0) this.#missed(texts, reason);
  }

  #missed(texts: readonly string[], reason?: string): void {
    const title = texts.length === 1 ? 'Droid never got to your message' : `Droid never got to ${texts.length} of your messages`;
    this.warn(title, [reason, 'Send it again if it still matters:', quote(texts.join('\n\n'))].filter(Boolean).join('\n\n'));
  }
}
