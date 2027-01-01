// Tool calls: follows each one from its first argument to its result, and says what it means for the workstream.
import type { SessionMessage } from '@factory/droid-sdk';
import type { SessionUpdate, ToolCallContent, ToolCallStatus } from '@agentclientprotocol/sdk/experimental/v2';
import type { Review } from './reviews.ts';
import { toTask, type Task } from './task-files.ts';
import { record, str, toolCard, worthShowing, type Call, type Card, type View } from './tool-cards.ts';
import { failure, outcome, rawOutput, resultJson, scriptRunsOn, type ToolImage } from './tool-results.ts';

export { toolTitle } from './tool-cards.ts';

export interface ToolHooks {
  emit(update: SessionUpdate): void;
  /** These are the calls of an agent, which T3 shows in another way than the thread's own. */
  worker?: boolean;
  /** The folder the session works in. */
  cwd?: string;
  /** The pictures to show with a finished call. */
  images?(call: { id: string; name: string; input: Record<string, unknown> }, content: unknown): ToolImage[];
  /** The orchestrator started an agent. */
  onSpawn?(agent: { id: string; title: string; prompt: string; callId: string }): void;
  /** This session sent a message to another session of the workstream. */
  onSend?(message: { to: string; text: string; callId: string }): void;
  onRename?(agent: { id: string; title: string }): void;
  onArchive?(agent: { id: string }): void;
  /** Without it a task is a row of its own. */
  onTask?(task: Task): void;
  onTaskDeleted?(id: string): void;
  /** This session asked the user to look at a document. */
  onReview?(review: Review): void;
}

export type ToolUse = Extract<SessionMessage['content'][number], { type: 'tool_use' }>;

interface Tool extends Call {
  shownTitle?: string;
}

// Shown some other way when they succeed: as inner calls, a question, an agent card, a reply or the plan.
const SHOWN_ELSEWHERE = new Set(['Script', 'AskUser', 'SpawnAgent', 'MessageUser', 'CreateTask', 'UpdateTask']);

export class ToolCalls {
  readonly #hooks: ToolHooks;
  readonly #view: View;
  readonly #post: (key: string, text: string) => void;
  readonly #tools = new Map<string, Tool>();
  readonly #finished = new Set<string>();
  readonly #scriptsWithCalls = new Set<string>();
  /** The agents' titles as these calls gave them. */
  readonly #titles = new Map<string, string>();

  /** `post` shows a text as the session's own message, once per key. */
  constructor(hooks: ToolHooks, agentTitle: (id: string) => string | undefined, post: (key: string, text: string) => void) {
    this.#hooks = hooks;
    this.#post = post;
    this.#view = { worker: hooks.worker === true, cwd: hooks.cwd, agentTitle, formerTitle: (id) => this.#titles.get(id) ?? agentTitle(id) };
  }

  /** `final` is false while the arguments may still be streaming in. */
  use(block: ToolUse, final: boolean): void {
    if (this.#finished.has(block.id)) return;
    const outer = block.scriptExecution?.outerToolUseId;
    if (outer !== undefined) this.#scriptsWithCalls.add(outer);
    const tool: Tool = this.#tools.get(block.id) ?? { name: block.name, input: {} };
    tool.input = record(block.input) ?? {};
    this.#tools.set(block.id, tool);
    if (SHOWN_ELSEWHERE.has(tool.name)) return;
    if (!final && !worthShowing(tool)) return;
    const card = toolCard(tool, this.#view);
    if (!final && tool.shownTitle === card.title) return;
    tool.shownTitle = card.title;
    this.#show(block.id, tool, 'in_progress', card);
  }

  /** Shows what still runs once more. */
  repeat(): void {
    for (const [id, tool] of this.#tools) if (tool.shownTitle !== undefined) this.#show(id, tool, 'in_progress', toolCard(tool, this.#view));
  }

  #show(id: string, { name }: Tool, status: ToolCallStatus, card: Card, result: { content?: ToolCallContent[]; rawOutput?: unknown } = {}): void {
    // T3 puts its own label over the title of an agent's call, whenever it knows the kind.
    const kind = this.#view.worker ? 'other' : card.kind;
    this.#hooks.emit({ sessionUpdate: 'tool_call_update', toolCallId: id, name, status, ...card, kind, ...result });
  }

  #finish(id: string, tool: Tool, result: unknown, isError: boolean): void {
    const { name, input } = tool;
    const found = isError ? failure(tool, result, this.#view) : outcome(tool, result, this.#view);
    const output = rawOutput(tool, found, this.#hooks.images?.({ id, name, input }, result) ?? []);
    const card = { ...toolCard(tool, this.#view, !isError), ...found.card };
    this.#show(id, tool, isError ? 'failed' : 'completed', card, {
      ...(found.content === undefined ? {} : { content: found.content }),
      ...(output === undefined ? {} : { rawOutput: output }),
    });
    found.failed?.forEach(({ card, text }, index) => {
      this.#show(`${id}:failed:${index}`, tool, 'failed', card, { rawOutput: rawOutput(tool, { text }, []) });
    });
  }

  /** Whether T3 shows the call as running. */
  hasRow(id: string): boolean {
    return this.#tools.get(id)?.shownTitle !== undefined;
  }

  result(id: string, content: unknown, isError: boolean): void {
    if (this.#finished.has(id)) return;
    this.#finished.add(id);
    const tool = this.#tools.get(id);
    this.#tools.delete(id);
    if (tool === undefined) return;
    const show = () => this.#finish(id, tool, content, isError);
    if (isError) return show();

    const json = resultJson(content);
    const text = str(tool.input.message) ?? str(tool.input.prompt) ?? '';
    switch (tool.name) {
      case 'Script':
        // Droid moves a script to the background when a message comes in, often before its first call.
        if (scriptRunsOn(id, content)) return;
        // Its calls are shown one by one, so the wrapper only matters when it made none.
        return this.#scriptsWithCalls.delete(id) ? undefined : show();
      case 'AskUser':
        return;
      case 'SpawnAgent': {
        const agentId = str(json?.sessionId);
        if (agentId === undefined) return show();
        const title = str(tool.input.title) ?? 'Agent';
        this.#titles.set(agentId, title);
        return this.#hooks.onSpawn?.({ id: agentId, title, prompt: text, callId: id });
      }
      case 'SendMessage': {
        show();
        const to = str(tool.input.sessionId);
        if (to !== undefined) this.#hooks.onSend?.({ to, text, callId: id });
        return;
      }
      case 'RenameAgent': {
        show();
        const [renamed, title] = [str(tool.input.sessionId), str(tool.input.title)];
        if (renamed === undefined || title === undefined) return;
        this.#titles.set(renamed, title);
        return this.#hooks.onRename?.({ id: renamed, title });
      }
      case 'ArchiveAgent': {
        show();
        const archived = str(tool.input.sessionId);
        return archived === undefined ? undefined : this.#hooks.onArchive?.({ id: archived });
      }
      case 'MessageUser': {
        const posted = str(json?.text) ?? str(tool.input.text) ?? text;
        return posted === '' ? show() : this.#post(`post:${id}`, posted);
      }
      case 'CreateTask':
      case 'UpdateTask': {
        const task = toTask(json?.task);
        if (this.#hooks.onTask === undefined || task === undefined) return show();
        return this.#hooks.onTask(task);
      }
      case 'DeleteTask': {
        show();
        const deleted = str(json?.taskId);
        return deleted === undefined ? undefined : this.#hooks.onTaskDeleted?.(deleted);
      }
      case 'RequestAttention': {
        show();
        const [path, heading] = [str(json?.path), str((json?.heading as { text?: unknown } | null | undefined)?.text)];
        if (path !== undefined) this.#hooks.onReview?.({ id, path, ...(heading === undefined ? {} : { heading }), note: str(tool.input.note) ?? '' });
        return;
      }
      default:
        return show();
    }
  }
}
