// Documents Droid asks the user to look at.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DroidSessionNotification } from '@factory/droid-sdk';
import type { DaemonSessionController } from '@factory/droid-sdk/node';
import type { Droid } from './daemon.ts';
import type { Phase } from './history.ts';
import type { Listener, Thread } from './thread.ts';

export interface Review {
  /** The tool call that asked. */
  id: string;
  /** In the shared documents. */
  path: string;
  heading?: string;
  note: string;
  /** The agent that asked; unset for the orchestrator. */
  agent?: string;
  /** T3 has the link. */
  shown?: true;
}

type Requests = Extract<DroidSessionNotification, { type: 'attention_requests_changed' }>['requests'];

const strings = (...values: unknown[]): boolean => values.every((v) => typeof v === 'string');

function isRequest(value: unknown): value is Requests[number] {
  const { requestId, path, heading, note } = (value ?? {}) as Partial<Requests[number]>;
  return strings(requestId, path, note) && (heading == null || strings(heading.text));
}

function isReview(value: unknown): value is Review {
  const { id, path, heading, note } = (value ?? {}) as Partial<Review>;
  return strings(id, path, note) && (heading === undefined || strings(heading));
}

/**
 * What a session the bridge has joined waits for. The daemon says so when the session is opened, but the SDK
 * has no public way to it. Its version is pinned, and a test covers this. Another version may keep it
 * elsewhere: then this is undefined, since a thread has to open without it.
 */
export function openRequests(droid: Droid, id: string): Requests | undefined {
  try {
    const { controller } = droid as unknown as { controller: DaemonSessionController };
    const requests: unknown = controller.getSessionStateManager().getPendingAttentionRequestsForSession(id);
    return Array.isArray(requests) && requests.every(isRequest) ? [...requests] : undefined;
  } catch {
    return undefined;
  }
}

const literally = (text: string): string => text.replace(/[\\`*_[\]<>]/g, '\\$&');

/** T3 opens a path on this machine. It cannot jump to a heading. */
const address = (path: string): string =>
  path.split('/').map((name) => encodeURIComponent(name).replace(/[()']/g, (c) => `%${c.charCodeAt(0).toString(16)}`)).join('/');

/** The target of a Markdown link to a path on this machine: in `<…>`, where it may have spaces, or bare. */
const TARGET = /\]\((?:<(?:file:\/\/)?(\/[^<>\n]*)>|(?:file:\/\/)?(\/(?:[^\s()<>]|\([^\s()]*\))*))/g;
/** The lines a link may name after the path, as T3 reads them. */
const LINES = /:\d+(?::\d+|-\d+)?$/;

/** Whether the text has a link to this file that works in T3. */
function links(text: string, file: string): boolean {
  return [...text.matchAll(TARGET)].some(([, enclosed, bare]) => {
    try {
      const path = decodeURIComponent((enclosed ?? bare)!.replace(/#.*$/, ''));
      return path === file || path.replace(LINES, '') === file;
    } catch {
      return false;
    }
  });
}

/**
 * T3 has nothing like Droid's own review requests, and its notices cannot hold a link. So the links go at the
 * end of the turn's last message, the one part T3 leaves visible.
 */
export class Reviews implements Listener {
  readonly #thread: Thread;
  readonly #phase: () => Phase;
  /** The agents the bridge has joined, and `undefined` for the orchestrator. */
  readonly #joined = new Set<string | undefined>();

  constructor(thread: Thread, phase: () => Phase) {
    this.#thread = thread;
    this.#phase = phase;
    const saved: unknown = thread.saved.reviews;
    // A damaged list must not keep the thread from opening.
    if (saved !== undefined) thread.saved.reviews = Array.isArray(saved) ? saved.filter(isReview) : [];
    if (this.#open.length > 0) this.#report();
    thread.t3.when('pause', () => this.#show());
  }

  get #open(): Review[] {
    return this.#thread.saved.reviews ?? [];
  }

  /** From the orchestrator, or from the agent with this id. */
  handle(n: DroidSessionNotification, agent?: string): void {
    if (n.type === 'attention_requests_changed') this.#take(n.requests, agent);
  }

  /** The bridge opened a connection to this session. Droid does not repeat what was asked, or dealt with, before. */
  joined(id: string): void {
    const agent = id === this.#thread.saved.orchestratorId ? undefined : id;
    // Connections from before a resume are gone.
    if (agent === undefined) this.#joined.clear();
    this.#joined.add(agent);
    const requests = openRequests(this.#thread.droid, id);
    if (requests !== undefined) this.#take(requests, agent);
  }

  #take(requests: Requests, agent: string | undefined): void {
    const known = new Map(this.#open.map((r) => [r.id, r]));
    const asked = requests.map(({ requestId: id, path, heading, note }): Review => known.get(id) ?? { id, path, ...(heading == null ? {} : { heading: heading.text }), note, ...(agent === undefined ? {} : { agent }) });
    this.#replace([...this.#open.filter((r) => r.agent !== agent), ...asked]);
  }

  /** A finished call of the tool. It matters when nobody listened as it was made: Droid does not repeat the request. */
  asked(review: Review): void {
    if (this.#phase() === 'replay' || this.#open.some((r) => r.id === review.id)) return;
    const { droid, saved } = this.#thread;
    // Of an agent that is only read, there is no telling whether it was dealt with. Better to show it again than never.
    const requests = this.#joined.has(review.agent) ? openRequests(droid, review.agent ?? saved.orchestratorId!) : undefined;
    if (requests === undefined || requests.some((r) => r.requestId === review.id)) this.#replace([...this.#open, review]);
  }

  #replace(reviews: Review[]): void {
    this.#thread.saved.reviews = reviews;
    this.#thread.saveSoon();
    this.#report();
  }

  #report(): void {
    this.#thread.status.set('attention', this.#open.map(({ path, heading, note }) => ({ path, heading, note })));
  }

  #show(): void {
    const { t3, saved } = this.#thread;
    const { docsRoot } = saved;
    const open = this.#open.filter((r) => r.shown === undefined);
    if (open.length === 0) return;
    const { id, text } = t3.answer ?? { id: randomUUID(), text: '' };
    const missing = open.filter((r) => docsRoot === undefined || !links(text, join(docsRoot, r.path))).map((r) => this.#line(r));
    if (missing.length > 0) {
      const list = missing.length === 1 ? `**To review:** ${missing[0]}` : `**To review:**\n${missing.map((line) => `- ${line}`).join('\n')}`;
      this.#thread.emit({ sessionUpdate: 'agent_message_chunk', messageId: id, content: { type: 'text', text: text === '' ? list : `\n\n${list}` } });
    }
    saved.reviews = this.#open.map((r) => ({ ...r, shown: true }));
    this.#thread.saveSoon();
  }

  #line({ path, heading, note }: Review): string {
    const { docsRoot } = this.#thread.saved;
    const name = literally(heading === undefined ? path : `${path} › ${heading}`);
    const link = docsRoot === undefined ? name : `[${name}](${address(join(docsRoot, path))})`;
    return `${link}: ${note.trim().replace(/\s*\n\s*/g, ' ')}`;
  }
}
