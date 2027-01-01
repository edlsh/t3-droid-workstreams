// Droid's own record of the tasks: a small file for each, among the workstream's shared documents. Only ever read.
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, sep } from 'node:path';

export interface Task {
  id: string;
  title: string;
  /** Droid's own word for it. */
  status: string;
  stage?: string;
  /** ISO time of its last change, to tell which of two versions is newer. */
  updatedAt?: string;
}

export interface FoundTasks {
  tasks: Task[];
  /** Tasks that are there, but whose file made no sense. */
  unreadable: string[];
}

/** One change writes several files. */
const SETTLE_MS = 100;
/** A new watch can miss what happens while it starts. */
const STARTUP_MS = 1000;
const RETRY_MS = 1000;
/** On a busy Mac a watch can stay silent for a while, and then never mention what it missed. Or there is none to be had. */
const RECHECK_MS = 10_000;

/** A task as Droid writes it, in its file and in the results of its tools. */
export function toTask(value: unknown, id = (value as { id?: unknown } | null | undefined)?.id): Task | undefined {
  const { title, status, stage, updated_at: updatedAt } = (value ?? {}) as Record<string, unknown>;
  if (typeof id !== 'string' || typeof title !== 'string') return undefined;
  return {
    id,
    title,
    status: typeof status === 'string' ? status : 'todo',
    ...(typeof stage === 'string' && stage !== '' ? { stage } : {}),
    ...(typeof updatedAt === 'string' ? { updatedAt } : {}),
  };
}

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/** Undefined when the documents are not there, which says nothing about the tasks. */
export async function readTasks(docs: string): Promise<FoundTasks | undefined> {
  const found: FoundTasks = { tasks: [], unreadable: [] };
  const folder = join(docs, 'tasks');
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    // Droid deletes the folder of tasks together with the last one.
    return isMissing(error) && existsSync(docs) ? found : undefined;
  }
  const read = async (id: string) => {
    try {
      const task = toTask(JSON.parse(await readFile(join(folder, id, 'task.json'), 'utf8')), id);
      if (task === undefined) found.unreadable.push(id);
      else found.tasks.push(task);
    } catch (error) {
      if (!isMissing(error)) found.unreadable.push(id);
    }
  };
  await Promise.all(entries.filter((e) => e.isDirectory()).map((e) => read(e.name)));
  return found;
}

/** Reads the task files, and again whenever they change. */
export class TaskFiles {
  readonly #found: (found: FoundTasks) => void;
  #docs: string | undefined;
  #watcher: FSWatcher | undefined;
  #watched: string | undefined;
  #timer: NodeJS.Timeout | undefined;
  #due = 0;
  #reading = false;
  #again = false;
  #closed = false;
  #failed = false;

  constructor(found: (found: FoundTasks) => void) {
    this.#found = found;
  }

  /** Follows the tasks among these documents, whose folder may appear later. Cheap to call often. */
  follow(docs: string | undefined): void {
    if (docs !== undefined && docs !== this.#docs) {
      this.#docs = docs;
      this.#unwatch();
      this.check();
    } else if (this.#watcher === undefined) this.check(RETRY_MS);
  }

  /** Reads the files within `ms`; several calls make one read. */
  check(ms = 0): void {
    const due = Date.now() + ms;
    if (this.#closed || this.#docs === undefined || (this.#timer !== undefined && this.#due <= due)) return;
    clearTimeout(this.#timer);
    this.#due = due;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#read();
    }, ms).unref();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#unwatch();
  }

  async #read(): Promise<void> {
    const docs = this.#docs!;
    if (this.#reading) {
      this.#again = true;
      return;
    }
    this.#reading = true;
    // Before reading, so that no change falls in between.
    this.#watch(docs);
    const found = await readTasks(docs);
    this.#reading = false;
    if (this.#closed) return;
    if (found !== undefined && docs === this.#docs) this.#found(found);
    this.check(this.#again ? 0 : RECHECK_MS);
    this.#again = false;
  }

  /** The folder of tasks, or the one it will appear in. */
  #watch(docs: string): void {
    const tasks = join(docs, 'tasks');
    const path = [tasks, docs].find((p) => existsSync(p));
    if (path === this.#watched) return;
    this.#unwatch();
    if (path === undefined) return;
    const concerns = (name: string | null) => name === null || (path === tasks ? !name.includes(sep) || name.endsWith('task.json') : name === 'tasks');
    try {
      // The files are replaced, not written to, which a watch on each folder alone would miss.
      this.#watcher = watch(path, { recursive: path === tasks, persistent: false }, (_event, name) => {
        if (concerns(name)) this.check(SETTLE_MS);
      }).on('error', () => this.#unwatch());
      this.#watched = path;
      this.check(STARTUP_MS);
    } catch (error) {
      if (!this.#failed) console.error('could not watch the tasks:', error);
      this.#failed = true;
    }
  }

  #unwatch(): void {
    this.#watcher?.close();
    this.#watcher = undefined;
    this.#watched = undefined;
  }
}
