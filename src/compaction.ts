// Droid replacing the older part of a conversation with a summary.
import { randomUUID } from 'node:crypto';
import type { DroidSessionNotification } from '@factory/droid-sdk';
import type { SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import { redact } from './redact.ts';
import type { Listener } from './thread.ts';

/** The message a compaction leaves in the history; its id ends in the id of the summary. */
const NOTICE = /^__internal__system-notice__compaction::([\w-]+)$/;

/** The id of the summary, when the message with this id is the trace of a compaction. */
export const summaryOf = (messageId: string): string | undefined => NOTICE.exec(messageId)?.[1];

type Status = 'in_progress' | 'completed' | 'failed' | 'cancelled';

const TITLES: Record<Status, string> = {
  in_progress: 'Compacting context',
  completed: 'Context compacted',
  failed: 'Context compaction failed',
  cancelled: 'Context compaction stopped',
};

export class Compaction implements Listener {
  readonly #emit: (update: SessionUpdate) => void;
  readonly #worker: boolean;
  /** The one that runs now. */
  #open: string | undefined;
  readonly #done = new Set<string>();

  constructor(emit: (update: SessionUpdate) => void, worker: boolean) {
    this.#emit = emit;
    this.#worker = worker;
  }

  handle(n: DroidSessionNotification): void {
    if (n.type === 'session_compacted') this.#complete(n.summaryId);
    else if (n.type === 'error') this.#end('failed', redact(n.message));
    else if (n.type === 'droid_working_state_changed') {
      if (n.newState !== 'compacting_conversation') this.#end('cancelled');
      else if (this.#open === undefined) this.#show((this.#open = randomUUID()), 'in_progress');
    }
  }

  /** Whether a stored message is the trace of a compaction. */
  message(id: string): boolean {
    const summary = summaryOf(id);
    if (summary !== undefined) this.#complete(summary);
    return summary !== undefined;
  }

  #complete(summaryId: string): void {
    if (this.#done.has(summaryId)) return;
    this.#done.add(summaryId);
    this.#open ??= summaryId;
    this.#end('completed');
  }

  #end(status: Status, error?: string): void {
    if (this.#open === undefined) return;
    this.#show(this.#open, status, error);
    this.#open = undefined;
  }

  #show(id: string, status: Status, error?: string): void {
    const safe = error === undefined ? undefined : redact(error);
    if (!this.#worker) return this.#emit({ sessionUpdate: 'compaction_update', compactionId: id, status, ...(safe === undefined ? {} : { error: safe }) });
    // T3 drops an agent's compactions, and a long one looks like an agent that hangs.
    this.#emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: `compaction:${id}`,
      title: TITLES[status],
      kind: 'other',
      status,
      ...(safe === undefined ? {} : { rawOutput: { type: 'text', text: safe } }),
    });
  }
}
