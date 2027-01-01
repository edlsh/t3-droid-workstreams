import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';
import { Store } from '../src/state.ts';

test('a silent resume recovers an old spawn prompt without scanning the worker transcript', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  const prompt = 'Find the build failure';
  const call = { type: 'tool_use', id: 'spawn', name: 'SpawnAgent', input: { title: 'Builder', prompt } };
  const result = JSON.stringify({ sessionId: AGENT });
  const root = Array.from({ length: 250 }, (_, seq) => ({
    id: `root-${seq}`, seq, role: 'assistant', content: seq === 0 ? [call] : [],
  }));
  for (const message of root) {
    fake.send(ORCHESTRATOR, { type: 'create_message', message });
    if (message.seq === 0) fake.send(ORCHESTRATOR, { type: 'tool_result', toolUseId: call.id, content: result });
  }
  await until(() => fake.listeners.has(AGENT));
  await tick();
  const worker = Array.from({ length: 10_000 }, (_, seq) => ({
    id: seq === 0 ? AGENT : `worker-${seq}`, seq, role: seq === 0 ? 'user' : 'assistant',
    content: seq === 0 ? [{ type: 'text', text: prompt }] : [],
  }));
  for (const message of worker) fake.send(AGENT, { type: 'create_message', message });
  await h.bridge.shutdown();
  assert.ok(!JSON.stringify(new Store(h.stateDir).load(sessionId)).includes(prompt));

  const later = new FakeDroid();
  later.history.set(ORCHESTRATOR, [root[0], { id: 'started', seq: 0.5, role: 'tool', content: [{ type: 'tool_result', toolUseId: call.id, content: result }] }, ...root.slice(1)]);
  later.history.set(AGENT, [...worker, { id: 'reply', seq: 10_000, role: 'assistant', content: [{ type: 'text', text: 'Fixed' }] }]);
  later.opened = [{ id: AGENT, workingState: 'thinking' }];
  const pages: string[] = [];
  later.on('sessions.getMessages', (id, { cursor, limit }) => {
    pages.push(id);
    const messages = later.history.get(id)!;
    const end = cursor === undefined ? messages.length : messages.findIndex((m) => m.id === cursor);
    return messages.slice(Math.max(end - limit, 0), end);
  });
  const resumed = harness(later, h.stateDir);
  await resumed.initialize();
  await resumed.agent.request('session/resume', { sessionId, cwd: '/work' });
  await resumed.prompt(sessionId, 'Continue');
  await until(() => resumed.texts(AGENT).length > 0);
  assert.deepEqual(resumed.texts(AGENT), ['Fixed']);
  assert.deepEqual(resumed.of(AGENT, 'session_message').map((u) => [u.messageId, u.content[0].text]), [['spawn', prompt]]);
  assert.ok(pages.length <= 3, `read ${pages.filter((id) => id === AGENT).length} worker pages and ${pages.filter((id) => id === ORCHESTRATOR).length} root pages`);
});

test('silent resumes skip old pages but keep late results of earlier calls and allow a full replay', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  const history = Array.from({ length: 10_000 }, (_, seq) => ({
    seq,
    id: `message-${seq}`,
    role: 'assistant',
    content: seq === 1 ? [{ type: 'tool_use', id: 'build', name: 'Execute', input: { command: 'make' } }]
      : seq === 4 ? [{ type: 'tool_use', id: 'test', name: 'Execute', input: { command: 'make test' } }]
      : seq === 0 || seq === 9999 ? [{ type: 'text', text: `Step ${seq}` }] : [],
  }));
  for (const message of history) {
    fake.send(ORCHESTRATOR, { type: 'create_message', message });
    if (message.seq === 4) fake.send(ORCHESTRATOR, { type: 'tool_result', toolUseId: 'test', content: 'Tested' });
  }
  await h.bridge.shutdown();

  const later = new FakeDroid();
  const messages: { id: string; seq: number; role: string; content: unknown[] }[] = [...history];
  messages.splice(5, 0, { id: 'tested', seq: 4.5, role: 'tool', content: [{ type: 'tool_result', toolUseId: 'test', content: 'Tested' }] });
  let pages = 0;
  later.on('sessions.getMessages', (_id, { limit, cursor }) => {
    pages++;
    const end = cursor === undefined ? messages.length : messages.findIndex((m) => m.id === cursor);
    return messages.slice(Math.max(end - limit, 0), end);
  });
  const resume = async (replay = false) => {
    const next = harness(later, h.stateDir);
    await next.initialize();
    pages = 0;
    await next.agent.request('session/resume', { sessionId, cwd: '/work', ...(replay ? { replayFrom: { type: 'start' as const } } : {}) });
    return next;
  };
  const silent = await resume();
  assert.deepEqual(silent.texts(sessionId), []);
  assert.ok(pages <= 2, `read ${pages} pages to show nothing`);
  await silent.bridge.shutdown();

  messages.push({ id: 'built', seq: 10_000, role: 'tool', content: [{ type: 'tool_result', toolUseId: 'build', content: 'Built' }] });
  const again = await resume();
  assert.ok(pages <= 2, `read ${pages} pages for a late result`);
  assert.equal(again.of(sessionId, 'tool_call_update').length, 0);
  await again.prompt(sessionId, 'Continue');
  await tick();
  assert.deepEqual(again.of(sessionId, 'tool_call_update').map((u) => [u.toolCallId, u.status, u.rawInput?.command]), [['build', 'completed', 'make']]);
  await again.bridge.shutdown();

  const replay = await resume(true);
  assert.deepEqual(replay.texts(sessionId), ['Step 0', 'Step 9999']);
  assert.equal(replay.of(sessionId, 'replay_complete').length, 1);
});
