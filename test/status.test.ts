import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { StatusFile } from '../src/status.ts';
import { FakeDroid, harness, openThread, ORCHESTRATOR, recording, statusFile, temporaryDir, tick, until } from './fake.ts';

const SPACE = '00000000-0000-4000-8000-000000000003';

/** A status file on a clock the test moves. */
function onClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const home = temporaryDir();
  const status = new StatusFile(home, 'thread');
  return { status, read: () => JSON.parse(readFileSync(statusFile(home, 'thread'), 'utf8')), pass: (ms: number) => t.mock.timers.tick(ms) };
}

test('the status file follows a thread from its first prompt until it is deleted', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.agent.request('session/set_config_option', { sessionId, configId: 'effort', type: 'id', value: 'high' });
  await h.prompt(sessionId, 'Go');
  await until(() => h.status(sessionId), 'the status file');
  assert.deepEqual([h.status(sessionId).v, h.status(sessionId).attached, h.status(sessionId).docsRoot], [1, true, undefined]);
  const path = statusFile(h.home, sessionId);
  assert.deepEqual([statSync(path).mode & 0o777, statSync(dirname(path)).mode & 0o777], [0o600, 0o700]);

  await fake.play(0, recording.length);
  await h.bridge.shutdown();
  assert.deepEqual([h.status(sessionId).attached, h.status(sessionId).docsRoot], [false, join(h.home, '.factory', 'spaces', SPACE, 'docs')]);

  const again = harness(new FakeDroid(), h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.agent.request('session/delete', { sessionId });
  assert.equal(again.status(sessionId), undefined);
});

test('a thread T3 only opened to read its options leaves no status file', async () => {
  const { h, sessionId } = await openThread();
  await h.bridge.shutdown();
  assert.equal(h.status(sessionId), undefined);
});

test('a workstream that already ran says where its documents are', async () => {
  const fake = new FakeDroid();
  fake.listed = [{ id: ORCHESTRATOR, cwd: '/work', settings: {}, tags: [{ name: 'mission-v2', metadata: { spaceId: SPACE } }], agents: [], modifiedTime: new Date() }];
  const h = harness(fake);
  await h.initialize();
  await h.agent.request('session/resume', { sessionId: ORCHESTRATOR, cwd: '/work' });
  await until(() => h.status(ORCHESTRATOR)?.docsRoot === join(h.home, '.factory', 'spaces', SPACE, 'docs'), 'the folder');
  await h.bridge.shutdown();
});

test('a folder Droid names only once is still known after a reconnect', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { sharedFolderPath: '/shared/here' } });
  await h.bridge.shutdown();
  const again = harness(new FakeDroid(), h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await until(() => again.status(sessionId).attached, 'the new bridge');
  assert.equal(again.status(sessionId).docsRoot, '/shared/here');
  await again.bridge.shutdown();
});

test('a thread closed while it was still resuming stays closed in the status file', async () => {
  const { h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  await h.bridge.shutdown();
  const fake = new FakeDroid();
  const held = Promise.withResolvers<void>();
  let asked = false;
  fake.on('sessions.resume', () => ((asked = true), held.promise));
  const again = harness(fake, h.stateDir);
  await again.initialize();
  const resuming = again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await until(() => asked, 'the resume');
  await again.bridge.shutdown();
  held.resolve();
  await resuming;
  await tick();
  assert.equal(again.status(sessionId).attached, false);
});

test('the status file says when Plan holds the thread, however T3 shows the pick', async () => {
  const { fake, h, sessionId } = await openThread();
  const pick = (value: string, on = h, configId = 'autonomy') => on.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
  const says = (plan: true | undefined, what: string, on = h) => until(() => on.status(sessionId)?.attached && on.status(sessionId).plan === plan, what);
  await pick('plan');
  await h.prompt(sessionId, 'Go');
  await says(true, 'a workstream that starts in Plan');
  await pick('high');
  await says(undefined, 'another level');
  await pick('plan', h, 'collaboration_mode');
  await says(true, 'the Plan of T3 itself');
  await pick('default', h, 'collaboration_mode');
  await says(undefined, 'its end');

  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('daemon is busy');
  });
  await pick('plan');
  await says(true, 'a Plan that Droid has not taken yet, without which no message goes out');
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  await pick('plan');
  await pick('keep');
  await says(true, 'a pick that T3 no longer shows');
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('daemon is busy');
  });
  await pick('high');
  await h.bridge.shutdown();
  assert.deepEqual([h.status(sessionId).attached, h.status(sessionId).plan], [false, true], 'Droid did not end it');

  fake.off(`updateSettings ${ORCHESTRATOR}`);
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await says(true, 'the next bridge', again);
  await again.prompt(sessionId, 'Go on');
  await says(undefined, 'the message that ends it', again);
  await again.bridge.shutdown();
  assert.ok(!('plan' in again.status(sessionId)));
});

test('changes are written at most once a second, and the last one always is', (t) => {
  const { status, read, pass } = onClock(t);
  status.attach();
  pass(0);
  const first = read().updatedAt;
  for (let i = 1; i <= 9; i++) {
    status.set('tasks', [{ id: 'TASK-1', title: `Title ${i}`, status: 'todo' }]);
    pass(100);
  }
  assert.equal(read().updatedAt, first);
  pass(100);
  assert.equal(read().tasks[0].title, 'Title 9');

  const { updatedAt } = read();
  status.set('tasks', [{ id: 'TASK-1', title: 'Title 9', status: 'todo' }]);
  pass(5000);
  assert.equal(read().updatedAt, updatedAt, 'nothing changed');

  status.set('tasks', []);
  status.detach();
  assert.deepEqual([read().tasks, read().attached], [[], false], 'letting go does not wait');
});

test('what an agent waits for ends up with that agent', (t) => {
  const { status, read, pass } = onClock(t);
  status.setWaiting('a', { kind: 'approval', toolCallId: 'call' });
  status.set('agents', [{ id: 'a', title: 'One', state: 'waiting' }, { id: 'b', title: 'Two', state: 'idle' }]);
  status.attach();
  pass(0);
  assert.deepEqual(read().agents, [{ id: 'a', title: 'One', state: 'waiting', waitingFor: { kind: 'approval', toolCallId: 'call' } }, { id: 'b', title: 'Two', state: 'idle' }]);
  status.setWaiting('a', undefined);
  pass(1000);
  assert.equal(read().agents[0].waitingFor, undefined);
});

test('a status too big for T3 to read loses its tasks before its agents, and never the word on Plan', (t) => {
  const { status, read, pass } = onClock(t);
  status.set('agents', [{ id: 'a', title: 'One', state: 'idle' }]);
  status.set('tasks', [{ id: 'TASK-1', title: 'é'.repeat(600_000), status: 'todo' }]);
  status.attach();
  pass(0);
  assert.deepEqual([read().agents.length, read().tasks], [1, undefined]);

  status.set('agents', [{ id: 'a', title: 'é'.repeat(600_000), state: 'idle' }]);
  status.set('plan', true);
  pass(1000);
  assert.deepEqual([read().agents, read().plan], [undefined, true]);
});

test('a status file that cannot be written is logged once and does not break the turn', async (t) => {
  const home = join(temporaryDir(), 'not-a-folder');
  writeFileSync(home, '');
  const log = t.mock.method(console, 'error', () => {});
  const { h, sessionId } = await openThread(new FakeDroid(), { home });
  await h.prompt(sessionId, 'Go');
  await until(() => log.mock.callCount() > 0, 'the log line');
  await h.bridge.shutdown();
  assert.equal(log.mock.callCount(), 1);
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.state, 'running');
});
