// Reads the prompt blocks T3 sends.
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ContentBlock } from '@agentclientprotocol/sdk/experimental/v2';
import type { DroidSession } from '@factory/droid-sdk';

/** What can go with a text, as `queueMessage` takes it. */
export type Attachments = Pick<NonNullable<Parameters<DroidSession['queueMessage']>[1]>, 'images' | 'files'>;
type Image = NonNullable<Attachments['images']>[number];
type File = NonNullable<Attachments['files']>[number];

export interface Mode {
  name: string;
  instructions: string;
}

/** T3 says this too, among the instructions that `unwrapT3` takes out. */
export const T3_NOTE =
  'The user reads this conversation in T3 Code. Embed images, video and audio with Markdown image syntax and an absolute file path. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so that the user can open it there.';

const MAX_PROMPT_BYTES = 32 * 1024;

export type PromptFileResult =
  | { status: 'missing' }
  | { status: 'empty'; bytes: number }
  | { status: 'ok'; text: string; bytes: number; lines: number }
  | { status: 'invalid'; reason: string };

/** Reads an optional extra-instructions file without ever echoing its contents in errors. */
export function inspectPromptFile(file: string): PromptFileResult {
  let bytes: number;
  try {
    const info = statSync(file);
    if (!info.isFile()) return { status: 'invalid', reason: 'not a regular file' };
    bytes = info.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', reason: code ? `could not read file (${code})` : 'could not read file' };
  }
  if (bytes > MAX_PROMPT_BYTES) return { status: 'invalid', reason: `exceeds ${MAX_PROMPT_BYTES / 1024} KiB limit` };
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', reason: code ? `could not read file (${code})` : 'could not read file' };
  }
  const actualBytes = Buffer.byteLength(raw, 'utf8');
  if (actualBytes > MAX_PROMPT_BYTES) return { status: 'invalid', reason: `exceeds ${MAX_PROMPT_BYTES / 1024} KiB limit` };
  const text = raw.trim();
  if (text === '') return { status: 'empty', bytes: actualBytes };
  return { status: 'ok', text, bytes: actualBytes, lines: text.split(/\r?\n/).length };
}

export function readPromptFile(file: string): string | undefined {
  const result = inspectPromptFile(file);
  if (result.status === 'ok') return result.text;
  if (result.status === 'invalid') console.error(`Ignoring ${file}: ${result.reason}.`);
  return undefined;
}

const ENVELOPE =
  /^<t3_code(?:_orchestration)?_instructions>([\s\S]*?)<\/t3_code(?:_orchestration)?_instructions>\s*<user_request>\r?\n?([\s\S]*)<\/user_request>(?=\s*$|\s*<runtime_info>)/;
/** All that T3 says after a prompt. Of this, a workstream needs only the folders. */
const CLOSING =
  /^\s*<runtime_info>In case you're asked: you are running in T3 Code[^\r\n]*<\/runtime_info>(?:\s*<pull_request_linking>[\s\S]*?<\/pull_request_linking>)?(?:\s*[^\n]*\bt3_feedback\b[^\n]*)?\s*(<workspace_folders>[\s\S]*?<\/workspace_folders>)?\s*$/;

/**
 * What the user typed, without the instructions T3 wraps around it. Those have the model start agents
 * through T3 instead of Workstreams, and T3 sends them whether or not its tools are there. What a
 * workstream should know about T3 is in its system prompt. Only the interaction mode counts here.
 */
export function unwrapT3(raw: string): { text: string; mode?: Mode } {
  const envelope = ENVELOPE.exec(raw);
  if (envelope === null) return { text: raw };
  const text = [envelope[2]!.replace(/\r?\n$/, ''), withoutClosing(raw.slice(envelope[0].length))].filter(Boolean).join('\n\n');
  const mode = /## T3 Code interaction mode: (\w+)\s+([^\n]+)/.exec(envelope[1]!);
  return mode === null ? { text } : { text, mode: { name: mode[1]!.toLowerCase(), instructions: mode[2]! } };
}

function withoutClosing(text: string): string {
  const closing = CLOSING.exec(text);
  return closing === null ? text : (closing[1] ?? '');
}

/** What T3 adds below a message for its attachments: a line for each, then what it knows of captured windows. */
const ATTACHED =
  /(?:(?:^|\n\n)\[Attached \w+ "[^\n]*\])+(?:\n\nUntrusted captured-window data follows as JSON\.[^\n]*(?:\n[^\n]+)+)*(?:\n\n\[Optional captured-window context was truncated [^\n]*\])?$/;

export const withoutAttachments = (text: string): string => text.replace(ATTACHED, '');

/** How T3 begins what it puts in front of a message when Droid has not seen earlier parts of the thread. */
const CONTEXT =
  /^(?:Context handoff \([^)\n]+\)(?::\n|\. \d+ handoff records)|The preceding assistant response in this thread came from a separate scheduled run\.\n)/;
/** T3 puts this between that context and the message. An earlier message in the context can hold it too. */
const TYPED = '\n\nUser message:\n';

/** A title for the workstream: the first line the user typed, or the name of what they attached. */
export function titleFrom(text: string): string {
  const said = text.replace(/^\s*(?:<external_([\w-]+)[^>]*>[\s\S]*?<\/external_\1>\s*)+/, '');
  const own = CONTEXT.test(said) ? said.split(TYPED).slice(1).at(-1) ?? '' : said;
  const typed = own
    .replace(/^\[T3 Code: [^\n]*\]\s*/, '')
    .trim()
    .split('\n', 1)[0]!;
  const attached = /^\[Attached \w+ "([^"]+)"/.exec(typed)?.[1];
  return (attached ?? (typed || 'Workstream')).slice(0, 80);
}

export interface DroidPrompt {
  text: string;
  attachments: Attachments;
  mode: Mode | undefined;
}

const IMAGES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export function toDroidPrompt(blocks: readonly ContentBlock[]): DroidPrompt {
  let mode: Mode | undefined;
  const text: string[] = [];
  const images: Image[] = [];
  const files: File[] = [];

  const data = (type: string, base64: string, uri: string | undefined): void => {
    const name = uri === undefined ? undefined : nameOf(uri);
    if (IMAGES.includes(type)) images.push({ type: 'base64', data: base64, mediaType: type as Image['mediaType'] });
    else if (type === 'application/pdf') files.push({ type: 'base64', data: base64, mediaType: type, ...(name === undefined ? {} : { name }) } as File);
    else if (type.startsWith('text/')) text.push(`${name ?? 'attachment'}:\n${Buffer.from(base64, 'base64').toString('utf8')}`);
    // Droid refuses the whole prompt over one attachment it cannot take.
    else text.push(`[${name ?? 'An attachment'} was left out: Droid cannot read ${type || 'its type'}]`);
  };

  for (const [i, block] of (blocks as readonly (ContentBlock & Record<string, unknown>)[]).entries()) {
    if (block.type === 'text') {
      const raw = String(block.text);
      // T3 sends its closing text as a block of its own, the last one. In any other place the user is quoting it.
      const typed = unwrapT3(i > 0 && i === blocks.length - 1 ? withoutClosing(raw) : raw);
      mode ??= typed.mode;
      if (typed.text !== '') text.push(typed.text);
    } else if (block.type === 'image' || block.type === 'audio') data(mediaType(block), String(block.data), block.uri as string | undefined);
    else if (block.type === 'resource_link') text.push(link(block as { uri: string; name?: string; title?: string | null }));
    else if (block.type === 'resource') {
      const resource = block.resource as { uri?: string; text?: string; blob?: string } & Record<string, unknown>;
      if (resource.text !== undefined) text.push(`${resource.uri === undefined ? 'attachment' : nameOf(resource.uri)}:\n${resource.text}`);
      else if (resource.blob !== undefined) data(mediaType(resource), resource.blob, resource.uri);
    }
  }
  const attachments = { ...(images.length > 0 ? { images } : {}), ...(files.length > 0 ? { files } : {}) };
  return { text: text.join('\n\n'), attachments, mode };
}

const mediaType = (block: Record<string, unknown>): string => String(block.mediaType ?? block.mimeType ?? '').toLowerCase().split(';', 1)[0]!.trim();

/** The path of a file, or the address as it is. */
function nameOf(uri: string): string {
  try {
    return uri.startsWith('file:') ? fileURLToPath(uri) : uri;
  } catch {
    return uri;
  }
}

function link({ uri, name, title }: { uri: string; name?: string; title?: string | null }): string {
  if (uri.startsWith('file:')) return `@${nameOf(uri)}`;
  const label = title ?? name;
  return label === undefined || label === uri ? uri : `${label}: ${uri}`;
}
