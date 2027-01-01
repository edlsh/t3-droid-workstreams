// Turns one Droid session's notifications and stored messages into ACP v2 session updates.
import type { DroidSessionNotification, SessionMessage } from '@factory/droid-sdk';
import type { SessionUpdate, ToolCallStatus } from '@agentclientprotocol/sdk/experimental/v2';
import { Compaction } from './compaction.ts';
import { attempt } from './errors.ts';
import { LiveOutput } from './live-output.ts';
import { closed, forT3, settled } from './markdown.ts';
import { blockText, Media } from './media.ts';
import type { Listener } from './thread.ts';
import { str } from './tool-cards.ts';
import { ToolCalls, type ToolHooks, type ToolUse } from './tools.ts';

export interface TranslatorHooks extends ToolHooks {
  /** Whether user messages typed elsewhere (the Factory app) belong in this timeline. */
  showUserMessages?: boolean;
  /** The folder with the workstream's shared documents, once it exists. */
  docs?(): string | undefined;
}

type Text = 'agent_message' | 'agent_thought';
type Block = SessionMessage['content'][number];

/** A text that comes in piece by piece: `text` as Droid wrote it, and `sent` as T3 got it. */
interface Stream {
  kind: Text;
  /** The part that will not change, apart from the rest: a long reply has thousands of pieces, and each would go through all of it. */
  before: { text: string; sent: string };
  text: string;
  sent: string;
}

/** T3 cuts each piece of text at 65,536 characters, and counts an emoji as two. */
const PIECES = /[^]{1,32768}/gu;

export class Translator implements Listener {
  readonly #hooks: TranslatorHooks;
  readonly #tools: ToolCalls;
  readonly #media: Media;
  readonly #live: LiveOutput;
  readonly #compaction: Compaction;
  readonly #streamed = new Map<string, Stream>();
  /** A stopped stream is closed to deltas but its stored message can still correct it. */
  readonly #complete = new Map<string, { kind: Text; flushed?: string }>();
  /** The message each unfinished call is in; unset while Droid still writes that message. */
  readonly #calls = new Map<string, string | undefined>();
  readonly #messages = new Set<string>();

  constructor(hooks: TranslatorHooks, agentTitle: (id: string) => string | undefined = () => undefined) {
    this.#hooks = hooks;
    const [emit, worker] = [(update: SessionUpdate) => hooks.emit(update), hooks.worker === true];
    this.#media = new Media(emit, worker);
    this.#live = new LiveOutput(emit, worker);
    this.#compaction = new Compaction(emit, worker);
    this.#tools = new ToolCalls({ ...hooks, images: (call, content) => this.#media.images(call, content) }, agentTitle, (key, text) => this.#whole('agent_message', key, text));
  }

  handle(n: DroidSessionNotification): void {
    attempt(`show ${n.type}`, () => this.#handle(n));
  }

  /** Shows the calls that still run once more: T3 ends their rows together with its turn. */
  repeat(): void {
    this.#tools.repeat();
  }

  /** A complete message: live after its deltas, or read from history. */
  message(m: SessionMessage, requestId?: string): void {
    this.#orRow({ toolCallId: `unshown:${m.id}`, title: 'A message that cannot be shown', status: 'completed' }, () => this.#message(m, requestId));
  }

  /** Something nobody foresaw costs one row and not the rest of the thread. */
  #orRow(row: { toolCallId: string; title?: string; status: ToolCallStatus }, show: () => void): void {
    if (attempt(`show ${row.toolCallId}`, show)) return;
    const text = 'This cannot be shown here. You can see it in the Factory app.';
    this.#hooks.emit({ sessionUpdate: 'tool_call_update', ...row, kind: 'other', content: [{ type: 'content', content: { type: 'text', text } }] });
  }

  #handle(n: DroidSessionNotification): void {
    this.#compaction.handle(n);
    switch (n.type) {
      case 'assistant_text_delta':
        return this.#delta('agent_message', `${n.messageId}:${n.blockIndex}`, n.textDelta);
      case 'thinking_text_delta':
        return this.#delta('agent_thought', `${n.messageId}:${n.blockIndex}`, n.textDelta);
      case 'assistant_text_complete':
        return this.#delta('agent_message', `${n.messageId}:${n.blockIndex}`, '', true);
      case 'assistant_message_retracted':
        return this.#retract(n.messageId);
      case 'agent_turn_completed':
        // After a Stop the message may never be complete.
        for (const [key, stream] of this.#streamed) {
          this.#delta(stream.kind, key, '', true);
          this.#complete.set(key, { kind: stream.kind, flushed: stream.sent });
          this.#streamed.delete(key);
        }
        return;
      case 'create_message':
        return this.message(n.message, n.requestId);
      case 'tool_call':
        return this.#use(n.toolUse as ToolUse);
      case 'tool_progress_update':
        return this.#live.printed(n.toolUseId, n.update?.fullOutput);
      case 'tool_result':
        return this.#result(n.toolUseId, n.content, n.isError === true);
      default:
        return;
    }
  }

  #message(m: SessionMessage, requestId?: string): void {
    if (this.#compaction.message(m.id)) return;
    const content = Array.isArray(m.content) ? m.content : [];
    content.forEach((block, index) => {
      if (block?.type === 'tool_use') this.#use(block, m.id);
      else if (block?.type === 'tool_result') this.#result(block.toolUseId, block.content, block.isError === true);
      else if (m.role === 'assistant' && block?.type === 'text' && str(block.text)) this.#whole('agent_message', `${m.id}:${index}`, block.text);
      else if (m.role === 'assistant' && block?.type === 'thinking' && str(block.thinking)) this.#whole('agent_thought', `${m.id}:${index}`, block.thinking);
    });
    if (m.role === 'user') this.#userMessage(m, content, requestId);
  }

  #use(block: ToolUse, messageId?: string): void {
    // The calls of a script are in no message that Droid writes.
    if (block.scriptExecution === undefined) this.#calls.set(block.id, messageId ?? this.#calls.get(block.id));
    this.#orRow({ toolCallId: block.id, title: block.name, status: 'in_progress' }, () => {
      this.#media.use(block);
      this.#tools.use(block, messageId !== undefined);
      if (block.name === 'Execute' && typeof block.input?.command === 'string') this.#live.started(block.id);
    });
  }

  #result(id: string, content: unknown, isError: boolean): void {
    this.#calls.delete(id);
    this.#orRow({ toolCallId: id, status: isError ? 'failed' : 'completed' }, () => {
      this.#live.finished(id);
      this.#tools.result(id, content, isError);
      this.#media.result(id, content);
    });
  }

  #userMessage(m: SessionMessage, content: readonly Block[], requestId: string | undefined): void {
    // Hidden context for the model, and receipts for answers this bridge already sent.
    if (m.visibility === 'llm_only' || m.visibility === 'user_only' || m.id.startsWith('ask-user-')) return;
    if (this.#messages.has(m.id)) return;
    const text = content.flatMap((b) => (b?.type === 'image' ? ['[Image]'] : b?.type === 'document' ? [`[${str(b.source?.name) ?? 'File'}]`] : (blockText(b) ?? []))).join('\n');
    if (text === '') return;
    this.#messages.add(m.id);
    if (m.sender?.kind === 'agent') {
      if (!this.#hooks.showUserMessages) return;
      // Not a session_message: T3 reads one received by the root as the root being delegated to.
      this.#hooks.emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: `report:${m.id}`,
        title: `Report from ${m.sender.title ?? 'agent'}`,
        kind: 'other',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text } }],
      });
      return;
    }
    if (this.#hooks.showUserMessages && requestId === undefined) {
      this.#hooks.emit({ sessionUpdate: 'user_message', messageId: m.id, content: [{ type: 'text', text }] });
    }
  }

  /** Droid takes a message back, as when it starts the answer over. Its calls never run. */
  #retract(messageId: string): void {
    for (const [key, { kind }] of [...this.#complete, ...this.#streamed]) {
      if (!key.startsWith(`${messageId}:`)) continue;
      this.#complete.delete(key);
      this.#streamed.delete(key);
      this.#replace(kind, key, '');
    }
    for (const [id, of] of this.#calls) {
      if (of !== undefined && of !== messageId) continue;
      if (this.#tools.hasRow(id)) this.#result(id, 'Droid took this call back.', true);
      this.#calls.delete(id);
    }
  }

  #delta(kind: Text, key: string, text: string, last = false): void {
    if (this.#complete.has(key)) return;
    const stream = this.#streamed.get(key) ?? { kind, before: { text: '', sent: '' }, text: '', sent: '' };
    this.#streamed.set(key, stream);
    const { before } = stream;
    stream.text += text;
    if (last) Object.assign(stream, { before: { text: '', sent: '' }, text: before.text + stream.text, sent: before.sent + stream.sent });
    // A link or a tag has to be whole before it can be changed into one that T3 shows.
    const shown = kind === 'agent_thought' ? stream.text : this.#shown(last ? stream.text : settled(stream.text));
    // What was sent can end in the beginning of a link.
    if (!last && stream.sent.startsWith(shown)) return;
    if (shown.startsWith(stream.sent)) this.#append(kind, key, shown.slice(stream.sent.length));
    // A character can change what comes before it, such as the end of a code span with a link in it.
    else this.#replace(kind, key, stream.before.sent + shown);
    stream.sent = shown;
    if (!last && text.includes('\n')) this.#close(stream);
  }

  /** Moves what will not change out of the way of the next piece. */
  #close(stream: Stream): void {
    const { kind, before, text, sent } = stream;
    const end = kind === 'agent_thought' ? text.length : closed(text);
    if (end === 0) return;
    const head = text.slice(0, end);
    const shown = kind === 'agent_thought' ? head : this.#shown(head);
    if (!sent.startsWith(shown)) return;
    before.text += head;
    before.sent += shown;
    stream.text = text.slice(end);
    stream.sent = sent.slice(shown.length);
  }

  #append(kind: Text, key: string, text: string): void {
    for (const piece of text.match(PIECES) ?? []) this.#hooks.emit({ sessionUpdate: `${kind}_chunk`, messageId: key, content: { type: 'text', text: piece } } as SessionUpdate);
  }

  /** Puts a text in the place of all that was sent for it. T3 breaks the line between the parts of one update, so the rest is appended. */
  #replace(kind: Text, key: string, text: string): void {
    const [first] = text.match(PIECES) ?? [];
    this.#hooks.emit({ sessionUpdate: kind, messageId: key, content: first === undefined ? [] : [{ type: 'text', text: first }] } as SessionUpdate);
    this.#append(kind, key, text.slice(first?.length ?? 0));
  }

  #shown(text: string): string {
    return forT3(text, () => this.#hooks.docs?.());
  }

  /** The full text, sent only when it differs from the deltas: some can be missed before attaching. */
  #whole(kind: Text, key: string, text: string): void {
    const complete = this.#complete.get(key);
    if (complete !== undefined && complete.flushed === undefined) return;
    this.#complete.set(key, { kind });
    const stream = this.#streamed.get(key);
    const sent = stream === undefined ? (complete?.flushed ?? '') : stream.before.sent + stream.sent;
    this.#streamed.delete(key);
    const shown = kind === 'agent_thought' ? text : this.#shown(text);
    // Providers trim the streamed text; that alone is no reason to send it all again.
    if (sent.trim() === shown.trim()) return;
    this.#replace(kind, key, shown);
  }
}
