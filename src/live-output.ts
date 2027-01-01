// What a command prints while it still runs.
import { stripVTControlCharacters } from 'node:util';
import type { SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';

/** T3 keeps the last 8,000 characters and says so when there was more. */
const MAX_TEXT = 8192;
const MAX_GAP_MS = 10_000;

interface Run {
  since: number;
  latest: string;
  sent: string;
  timer?: NodeJS.Timeout | undefined;
}

export class LiveOutput {
  readonly #emit: (update: SessionUpdate) => void;
  readonly #worker: boolean;
  /** By call; one that finished stays, without its run. */
  readonly #runs = new Map<string, Run | undefined>();

  constructor(emit: (update: SessionUpdate) => void, worker: boolean) {
    this.#emit = emit;
    this.#worker = worker;
  }

  /** The command has a row. Output of any other would make a row without a name. */
  started(id: string): void {
    if (!this.#runs.has(id)) this.#runs.set(id, { since: Date.now(), latest: '', sent: '' });
  }

  /** `output` is all the command printed so far, or the end of it. */
  printed(id: string, output: unknown): void {
    const run = this.#runs.get(id);
    if (run === undefined || typeof output !== 'string' || output === '') return;
    run.latest = output;
    run.timer ??= setTimeout(() => this.#send(id, run), this.#gap(run)).unref();
  }

  /** The row gets its result, which replaces all of this. */
  finished(id: string): void {
    clearTimeout(this.#runs.get(id)?.timer);
    this.#runs.set(id, undefined);
  }

  /** T3 writes every update to its database, so a command that runs for long reports less often. */
  #gap(run: Run): number {
    return Math.min(MAX_GAP_MS, Math.max(this.#worker ? 2000 : 1000, (Date.now() - run.since) / 20));
  }

  #send(id: string, run: Run): void {
    run.timer = undefined;
    const text = (this.#worker ? plainOutput(run.latest) : run.latest).slice(-MAX_TEXT);
    if (text === run.sent) return;
    run.sent = text;
    this.#emit({ sessionUpdate: 'tool_call_update', toolCallId: id, content: [{ type: 'content', content: { type: 'text', text } }] });
  }
}

/** Without colors and overwritten progress lines, which T3 works out for the thread's own commands only. */
export function plainOutput(text: string): string {
  return stripVTControlCharacters(text)
    .split('\n')
    .map((line) => line.replace(/\r+$/, '').split('\r').at(-1))
    .join('\n');
}
