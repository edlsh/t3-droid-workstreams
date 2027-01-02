// The Droid skills T3 offers in its `$` menu.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Thread } from './thread.ts';

export interface Skill {
  name: string;
  description?: string;
}

/** Folders whose own skills are remembered. */
const FOLDERS = 100;

interface Remembered {
  /** The user's skills and Droid's own, which every folder has. */
  everywhere: Skill[];
  /** Skills of one project, by its folder. */
  folders: Record<string, Skill[]>;
}

const isSkill = (value: unknown): value is Skill => {
  if (typeof value !== 'object' || value === null) return false;
  const { name, description } = value as { name?: unknown; description?: unknown };
  return typeof name === 'string' && (description === undefined || typeof description === 'string');
};

const skillsIn = (value: unknown): Skill[] =>
  Array.isArray(value)
    ? value.filter(isSkill).map(({ name, description }) => ({ name, ...(description === undefined ? {} : { description }) }))
    : [];

/**
 * Droid lists skills only for a session that exists, and a new thread has none until its first prompt.
 * T3 has one menu for all threads, so a new thread without skills would empty it. Hence the file.
 */
export class Skills {
  readonly #thread: Thread;
  readonly #path: string;
  #list: Skill[];

  constructor(thread: Thread) {
    this.#thread = thread;
    this.#path = join(thread.stateDir, 'skills.json');
    const { everywhere, folders } = this.#read();
    const own = folders[thread.saved.cwd] ?? [];
    this.#list = [...own, ...everywhere.filter((skill) => !own.some((o) => o.name === skill.name))];
  }

  get list(): readonly Skill[] {
    return this.#list;
  }

  /** Asks Droid for the skills of the session `id`. True when the list changed. */
  async refresh(id: string): Promise<boolean> {
    try {
      const { skills } = await this.#thread.droid.skills.list(id);
      const usable = skills.filter((s) => s.enabled !== false && s.userInvocable !== false);
      const brief = (some: typeof usable): Skill[] => some.map(({ name, description }) => ({ name, ...(description === undefined ? {} : { description }) }));
      const own = brief(usable.filter((s) => (s.location as string) === 'project'));
      const everywhere = brief(usable.filter((s) => (s.location as string) !== 'project'));
      const next = [...own, ...everywhere];
      if (JSON.stringify(next) === JSON.stringify(this.#list)) return false;
      this.#list = next;
      this.#remember(own, everywhere);
      return true;
    } catch (error) {
      console.error('could not list the skills:', error);
      return false;
    }
  }

  #read(): Remembered {
    try {
      const saved: unknown = JSON.parse(readFileSync(this.#path, 'utf8'));
      if (typeof saved !== 'object' || saved === null) return { everywhere: [], folders: {} };
      const { everywhere, folders } = saved as { everywhere?: unknown; folders?: unknown };
      const own: Record<string, Skill[]> = {};
      if (typeof folders === 'object' && folders !== null && !Array.isArray(folders)) {
        for (const [folder, list] of Object.entries(folders)) {
          if (Array.isArray(list)) own[folder] = skillsIn(list);
        }
      }
      return { everywhere: skillsIn(everywhere), folders: own };
    } catch {
      return { everywhere: [], folders: {} };
    }
  }

  #remember(own: Skill[], everywhere: Skill[]): void {
    const { [this.#thread.saved.cwd]: _old, ...others } = this.#read().folders;
    const folders = Object.fromEntries([...Object.entries(others), ...(own.length > 0 ? [[this.#thread.saved.cwd, own] as const] : [])].slice(-FOLDERS));
    const temporary = `${this.#path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify({ everywhere, folders } satisfies Remembered), { mode: 0o600 });
      renameSync(temporary, this.#path);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Ignore cleanup errors after a failed write.
      }
      console.error('could not remember the skills:', error);
    }
  }
}
