// What an approval card says: every command, file change and tool call that a yes lets through.
import { resolve } from 'node:path';
import { diff } from 'node:util';
import type { RequestPermissionRequestParams } from '@factory/droid-sdk';
import { mayRepeat } from './script-repeats.ts';

type Fields = Record<string, unknown>;

interface Step {
  /** Completes "Writer asks to ...". */
  what: string;
  /** What else to know before a yes, in full sentences. */
  notes?: string;
  body: string;
  /** Set when the step only changes files. */
  files?: string[];
}

export interface Approval {
  title: string;
  /** The whole request, for a card that shows nothing else. */
  text: string;
  /** Every file that changes, when files are all that changes. */
  files: string[] | undefined;
}

const RUN = 'run a command';
/** T3 leaves out the middle of anything longer, whatever it holds. */
const MAX_TEXT = 100_000;
const MAX_TAIL = 4_000;
/** Unchanged lines to show around a change. */
const AROUND = 3;
/** With more changed lines than this, finding the smallest diff takes seconds. */
const MAX_COMPARED = 4_000;

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** `who` is unset for the orchestrator. */
export function describeApproval(toolUses: RequestPermissionRequestParams['toolUses'], who: string | undefined, cwd: string): Approval {
  const steps = toolUses.flatMap(({ toolUse, confirmationType, details }) =>
    stepsOf(toolUse.name, toolUse.input, { type: confirmationType, ...(details as Fields | undefined) }, cwd),
  );
  const repeats = toolUses.some(({ toolUse: { name, input } }) => name === 'Script' && (typeof input.script !== 'string' || mayRepeat(input.script)));
  const asks = `${who?.replace(/\s+/g, ' ') ?? 'The orchestrator'} asks to`;
  const only = steps.length === 1 ? steps[0] : undefined;
  const title =
    only === undefined
      ? `${asks} do ${steps.length} things${repeats ? ', some maybe more than once' : ''}`
      : `${asks} ${only.what}${repeats ? ', maybe more than once' : ''}`;
  // Notes come first: under a long command nobody sees them, and the command itself could fake them.
  const shown = ({ notes, body }: Step) => (notes ? `${notes}\n\n${body}` : body);
  const body = only ? shown(only) : steps.map((step, i) => `${i + 1}. ${step.what[0]!.toUpperCase()}${step.what.slice(1)}:\n${shown(step)}`).join('\n\n');
  const plain = who === undefined && !repeats && only?.what === RUN && !only.notes;
  return {
    title,
    text: shortened(plain ? body : `${title}:\n\n${body}`),
    files: steps.length > 0 && steps.every((step) => step.files !== undefined) ? steps.flatMap((step) => step.files!) : undefined,
  };
}

function stepsOf(name: string, input: Fields, details: Fields, cwd: string): Step[] {
  const path = str(details.filePath);
  switch (details.type) {
    case 'script': {
      // Droid lists the calls it can read from the code. One it cannot, it asks about when it gets there.
      const calls = (details.calls ?? []) as { toolName: string; toolInput: Fields; confirmation?: Fields }[];
      if (calls.length === 0) break;
      // Nothing says whether there are such calls, so a script never counts as a change to files only.
      return calls.flatMap((call) => stepsOf(call.toolName, call.toolInput, call.confirmation ?? {}, cwd)).map(({ files: _, ...step }) => step);
    }
    case 'exec': {
      // Droid asks for web pages this way too, and those have no command.
      const command = name === 'Execute' ? str(input.command) : undefined;
      const reason = (str(details.riskLevelReason) ?? str(input.riskLevelReason))?.replace(/\s+/g, ' ').trim();
      const risk = reason ? `Risk, according to Droid: ${reason}` : '';
      if (command === undefined) return [{ what: `use ${name}`, notes: risk, body: list(input) }];
      const background = Boolean(input.fireAndForget);
      // Droid does not stop a command in the background when its timeout is over.
      const end = background ? 'It keeps running until it ends or is stopped.' : timeLimit(input.timeout);
      return [{ what: background ? `${RUN} in the background` : RUN, notes: [end, risk].filter(Boolean).join('\n'), body: command }];
    }
    case 'create': {
      const content = str(details.content);
      if (path === undefined || content === undefined) break;
      return [{ what: `create ${path}`, body: content === '' ? 'An empty file.' : lineDiff('', content), files: locate([path], cwd) }];
    }
    case 'edit': {
      const [before, after] = [str(details.oldContent), str(details.newContent)];
      if (path === undefined || before === undefined || after === undefined) break;
      return [{ what: `edit ${path}`, body: lineDiff(before, after), files: locate([path], cwd) }];
    }
    case 'apply_patch': {
      const patch = str(details.patchContent);
      if (path === undefined || patch === undefined) break;
      const listed = (details.files ?? []) as { filePath: string; moveTo?: string }[];
      const named = listed.length > 0 ? listed.flatMap(({ filePath, moveTo }) => [filePath, moveTo ?? filePath]) : filesIn(patch);
      const files = locate(named, cwd);
      // Without the file Droid names, the patch was read wrongly or its paths start from another folder.
      return [{ what: 'change files', body: patch, files: files?.includes(resolve(cwd, path)) ? files : undefined }];
    }
    case 'mcp_tool':
      return [{ what: `use ${str(details.actualToolName) ?? name}${details.serverName === undefined ? '' : ` from ${String(details.serverName)}`}`, body: list(input) }];
  }
  const { type: _, ...rest } = details;
  return [{ what: `use ${name}`, body: list({ ...rest, ...input }) }];
}

/** Where the files are, unless one may be in the home folder: `~` would pass for a folder in the workspace. */
function locate(paths: string[], cwd: string): string[] | undefined {
  return paths.some((path) => path.trim().startsWith('~')) ? undefined : paths.map((path) => resolve(cwd, path));
}

/** The files a patch names, or none when any line of it is not what Droid's patches are made of. */
function filesIn(patch: string): string[] {
  const lines = patch.trim().split('\n');
  if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch') return [];
  const files: string[] = [];
  for (const line of lines) {
    const file = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line)?.[1];
    if (file !== undefined) files.push(file.trim());
    else if (!/^(?:[-+]| (?!\s*\*\*\*)|@@|\*\*\* End of File$|$)/.test(line)) return [];
  }
  return files;
}

function timeLimit(seconds: unknown): string {
  if (typeof seconds !== 'number' || !(seconds > 0)) return '';
  const [size, unit] = seconds % 3600 === 0 ? [3600, 'hour'] : seconds % 60 === 0 ? [60, 'minute'] : [1, 'second'];
  const count = seconds / size;
  return `Droid stops it after ${count} ${unit}${count === 1 ? '' : 's'}.`;
}

/** The arguments of a tool, all of them. */
function list(input: Fields): string {
  const lines = Object.entries(input).flatMap(([key, value]) => {
    if (value === undefined) return [];
    const shown = str(value) ?? JSON.stringify(value, null, 2);
    return [`${key}:${shown.includes('\n') ? '\n' : ' '}${shown}`];
  });
  return lines.join('\n') || 'No arguments.';
}

const linesOf = (text: string): string[] => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

/** The changed lines from one text to the other, with a few around them. */
export function lineDiff(before: string, after: string): string {
  const lines = compared(linesOf(before), linesOf(after));
  const near = lines.map((_, i) => lines.slice(Math.max(0, i - AROUND), i + AROUND + 1).some(([op]) => op !== 0));
  const shown: string[] = [];
  /** In the file as it is now. */
  let line = 1;
  lines.forEach(([op, text], i) => {
    if (near[i] && i > 0 && !near[i - 1]) shown.push(`@@ line ${line} @@`);
    if (near[i]) shown.push(`${op === 0 ? ' ' : op > 0 ? '-' : '+'}${text}`);
    if (op >= 0) line++;
  });
  if (before !== '' && after !== '' && before.endsWith('\n') !== after.endsWith('\n')) shown.push(`(${after.endsWith('\n') ? 'Adds' : 'Removes'} the line break at the end of the file.)`);
  return shown.join('\n') || 'No changes.';
}

/** Every line of both: 1 for one that goes, -1 for one that comes, 0 for one that stays. */
function compared(old: string[], now: string[]): (readonly [number, string])[] {
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start++;
  let end = 0;
  while (end < old.length - start && end < now.length - start && old.at(-1 - end) === now.at(-1 - end)) end++;
  const as = (op: number, lines: string[]) => lines.map((line) => [op, line] as const);
  const [removed, added] = [old.slice(start, old.length - end), now.slice(start, now.length - end)];
  // Node's diff throws on two empty lists.
  const simple = removed.length === 0 || added.length === 0 || removed.length + added.length > MAX_COMPARED;
  const changed = simple ? [...as(1, removed), ...as(-1, added)] : diff(removed, added);
  return [...as(0, old.slice(0, start)), ...changed, ...as(0, old.slice(old.length - end))];
}

/** Says at the top that something is missing, since the gap itself may need scrolling to. */
function shortened(text: string): string {
  if (text.length <= MAX_TEXT) return text;
  const head = text.slice(0, MAX_TEXT - MAX_TAIL - 200);
  const tail = text.slice(-MAX_TAIL);
  const missing = `${text.length - head.length - tail.length} characters`;
  return `Too long to show in full: ${missing} are left out below.\n\n${head}\n\n[${missing} left out]\n\n${tail}`;
}
