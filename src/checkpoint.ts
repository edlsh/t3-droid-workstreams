// A cursor points just past the message to fetch. Keep ids, never a second copy of tool inputs.
import type { SessionMessage } from '@factory/droid-sdk';
import type { Droid } from './daemon.ts';
import { str } from './tool-cards.ts';

interface CallLocation {
  id: string;
  message: string;
  cursor?: string;
}

export interface Checkpoint {
  seq: number;
  pending: CallLocation[];
  /** The first prompt identifies a worker's timeline even after its spawn has finished. */
  spawns: CallLocation[];
}

const locations = (calls: CallLocation[]) => Array.isArray(calls) &&
  calls.every((p) => typeof p?.id === 'string' && typeof p.message === 'string' && (p.cursor === undefined || typeof p.cursor === 'string'));

export function matches(checkpoint: Checkpoint | undefined, seq: number): checkpoint is Checkpoint {
  return checkpoint?.seq === seq && locations(checkpoint.pending) && locations(checkpoint.spawns);
}

export function finished(checkpoint: Checkpoint | undefined, id: string): void {
  if (checkpoint !== undefined) checkpoint.pending = checkpoint.pending.filter((p) => p.id !== id);
}

export function advance(checkpoint: Checkpoint, message: SessionMessage): void {
  const seq = message.seq ?? 0;
  if (seq <= checkpoint.seq) return;
  // A live tool result can retire a spawn before the next numbered message provides its cursor.
  const { spawns } = checkpoint;
  for (let i = spawns.length - 1; i >= 0 && spawns[i]!.cursor === undefined; --i) spawns[i]!.cursor = message.id;
  for (const call of checkpoint.pending) call.cursor ??= message.id;
  checkpoint.seq = seq;
  if (!Array.isArray(message.content)) return;
  for (const block of message.content) {
    if (block?.type === 'tool_use') {
      const location = { id: block.id, message: message.id };
      checkpoint.pending.push(location);
      if (block.name === 'SpawnAgent') spawns.push(location);
    } else if (block?.type === 'tool_result') finished(checkpoint, block.toolUseId);
  }
}

/** Read the original input lazily, only for workers that actually need catching up. */
export async function spawnPrompt(droid: Droid, root: string, checkpoint: Checkpoint, callId: string): Promise<string | undefined> {
  const spawn = checkpoint.spawns.find((s) => s.id === callId);
  if (spawn?.cursor === undefined) return undefined;
  const page = await droid.sessions.getMessages(root, { cursor: spawn.cursor, limit: 100 });
  const message = page.find((m) => m.id === spawn.message);
  if (!Array.isArray(message?.content)) return undefined;
  for (const b of message.content) {
    if (b?.type === 'tool_use' && b.name === 'SpawnAgent' && b.id === callId) return str(b.input?.message) ?? str(b.input?.prompt) ?? '';
  }
  return undefined;
}

/** Only missing calls need a separate lookup. A changed transcript invalidates the shortcut. */
export async function earlierCalls(droid: Droid, id: string, checkpoint: Checkpoint, recent: SessionMessage[]): Promise<SessionMessage[] | undefined> {
  const known = new Set(recent.map((m) => m.id));
  const earlier: SessionMessage[] = [];
  for (const call of checkpoint.pending) {
    if (known.has(call.message)) continue;
    if (call.cursor === undefined) return undefined;
    const page = await droid.sessions.getMessages(id, { cursor: call.cursor, limit: 100 });
    const message = page.find((m) => m.id === call.message);
    if (!Array.isArray(message?.content)) return undefined;
    const wanted = new Set(checkpoint.pending.filter((p) => p.message === call.message).map((p) => p.id));
    const content = message.content.filter((b) => b?.type === 'tool_use' && wanted.has(b.id));
    if (content.length !== wanted.size) return undefined;
    earlier.push({ ...message, content });
    known.add(call.message);
  }
  return earlier;
}
