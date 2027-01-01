// What a finished call of each Droid tool shows in T3 once the user opens its row.
import type { DiffChange, ToolCallContent } from '@agentclientprotocol/sdk/experimental/v2';
import { plainOutput } from './live-output.ts';
import { textOf } from './media.ts';
import { changesOf, gitPatch, newFile, type FileEdit } from './patches.ts';
import { editCard, filesTitle, firstLine, mcpTool, patchFiles, record, str, type Call, type Card, type View } from './tool-cards.ts';

export interface Outcome {
  text?: string;
  /** Goes beside the text, where T3 looks for it. */
  more?: Record<string, unknown>;
  changes?: DiffChange[];
  content?: ToolCallContent[];
  /** What the result says better than the arguments did. */
  card?: Partial<Card>;
  /** The files a successful patch could not write. Each gets a row of its own: T3 shows nothing but the diff of an edit. */
  failed?: { card: Card; text: string }[];
}

/** Every update is written to T3's database. */
const MAX_TEXT = 64 * 1024;
/** T3 shows a longer file as raw JSON. */
const MAX_FILE_LINES = 2000;

export const resultText = textOf;

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const resultJson = (content: unknown): Record<string, unknown> | undefined => record(json(resultText(content)));

/** The start and the end of a long text: the verdict of a command comes last. */
export function keepEnds(text: string, max = MAX_TEXT): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  const side = Math.floor((max - 64) / 2);
  let head = bytes.subarray(0, side).toString().replace(/\uFFFD+$/, '');
  let tail = bytes.subarray(-side).toString().replace(/^\uFFFD+/, '');
  // Whole lines, unless a very long one would take most of the text with it.
  const [last, first] = [head.lastIndexOf('\n'), tail.indexOf('\n')];
  if (last > head.length / 2) head = head.slice(0, last);
  if (first >= 0 && first < tail.length / 2) tail = tail.slice(first + 1);
  const left = bytes.length - Buffer.byteLength(head) - Buffer.byteLength(tail);
  return `${head}\n(${left} bytes left out)\n${tail}`;
}

export interface ToolImage {
  type: 'image';
  mimeType: string;
  data: string;
}

/** What T3 gets as the raw output, or undefined when the row has nothing to open. */
export function rawOutput(call: Call, { text, more, changes }: Outcome, images: readonly ToolImage[]): Record<string, unknown> | undefined {
  const _meta = { droid: { v: 1, tool: call.name, ...(changes === undefined ? {} : { changes }) } };
  // A patch has its own limit, which leaves it readable.
  const shown = text === undefined || changes !== undefined ? text : keepEnds(text);
  const server = mcpTool(call)?.server;
  // T3 finds the links and pages its own tools return only in this form.
  if (images.length > 0 || (shown && server !== undefined && /^t3[-_ ]?code$/i.test(server))) {
    return { content: [...(shown && call.name !== 'Read' ? [{ type: 'text', text: shown }] : []), ...images], _meta };
  }
  if (shown === undefined && more === undefined) return undefined;
  return { type: 'text', ...(shown === undefined ? {} : { text: shown }), ...more, _meta };
}

export function failure(call: Call, content: unknown, view: View): Outcome {
  return call.name === 'Execute' ? commandOutput(content, view) : { text: call.name === 'Script' ? scriptOutput(content) : resultText(content) };
}

export function outcome(call: Call, content: unknown, view: View): Outcome {
  if (mcpTool(call) !== undefined) return { text: resultText(content) };
  switch (call.name) {
    case 'Execute':
      return commandOutput(content, view);
    case 'Create':
    case 'Edit':
    case 'MultiEdit':
    case 'ApplyPatch':
      return edited(call, content, view);
    case 'Read':
      return fileRead(call, content);
    case 'Grep':
      return { text: listing(content, 'No matches found', (entry) => matchLines(entry, call.input.output_mode === 'content')) };
    case 'Glob':
      return { text: listing(content, 'No files found', (path) => (typeof path === 'string' ? [path] : undefined)) };
    case 'LS':
      return { text: listing(content, 'Empty folder', folderLines) };
    case 'WebSearch':
      return { text: withoutDeadLinks(resultText(content)) };
    case 'Script': {
      const text = scriptOutput(content);
      return text === '' ? {} : { text };
    }
    case 'CreateTask':
    case 'UpdateTask':
      return task(call, content);
    case 'WithdrawAskUser': {
      const text = resultText(content);
      if (!Array.isArray(call.input.toolCallIds)) return { text };
      // Droid does not call it an error when the user was faster.
      const count = text.match(/^Withdrew AskUser call /gm)?.length ?? 0;
      return { text, card: { title: count === 0 ? 'Could not withdraw a question' : count === 1 ? 'Withdrew a question' : `Withdrew ${count} questions` } };
    }
    case 'ReadSession': {
      const text = resultText(content);
      const title = /^Session \S+: "(.+)"$/m.exec(text)?.[1];
      return { text, ...(title === undefined ? {} : { card: { title: `Read the session "${firstLine(title)}"` } }) };
    }
    case 'RequestAttention':
    case 'TodoWrite':
    case 'SendMessage':
    case 'RenameAgent':
    case 'ArchiveAgent':
    case 'InterruptAgent':
      // Only a receipt, and the title says it already.
      return {};
    default:
      return { text: resultText(content) };
  }
}

/** Droid ends the output of a command with its exit code. */
function commandOutput(content: unknown, { worker }: View): Outcome {
  const text = worker ? plainOutput(resultText(content)) : resultText(content);
  const end = /\[Process exited with code (-?\d+)\]\s*$/.exec(text);
  if (end === null) return { text };
  const output = text.slice(0, end.index).trimEnd().replace(/^(?:Error: )?Command failed \(exit code: \d+\)(?:\n|$)/, '');
  return { text: output, more: { exitCode: Number(end[1]) } };
}

function fileRead({ input }: Call, content: unknown): Outcome {
  const text = resultText(content);
  // All that is left of a read inside a script. T3 would show it as line 1 of the file.
  if (text === '' || /^Read .+; the file holds the bytes$/.test(text)) return {};
  const filePath = str(input.file_path);
  if (typeof content !== 'string' || filePath === undefined) return { text };

  // After a cut in the middle T3 would count on as if nothing were missing, so the file view ends there.
  const cut = /^\[\.\.\. \d+ bytes cut from the middle of \d+; whole output: Read .*\]$/m.exec(text);
  let lines = (cut === null ? text : text.slice(0, cut.index).trimEnd()).split('\n');
  // The cut can go through a line, and through its number.
  if (cut !== null && lines.length > 1) lines.pop();
  const offset = typeof input.offset === 'string' ? Number(input.offset) : input.offset;
  let startLine = typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0 ? offset : 1;
  const numbered = lines.map((line) => /^\s*(\d+)→(.*)$/s.exec(line));
  if (numbered[0]) {
    startLine = Number(numbered[0][1]);
    // The outline of a long file jumps from line to line, and T3 would count on.
    if (numbered.some((match, index) => Number(match?.[1]) !== startLine + index)) return { text };
    lines = numbered.map((match) => match![2]!);
  }
  if (cut === null && lines.length > 1 && lines.at(-1) === '') lines.pop();

  let bytes = 0;
  const tooMuch = lines.findIndex((line, index) => index === MAX_FILE_LINES || (bytes += Buffer.byteLength(line) + 1) > MAX_TEXT);
  if (tooMuch === 0) return { text };
  const shown = tooMuch < 0 ? lines : lines.slice(0, tooMuch);
  return {
    more: {
      file: {
        filePath,
        content: shown.join('\n'),
        startLine,
        numLines: shown.length,
        // T3 says which lines these are once it knows of more. How many a cut took, nobody says.
        ...(cut !== null ? { totalLines: startLine + lines.length } : tooMuch < 0 ? {} : { totalLines: startLine - 1 + lines.length }),
      },
    },
  };
}

/** The lines for one entry of a list, or undefined when the tool does not write such an entry. */
type LinesOf = (entry: unknown) => string[] | undefined;

/** A JSON list as lines. Any other text stays as it is, and so does a list of something else: a search can find a line that is one. */
function listing(content: unknown, none: string, linesOf: LinesOf): string {
  const text = resultText(content);
  if (text.trim() === '') return none;
  const lines = (listParts(text) ?? [text]).flatMap((part) => (typeof part === 'string' ? [[part]] : part.map(linesOf)));
  return lines.includes(undefined) ? text : lines.flat().join('\n') || none;
}

function matchLines(entry: unknown, content: boolean): string[] | undefined {
  // Only a search for files lists plain names.
  if (typeof entry === 'string') return content ? undefined : [entry];
  const { path, line, text, kind } = record(entry) ?? {};
  if (typeof path !== 'string' || typeof line !== 'number' || typeof text !== 'string') return undefined;
  // T3 groups matches by file, but not when the lines around them are there too.
  return kind === 'context' ? [] : [`${path}:${line}:${text}`];
}

function folderLines(entry: unknown): string[] | undefined {
  if (typeof entry === 'string') return [entry];
  const { name, type } = record(entry) ?? {};
  return typeof name === 'string' ? [`${name}${type === 'directory' ? '/' : ''}`] : undefined;
}

/** Droid cuts the middle out of a long list, which then no longer parses: the entries on both sides, and a note between them. */
function listParts(text: string): (unknown[] | string)[] | undefined {
  const whole = json(text);
  if (whole !== undefined) return Array.isArray(whole) ? [whole] : undefined;
  const cut = /\[\.\.\. (\d+) bytes cut from the middle of \d+; whole output: [^\]]*\]/.exec(text);
  if (cut === null || !text.startsWith('[')) return undefined;
  const [head, tail] = [text.slice(0, cut.index), text.slice(cut.index + cut[0].length)];
  const ends = [...head.matchAll(/["}],/g)].map(({ index }) => index + 1).reverse();
  const starts = [...tail.matchAll(/,["{]/g)].map(({ index }) => index + 1);
  const before = firstList(ends.map((end) => () => `${head.slice(0, end)}]`));
  const after = firstList(starts.map((start) => () => `[${tail.slice(start)}`));
  if (before === undefined && after === undefined) return undefined;
  // T3 reads a line in parentheses as a note, not as a result.
  return [before ?? [], `(${cut[1]} bytes left out)`, after ?? []];
}

function firstList(candidates: (() => string)[]): unknown[] | undefined {
  for (const candidate of candidates) {
    const value = json(candidate());
    if (Array.isArray(value)) return value;
  }
  return undefined;
}

/** T3 makes a link of every URL it finds, and Droid shortens long ones with dots: a dead link without its scheme is only text. */
const withoutDeadLinks = (text: string): string => text.replace(/https?:\/\/(?=[^\s<>"]*(?:\.\.\.|…)(?:\s|$))/g, '');

const scriptTexts = (content: unknown): string[] => (Array.isArray(content) ? content.map((block) => resultText([block])) : [resultText(content)]);

/** What Droid tells the model about a script: its call, and how that stands. */
function scriptReceipt(text: string): Record<string, unknown> | undefined {
  const receipt = record(json(text));
  return typeof receipt?.toolCallId === 'string' && typeof receipt.status === 'string' ? receipt : undefined;
}

/** Whether this result only says that the script goes on in the background. */
export const scriptRunsOn = (id: string, content: unknown): boolean =>
  scriptTexts(content).map(scriptReceipt).some((receipt) => receipt?.toolCallId === id && receipt.status === 'running');

/** What a script printed, or why it failed, without what Droid adds for the model. */
function scriptOutput(content: unknown): string {
  return scriptTexts(content)
    .flatMap((text) => {
      if (/^\[Script \w+ · [^\n]*\]$/.test(text)) return [];
      const receipt = scriptReceipt(text);
      return receipt === undefined ? [text] : (str(receipt.error) ?? []);
    })
    .filter((text) => text !== '')
    .join('\n');
}

function task({ name, input }: Call, content: unknown): Outcome {
  const made = record(resultJson(content)?.task);
  const id = str(made?.id);
  if (id === undefined) return { text: resultText(content) };
  const verb = name === 'CreateTask' ? 'Added' : input.status === 'done' ? 'Finished' : input.status === 'in_progress' ? 'Started' : 'Updated';
  const title = str(made?.title) ?? '';
  return { card: { title: `${verb} ${id}: ${firstLine(title)}`, rawInput: { taskId: id, status: str(made?.status), title } } };
}

function edited(call: Call, content: unknown, view: View): Outcome {
  const files = editsOf(call, content, view.cwd);
  const edits = files.filter(({ error }) => error === undefined);
  if (edits.length === 0) return { text: resultText(content) };
  const changes = changesOf(edits);
  const patch = gitPatch(edits);
  const operation = edits.every((edit) => edit.operation === edits[0]!.operation) ? edits[0]!.operation : 'modify';
  const verb = { add: 'Created', modify: 'Edited', delete: 'Deleted', move: 'Moved' }[operation];
  return {
    text: patch ?? '',
    changes,
    content: [{ type: 'diff', changes, ...(patch === undefined ? {} : { patch: { format: 'git_patch', text: patch } }) }],
    card: editCard(edits, `${verb} ${filesTitle(edits)}`),
    failed: files.flatMap((file) => (file.error === undefined ? [] : [{ card: editCard([file], `Editing ${filesTitle([file])}`), text: file.error }])),
  };
}

/** `unifiedDiff` starts at the first hunk; `diff` has a header without file names before it. */
function hunksOf(result: Record<string, unknown> | undefined): string {
  const diff = str(result?.unifiedDiff) ?? str(result?.diff) ?? '';
  const at = diff.search(/^@@ /m);
  return at < 0 ? '' : diff.slice(at);
}

/** With an `error` for each file of a patch that Droid could not write: one is enough for the patch to count as a success. */
function editsOf(call: Call, content: unknown, cwd: string | undefined): (FileEdit & { error?: string | undefined })[] {
  const result = resultJson(content);
  if (call.name === 'ApplyPatch') {
    const entries = (Array.isArray(result?.files) ? result.files : [result]).map(record);
    return patchFiles(call, cwd).map((file) => {
      const at = entries.findIndex((entry) => entry?.file_path === file.path || entry?.file_path === file.oldPath);
      // Taken out, as a file has one entry for each of its sections, in their order.
      const own = at < 0 ? undefined : entries.splice(at, 1)[0];
      const hunks = hunksOf(own);
      return { ...file, hunks: hunks === '' && file.operation === 'add' ? newFile(file.added) : hunks, error: str(own?.error) };
    });
  }
  const path = str(result?.file_path) ?? str(call.input.file_path);
  if (path === undefined) return [];
  const hunks = hunksOf(result);
  // Droid sends the lines of the diff whenever there was a file before, and none when its text stays the same.
  if (call.name === 'Create' && hunks === '' && result?.diffLines === undefined) return [{ operation: 'add', path, hunks: newFile(typeof call.input.content === 'string' ? call.input.content : '') }];
  return [{ operation: 'modify', path, hunks }];
}
