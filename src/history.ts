// What was said before: reading it from the daemon, and the way from a resume to live updates.
import type { DroidSession, DroidSessionNotification, SessionMessage } from '@factory/droid-sdk';
import { advance, earlierCalls, finished, matches, type Checkpoint } from './checkpoint.ts';
import type { Droid } from './daemon.ts';
import { attempt } from './errors.ts';
import type { SharedFolder } from './folder.ts';
import type { Plan } from './plan.ts';
import type { Roster } from './roster.ts';
import type { SavedSession } from './state.ts';
import type { Listener, Thread } from './thread.ts';
import type { Translator } from './translate.ts';
import type { Turn } from './turn.ts';
import type { Usage } from './usage.ts';

/** `replay` goes over what T3 has seen; `missed` tells it what happened while it was away. */
export type Phase = 'replay' | 'missed' | 'live';

const PAGE = 100;

/** Messages newer than `since` with at least `before` older ones, oldest first. The daemon pages backwards from the newest. */
export async function messagesSince(droid: Droid, id: string, since: number, before = 0): Promise<SessionMessage[]> {
  const found = new Map<string, SessionMessage>();
  let older = 0;
  let cursor: string | undefined;
  while (true) {
    const page = await droid.sessions.getMessages(id, { limit: PAGE, ...(cursor === undefined ? {} : { cursor }) });
    const size = found.size;
    for (const m of page) {
      if (found.has(m.id)) continue;
      found.set(m.id, m);
      if ((m.seq ?? 0) <= since) older += 1;
    }
    const oldest = page.reduce<SessionMessage | undefined>((a, m) => (a === undefined || (m.seq ?? 0) < (a.seq ?? 0) ? m : a), undefined);
    // Not by the length of the page: the SDK leaves out a message of a kind that it does not know.
    if (found.size === size || oldest === undefined || older > before) break;
    cursor = oldest.id;
  }
  return [...found.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/** The text of a message a person or a session wrote to this one; undefined for anything else. */
export function writtenText(m: SessionMessage): string | undefined {
  if (m.role !== 'user' || m.visibility === 'llm_only' || m.visibility === 'user_only' || m.id.startsWith('ask-user-')) return undefined;
  const text = (Array.isArray(m.content) ? m.content : []).flatMap((b) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : [])).join('\n');
  return text.trim() === '' ? undefined : text;
}

export interface HistoryParts {
  turn: Turn;
  roster: Roster;
  plan: Plan;
  folder: SharedFolder;
  translator: Translator;
  usage: Usage;
  /** Everything that acts on the orchestrator's notifications, in the order it should. */
  listeners: readonly Listener[];
}

export class History {
  readonly #thread: Thread;
  readonly #parts: HistoryParts;
  #phase: Phase = 'live';
  #silent = false;
  /** T3 waits for the history it has seen. */
  #replay = false;
  /** Notifications wait until the history before them is out, so the two cannot interleave. */
  readonly #waiting: DroidSessionNotification[] = [];
  /** Results that came while T3 closed the thread. */
  readonly #withheld = new Set<string>();
  /** Set between a resume and the moment its missed work may be sent. */
  #settle: (() => void) | undefined;

  constructor(thread: Thread, parts: HistoryParts) {
    this.#thread = thread;
    this.#parts = parts;
  }

  get phase(): Phase {
    return this.#phase;
  }

  /** What is read now only brings the bridge up to date: T3 did not ask to hear it again. */
  get silent(): boolean {
    return this.#silent;
  }

  /** Takes a notification of the orchestrator's session. */
  deliver(n: DroidSessionNotification): void {
    // What T3 no longer gets must not count as seen.
    if (this.#thread.closed) return;
    if (this.#phase === 'live') this.#hear(n);
    else this.#waiting.push(n);
  }

  #hear(n: DroidSessionNotification): void {
    const { saved } = this.#thread;
    if (n.type === 'create_message') {
      const { message } = n;
      this.#thread.whenTold(() => {
        this.#recorded(message);
        if (message.seq === undefined || message.seq <= saved.lastSeq) return;
        if (saved.lastSeq < 0) saved.checkpoint = { seq: -1, pending: [], spawns: [] };
        if (saved.checkpoint !== undefined) advance(saved.checkpoint, message);
        saved.lastSeq = message.seq;
        delete saved.results;
        this.#thread.saveSoon();
      });
    } else if (n.type === 'tool_result') {
      if (this.#thread.closing) this.#withheld.add(n.toolUseId);
      this.#thread.whenTold(() => {
        this.#withheld.delete(n.toolUseId);
        finished(saved.checkpoint, n.toolUseId);
        (saved.results ??= []).push(n.toolUseId);
      });
    }
    for (const listener of this.#parts.listeners) attempt(`take in ${n.type}`, () => listener.handle(n));
  }

  /** T3 does without the results it was not told: after a Stop it ends the rows of all calls by itself. */
  stopped(): void {
    const { saved } = this.#thread;
    for (const id of this.#withheld) {
      finished(saved.checkpoint, id);
      (saved.results ??= []).push(id);
    }
  }

  /** T3 shows this prompt already. A busy orchestrator records it later, maybe while T3 is away. */
  prompted(text: string): void {
    if (text.trim() === '') return;
    (this.#thread.saved.prompts ??= []).push(text);
    this.#thread.saveSoon();
  }

  /** Whether the message is a prompt that came from T3. */
  #recorded(m: SessionMessage): boolean {
    const { saved } = this.#thread;
    const text = writtenText(m);
    const at = text === undefined ? -1 : (saved.prompts?.indexOf(text) ?? -1);
    if (at < 0) return false;
    // They are taken up in order, so one before it was recorded in other words.
    saved.prompts!.splice(0, at + 1);
    if (saved.prompts!.length === 0) delete saved.prompts;
    return true;
  }

  /** Sends what a resume held back, if anything. */
  goLive(): void {
    this.#thread.whenTold(() => this.#settle?.());
  }

  /** The next `resume` sends the history T3 has seen first. */
  expectReplay(): void {
    this.#replay = true;
  }

  /** T3 has all it asked for, or gets no more of it. */
  endReplay(): void {
    if (!this.#replay) return;
    this.#replay = false;
    this.#thread.emit({ sessionUpdate: 'replay_complete' });
  }

  /**
   * Joins the workstream `id`, which already runs. `follow` gets the connection before any history is
   * read. Also the way back after the connection to the daemon was lost. What T3 has not seen waits for
   * `goLive`: T3 only takes it in during a turn. Returns the connection, or nothing when the thread was
   * closed meanwhile. A failure changes nothing, so it can be tried again.
   */
  async resume(id: string, connect: () => Promise<DroidSession>, follow: (session: DroidSession) => void): Promise<DroidSession | undefined> {
    this.#phase = 'replay';
    this.#settle = undefined;
    this.#waiting.length = 0;
    const session = await connect();
    try {
      if (!this.#thread.closed) await this.#join(id, session, follow);
    } catch (error) {
      // One connection cannot open a session twice, so the next try needs this one gone.
      await session.detach().catch(() => {});
      throw error;
    }
    if (!this.#thread.closed) return session;
    await session.detach();
    return undefined;
  }

  async #read(id: string): Promise<{ history: SessionMessage[]; checkpoint: Checkpoint }> {
    const { droid, saved: { lastSeq, checkpoint } } = this.#thread;
    if (!this.#replay && lastSeq >= 0 && matches(checkpoint, lastSeq)) {
      const recent = await messagesSince(droid, id, lastSeq);
      const earlier = await earlierCalls(droid, id, checkpoint, recent);
      if (earlier !== undefined) return { history: earlier.concat(recent), checkpoint };
    }
    return { history: await messagesSince(droid, id, -1), checkpoint: { seq: -1, pending: [], spawns: [] } };
  }

  async #join(id: string, session: DroidSession, follow: (session: DroidSession) => void): Promise<void> {
    const { droid, saved } = this.#thread;
    const { turn, roster, plan, folder, translator, usage } = this.#parts;
    follow(session);
    const [summary, opened, { history, checkpoint }] = await Promise.all([
      droid.unstable.workstreams.list({ includeArchived: true }).then((all) => all.find((w) => w.id === id)),
      droid.sessions.listOpened(),
      this.#read(id),
    ]);
    if (this.#thread.closed) return;
    roster.letGo();
    folder.readTags(summary?.tags);
    plan.follow();

    // T3 gets all of a workstream from the Factory app as history, the first time it opens it.
    const adopted = saved.id === id && saved.lastSeq < 0;
    const [seen, missed] = split(history, saved, adopted);
    this.#silent = !this.#replay;
    for (const message of seen) translator.message(message);
    this.#silent = false;
    if (adopted && this.#replay) saved.lastSeq = newest(history, saved.lastSeq);
    // Results can already be on screen ahead of the cursor. Do not checkpoint past missed work.
    for (const m of history) if ((m.seq ?? 0) <= saved.lastSeq) advance(checkpoint, m);
    if (checkpoint.seq === saved.lastSeq) saved.checkpoint = checkpoint;
    const lastSeq = newest(history, saved.lastSeq);
    const next = history.filter((m) => (m.seq ?? 0) > saved.lastSeq);
    this.endReplay();
    if (summary?.title !== undefined) this.#thread.emit({ sessionUpdate: 'session_info_update', title: summary.title, updatedAt: new Date(summary.modifiedTime).toISOString() });
    roster.meet(summary?.agents ?? [], opened);
    const current = opened.find((s) => s.id === id);
    turn.restore(current?.workingState ?? 'idle', current?.activity);

    this.#settle = () => {
      this.#settle = undefined;
      if (this.#thread.closed) return;
      turn.forgetReport();
      this.#phase = 'missed';
      for (const message of missed) {
        this.#silent = this.#recorded(message);
        translator.message(message);
      }
      this.#silent = false;
      for (const m of next) advance(checkpoint, m);
      saved.lastSeq = lastSeq;
      saved.checkpoint = checkpoint;
      delete saved.results;
      this.#phase = 'live';
      plan.send();
      usage.missed(missed);
      for (const n of this.#waiting.splice(0)) this.#hear(n);
      this.#thread.save();
      turn.holdOpen(roster.catchUp());
    };
  }
}

const newest = (messages: readonly SessionMessage[], least: number) => messages.reduce((max, m) => Math.max(max, m.seq ?? 0), least);

/** What T3 has seen, and what it has not. */
function split(history: readonly SessionMessage[], saved: SavedSession, adopted: boolean): [SessionMessage[], SessionMessage[]] {
  if (adopted) return [[...history], []];
  // Results come without a number, so T3 can be ahead of `lastSeq`. One whose call it has yet to hear of is not shown.
  const results = new Set(saved.results);
  for (const m of history) if ((m.seq ?? 0) > saved.lastSeq && Array.isArray(m.content)) for (const b of m.content) if (b?.type === 'tool_use') results.delete(b.id);
  const shown = (m: SessionMessage) => Array.isArray(m.content) && m.content.length > 0 && m.content.every((b) => b?.type === 'tool_result' && results.has(b.toolUseId));
  const seen = history.filter((m) => (m.seq ?? 0) <= saved.lastSeq || shown(m));
  const known = new Set(seen);
  return [seen, history.filter((m) => !known.has(m))];
}
