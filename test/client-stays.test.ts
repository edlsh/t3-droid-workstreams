import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Thread, type SessionDeps } from '../src/thread.ts';
import { temporaryDir } from './fake.ts';

function open() {
  const client = new AbortController();
  const deps = { home: temporaryDir(), clientGone: client.signal } as unknown as SessionDeps;
  const saved = { id: 'thread', cwd: '/work', config: { model: 'big', autonomy: 'high' }, lastSeq: -1, agents: [], tasks: [] };
  return { thread: new Thread(deps, saved, () => []), quit: () => client.abort() };
}

test('a cancel is the user\'s when T3 stays connected', async () => {
  assert.equal(await open().thread.clientStays(), true);
});

test('a cancel is not the user\'s when the connection ends right after it', async () => {
  const { thread, quit } = open();
  const stays = thread.clientStays();
  setTimeout(quit, 50);
  assert.equal(await stays, false);
});

test('a cancel is not the user\'s once the thread is closed', async () => {
  const { thread } = open();
  thread.close();
  assert.equal(await thread.clientStays(), false);
});
