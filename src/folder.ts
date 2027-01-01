// Where the workstream's shared documents are on this machine.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DroidSessionNotification } from '@factory/droid-sdk';
import type { Listener, Thread } from './thread.ts';

type Tags = readonly { metadata?: Record<string, unknown> | undefined }[];

/** Droid tells the orchestrator about its space in a hidden message, and names the space only in the id. */
const SPACE_NOTICE = /^__internal__system-reminder__shared-folder:available:([\w-]+):/;

/** The folder with the shared documents, if it is there: Droid names it before it makes the copy. */
export function docsFolder({ saved: { docsRoot } }: Thread): string | undefined {
  return docsRoot !== undefined && existsSync(docsRoot) ? docsRoot : undefined;
}

export class SharedFolder implements Listener {
  readonly #thread: Thread;

  constructor(thread: Thread) {
    this.#thread = thread;
    thread.status.set('docsRoot', this.root);
  }

  /** Unset until the workstream has a shared folder and Droid said where. */
  get root(): string | undefined {
    return this.#thread.saved.docsRoot;
  }

  handle(n: DroidSessionNotification): void {
    if (n.type === 'create_message') this.#inSpace(SPACE_NOTICE.exec(n.message.id)?.[1]);
    else if (n.type === 'settings_updated') {
      this.readTags(n.settings.tags);
      this.#at(n.settings.sharedFolderPath);
    }
  }

  /** The tags of the orchestrator's session, one of which names the space. */
  readTags(tags: Tags | null | undefined): void {
    for (const { metadata } of tags ?? []) this.#inSpace(metadata?.spaceId);
  }

  #inSpace(id: unknown): void {
    if (typeof id === 'string' && /^[\w-]+$/.test(id)) this.#at(join(this.#thread.home, '.factory', 'spaces', id, 'docs'));
  }

  /** Remembered, because Droid gives the path of a folder without a space only when it creates it. */
  #at(path: string | undefined): void {
    if (path === undefined || path === this.root) return;
    this.#thread.saved.docsRoot = path;
    this.#thread.saveSoon();
    this.#thread.status.set('docsRoot', path);
  }
}
