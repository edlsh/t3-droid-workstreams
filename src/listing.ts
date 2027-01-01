// The list of workstreams, one page at a time.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { RequestError, type ListSessionsResponse } from '@agentclientprotocol/sdk/experimental/v2';
import type { Droid } from './daemon.ts';

type Workstream = Awaited<ReturnType<Droid['unstable']['workstreams']['list']>>[number];

const PAGE = 100;

/** Where a folder really is: T3 and Droid can name one folder by different paths, such as /tmp on a Mac. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

const timeOf = (w: Workstream): number => {
  const time = w.modifiedTime?.getTime();
  return Number.isFinite(time) ? time : 0;
};

/** The last session of a page, and the folder the list is for: a cursor is only good for that one. */
type Position = [folder: string, time: number, id: string];

const encode = (position: Position): string => Buffer.from(JSON.stringify(position)).toString('base64url');

function decode(cursor: string, folder: string): Position {
  try {
    const position = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as Position;
    if (position[0] === folder && typeof position[1] === 'number' && typeof position[2] === 'string' && encode(position) === cursor) return position;
  } catch {
    // Not one of ours.
  }
  throw RequestError.invalidParams(undefined, 'This cursor does not belong to this list.');
}

const newestFirst = (a: [number, string], b: [number, string]): number => b[0] - a[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

/** `sessionIds` holds the ACP session id of each workstream T3 started. */
export function listPage(
  workstreams: readonly Workstream[],
  sessionIds: ReadonlyMap<string, string>,
  { cwd, cursor }: { cwd?: string | null; cursor?: string | null },
): ListSessionsResponse {
  const folder = cwd == null ? '' : realPath(cwd);
  const after = cursor == null ? undefined : decode(cursor, folder);
  const known = new Map<string, string>();
  const folderOf = (path: string): string => {
    if (!known.has(path)) known.set(path, realPath(path));
    return known.get(path)!;
  };
  const rest = workstreams
    .filter((w) => w.cwd !== undefined && w.cwd.trim() !== '' && (cwd == null || folderOf(w.cwd) === folder))
    .filter((w) => after === undefined || newestFirst([timeOf(w), w.id], [after[1], after[2]]) > 0)
    .sort((a, b) => newestFirst([timeOf(a), a.id], [timeOf(b), b.id]));
  const page = rest.slice(0, PAGE);
  const last = page.at(-1);
  return {
    sessions: page.map((w) => ({
      sessionId: sessionIds.get(w.id) ?? w.id,
      cwd: w.cwd!,
      title: w.title ?? 'Workstream',
      ...(timeOf(w) === 0 ? {} : { updatedAt: new Date(timeOf(w)).toISOString() }),
    })),
    ...(last === undefined || rest.length === page.length ? {} : { nextCursor: encode([folder, timeOf(last), last.id]) }),
  };
}
