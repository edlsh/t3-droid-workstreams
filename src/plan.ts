// The workstream's task list, which T3 shows as the thread's plan.
import type { DroidSessionNotification } from '@factory/droid-sdk';
import type { SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import type { Phase } from './history.ts';
import { TaskFiles, type FoundTasks, type Task } from './task-files.ts';
import type { Listener, Thread } from './thread.ts';

export type { Task } from './task-files.ts';

/** Files were seen to follow a tool result by up to 8 seconds. */
const UNFILED_MS = 60_000;

const newer = (a: Task | undefined, b: Task): Task => (a?.updatedAt !== undefined && b.updatedAt !== undefined && a.updatedAt > b.updatedAt ? a : b);

/**
 * The task files are the truth: other agents and the Factory app change tasks too. A tool result only
 * says the same earlier, since a file can follow seconds after it.
 */
export class Plan implements Listener {
  readonly #thread: Thread;
  readonly #phase: () => Phase;
  readonly #files = new TaskFiles((found) => this.#take(found));
  /** When a task was created that has no file yet; for a while that does not mean deleted. */
  readonly #unfiled = new Map<string, number>();
  /** Deleted just now, so a file that is still there does not mean it exists. */
  readonly #deleted = new Set<string>();
  /** The files were read, so history has nothing to add. */
  #read = false;
  /** What T3 shows, as far as this bridge knows. */
  #sent: string | undefined;

  constructor(thread: Thread, phase: () => Phase) {
    this.#thread = thread;
    this.#phase = phase;
    const { tasks } = thread.saved;
    if (tasks.length > 0) this.#report();
    if (entriesOf(tasks).length === 0) this.#sent = JSON.stringify(planUpdate([]));
    thread.t3.when('open', () => {
      // T3 shows a step as running only if the current turn reported it.
      if (entriesOf(this.#thread.saved.tasks).some((e) => e.status === 'in_progress')) this.#sent = undefined;
      this.#files.check();
      this.#send();
    });
    thread.onClose(() => this.#files.close());
  }

  handle(_n: DroidSessionNotification): void {
    this.follow();
  }

  /** Follows the task files, once Droid said where they are. */
  follow(): void {
    this.#files.follow(this.#thread.saved.docsRoot);
  }

  /** The orchestrator created or changed a task. */
  set(task: Task): void {
    const { tasks } = this.#thread.saved;
    if (this.#phase() === 'live') {
      if (!tasks.some((t) => t.id === task.id)) this.#unfiled.set(task.id, Date.now());
      this.#deleted.delete(task.id);
    } else if (this.#read) return;
    this.#replace([...tasks.filter((t) => t.id !== task.id), newer(tasks.find((t) => t.id === task.id), task)]);
  }

  /** The orchestrator deleted a task. */
  delete(id: string): void {
    this.#unfiled.delete(id);
    if (this.#phase() === 'live') this.#deleted.add(id);
    else if (this.#read) return;
    this.#replace(this.#thread.saved.tasks.filter((t) => t.id !== id));
  }

  /** The way from a resume to live updates is over: T3 may be told. */
  send(): void {
    this.#send();
  }

  #take({ tasks, unreadable }: FoundTasks): void {
    this.#read = true;
    const known = new Map(this.#thread.saved.tasks.map((t) => [t.id, t]));
    const found = new Set(tasks.map((t) => t.id));
    for (const id of found) this.#unfiled.delete(id);
    for (const id of this.#deleted) if (!found.has(id)) this.#deleted.delete(id);
    const kept = [...known.values()].filter((t) => !found.has(t.id) && (Date.now() - (this.#unfiled.get(t.id) ?? -Infinity) < UNFILED_MS || unreadable.includes(t.id)));
    this.#replace([...tasks.filter((t) => !this.#deleted.has(t.id)).map((t) => newer(known.get(t.id), t)), ...kept]);
  }

  #replace(tasks: Task[]): void {
    const { saved } = this.#thread;
    tasks.sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
    const changed = JSON.stringify(tasks) !== JSON.stringify(saved.tasks);
    saved.tasks = tasks;
    this.#report();
    if (!changed) return;
    this.#thread.saveSoon();
    this.#send();
  }

  #report(): void {
    this.#thread.status.set('tasks', this.#thread.saved.tasks.map(({ id, title, status, stage }) => ({ id, title, status, stage })));
  }

  /** Between turns this waits for the next one: T3 would start a turn just to show the plan. */
  #send(): void {
    if (this.#phase() !== 'live' || !this.#thread.t3.open) return;
    const update = planUpdate(this.#thread.saved.tasks);
    const key = JSON.stringify(update);
    if (key === this.#sent) return;
    this.#sent = key;
    this.#thread.emit(update);
  }
}

const entriesOf = (tasks: Iterable<Task>) =>
  [...tasks]
    .filter((t) => !/^(cancel|drop|archiv|delet)/.test(t.status))
    .map((t) => ({
      content: `${t.id} ${t.title}`,
      priority: 'medium' as const,
      status: /^(done|complete)/.test(t.status)
        ? ('completed' as const)
        : /^(todo|pending|backlog|open|blocked)/.test(t.status)
          ? ('pending' as const)
          : ('in_progress' as const),
    }));

/** A list without tasks hides the plan. `plan_removed` would not: T3 ignores it after a restart, and then shows an older list. */
export function planUpdate(tasks: Iterable<Task>): SessionUpdate {
  return { sessionUpdate: 'plan_update', plan: { type: 'items', planId: 'workstream-tasks', entries: entriesOf(tasks) } };
}
