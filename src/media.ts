// Pictures and documents in what a tool returns.
import type { SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import { record } from './tool-cards.ts';
import type { ToolImage } from './tool-results.ts';
import type { ToolUse } from './tools.ts';

/** In base64 characters. T3 writes every row to its database; Droid seldom returns a picture over 1 MB. */
const MAX_IMAGE = 2_000_000;
const MAX_ROW = 4_000_000;
/** T3 shows no more in one row. */
const MAX_IMAGES = 8;

/** All that a Read inside a script returns: the picture itself is in the result of the script. */
const READ_NOTE = /^Read .+: (image\/\w+) \(([\d.]+) (B|KiB|MiB)\); the file holds the bytes$/;
const UNITS = { B: 1, KiB: 1024, MiB: 1024 ** 2 };

interface ImageRead {
  id: string;
  mimeType: string;
  size: number;
  unit: keyof typeof UNITS;
}

/** A tool can return any JSON, so every part is checked before use. */
const blocksOf = (content: unknown) => (Array.isArray(content) ? content.map(record).filter((block) => block !== undefined) : []);
const filled = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

function pictures(content: unknown): { images: ToolImage[]; leftOut: number } {
  const all = new Map<string, ToolImage>();
  for (const { type, source } of blocksOf(content)) {
    // Droid empties the data of a picture it no longer keeps.
    const [data, mimeType] = [filled(record(source)?.data), filled(record(source)?.mediaType)];
    if (type === 'image' && data !== undefined && mimeType !== undefined) all.set(data, { type: 'image', mimeType, data });
  }
  let room = MAX_ROW;
  const images = [...all.values()].filter(({ data }, index) => {
    if (index >= MAX_IMAGES || data.length > Math.min(MAX_IMAGE, room)) return false;
    room -= data.length;
    return true;
  });
  return { images, leftOut: all.size - images.length };
}

const leftOutNote = (count: number): string => `(${count === 1 ? '1 picture' : `${count} pictures`} left out: too much for one row)`;

/** The text in one block of a result; for a PDF, what it says. */
export function blockText(block: unknown): string | undefined {
  const { type, text, source } = record(block) ?? {};
  if (type === 'text') return filled(text);
  if (type !== 'document') return undefined;
  const { type: kind, data, parsedData, name } = record(source) ?? {};
  return filled(parsedData) ?? (kind === 'text' ? filled(data) : undefined) ?? (filled(name) && `[${name}]`);
}

export function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  const { leftOut } = pictures(content);
  return [...blocksOf(content).flatMap((block) => blockText(block) ?? []), ...(leftOut > 0 ? [leftOutNote(leftOut)] : [])].join('\n');
}

/** Droid rounds the size it names up. */
const isPictureOf = (read: ImageRead, { mimeType, data }: ToolImage): boolean =>
  read.mimeType === mimeType && Math.ceil((Buffer.byteLength(data, 'base64') / UNITS[read.unit]) * 10) / 10 === read.size;

/**
 * Finds the row each picture belongs to. The bytes always come from Droid and never from the file, which
 * can have changed since the agent looked at it.
 */
export class Media {
  readonly #emit: (update: SessionUpdate) => void;
  readonly #worker: boolean;
  readonly #scripts = new Map<string, ImageRead[]>();
  /** The script a Read runs in. */
  readonly #within = new Map<string, string>();
  /** Calls that have a row with their own pictures. */
  readonly #shown = new Set<string>();

  constructor(emit: (update: SessionUpdate) => void, worker: boolean) {
    this.#emit = emit;
    this.#worker = worker;
  }

  use({ id, name, scriptExecution }: ToolUse): void {
    if (name === 'Script' && !this.#scripts.has(id)) this.#scripts.set(id, []);
    if (name === 'Read' && scriptExecution?.outerToolUseId !== undefined) this.#within.set(id, scriptExecution.outerToolUseId);
  }

  /** The pictures for a row that is about to finish. */
  images({ id, name }: { id: string; name: string }, content: unknown): ToolImage[] {
    this.#shown.add(id);
    // T3 shows the picture of the thread's own Read by itself, and drops a second copy.
    return name === 'Read' && !this.#worker ? [] : pictures(content).images;
  }

  /** Call it after the row, if any, has its result. */
  result(id: string, content: unknown): void {
    const script = this.#within.get(id);
    if (script !== undefined) {
      this.#within.delete(id);
      const [, mimeType, size, unit] = READ_NOTE.exec(textOf(content)) ?? [];
      if (mimeType !== undefined) this.#scripts.get(script)?.push({ id, mimeType, size: Number(size), unit: unit as ImageRead['unit'] });
      return;
    }
    const reads = this.#scripts.get(id);
    this.#scripts.delete(id);
    if (reads !== undefined && !this.#shown.has(id)) this.#script(id, reads, content);
  }

  /** The row of a script is hidden, so its pictures go to the reads they came from, or get a row together. */
  #script(id: string, reads: readonly ImageRead[], content: unknown): void {
    const { images, leftOut } = pictures(content);
    const others = images.filter((image) => {
      const [read, another] = reads.filter((r) => isPictureOf(r, image));
      // When two fit, a guess could put a picture under the name of another file.
      if (read === undefined || another !== undefined || images.filter((i) => isPictureOf(read, i)).length > 1) return true;
      if (this.#worker) this.#emit({ sessionUpdate: 'tool_call_update', toolCallId: read.id, rawOutput: output('Read', [image]) });
      return false;
    });
    const count = others.length + leftOut;
    if (count === 0) return;
    this.#emit({
      sessionUpdate: 'tool_call_update',
      toolCallId: `${id}:images`,
      title: count === 1 ? 'Viewed an image' : `Viewed ${count} images`,
      kind: 'other',
      status: 'completed',
      rawInput: {},
      rawOutput: output('Script', [...(leftOut > 0 ? [{ type: 'text', text: leftOutNote(leftOut) }] : []), ...others]),
    });
  }
}

const output = (tool: string, content: unknown[]) => ({ content, _meta: { droid: { v: 1, tool } } });
