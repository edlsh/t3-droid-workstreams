// Slash commands: the list T3 shows, and what each one does.
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { DroidSession } from '@factory/droid-sdk';
import type { AvailableCommand, SessionConfigOption } from '@agentclientprotocol/sdk/experimental/v2';
import type { SharedFolder } from './folder.ts';
import { withoutAttachments, type Attachments } from './prompts.ts';
import { redact } from './redact.ts';
import type { Agent, Roster } from './roster.ts';
import { Skills } from './skills.ts';
import type { Thread } from './thread.ts';
import { firstLine } from './tool-cards.ts';
import { DONE, type Turn } from './turn.ts';

const command = (name: string, description: string, hint?: string) => ({
  type: 'command' as const,
  name,
  description,
  ...(hint === undefined ? {} : { input: { type: 'text' as const, hint } }),
});

export const COMMANDS = [
  command('agents', 'List the agents of this workstream and what they are doing'),
  command('tell', 'Message one agent directly', '<number or "title"> <message>'),
  command('stop', 'Stop one agent, or all of them', '<number, "title" or all>'),
  // T3 refuses to compact a thread whose agent does not offer a command with this name.
  command('compact', "Summarize the orchestrator's conversation to free up context", '[what to keep]'),
  command('tasks', 'List the tasks of this workstream'),
  command('status', 'Show the models, agents, tasks and context use of this workstream'),
  command('space', 'List the documents in the Shared File Space', '[part of a path]'),
  command('rename', 'Rename this workstream in Droid', '<title>'),
];

export interface Command {
  name: string;
  /** What follows the name. */
  rest: string;
}

export function parseCommand(text: string): Command | undefined {
  const match = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const name = match?.[1]!.toLowerCase();
  if (name === undefined || !COMMANDS.some((c) => c.name === name)) return undefined;
  return { name, rest: (match![2] ?? '').trim() };
}

type Named = { id: string; title: string };

const QUOTES: Record<string, string> = { '"': '"', "'": "'", '“': '”' };

/** A place in the list of agents. */
const NUMBER = /^#?(\d+):?$/;

/**
 * The agents that `query` can mean: a session id or the start of one, or a title or part of one. In
 * quotes it is a title. A bare number is only ever a list number, or `5` would find "GPT-5 review".
 */
export function findAgents<A extends Named>(agents: readonly A[], query: string): A[] {
  const quoted = query.length > 2 && QUOTES[query[0]!] === query.at(-1);
  const q = (quoted ? query.slice(1, -1) : query).toLowerCase();
  const number = quoted ? undefined : NUMBER.exec(q)?.[1];
  if (number !== undefined) return agents.filter((_, i) => i + 1 === Number(number));
  const ways: ((agent: A) => boolean)[] = [
    (a) => !quoted && a.id === q,
    (a) => a.title.toLowerCase() === q,
    (a) => !quoted && q.length >= 6 && a.id.startsWith(q),
    (a) => q !== '' && a.title.toLowerCase().includes(q),
  ];
  return ways.map((way) => agents.filter(way)).find((found) => found.length > 0) ?? [];
}

/** Splits `<agent> <message>` or `<agent>: <message>`. A title can hold quotes and spaces, so the titles there are come first. */
export function splitTarget(agents: readonly Named[], rest: string): { target: string; message: string } | undefined {
  const known = agents
    .flatMap(({ title }) => [`"${title}"`, title])
    .sort((a, b) => b.length - a.length)
    .find((t) => rest.toLowerCase().startsWith(t.toLowerCase()) && /^:?\s+\S/.test(rest.slice(t.length)));
  const target = known === undefined ? /^(?:"[^"]+"|'[^']+'|“[^”]+”|\S+?)(?=:?\s+\S)/.exec(rest)?.[0] : rest.slice(0, known.length);
  if (target === undefined) return undefined;
  return { target, message: rest.slice(target.length).replace(/^:?\s+/, '') };
}

export interface CommandParts {
  turn: Turn;
  roster: Roster;
  folder: SharedFolder;
  /** Undefined until the workstream runs. */
  orchestrator(): DroidSession | undefined;
  options(): readonly SessionConfigOption[];
  /** The autonomy that holds. The option says only what T3 is to show. */
  autonomy(): string;
  /** Why an agent may not get a message, if so. */
  whyNot(agent: Agent): string | undefined;
  /** The user wants it at rest. */
  stopping(agent: Agent): void;
  /** Rejects an unsupported or refused agent effort before a paid dispatch. */
  checkAgentEffort(): void;
}

/** Documents one `/space` lists. */
const SHOWN = 100;

export class Commands {
  readonly #thread: Thread;
  readonly #parts: CommandParts;
  readonly #skills: Skills;
  /** Direct messages still waiting for an agent connection, before Droid knows about them. */
  readonly #pending = new Set<{ agent: Agent }>();

  constructor(thread: Thread, parts: CommandParts) {
    this.#thread = thread;
    this.#parts = parts;
    this.#skills = new Skills(thread);
  }

  /** T3 takes a command whose name starts with `$` for a skill. */
  get available(): AvailableCommand[] {
    return [...COMMANDS, ...this.#skills.list.map(({ name, description }) => command(`$${name}`, description ?? name))];
  }

  announce(): void {
    this.#thread.emit({ sessionUpdate: 'available_commands_update', availableCommands: this.available });
  }

  /** Reads the skills of the orchestrator's session `id`, and tells T3 when they changed. */
  async refresh(id: string): Promise<void> {
    if (await this.#skills.refresh(id)) this.announce();
  }

  async run({ name, rest }: Command, attachments: Attachments = {}): Promise<void> {
    const { turn } = this.#parts;
    const typed = withoutAttachments(rest);
    if (name === 'compact') return this.#compact(typed);
    const result = await (name === 'tell' ? this.#tell(rest, attachments) : this.#answer(name, typed)).catch((error: unknown) => `That did not work: ${reason(error)}`);
    if (result === undefined) return; // A later Stop withdrew this /tell.
    const attached = typed !== rest || Object.keys(attachments).length > 0;
    const answer = [result, ...(name === 'tell' ? [] : unsent(name, typed, attached))].join('\n\n');
    // These commands never reach the orchestrator. It may have begun a turn of its own by now, which goes on.
    if (turn.working) return this.#say(answer);
    turn.start();
    this.#say(answer);
    turn.end(DONE);
  }

  /** Only starts it: what the daemon reports about a compaction reaches T3 like any other news. */
  async #compact(instructions: string): Promise<void> {
    const { turn } = this.#parts;
    if (turn.working) return this.#say('The orchestrator is still working. Compact when its turn is over.');
    await turn.run(async () => {
      const orchestrator = this.#parts.orchestrator();
      // T3 shows "Context compacted" for every `/compact` that does not fail.
      if (orchestrator === undefined) throw new Error('There is nothing to compact yet.');
      this.#parts.checkAgentEffort();
      await orchestrator.compact(instructions === '' ? {} : { customInstructions: instructions });
    });
  }

  async #answer(name: string, rest: string): Promise<string> {
    switch (name) {
      case 'agents':
        return this.#parts.roster.all.length === 0 ? 'This workstream has no agents yet.' : this.#agents(this.#parts.roster.all);
      case 'stop':
        return this.#stop(rest);
      case 'tasks':
        return this.#tasks();
      case 'status':
        return this.#status();
      case 'space':
        return this.#space(rest);
      default:
        return this.#rename(rest);
    }
  }

  // --- agents -----------------------------------------------------------------

  /** One line each, with the number that `/tell` and `/stop` take. */
  #agents(some: readonly Agent[], ids = false): string {
    const { all } = this.#parts.roster;
    return some
      .map((a) => {
        const state = a.working ? 'working' : a.busy ? 'waiting for you' : a.stop.stopReason === 'end_turn' ? 'idle' : a.stop.stopReason;
        return `${all.indexOf(a) + 1}. **${plain(a.title)}**: ${state}${ids ? ` (\`${a.id}\`)` : ''}`;
      })
      .join('\n');
  }

  /** The one agent that is meant, or what to answer instead. */
  #find(query: string): Agent | string {
    const { all } = this.#parts.roster;
    const found = findAgents(all, query);
    if (found.length === 1) return found[0]!;
    if (found.length > 1) return `${found.length} agents match ${query}. Use a number or an id:\n\n${this.#agents(found, true)}`;
    const number = NUMBER.exec(query)?.[1];
    const none = number === undefined ? `No single agent matches ${query}` : `There is no agent number ${number}`;
    if (all.length === 0) return `${none}: this workstream has no agents yet.`;
    return `${none}. These are the agents:\n\n${this.#agents(all)}`;
  }

  withdraw(agent?: Agent): Set<Agent> {
    const withdrawn = new Set<Agent>();
    for (const pending of this.#pending) {
      if (agent !== undefined && pending.agent !== agent) continue;
      this.#pending.delete(pending);
      withdrawn.add(pending.agent);
    }
    return withdrawn;
  }

  async #stop(query: string): Promise<string> {
    const { roster, stopping } = this.#parts;
    if (query === '') return 'Usage: `/stop <number, "title" or all>`';
    // A queued prompt can start work before Droid reports it, even on an idle agent.
    const needsStop = (a: Agent) => a.busy || a.unfollowed || a.told.length > 0;
    if (query.toLowerCase() === 'all') {
      const withdrawn = this.withdraw();
      const busy = roster.all.filter((a) => needsStop(a) || withdrawn.has(a));
      if (busy.length === 0) return 'No agent is working.';
      const results = await Promise.allSettled(busy.map((a) => needsStop(a) ? roster.stop(a) : undefined));
      return results.map((r, i) => (r.status === 'fulfilled' ? `Stopped ${plain(busy[i]!.title)}.` : `Could not stop ${plain(busy[i]!.title)}: ${reason(r.reason)}`)).join('\n');
    }
    const agent = this.#find(query);
    if (typeof agent === 'string') return agent;
    stopping(agent);
    const withdrawn = this.withdraw(agent).has(agent);
    const busy = needsStop(agent);
    // A closed agent has nothing to stop, and the daemon would not know it.
    if (busy || agent.session !== undefined) await roster.stop(agent);
    return busy || withdrawn ? `Stopped ${plain(agent.title)}.` : `${plain(agent.title)} was not working.`;
  }

  async #tell(rest: string, attachments: Attachments): Promise<string | undefined> {
    const { roster } = this.#parts;
    const split = splitTarget(roster.all, rest);
    if (split === undefined) return 'Usage: `/tell <number or "title"> <message>`';
    const agent = this.#find(split.target);
    if (typeof agent === 'string') return agent;
    const pending = { agent };
    this.#pending.add(pending);
    try {
      await roster.attach(agent, false);
      if (!this.#pending.has(pending)) return;
    } finally {
      this.#pending.delete(pending);
    }
    // After the way there, on which it may have refused.
    const why = this.#parts.whyNot(agent);
    if (why !== undefined) return plain(why);
    if (agent.session === undefined) return `Could not reach ${plain(agent.title)}.`;
    await roster.tell(agent, agent.session, split.message, randomUUID(), attachments);
    return `Sent to ${plain(agent.title)}.`;
  }

  // --- the workstream ---------------------------------------------------------

  #tasks(): string {
    const { tasks } = this.#thread.saved;
    if (tasks.length === 0) return 'This workstream has no tasks yet.';
    return tasks.map((t) => `- \`${t.id}\` ${plain(t.title)}: ${t.status.replaceAll('_', ' ')}`).join('\n');
  }

  async #status(): Promise<string> {
    const { turn, roster, folder } = this.#parts;
    const { saved } = this.#thread;
    const orchestrator = this.#parts.orchestrator();
    const busy = roster.all.filter((a) => a.busy).length;
    const statuses = new Map<string, number>();
    for (const { status } of saved.tasks) statuses.set(status, (statuses.get(status) ?? 0) + 1);
    const context = await orchestrator?.getContextStats().catch(() => undefined);
    const lines: [string, string | undefined][] = [
      ['Workstream', orchestrator === undefined ? 'starts with your first message' : `${turn.working ? 'working' : 'idle'} (\`${orchestrator.id}\`)`],
      ...this.#parts.options().map((o): [string, string | undefined] => [o.name, o.configId === 'autonomy' ? this.#parts.autonomy() : chosen(o)]),
      ['Folder', `\`${saved.cwd}\``],
      ['Agents', busy === 0 ? `${roster.all.length}` : `${roster.all.length}, ${busy} at work`],
      ['Tasks', [...statuses].map(([status, count]) => `${count} ${status.replaceAll('_', ' ')}`).join(', ') || '0'],
      ['Context', context && context.limit > 0 ? `${count(context.used)} of ${count(context.limit)} tokens (${Math.round((context.used / context.limit) * 100)}%)` : undefined],
      ['Shared File Space', folder.root && `\`${folder.root}\``],
    ];
    return lines.flatMap(([label, value]) => (value === undefined ? [] : [`- **${label}:** ${value}`])).join('\n');
  }

  async #space(part: string): Promise<string> {
    const { root } = this.#parts.folder;
    if (root === undefined) return 'This workstream has no Shared File Space yet.';
    const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (entries === undefined) return `The Shared File Space is not on this machine yet. It belongs in \`${root}\`.`;
    const paths = entries
      .filter((e) => e.isFile())
      .map((e) => relative(root, join(e.parentPath, e.name)).split(sep).join('/'))
      // `/tasks` shows what is in these.
      .filter((path) => !path.startsWith('tasks/') && path.toLowerCase().includes(part.toLowerCase()))
      .sort();
    if (paths.length === 0) return part === '' ? 'The Shared File Space is empty.' : `No document has "${part}" in its path.`;
    const more = paths.length - SHOWN;
    const links = paths.slice(0, SHOWN).map((path) => `- [${plain(path)}](${address(join(root, path))})`);
    return [...links, ...(more > 0 ? [`\n${more} more. Use \`/space <part of a path>\` to find one.`] : [])].join('\n');
  }

  async #rename(title: string): Promise<string> {
    if (title === '') return 'Usage: `/rename <title>`';
    const orchestrator = this.#parts.orchestrator();
    if (orchestrator === undefined) return 'The workstream starts with your first message. Rename it after that.';
    await orchestrator.rename({ title });
    return `Renamed the workstream to **${plain(title)}** in Droid. The thread keeps its name in T3 Code.`;
  }

  #say(text: string): void {
    this.#thread.emit({ sessionUpdate: 'agent_message_chunk', messageId: randomUUID(), content: { type: 'text', text } });
  }
}

const reason = (error: unknown): string => redact(error instanceof Error ? error.message : String(error));

/** What to say about a text or files that a command has no use for. Nobody gets to see them. */
function unsent(name: string, typed: string, attached: boolean): string[] {
  const text = COMMANDS.some((c) => c.name === name && c.input === undefined) ? typed : '';
  const what = [...(text === '' ? [] : [`your text "${plain(firstLine(text))}"`]), ...(attached ? ['your attachments'] : [])].join(' and ');
  if (what === '') return [];
  return [`\`/${name}\` takes no ${text === '' ? 'attachments' : 'text or attachments'}, so ${what} did not reach anyone. Send a message without the command for that.`];
}

const count = (n: number): string => n.toLocaleString('en-US');

/** Text that Markdown shows as it is. */
const plain = (text: string): string => text.replace(/[\\`*_[\]<>]/g, '\\$&').replace(/\s+/g, ' ');

/** A path as the target of a Markdown link. */
const address = (path: string): string => path.split('/').map((part) => encodeURIComponent(part).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'))).join('/');

/** The name of the choice an option is set to. */
function chosen(option: SessionConfigOption): string | undefined {
  const { currentValue, options } = option as { currentValue?: unknown; options?: readonly { value: string; name: string }[] };
  return options?.find((o) => o.value === currentValue)?.name ?? (typeof currentValue === 'string' ? currentValue : undefined);
}
