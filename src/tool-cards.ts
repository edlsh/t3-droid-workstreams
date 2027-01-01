// How a call of each Droid tool looks in T3 before its result is in: title, kind, input and files.
import { isAbsolute, resolve } from 'node:path';
import type { ToolCallLocation, ToolKind } from '@agentclientprotocol/sdk/experimental/v2';

export interface Call {
  name: string;
  input: Record<string, unknown>;
}

/** Who the row is for. */
export interface View {
  /** An agent's timeline and not the thread's own. */
  worker: boolean;
  /** Where a search without a folder looks. */
  cwd: string | undefined;
  agentTitle(id: string): string | undefined;
  /** The title before the rename at hand: a replay starts out with the newest one. */
  formerTitle(id: string): string | undefined;
}

export interface Card {
  title: string;
  kind: ToolKind;
  rawInput: Record<string, unknown>;
  locations?: ToolCallLocation[];
  _meta?: Record<string, unknown>;
}

export const str = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

export const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export const firstLine = (value: string, max = 140): string => {
  const line = value.trim().split('\n', 1)[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

export const baseName = (path: string): string => path.split(/[\\/]/).findLast((part) => part !== '') ?? path;

const known = (fields: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

/** One line that says what a call does, for an approval and for tools without a card of their own. */
export function toolTitle(name: string, input: Record<string, unknown>): string {
  if (name === 'Execute') return firstLine(str(input.command) ?? name);
  if (name === 'Script') return scriptTitle(input) ?? 'Script';
  if (name === 'SendMessage') return 'Message to agent';
  const detail = [input.file_path, input.path, input.directory_path, input.pattern, input.query, input.url, input.skill].map(str).find((value) => value !== undefined);
  return detail ? `${name} ${firstLine(detail)}` : name;
}

/** The first comment of a script that is neither one of Droid's `// @` directives nor inside the text of an `@input` block. */
function scriptTitle(input: Record<string, unknown>): string | undefined {
  let end: string | undefined;
  for (const line of (str(input.script) ?? '').split(/\r?\n/)) {
    if (end !== undefined) {
      if (line === end) end = undefined;
      continue;
    }
    end = /^\/\/\s*@input:.*<<'(.+)'\s*$/i.exec(line)?.[1];
    const comment = /^\s*\/\/\s*([^\s@].*)$/s.exec(line)?.[1];
    if (comment !== undefined) return firstLine(comment);
  }
  return undefined;
}

/** The argument without which a row says nothing yet, while the arguments stream in. */
const MAIN_ARGUMENT: Record<string, string> = {
  Execute: 'command',
  Read: 'file_path',
  Create: 'file_path',
  Edit: 'file_path',
  MultiEdit: 'file_path',
  ApplyPatch: 'input',
  Grep: 'pattern',
  Glob: 'patterns',
  LS: 'directory_path',
  WebSearch: 'query',
  FetchUrl: 'url',
  Skill: 'skill',
  TodoWrite: 'todos',
  SendMessage: 'sessionId',
  RequestAttention: 'target',
};

export function worthShowing({ name, input }: Call): boolean {
  const main = MAIN_ARGUMENT[name];
  return main === undefined ? Object.keys(input).length > 0 : input[main] !== undefined;
}

/** Droid names an MCP tool `server__tool`, and leaves no double underscore in the server's part. */
export function mcpTool({ name }: Call): { server: string; tool: string } | undefined {
  const [, server, tool] = /^(?:mcp__)?(.+?)__(.+)$/.exec(name) ?? [];
  return server !== undefined && tool !== undefined ? { server, tool } : undefined;
}

const words = (name: string): string => name.replace(/[_-]+/g, ' ').trim();

/** `select:tools.mcp.notes.add_page,FetchUrl` asks for tools by name, any other query for words. */
function searchedTools(query: string): string {
  const names = /^select:(.+)$/s.exec(query)?.[1]?.split(',');
  return names?.map((name) => words(name.split(/\.|__/).at(-1)!)).join(', ') ?? query;
}

/** `done` once the call succeeded. */
export function toolCard(call: Call, view: View, done = false): Card {
  const { name, input } = call;
  const row = (title: string, rawInput: Record<string, unknown> = input, kind: ToolKind = 'other'): Card => ({ title, kind, rawInput: known(rawInput) });
  const tense = (now: string, then: string, what: string) => `${done ? then : now} ${what}`;
  const sessionId = str(input.sessionId);
  const agent = (sessionId && view.agentTitle(sessionId)) ?? 'an agent';
  const at = (path: string | undefined, card: Card): Card => (path !== undefined && isAbsolute(path) ? { ...card, locations: [{ path }] } : card);

  const mcp = mcpTool(call);
  if (mcp !== undefined) {
    const server = words(mcp.server);
    return { ...row(`${server.charAt(0).toUpperCase()}${server.slice(1)}: ${words(mcp.tool)}`), _meta: { serverId: mcp.server, toolName: mcp.tool } };
  }

  // T3 builds labels and icons from the titles Read, Grep, Glob, LS, Skill and js, and reads only its own input keys.
  switch (name) {
    case 'Execute':
      return row(firstLine(str(input.summary) ?? str(input.command) ?? name), { command: input.command, description: str(input.summary) }, 'execute');
    case 'Read':
      return at(str(input.file_path), row('Read', { file_path: input.file_path, offset: input.offset, limit: input.limit }, 'read'));
    case 'Create':
    case 'Edit':
    case 'MultiEdit':
    case 'ApplyPatch': {
      const files = filesOf(call, view.cwd);
      return editCard(files, `Editing ${filesTitle(files)}`);
    }
    case 'Grep':
      return searchIn(input.path, { pattern: input.pattern });
    case 'Glob':
      return searchIn(input.folder, { glob: Array.isArray(input.patterns) ? input.patterns.filter((pattern) => typeof pattern === 'string').join(', ') : input.patterns });
    case 'LS':
      return searchIn(input.directory_path, {});
    case 'WebSearch':
      return row(view.worker ? `Web search: ${firstLine(str(input.query) ?? '')}` : 'Web search', { query: input.query }, 'search');
    case 'FetchUrl':
      return row(tense('Fetching', 'Fetched', hostOf(input.url)), { url: input.url }, 'fetch');
    case 'Skill':
      return row('Skill', { skill: input.skill });
    case 'TodoWrite':
      return todoCard(input.todos);
    case 'Script':
      return row('js', { title: scriptTitle(input), code: input.script });
    case 'SendMessage':
      return row(`Message to ${agent}`, { message: input.message });
    case 'RenameAgent': {
      const [from, to] = [sessionId && view.formerTitle(sessionId), str(input.title) ?? ''];
      return row(tense('Renaming', 'Renamed', `${from === undefined || from === to ? 'an agent' : from} to ${firstLine(to)}`), { title: input.title });
    }
    case 'ArchiveAgent':
      return row(tense('Archiving', 'Archived', agent), {});
    case 'InterruptAgent':
      return row(tense('Stopping', 'Stopped', agent), {});
    case 'ListAgents':
      return row(tense('Listing', 'Listed', 'agents'));
    case 'ListTasks':
      return row(tense('Listing', 'Listed', 'tasks'));
    case 'ReadTask':
      return row(`Read ${str(input.taskId) ?? 'a task'}`);
    case 'DeleteTask':
      return row(tense('Deleting', 'Deleted', str(input.taskId) ?? 'a task'));
    case 'CreateTask':
      return row(`Adding a task: ${firstLine(str(input.title) ?? '')}`, { title: input.title, status: input.status });
    case 'UpdateTask':
      return row(`Updating ${str(input.taskId) ?? 'a task'}`, { taskId: input.taskId, status: input.status, title: input.title });
    case 'WaitFor': {
      const job = 'a background job';
      if (input.action === 'kill') return row(tense('Stopping', 'Stopped', job));
      return row(input.action === 'status' ? tense('Checking', 'Checked', job) : tense('Waiting for', 'Waited for', job));
    }
    case 'RequestAttention':
      return row(tense('Asking', 'Asked', `you to review ${baseName(str(input.target)?.replace(/^document:\/\/|#.*$/g, '') ?? 'a file')}`));
    case 'WithdrawAskUser':
      return row(Array.isArray(input.toolCallIds) ? 'Withdrawing a question' : tense('Checking', 'Checked', 'for open questions'));
    case 'ReadSession':
      return row(tense('Reading', 'Read', 'a session'));
    case 'ToolSearch':
      return row(`Tool search: ${firstLine(searchedTools(str(input.query) ?? ''))}`, { query: input.query });
    case 'Task':
      return row(firstLine(str(input.description) ?? 'Subagent'));
    default:
      return at(str(input.file_path), row(toolTitle(name, input)));
  }

  function searchIn(folder: unknown, rawInput: Record<string, unknown>): Card {
    // Without a path T3 drops the results of a search.
    const path = str(folder) ?? view.cwd;
    return at(path, row(name, { ...rawInput, path }, 'search'));
  }
}

export interface EditedFile {
  /** Unset while only the result will tell. */
  operation?: 'add' | 'modify' | 'delete' | 'move' | undefined;
  path: string;
  /** Where a moved file was. */
  oldPath?: string;
}

/** The files an edit names in its input. */
function filesOf(call: Call, cwd: string | undefined): EditedFile[] {
  if (call.name === 'ApplyPatch') return patchFiles(call, cwd);
  const path = str(call.input.file_path);
  return path === undefined ? [] : [{ path, operation: call.name === 'Create' ? undefined : 'modify' }];
}

interface PatchedFile extends EditedFile {
  operation: 'add' | 'modify' | 'delete' | 'move';
  /** The lines the patch adds. */
  added: string;
}

/** The sections of an ApplyPatch input. */
export function patchFiles({ input }: Call, cwd: string | undefined): PatchedFile[] {
  const absolute = (path: string) => (cwd === undefined ? path.trim() : resolve(cwd, path.trim()));
  const sections = (str(input.input) ?? '').split(/^(?=\*\*\* (?:Add|Update|Delete) File: )/m);
  return sections.flatMap((section): PatchedFile[] => {
    const [, verb, named] = /^\*\*\* (Add|Update|Delete) File: (.+)/.exec(section) ?? [];
    if (named === undefined) return [];
    const path = absolute(named);
    const added = section.split(/\r?\n/).flatMap((line) => (line.startsWith('+') ? [`${line.slice(1)}\n`] : [])).join('');
    const target = /^\*\*\* Move to: (.+)$/m.exec(section)?.[1];
    if (target !== undefined) return [{ operation: 'move', oldPath: path, path: absolute(target), added }];
    return [{ operation: verb === 'Add' ? 'add' : verb === 'Delete' ? 'delete' : 'modify', path, added }];
  });
}

export function filesTitle(files: readonly EditedFile[]): string {
  // A patch can have several sections for one file.
  const [first, ...others] = new Set(files.map(({ path }) => path));
  return first === undefined ? 'files' : others.length === 0 ? baseName(first) : `${others.length + 1} files`;
}

export function editCard(files: readonly EditedFile[], title: string): Card {
  const locations = files.filter(({ path }) => isAbsolute(path)).map(({ path }) => ({ path }));
  return {
    title,
    kind: 'edit',
    // Never the text itself: T3 cuts the input of a row down to one line when it is long.
    rawInput: known({ file_path: files[0]?.path, operation: files[0]?.operation, files: files.length > 1 ? files.map(({ path }) => path) : undefined }),
    ...(locations.length > 0 ? { locations } : {}),
  };
}

function hostOf(url: unknown): string {
  try {
    return new URL(str(url) ?? '').host;
  } catch {
    return 'a page';
  }
}

function todoLines(todos: readonly unknown[]): string {
  const steps = todos.map(record).filter((todo) => str(todo?.content) !== undefined);
  return steps.map((todo, index) => `${index + 1}. [${str(todo?.status) ?? 'pending'}] ${todo?.content}`).join('\n');
}

/** Says what T3 says for a plan of its own: how much is done, and the step at hand. */
function todoCard(todos: unknown): Card {
  const text = Array.isArray(todos) ? todoLines(todos) : (str(todos) ?? '');
  const steps = text.split('\n').flatMap((line) => {
    const [, status, step] = /^(?:\d+\.|[-*])?\s*\[(\w+)\]\s*(.+)$/s.exec(line.trim()) ?? [];
    return step === undefined ? [] : [{ status, step }];
  });
  const finished = steps.filter(({ status }) => status === 'completed').length;
  const current = steps.find(({ status }) => status === 'in_progress') ?? steps.find(({ status }) => status === 'pending');
  const title = steps.length === 0 ? 'Tasks' : `Tasks ${finished}/${steps.length}${current ? ` · ${firstLine(current.step)}` : ''}`;
  return { title, kind: 'other', rawInput: { todos: text } };
}
