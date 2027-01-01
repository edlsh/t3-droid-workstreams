import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { AgentContext } from '@agentclientprotocol/sdk/experimental/v2';
import { Roster } from '../src/roster.ts';
import { WorkstreamSession } from '../src/session.ts';
import { Store } from '../src/state.ts';
import { Thread } from '../src/thread.ts';
import { FakeDroid, harness, openThread, ORCHESTRATOR, temporaryDir, tick, until } from './fake.ts';

type Harness = ReturnType<typeof harness>;

const WRITER = '11111111-1111-4111-8111-111111111111';
const TESTER = '22222222-2222-4222-8222-222222222222';
const HELPER = '33333333-3333-4333-8333-333333333333';

// Messages as the daemon stores them.
const says = (seq: number, text: string, more = {}) => ({ id: `says-${seq}`, role: 'assistant', seq, content: [{ type: 'text', text }], ...more });
const calls = (seq: number, id: string, name: string, input: Record<string, unknown> = {}) => ({ id: `calls-${id}`, role: 'assistant', seq, content: [{ type: 'tool_use', id, name, input }] });
const returns = (seq: number, id: string, content: unknown) => ({
  id: `returns-${id}`,
  role: 'user',
  visibility: 'llm_only',
  seq,
  content: [{ type: 'tool_result', toolUseId: id, content: typeof content === 'string' ? content : JSON.stringify(content) }],
});
const gets = (seq: number, text: string, kind: string | null = 'orchestrator', id = `gets-${seq}`) => ({ id, role: 'user', seq, content: [{ type: 'text', text }], ...(kind === null ? {} : { sender: { kind, title: 'Tester' } }) });
const spawns = (seq: number, id: string, title: string, prompt = `Do ${title}`) => [calls(seq, `spawn-${id}`, 'SpawnAgent', { title, prompt }), returns(seq + 1, `spawn-${id}`, { sessionId: id })];
const sends = (seq: number, call: string, to: string, message: string) => [calls(seq, call, 'SendMessage', { sessionId: to, message }), returns(seq + 1, call, { sessionId: to, message: 'sent' })];

const heard = (fake: FakeDroid, id: string, ...messages: any[]) => {
  for (const message of messages) fake.send(id, { type: 'create_message', message });
};

const listed = (...agents: { id: string; title: string; ago?: number; archived?: boolean }[]) => [
  {
    id: ORCHESTRATOR,
    cwd: '/work',
    settings: {},
    modifiedTime: new Date(),
    agents: agents.map(({ id, title, ago = -60_000, archived }) => ({ id, title, modifiedTime: new Date(Date.now() - ago), ...(archived ? { archivedTime: new Date() } : {}) })),
  },
];

/** What an agent's timeline is made of: prompts by their call, texts, and tool rows with their state. */
const timeline = (h: Harness, id: string) =>
  h.of(id).flatMap((u) =>
    u.sessionUpdate === 'session_message' ? [`> ${u.messageId}`] : u.sessionUpdate === 'agent_message' ? [u.content.map((c: any) => c.text).join('')] : u.sessionUpdate === 'tool_call_update' ? [`${u.toolCallId} ${u.status}`] : [],
  );
const states = (h: Harness, thread: string, id: string) => h.of(thread, 'subagent_update').filter((u) => u.sessionId === id).map((u) => u.state.state);

async function reopen(fake: FakeDroid, stateDir: string, sessionId: string, replay = true, threadId?: string) {
  const h = harness(fake, stateDir, { threadId });
  await h.initialize();
  await h.agent.request('session/resume', { sessionId, cwd: '/work', ...(replay ? { replayFrom: { type: 'start' as const } } : {}) });
  await tick();
  return h;
}

/** A thread whose orchestrator started Writer, which answered once. T3 is closed after that. */
async function closedThread(more: (fake: FakeDroid) => void | Promise<void> = () => {}) {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  const [call, result] = spawns(10, WRITER, 'Writer');
  heard(fake, ORCHESTRATOR, call);
  fake.send(ORCHESTRATOR, { type: 'tool_result', toolUseId: `spawn-${WRITER}`, content: JSON.stringify({ sessionId: WRITER }) });
  await until(() => fake.listeners.has(WRITER), 'Writer to be followed');
  await tick();
  heard(fake, WRITER, gets(1, 'Do Writer', 'orchestrator', WRITER), says(2, 'First draft'));
  fake.working(WRITER, false);
  heard(fake, ORCHESTRATOR, says(12, 'Started Writer'));
  await more(fake);
  await tick();
  await h.bridge.shutdown();
  const later = new FakeDroid();
  later.history.set(ORCHESTRATOR, [call, result, says(12, 'Started Writer')]);
  later.history.set(WRITER, [gets(1, 'Do Writer', 'orchestrator', WRITER), says(2, 'First draft')]);
  later.listed = listed({ id: WRITER, title: 'Writer' });
  return { before: h, later, stateDir: h.stateDir, sessionId };
}

/** Waits like `until`, while the pauses between two tries pass at once. */
async function untilRetried(t: TestContext, condition: () => unknown, what: string) {
  for (let i = 0; !condition(); i++) {
    if (i === 2000) throw new Error(`gave up on ${what}`);
    t.mock.timers.tick(10);
    await new Promise(setImmediate);
  }
  t.mock.timers.reset();
}

const savedFile = (stateDir: string, sessionId: string) => join(stateDir, readdirSync(stateDir, { recursive: true }).map(String).find((f) => f.endsWith(`${sessionId}.json`) && !f.includes('status'))!);

test('what an agent did while T3 was closed joins its own timeline, in order and once', async () => {
  const { before, later, stateDir, sessionId } = await closedThread();
  assert.deepEqual(timeline(before, WRITER), [`> spawn-${WRITER}`, 'First draft']);
  later.history.get(ORCHESTRATOR)!.push(...sends(13, 'again', WRITER, 'Make it shorter'), ...sends(15, 'more', WRITER, 'Now translate it'));
  later.history.get(WRITER)!.push(gets(3, '# Message from the orchestrator\n\nMake it shorter'), says(4, 'Shorter'), gets(5, 'Now translate it'), says(6, 'Translated'));

  const h = await reopen(later, stateDir, sessionId);
  assert.deepEqual([timeline(h, WRITER), h.of(sessionId, 'subagent_update')], [[], []], 'T3 forgets what it is told about agents before a turn');
  await h.prompt(sessionId, 'And?');
  await until(() => timeline(h, WRITER).includes('Translated'));
  // T3 names the timeline after the first prompt it hears of. Another one there would start a second timeline.
  assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, '> again', 'Shorter', '> more', 'Translated']);
  assert.equal(h.of(WRITER, 'session_message')[0]!.content[0].text, 'Do Writer');
  assert.equal(states(h, sessionId, WRITER).at(-1), 'idle', 'a prompt sets it to work in T3');
  assert.ok(!later.calls.some((c) => c.name === `resume ${WRITER}`), 'a closed agent stays closed');

  await h.bridge.shutdown();
  const again = await reopen(later, stateDir, sessionId);
  await again.prompt(sessionId, 'And now?');
  await tick();
  assert.deepEqual([timeline(again, WRITER), again.of(sessionId, 'subagent_update')], [[], []], 'old agents stay where they are');
});

test('a thread saved by an earlier version keeps the timelines T3 has', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  const file = savedFile(stateDir, sessionId);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  const { id, cwd, config, orchestratorId, lastSeq, savedAt, tasks } = saved;
  writeFileSync(file, JSON.stringify({ id, cwd, config, lastSeq, agents: [{ id: WRITER, title: 'Writer', lastSeq: 2 }], tasks, orchestratorId, savedAt }));
  later.history.get(WRITER)!.push(says(3, 'Second draft'));
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => timeline(h, WRITER).length > 1);
  assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, 'Second draft']);
});

for (const replay of [true, false]) {
  test(`a call that was running when T3 closed gets its result later (${replay ? 'with' : 'without'} a replay)`, async () => {
    const { later, stateDir, sessionId } = await closedThread(async (fake) => {
      heard(fake, ORCHESTRATOR, calls(13, 'build', 'Execute', { command: 'make' }), calls(14, 'wait', 'Execute', { command: 'sleep 9' }), calls(15, `spawn-${TESTER}`, 'SpawnAgent', { title: 'Tester', prompt: 'Test it' }));
      fake.working(WRITER, true);
      heard(fake, WRITER, calls(3, 'lint', 'Execute', { command: 'lint' }), calls(4, 'types', 'Execute', { command: 'tsc' }));
    });
    later.history.get(ORCHESTRATOR)!.push(
      calls(13, 'build', 'Execute', { command: 'make' }),
      calls(14, 'wait', 'Execute', { command: 'sleep 9' }),
      calls(15, `spawn-${TESTER}`, 'SpawnAgent', { title: 'Tester', prompt: 'Test it' }),
      returns(16, 'build', 'built'),
      returns(17, `spawn-${TESTER}`, { sessionId: TESTER }),
    );
    later.history.get(WRITER)!.push(calls(3, 'lint', 'Execute', { command: 'lint' }), calls(4, 'types', 'Execute', { command: 'tsc' }), returns(5, 'lint', 'clean'));
    later.history.set(TESTER, [gets(1, 'Test it', 'orchestrator', TESTER), says(2, 'Tested')]);
    later.opened = [
      { id: ORCHESTRATOR, workingState: 'executing_tool' },
      { id: WRITER, workingState: 'executing_tool' },
    ];
    const h = await reopen(later, stateDir, sessionId, replay);
    await h.prompt(sessionId, 'And?');
    await until(() => timeline(h, TESTER).length > 1 && later.listeners.has(WRITER) && timeline(h, WRITER).length > 1);
    later.send(ORCHESTRATOR, { type: 'tool_result', toolUseId: 'wait', content: 'woke' });
    later.send(WRITER, { type: 'tool_result', toolUseId: 'types', content: 'typed' });
    await tick();
    const rows = h.of(sessionId, 'tool_call_update').filter((u) => u.status === 'completed');
    assert.deepEqual(rows.map((u) => [u.toolCallId, u.rawInput?.command]), [['build', 'make'], ['wait', 'sleep 9']]);
    assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, 'lint completed', 'types completed']);
    assert.deepEqual(timeline(h, TESTER), [`> spawn-${TESTER}`, 'Tested'], 'an agent whose start was cut in two is there too');
  });
}

test('nothing is lost when T3 opens a thread and closes it again without a prompt', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.history.get(ORCHESTRATOR)!.push(says(13, 'All done'));
  later.history.get(WRITER)!.push(says(3, 'Second draft'));
  const peek = await reopen(later, stateDir, sessionId);
  later.working(ORCHESTRATOR, true);
  heard(later, ORCHESTRATOR, says(14, 'Really done'));
  await tick();
  assert.doesNotMatch(JSON.stringify(peek.seen), /ll done|eally done|Second draft/, 'T3 would drop it');
  await peek.bridge.shutdown();
  later.history.get(ORCHESTRATOR)!.push(says(14, 'Really done'));

  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => timeline(h, WRITER).length > 1);
  assert.deepEqual(h.texts(sessionId), ['Started Writer', 'All done', 'Really done']);
  assert.deepEqual(timeline(h, WRITER).slice(1), ['Second draft']);
});

test('what comes in between the resume and the next prompt waits for that prompt', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }];
  const h = await reopen(later, stateDir, sessionId);
  heard(later, ORCHESTRATOR, says(13, 'Halfway'));
  later.spawn(TESTER, 'Tester');
  // However long that takes: T3 drops what comes outside a turn.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual([h.texts(sessionId), h.of(sessionId, 'subagent_update')], [['Started Writer'], []]);
  await h.prompt(sessionId, 'And?');
  await tick();
  const kinds = h.of(sessionId).map((u) => u.sessionUpdate);
  assert.ok(kinds.lastIndexOf('agent_message') < kinds.lastIndexOf('user_message'));
  assert.equal(h.texts(sessionId).at(-1), 'Halfway');
  assert.deepEqual(timeline(h, TESTER), [`> spawn-${TESTER}`]);
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.state, 'running', 'T3 forgot the state it was told before the resume was done');
});

test('a message and a prompt T3 has already shown do not come back', async () => {
  const { later, stateDir, sessionId } = await closedThread(async (fake) => {
    // Results have no number, so the newest one T3 saw is past the last message it was counted by.
    heard(fake, ORCHESTRATOR, calls(13, 'post', 'MessageUser', { text: 'Look at this' }));
    fake.send(ORCHESTRATOR, { type: 'tool_result', toolUseId: 'post', content: JSON.stringify({ text: 'Look at this' }) });
  });
  later.history.get(ORCHESTRATOR)!.push(calls(13, 'post', 'MessageUser', { text: 'Look at this' }), returns(14, 'post', { text: 'Look at this' }), gets(15, 'Go', null), says(16, 'Going'), gets(17, 'Typed in the app', null));
  const h = await reopen(later, stateDir, sessionId);
  const replayed = h.seen.length;
  await h.prompt(sessionId, 'And?');
  await tick();
  const after = h.seen.slice(replayed).map((s) => s.update);
  assert.deepEqual(after.filter((u) => u.sessionUpdate === 'agent_message').map((u) => u.content[0].text), ['Going']);
  assert.deepEqual(after.filter((u) => u.sessionUpdate === 'user_message').map((u) => u.content[0].text), ['Typed in the app', 'And?']);
});

test('an agent that was only opened briefly is not news', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await tick();
  assert.deepEqual([h.of(sessionId, 'subagent_update'), timeline(h, WRITER)], [[], []]);
});

test('an agent that finished without another word stops looking interrupted', async () => {
  const { later, stateDir, sessionId } = await closedThread((fake) => fake.working(WRITER, true));
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => states(h, sessionId, WRITER).length > 0);
  await tick();
  assert.deepEqual([states(h, sessionId, WRITER).at(-1), timeline(h, WRITER)], ['idle', [`> spawn-${WRITER}`]]);
});

test('that an agent finished is not forgotten when T3 closes the thread again before it could be told', async () => {
  const { later, stateDir, sessionId } = await closedThread((fake) => fake.working(WRITER, true));
  // Written before the thread was closed, so it says nothing new.
  later.listed = listed({ id: WRITER, title: 'Writer', ago: 60_000 });
  const peek = await reopen(later, stateDir, sessionId);
  await peek.bridge.shutdown();
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => states(h, sessionId, WRITER).at(-1) === 'idle', 'the end of its work');
});

test('a workstream from the Factory app shows its agents with their history, and what the user typed to them', async () => {
  const fake = new FakeDroid();
  fake.history.set(ORCHESTRATOR, [gets(1, 'Build it', null), ...spawns(2, WRITER, 'Writer'), ...spawns(4, TESTER, 'Tester'), ...sends(6, 'again', WRITER, 'Shorter'), says(8, 'Built')]);
  fake.history.set(WRITER, [gets(1, '# Task\n\nDo Writer', 'orchestrator', WRITER), says(2, 'Draft'), gets(3, 'Use British English', null), says(4, 'Coloured'), gets(5, 'Shorter'), says(6, 'Short')]);
  fake.history.set(TESTER, [gets(1, 'Do Tester', 'orchestrator', TESTER), says(2, 'Tested')]);
  fake.listed = listed({ id: WRITER, title: 'Writer' }, { id: TESTER, title: 'Tester', archived: true });
  const slow = Promise.withResolvers<void>();
  let reads = 0;
  fake.on('sessions.getMessages', async (id: string) => {
    if (id !== ORCHESTRATOR) await ((reads += 1), slow.promise);
    return [...fake.history.get(id)!].reverse();
  });

  const first = await reopen(fake, temporaryDir(), ORCHESTRATOR);
  assert.deepEqual(first.texts(ORCHESTRATOR), ['Built']);
  await first.bridge.shutdown();
  const h = await reopen(fake, first.stateDir, ORCHESTRATOR);
  fake.on('queueMessage', () => ({ requestId: 'and' }));
  await h.prompt(ORCHESTRATOR, 'And?');
  fake.working(ORCHESTRATOR, true);
  fake.send(ORCHESTRATOR, { type: 'create_message', message: gets(9, 'And?', null), requestId: 'and' });
  fake.working(ORCHESTRATOR, false);
  await until(() => reads > 0);
  assert.equal(h.of(ORCHESTRATOR, 'state_update').at(-1)!.state, 'running', 'T3 takes agents in only during a turn');
  slow.resolve();
  await until(() => timeline(h, WRITER).length > 5 && h.of(ORCHESTRATOR, 'state_update').at(-1)!.state === 'idle');
  assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, 'Draft', '> gets-3', 'Coloured', '> again', 'Short']);
  assert.deepEqual(timeline(h, TESTER), [], 'an archived one stays put away');
  assert.ok(!fake.calls.some((c) => c.name.startsWith('resume 1') || c.name.startsWith('resume 2')));
  await until(() => h.status(ORCHESTRATOR)?.agents.length === 2);
  assert.deepEqual(h.status(ORCHESTRATOR).agents, [{ id: WRITER, title: 'Writer', state: 'idle' }, { id: TESTER, title: 'Tester', state: 'idle', archived: true }]);
});

test('a workstream imported again shows its agents again, for its new thread has seen none of them', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [{ id: WRITER, workingState: 'idle' }];
  const first = await reopen(later, stateDir, sessionId, true, 'first');
  await first.prompt(sessionId, 'And?');
  await until(() => later.listeners.has(WRITER));
  await tick();
  await first.prompt(sessionId, '/tell Writer Use British English');
  await until(() => later.calls.some((c) => c.name === `queueMessage ${WRITER}`));
  await first.bridge.shutdown();
  // Both were taken up after the thread was deleted.
  later.opened = [];
  later.history.get(ORCHESTRATOR)!.push(gets(13, 'And?', null), says(14, 'Done'));
  later.history.get(WRITER)!.push(gets(3, 'Use British English', null), says(4, 'Coloured'));

  // T3 0.1.18 reads the history for an import in a process that it does not tell the thread.
  const imported = await reopen(later, stateDir, sessionId);
  await imported.bridge.shutdown();
  const second = await reopen(later, stateDir, sessionId, true, 'second');
  await second.prompt(sessionId, 'Reply with just: here');
  await until(() => timeline(second, WRITER).includes('Coloured'));
  const start = (h: Harness) => h.of(WRITER, 'session_message')[0]!;
  assert.notEqual(start(second).messageId, start(first).messageId, 'T3 deleted the old timeline with its thread');
  assert.equal(start(second).content[0].text, 'Do Writer');
  assert.deepEqual(timeline(second, WRITER).slice(1), ['First draft', '> gets-3', 'Coloured']);
  assert.deepEqual(second.of(sessionId, 'user_message').map((u) => u.content[0].text), ['And?', 'Reply with just: here']);
  await second.bridge.shutdown();

  const again = await reopen(later, stateDir, sessionId, true, 'second');
  await again.prompt(sessionId, 'And now?');
  await tick();
  assert.deepEqual([timeline(again, WRITER), again.of(sessionId, 'subagent_update')], [[], []], 'once is enough');
  await again.bridge.shutdown();

  const third = await reopen(later, stateDir, sessionId, true, 'third');
  await third.prompt(sessionId, 'Once more');
  await until(() => timeline(third, WRITER).includes('Coloured'));
  assert.equal(new Set([first, second, third].map((h) => start(h).messageId)).size, 3);
});

test('each import from Droid opens new timelines for the agent and its own agent, but a restart keeps them', async () => {
  const fake = new FakeDroid();
  fake.listed = listed({ id: WRITER, title: 'Writer' });
  fake.history.set(ORCHESTRATOR, spawns(1, WRITER, 'Writer'));
  fake.history.set(WRITER, [gets(1, 'Do Writer', 'orchestrator', WRITER), ...spawns(2, TESTER, 'Tester'), says(4, 'Written')]);
  const history = [gets(1, 'Do Tester', 'agent', TESTER), says(2, 'Tested')];
  fake.history.set(TESTER, history);
  const stateDir = temporaryDir();
  const starts = new Set<string>();
  for (const threadId of ['first', 'second', 'third']) {
    const preview = await reopen(fake, stateDir, ORCHESTRATOR);
    await preview.bridge.shutdown();
    const h = await reopen(fake, stateDir, ORCHESTRATOR, true, threadId);
    await h.prompt(ORCHESTRATOR, 'And?');
    await until(() => timeline(h, TESTER).includes('Tested'));
    const first = (view: Harness) => [WRITER, TESTER].map((id) => view.of(id, 'session_message')[0]!.messageId);
    const ids = first(h);
    for (const id of ids) {
      assert.ok(!starts.has(id), `${threadId} must not reuse a deleted timeline`);
      starts.add(id);
    }
    assert.deepEqual(h.of(TESTER, 'session_message').map((u) => [u.senderSessionId, u.content[0].text]), [[WRITER, 'Do Tester']]);
    await h.bridge.shutdown();

    history.push(says(history.length + 1, `After ${threadId}`));
    const again = await reopen(fake, stateDir, ORCHESTRATOR, true, threadId);
    await again.prompt(ORCHESTRATOR, 'More');
    await until(() => timeline(again, TESTER).includes(`After ${threadId}`));
    assert.deepEqual(first(again), ids);
    await again.bridge.shutdown();
  }
});

test('a long workstream shows whole, as does a long absence', async () => {
  const fake = new FakeDroid();
  const steps = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => says(from + i, `Step ${from + i}`));
  fake.history.set(ORCHESTRATOR, [gets(1, 'Build it', null), ...steps(2, 3500)]);
  fake.listed = listed();
  const first = await reopen(fake, temporaryDir(), ORCHESTRATOR);
  assert.deepEqual(first.of(ORCHESTRATOR, 'user_message').map((u) => u.content[0].text), ['Build it']);
  assert.equal(first.texts(ORCHESTRATOR)[0], 'Step 2');
  await first.bridge.shutdown();

  fake.history.get(ORCHESTRATOR)!.push(...steps(3500, 7000));
  const h = await reopen(fake, first.stateDir, ORCHESTRATOR, false);
  await h.prompt(ORCHESTRATOR, 'And?');
  await until(() => h.texts(ORCHESTRATOR).at(-1) === 'Step 6999', 'the newest');
  assert.deepEqual([h.texts(ORCHESTRATOR)[0], h.texts(ORCHESTRATOR).length], ['Step 3500', 3500]);
});

test('a message of a kind that the SDK does not know does not hide the ones before it', async () => {
  const fake = new FakeDroid();
  const stored = Array.from({ length: 250 }, (_, i) => says(250 - i, `Step ${250 - i}`));
  // The SDK takes such a message out of its page.
  fake.on('sessions.getMessages', (_id: string, { limit, cursor }: { limit: number; cursor?: string }) => {
    const from = stored.findIndex((m) => m.id === cursor) + 1;
    return stored.slice(from, from + limit).filter((m) => m.seq !== 200);
  });
  fake.listed = listed();
  const h = await reopen(fake, temporaryDir(), ORCHESTRATOR);
  assert.deepEqual([h.texts(ORCHESTRATOR)[0], h.texts(ORCHESTRATOR).length], ['Step 1', 249]);
});

test('an archived agent is let go of, and comes back with its history when it gets a message', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.listeners.has(WRITER));
  await tick();
  heard(fake, WRITER, gets(1, 'Do Writer', 'orchestrator', WRITER), says(2, 'Draft'));
  fake.working(WRITER, false);
  fake.toolCall(ORCHESTRATOR, 'away', 'ArchiveAgent', { sessionId: WRITER }, JSON.stringify({ sessionId: WRITER, message: 'archived' }));
  await until(() => fake.calls.some((c) => c.name === `detach ${WRITER}`));
  await until(() => h.status(sessionId)?.agents?.[0].archived === true);
  const told = h.of(sessionId, 'subagent_update').length;

  fake.history.set(WRITER, [gets(1, 'Do Writer', 'orchestrator', WRITER), says(2, 'Draft'), gets(3, 'Once more'), says(4, 'Better')]);
  fake.toolCall(ORCHESTRATOR, 'back', 'SendMessage', { sessionId: WRITER, message: 'Once more' }, JSON.stringify({ sessionId: WRITER, message: 'sent' }));
  await until(() => timeline(h, WRITER).includes('Better'));
  assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, 'Draft', '> back', 'Better']);
  assert.ok(h.of(sessionId, 'subagent_update').length > told);
  await h.bridge.shutdown();
  assert.equal(h.status(sessionId).agents[0].archived, undefined);
});

test('an archived agent is not opened by a resume', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.listed = listed({ id: WRITER, title: 'Writer', archived: true, ago: 60_000 });
  later.opened = [{ id: WRITER, workingState: 'idle' }];
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await tick();
  assert.deepEqual([later.calls.filter((c) => c.name === `resume ${WRITER}`), h.of(sessionId, 'subagent_update')], [[], []]);
});

test('agents of agents are told of on the session of the agent that started them', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.listeners.has(WRITER));
  await tick();
  fake.toolCall(WRITER, `spawn-${TESTER}`, 'SpawnAgent', { title: 'Tester', prompt: 'Test it' }, JSON.stringify({ sessionId: TESTER }));
  fake.send(WRITER, { type: 'child_session_available', childSessionId: HELPER, toolUseId: 'task', subagentType: 'explorer', description: 'Look around' });
  await until(() => fake.listeners.has(TESTER) && fake.listeners.has(HELPER));
  await tick();
  heard(fake, TESTER, says(2, 'Tested'), gets(3, 'Try again', 'agent'));
  fake.send(WRITER, { type: 'child_session_settled', childSessionId: HELPER, toolUseId: 'task', status: 'failed' });
  fake.working(TESTER, false);
  await tick();
  assert.deepEqual(h.of(sessionId, 'subagent_update').filter((u) => u.sessionId !== WRITER), []);
  assert.deepEqual([states(h, WRITER, TESTER), states(h, WRITER, HELPER)], [['running', 'idle'], ['running', 'idle']]);
  assert.deepEqual(h.of(TESTER, 'session_message').map((u) => [u.senderSessionId, u.messageId, u.content[0].text]), [
    [WRITER, `spawn-${TESTER}`, 'Test it'],
    [WRITER, 'gets-3', 'From Tester:\n\nTry again'],
  ]);
  assert.deepEqual(h.of(HELPER, 'session_message').map((u) => [u.senderSessionId, u.messageId]), [[WRITER, 'task']]);

  await h.bridge.shutdown();
  const later = new FakeDroid();
  // The daemon lists only what the orchestrator started.
  later.listed = listed({ id: WRITER, title: 'Writer', ago: 60_000 });
  later.history.set(ORCHESTRATOR, spawns(1, WRITER, 'Writer'));
  later.history.set(TESTER, [gets(1, 'Test it', 'agent', TESTER), says(2, 'Tested'), gets(3, 'Try again', 'agent'), says(4, 'Tested again')]);
  const again = await reopen(later, h.stateDir, sessionId);
  await again.prompt(sessionId, 'And?');
  await until(() => timeline(again, TESTER).includes('Tested again'));
  assert.deepEqual(timeline(again, TESTER), [`> spawn-${TESTER}`, 'Tested again']);
  assert.equal(states(again, WRITER, TESTER).at(-1), 'idle');
});

test('those an agent starts or writes to before the bridge has opened it are followed too', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await tick();
  const opening = Promise.withResolvers<void>();
  later.on(`resume ${TESTER}`, () => opening.promise);
  later.spawn(TESTER, 'Tester');
  await until(() => later.calls.some((c) => c.name === `resume ${TESTER}`));
  later.history.set(TESTER, [gets(1, 'Do Tester', 'orchestrator', TESTER), ...spawns(2, HELPER, 'Helper'), ...sends(4, 'ask', WRITER, 'One more line')]);
  later.history.get(WRITER)!.push(gets(3, 'One more line', 'agent'), says(4, 'Second draft'));
  later.opened = [ORCHESTRATOR, TESTER, HELPER, WRITER].map((id) => ({ id, workingState: 'thinking' }));
  opening.resolve();
  await until(() => later.listeners.has(HELPER) && later.listeners.has(WRITER), 'both to be followed');
  await until(() => timeline(h, WRITER).includes('Second draft'));
  assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, '> gets-3', 'Second draft']);
  assert.deepEqual([states(h, TESTER, HELPER).at(-1), states(h, sessionId, WRITER).at(-1)], ['running', 'running']);
});

test('an agent someone else started is found among the open sessions', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [{ id: TESTER, title: 'Tester', workingState: 'thinking', tags: [{ name: 'mission-v2', metadata: { missionId: ORCHESTRATOR } }] } as any, { id: HELPER, title: 'Another workstream', workingState: 'thinking' } as any];
  later.history.set(TESTER, [gets(1, 'Test it', 'agent', TESTER), says(2, 'Testing')]);
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => timeline(h, TESTER).length > 1);
  assert.deepEqual(timeline(h, TESTER), [`> ${TESTER}`, 'Testing']);
  assert.equal(states(h, sessionId, TESTER).at(-1), 'running');
  assert.deepEqual(states(h, sessionId, HELPER), []);
});

test('the status file says who works, on what model, and how it went', async () => {
  const { fake, h, sessionId } = await openThread();
  h.onAsk(() => new Promise(() => {}));
  await h.prompt(sessionId, 'Go');
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.listeners.has(WRITER));
  await tick();
  const writer = async (expected: Record<string, unknown>) => {
    // What it waits for comes from the dialogs.
    const shown = () => ({ ...h.status(sessionId)?.agents?.[0], waitingFor: undefined });
    const wanted = { id: WRITER, ...expected, waitingFor: undefined };
    await until(() => isDeepStrictEqual(shown(), wanted), JSON.stringify(expected), 3000).catch(() => assert.deepEqual(shown(), wanted));
  };
  fake.send(WRITER, { type: 'settings_updated', settings: { modelId: 'big', reasoningEffort: 'high' } });
  await writer({ title: 'Writer', state: 'working', model: 'Big', effort: 'high' });
  fake.toolCall(ORCHESTRATOR, 'rename', 'RenameAgent', { sessionId: WRITER, title: 'Author' }, JSON.stringify({ sessionId: WRITER, title: 'Author' }));
  fake.ask(WRITER, [{ index: 1, topic: 'T', question: 'Which?', options: ['a', 'b'] }]);
  await writer({ title: 'Author', state: 'waiting', model: 'Big', effort: 'high' });
  fake.send(WRITER, { type: 'session_title_updated', title: 'Poet', updateType: 'manual_rename' });
  fake.send(WRITER, { type: 'session_title_updated', title: 'Droid guessed this', updateType: 'llm_generated' });
  await h.bridge.shutdown();
  assert.equal(h.status(sessionId).agents[0].title, 'Poet');
});

test('missed messages do not replace current agent settings, but live messages still update them', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [{ id: WRITER, workingState: 'idle' }];
  later.settings.set(WRITER, { modelId: 'big', reasoningEffort: 'high' });
  const small = { modelId: 'small', reasoningEffort: 'none' };
  later.history.get(WRITER)!.push(says(3, 'Second draft', small));
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => timeline(h, WRITER).includes('Second draft'));
  const writer = () => h.status(sessionId)?.agents?.[0];
  await until(() => writer()?.model, 'Writer settings');
  assert.deepEqual([writer().model, writer().effort], ['Big', 'high']);

  heard(later, WRITER, says(4, 'Final draft', small));
  await h.bridge.shutdown();
  assert.deepEqual([writer().model, writer().effort], ['Small', undefined]);
});

test('an agent that failed says why, also after a reconnect', async () => {
  const { later, stateDir, sessionId, before } = await closedThread((fake) => {
    fake.working(WRITER, true);
    fake.working(WRITER, false);
    // Droid can say how a turn ended after it said the agent is idle.
    fake.send(WRITER, { type: 'agent_turn_completed', reason: 'model_usage_exhausted' });
  });
  assert.equal(before.of(sessionId, 'subagent_update').at(-1)!.state.stopReason, 'error');
  const { state, error } = before.status(sessionId).agents[0];
  assert.deepEqual([state, error], ['failed', 'Droid stopped: model usage exhausted']);
  later.listed = listed({ id: WRITER, title: 'Writer', ago: 60_000 });
  const h = await reopen(later, stateDir, sessionId);
  await until(() => h.status(sessionId)?.attached);
  assert.equal(h.status(sessionId).agents[0].state, 'failed');
});

test('an agent that waits for its own background work is still working', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.listeners.has(WRITER));
  await tick();
  fake.working(WRITER, false, { activity: 'awaiting_background_work', backgroundWork: 1 });
  await tick();
  assert.equal(states(h, sessionId, WRITER).at(-1), 'running');
  fake.working(WRITER, false, { backgroundWork: 0 });
  await tick();
  assert.equal(states(h, sessionId, WRITER).at(-1), 'idle');
});

test('stopping an agent closes what it asked, and does not start one that is closed', async () => {
  const { fake, h, sessionId } = await openThread();
  let withdrawn = 0;
  h.onAsk((_request, signal) => new Promise((resolve) => signal.addEventListener('abort', () => ((withdrawn += 1), resolve({ action: 'cancel' })))));
  await h.prompt(sessionId, 'Go');
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.listeners.has(WRITER));
  await tick();
  const question = [{ index: 1, topic: 'T', question: 'Which?', options: ['a', 'b'] }];
  for (const round of [1, 2]) {
    fake.working(WRITER, true);
    fake.ask(WRITER, question, `question-${round}`);
    fake.working(WRITER, false);
    await until(() => h.asked.length === round);
    await h.agent.notify('session/cancel', { sessionId: WRITER });
    await until(() => withdrawn === round, `the question of round ${round} to close`);
  }
  assert.ok(fake.calls.some((c) => c.name === `interrupt ${WRITER}`));
  assert.ok(!fake.calls.some((c) => c.name === 'respond'), 'a no would set it going again');
  await tick();
  assert.equal(h.of(sessionId, 'subagent_update').at(-1)!.state.stopReason, 'cancelled');

  await h.bridge.shutdown();
  const later = new FakeDroid();
  const stopped: string[] = [];
  later.on('sessions.interrupt', (id: string) => void stopped.push(id));
  const again = await reopen(later, h.stateDir, sessionId);
  await again.agent.notify('session/cancel', { sessionId: WRITER });
  await until(() => stopped.length > 0);
  assert.deepEqual([stopped, later.calls.filter((c) => c.name === `resume ${WRITER}`)], [[WRITER], []]);
});

test('an agent that is being opened while T3 closes is let go of', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  const held = Promise.withResolvers<void>();
  fake.on(`resume ${WRITER}`, () => held.promise);
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.calls.some((c) => c.name === `resume ${WRITER}`));
  await h.bridge.shutdown();
  held.resolve();
  await until(() => fake.calls.some((c) => c.name === `detach ${WRITER}`));
});

test('what an agent did shows later when T3 closes the thread while it is being read', async (t) => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [{ id: WRITER, workingState: 'thinking' }];
  later.history.get(WRITER)!.push(says(3, 'Second draft'));
  const h = await reopen(later, stateDir, sessionId);
  const read = Promise.withResolvers<void>();
  let isReading = false;
  later.on('sessions.getMessages', async (id: string) => {
    isReading = true;
    await read.promise;
    return [...later.history.get(id)!].reverse();
  });
  await h.prompt(sessionId, 'And?');
  await until(() => isReading, 'the bridge to read it');
  heard(later, WRITER, says(4, 'Third draft'));
  later.history.get(WRITER)!.push(says(4, 'Third draft'));
  await h.agent.request('session/close', { sessionId });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  read.resolve();
  for (let i = 0; i < 10; i++) await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  t.mock.timers.reset();
  assert.doesNotMatch(timeline(h, WRITER).join(), /draft/, 'T3 closed it before');

  const again = await reopen(later, stateDir, sessionId);
  await again.prompt(sessionId, 'And now?');
  await until(() => timeline(again, WRITER).length > 2, 'what it did');
  assert.deepEqual(timeline(again, WRITER).slice(1), ['Second draft', 'Third draft']);
});

test('an agent whose session closed is followed again when it gets a message', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.listeners.has(WRITER));
  await tick();
  heard(fake, WRITER, says(2, 'Draft'));
  fake.working(WRITER, false);
  fake.send(WRITER, { type: 'session_closed' });
  fake.history.set(WRITER, [says(2, 'Draft'), gets(3, 'Once more'), says(4, 'Better')]);
  fake.toolCall(ORCHESTRATOR, 'back', 'SendMessage', { sessionId: WRITER, message: 'Once more' }, JSON.stringify({ sessionId: WRITER, message: 'sent' }));
  await until(() => timeline(h, WRITER).includes('Better'));
  assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, 'Draft', '> back', 'Better']);
});

test('after the connection to the daemon was lost, the way back picks everything up again', async () => {
  const fake = new FakeDroid();
  const seen: any[] = [];
  let withdrawn = 0;
  const request = (_method: string, _params: unknown, { cancellationSignal }: { cancellationSignal: AbortSignal }) => new Promise((resolve) => cancellationSignal.addEventListener('abort', () => ((withdrawn += 1), resolve({ action: 'cancel' }))));
  const client = { notify: async (_method: string, params: unknown) => void seen.push(params), request } as unknown as AgentContext;
  const saved = { id: 'aaaaaaaa-1111-4111-8111-111111111111', cwd: '/work', config: { model: 'big', autonomy: 'high' }, lastSeq: -1, agents: [], tasks: [] };
  const home = temporaryDir();
  const session = new WorkstreamSession({ droid: fake.droid, client, store: new Store(home), catalog: { models: fake.models, autonomyLevels: ['high'], defaults: {} }, home, canAsk: true, clientGone: new AbortController().signal }, saved);
  const of = (id: string) => seen.filter((s) => s.sessionId === id).map((s) => s.update);
  const texts = (id: string) => of(id).flatMap((u) => (u.sessionUpdate === 'agent_message' ? [u.content[0].text] : []));
  await session.prompt([{ type: 'text', text: 'Go' }]);
  fake.spawn(WRITER, 'Writer');
  fake.spawn(TESTER, 'Tester');
  await until(() => fake.listeners.has(WRITER) && fake.listeners.has(TESTER));
  await tick();
  heard(fake, ORCHESTRATOR, says(5, 'Started both'));
  heard(fake, WRITER, says(2, 'Draft'), calls(3, 'lint', 'Execute', { command: 'lint' }));
  heard(fake, TESTER, says(2, 'Testing'));
  // It gets to work and is done again before the connection is back.
  fake.working(TESTER, false);
  fake.ask(WRITER, [{ index: 1, topic: 'T', question: 'Which?', options: ['a', 'b'] }]);
  await tick();
  fake.drop();

  fake.history.set(ORCHESTRATOR, [...spawns(1, WRITER, 'Writer'), ...spawns(3, TESTER, 'Tester'), says(5, 'Started both'), says(6, 'Waiting')]);
  fake.history.set(WRITER, [says(2, 'Draft'), calls(3, 'lint', 'Execute', { command: 'lint' }), returns(4, 'lint', 'clean')]);
  fake.history.set(TESTER, [says(2, 'Testing'), says(3, 'Tested')]);
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }, { id: WRITER, workingState: 'thinking' }];
  fake.listed = listed({ id: WRITER, title: 'Writer' }, { id: TESTER, title: 'Tester' });
  fake.calls = [];
  session.connectionLost(new Error('lost'));
  await session.join();
  assert.equal(withdrawn, 1, 'Droid asks again over the new connection');
  await session.prompt([{ type: 'text', text: 'And?' }]);
  await until(() => texts(TESTER).length > 1 && fake.listeners.has(WRITER));
  heard(fake, WRITER, says(5, 'Done'));
  await tick();
  assert.deepEqual([texts(session.id), texts(WRITER), texts(TESTER)], [['Started both', 'Waiting'], ['Draft', 'Done'], ['Testing', 'Tested']]);
  assert.equal(of(WRITER).filter((u) => u.toolCallId === 'lint').at(-1).status, 'completed');
  assert.deepEqual(new Set(of(WRITER).flatMap((u) => (u.sessionUpdate === 'session_message' ? [u.messageId] : []))), new Set([`spawn-${WRITER}`]));
  assert.deepEqual(fake.calls.map((c) => c.name).filter((n) => n.startsWith('resume')), [`resume ${ORCHESTRATOR}`, `resume ${WRITER}`]);
  const last = of(session.id).filter((u) => u.sessionUpdate === 'subagent_update' && u.sessionId === TESTER).at(-1);
  assert.equal(last.state.state, 'idle');
  await session.detach();
});

test('an agent whose session closes at work does not go on spinning, nor asking', async () => {
  const { fake, h, sessionId } = await openThread();
  let withdrawn = false;
  h.onAsk((_request, signal) => new Promise((resolve) => signal.addEventListener('abort', () => ((withdrawn = true), resolve({ action: 'cancel' })))));
  await h.prompt(sessionId, 'Go');
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.listeners.has(WRITER));
  await tick();
  fake.ask(WRITER, [{ index: 1, topic: 'T', question: 'Which?', options: ['a', 'b'] }]);
  await until(() => h.asked.length === 1);
  fake.send(WRITER, { type: 'session_closed' });
  await until(() => withdrawn);
  await tick();
  assert.equal(states(h, sessionId, WRITER).at(-1), 'idle');
});

test('an idle agent stays idle when T3 hears of it again', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [{ id: WRITER, workingState: 'idle' }];
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => later.listeners.has(WRITER));
  await tick();
  heard(later, WRITER, says(3, 'One more thing'));
  await tick();
  assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, 'One more thing']);
  // T3 takes every prompt for the start of work, also the one that names the timeline.
  const order = h.seen.flatMap(({ sessionId: at, update: u }) => (at === WRITER && u.sessionUpdate === 'session_message' ? ['prompt'] : u.sessionUpdate === 'subagent_update' ? [u.state.state] : []));
  assert.deepEqual(order, ['idle', 'prompt', 'idle']);
});

test('a message heard while an agent is being read is shown once', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [{ id: WRITER, workingState: 'idle' }];
  later.history.get(WRITER)!.push(gets(3, 'Look here', 'agent'), says(4, 'Looked'));
  const page = [...later.history.get(WRITER)!].reverse();
  later.on('sessions.getMessages', (id: string) => {
    if (id !== WRITER) return [...later.history.get(id)!].reverse();
    heard(later, WRITER, page[1]);
    return page;
  });
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => timeline(h, WRITER).includes('Looked'));
  await tick();
  assert.deepEqual(timeline(h, WRITER), [`> spawn-${WRITER}`, '> gets-3', 'Looked']);
});

test('an agent that cannot be followed still shows what it did', async (t) => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [{ id: WRITER, workingState: 'thinking' }];
  later.history.get(WRITER)!.push(says(3, 'Second draft'));
  later.on(`resume ${WRITER}`, () => Promise.reject(new Error('no room')));
  const h = await reopen(later, stateDir, sessionId);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await h.prompt(sessionId, 'And?');
  await untilRetried(t, () => timeline(h, WRITER).includes('Second draft'), 'what it did');
  await tick();
  assert.equal(h.of(sessionId, 'notice').length, 1);
  // Not done, as far as anyone knows, nor at work for good.
  assert.equal(h.of(sessionId, 'subagent_update').at(-1)!.state.stopReason, 'error');
});

test('helpers of the orchestrator, and theirs, are found while they are at work', async () => {
  const { later, stateDir, sessionId } = await closedThread();
  later.opened = [
    { id: TESTER, title: 'Tester', workingState: 'thinking', parentSessionId: HELPER } as any,
    { id: HELPER, title: 'Look around', workingState: 'thinking', parentSessionId: ORCHESTRATOR } as any,
  ];
  later.history.set(HELPER, [gets(1, 'Find the tests', null, HELPER), says(2, 'Looking')]);
  later.history.set(TESTER, [says(2, 'Testing')]);
  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => timeline(h, TESTER).length > 1 && timeline(h, HELPER).length > 1);
  assert.equal(h.of(HELPER, 'session_message')[0]!.content[0].text, 'Find the tests');
  assert.deepEqual([states(h, sessionId, HELPER).at(-1), states(h, HELPER, TESTER).at(-1)], ['running', 'running']);
});

test('when the connection is lost again while agents catch up, nothing is shown twice', async () => {
  const fake = new FakeDroid();
  const seen: any[] = [];
  const client = { notify: async (_method: string, params: unknown) => void seen.push(params), request: () => new Promise(() => {}) } as unknown as AgentContext;
  const agents = [WRITER, TESTER].map((id) => ({ id, title: id.slice(0, 1), lastSeq: 2 }));
  const saved = { id: 'aaaaaaaa-1111-4111-8111-111111111111', orchestratorId: ORCHESTRATOR, cwd: '/work', config: { model: 'big', autonomy: 'high' }, lastSeq: 5, savedAt: 1, agents, tasks: [] };
  const home = temporaryDir();
  const session = new WorkstreamSession({ droid: fake.droid, client, store: new Store(home), catalog: { models: fake.models, autonomyLevels: ['high'], defaults: {} }, home, canAsk: true, clientGone: new AbortController().signal }, saved);
  fake.history.set(ORCHESTRATOR, [...spawns(1, WRITER, 'Writer'), ...spawns(3, TESTER, 'Tester')]);
  for (const id of [WRITER, TESTER]) fake.history.set(id, [says(2, 'Draft'), says(3, 'News')]);
  fake.listed = listed({ id: WRITER, title: 'Writer' }, { id: TESTER, title: 'Tester' });
  const held = Promise.withResolvers<void>();
  const page = async (id: string) => [...fake.history.get(id)!].reverse();
  fake.on('sessions.getMessages', async (id: string) => {
    if (id !== ORCHESTRATOR) await held.promise;
    return page(id);
  });
  await session.join();
  await session.prompt([{ type: 'text', text: 'And?' }]);
  await tick();
  fake.drop();
  session.connectionLost(new Error('lost'));
  fake.on('sessions.getMessages', page);
  await session.join();
  held.resolve();
  await tick();
  assert.deepEqual(seen.filter((s) => s.sessionId !== session.id), [], 'the round before must not go on');
  await session.prompt([{ type: 'text', text: 'And?' }]);
  const news = () => seen.filter((s) => s.update.sessionUpdate === 'agent_message' && s.update.content[0].text === 'News').map((s) => s.sessionId);
  await until(() => news().length >= 2);
  await tick();
  assert.deepEqual(news(), [WRITER, TESTER]);
  await session.detach();
});

test('an agent at work when the connection is lost does not spin until the next one', async () => {
  const fake = new FakeDroid();
  const seen: any[] = [];
  const client = { notify: async (_method: string, params: unknown) => void seen.push(params) } as unknown as AgentContext;
  const saved = { id: 'aaaaaaaa-1111-4111-8111-111111111111', orchestratorId: ORCHESTRATOR, cwd: '/work', config: { model: 'big', autonomy: 'high' }, lastSeq: -1, agents: [], tasks: [] };
  const home = temporaryDir();
  const thread: Thread = new Thread({ droid: fake.droid, client, store: new Store(home), catalog: { models: fake.models, autonomyLevels: ['high'], defaults: {} }, home, canAsk: true, clientGone: new AbortController().signal }, saved, () => roster.toSave());
  const connect = (agent: { id: string }) => thread.droid.sessions.resume(agent.id, {});
  const roster = new Roster(thread, { connect, phase: () => 'live', sent: () => {}, heard: () => {}, review: () => {}, changed: () => {} });
  roster.spawned({ id: WRITER, title: 'Writer', prompt: 'Write', callId: 'call' });
  await until(() => fake.listeners.has(WRITER));
  await tick();
  const writer = roster.get(WRITER)!;
  const { stopped } = writer;
  fake.drop();
  roster.connectionLost();
  assert.deepEqual([stopped.aborted, writer.stopped.aborted, writer.session], [true, false, undefined]);
  assert.equal(seen.at(-1).update.state.stopReason, 'error');
  assert.equal(roster.toSave()[0]!.working, true, 'it has to be looked at again');

  // It finished meanwhile, without another word, and the connection drops once more before T3 hears of that.
  roster.letGo();
  roster.meet([], []);
  roster.connectionLost();
  roster.letGo();
  roster.meet([], []);
  await roster.catchUp();
  assert.deepEqual(seen.at(-1).update.state, { state: 'idle', stopReason: 'end_turn' });
  assert.equal(roster.toSave()[0]!.working, undefined);
  thread.close();
});

test('an agent nobody could follow can still be stopped', async (t) => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  fake.on(`resume ${WRITER}`, () => Promise.reject(new Error('no room')));
  const interrupted: string[] = [];
  fake.on('sessions.interrupt', (id: string) => void interrupted.push(id));
  fake.spawn(WRITER, 'Writer');
  await untilRetried(t, () => h.news(sessionId).length === 1, 'the warning');
  await h.agent.notify('session/cancel', { sessionId: WRITER });
  await until(() => interrupted.length === 1);
  await tick();
  assert.equal(h.of(sessionId, 'subagent_update').at(-1)!.state.stopReason, 'cancelled');
});

test("a helper's instructions show once, and its process ending after the turn is no failure", async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.spawn(WRITER, 'Writer');
  await until(() => fake.listeners.has(WRITER));
  await tick();
  fake.send(WRITER, { type: 'child_session_available', childSessionId: HELPER, toolUseId: 'task', subagentType: 'explorer', description: 'Look around' });
  await until(() => fake.listeners.has(HELPER));
  await tick();
  // As a real daemon sends it: the message does not have the id of the session.
  heard(fake, HELPER, { ...gets(0, 'Context', null, 'context-1'), visibility: 'llm_only' }, gets(1, '# Task Tool Invocation\n\nLook around', null, 'another-id'), says(2, 'Nothing here'));
  fake.send(HELPER, { type: 'agent_turn_completed', reason: 'completed' });
  fake.working(HELPER, false, { backgroundWork: 0 });
  fake.send(HELPER, { type: 'session_process_exited', message: 'Droid process exited after completing its turn (exit code 0)' });
  fake.send(WRITER, { type: 'child_session_settled', childSessionId: HELPER, toolUseId: 'task', status: 'completed' });
  await tick();
  assert.deepEqual(timeline(h, HELPER), ['> task', 'Nothing here']);
  assert.ok(h.of(WRITER, 'subagent_update').every((u) => u.state.stopReason !== 'error'));
});

test('after a restart the orchestrator hears which agents still work, not that T3 cancelled them', async () => {
  const { later, stateDir, sessionId } = await closedThread(async (fake) => {
    fake.spawn(TESTER, 'Tester');
    await until(() => fake.listeners.has(TESTER));
    fake.working(WRITER, true);
  });
  later.opened = [{ id: WRITER, workingState: 'thinking' }];
  const h = await reopen(later, stateDir, sessionId);
  const told = async (text: string) => {
    await h.prompt(sessionId, text);
    return later.calls.findLast((c) => c.name === `queueMessage ${ORCHESTRATOR}`)!.args[0] as string;
  };
  // As T3 0.1.18 words it.
  const note = [
    'Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:',
    `- subagent: Writer (id spawn-${WRITER})`,
    `- subagent: Tester (id spawn-${TESTER})`,
    '- shell: npm test',
  ].join('\n');

  const alone = await told(note);
  assert.doesNotMatch(alone, /cancelled|will not report back|resume or restart/);
  assert.match(alone, new RegExp(`^- Writer \\(session ${WRITER}\\) is still working\\.$`, 'm'));
  assert.match(alone, new RegExp(`^- Tester \\(session ${TESTER}\\) is not working any more\\.$`, 'm'));
  assert.match(alone, /^- shell: npm test$/m);
  assert.deepEqual(h.of(sessionId, 'user_message').at(-1)!.content, [{ type: 'text', text: note }], 'T3 gets its own message back');

  for (const more of ['Continue where you left off. Your last turn was cut short.', '<workspace_folders>\n- app (folder): /work\n</workspace_folders>']) assert.equal(await told(`${note}\n\n${more}`), `${alone}\n\n${more}`);
  assert.equal(await told(`Earlier context.\n\n${note}\n\nUser message:\nAnd?\n\n${note}`), `Earlier context.\n\n${alone}\n\nUser message:\nAnd?\n\n${note}`);
  const quoted = `Why did you say this?\n\n${note}`;
  assert.equal(await told(quoted), quoted, 'what the user quotes stays');
});

/** An answer and a call with its result, each of which throws wherever it is read. The error quotes it. */
const unreadable = (seq: number, id: string) => {
  const broken = (block: Record<string, unknown>, key: string) =>
    Object.defineProperty(block, key, {
      enumerable: true,
      get: () => {
        throw new Error('a private word');
      },
    });
  return [
    { id: `odd-${id}`, role: 'assistant', seq, content: [broken({ type: 'text' }, 'text')] },
    calls(seq + 1, id, 'Execute', { command: 'make' }),
    { id: `returns-${id}`, role: 'user', visibility: 'llm_only', seq: seq + 2, content: [broken({ type: 'tool_result', toolUseId: id, content: [broken({ type: 'text' }, 'text')] }, 'unused')] },
  ];
};

test('what cannot be shown costs its own row, in history, in missed work and live, and its words stay out of the log', async (t) => {
  const log: string[] = [];
  t.mock.method(console, 'error', (...parts: unknown[]) => void log.push(parts.map(String).join(' ')));
  const { later, stateDir, sessionId } = await closedThread();
  const orchestrator = later.history.get(ORCHESTRATOR)!;
  orchestrator.unshift(...unreadable(1, 'seen'));
  orchestrator.push(...unreadable(13, 'missed'), says(16, 'Meanwhile'));
  later.history.get(WRITER)!.push(...unreadable(3, 'draft'), says(6, 'Second draft'));
  later.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }, { id: WRITER, workingState: 'thinking' }];

  const h = await reopen(later, stateDir, sessionId);
  await h.prompt(sessionId, 'And?');
  await until(() => h.texts(WRITER).includes('Second draft'), 'the agent to catch up');
  const odd = (id: string) => h.of(id, 'tool_call_update').filter((u) => u.content?.some((c: any) => /cannot be shown here/.test(c.content?.text))).map((u) => [u.toolCallId, u.status]);
  const rows = (id: string) => [[`unshown:odd-${id}`, 'completed'], [id, 'completed']];
  assert.deepEqual([odd(sessionId), odd(WRITER)], [[...rows('seen'), ...rows('missed')], rows('draft')]);

  heard(later, ORCHESTRATOR, ...unreadable(20, 'live'), says(23, 'Go on'));
  heard(later, WRITER, ...unreadable(7, 'late'), says(10, 'Third draft'));
  await tick();
  assert.deepEqual([odd(sessionId).slice(4), odd(WRITER).slice(2)], [rows('live'), rows('late')]);
  assert.deepEqual([h.texts(sessionId), h.texts(WRITER)], [['Started Writer', 'Meanwhile', 'Go on'], ['Second draft', 'Third draft']]);
  assert.ok(log.some((line) => line.includes('unshown:odd-live')) && !log.some((line) => line.includes('a private word')), log.join('\n'));

  await h.bridge.shutdown();
  const saved = JSON.parse(readFileSync(savedFile(stateDir, sessionId), 'utf8'));
  assert.deepEqual([saved.lastSeq, saved.agents[0].lastSeq], [23, 10], 'they count as seen');
});

for (const [what, call, passes] of [
  ['followed although the first look at the daemon fails', 'sessions.listOpened', true],
  ['followed although the first try to open it fails', `resume ${WRITER}`, true],
  ['not shown at work for good when nobody can look', 'sessions.listOpened', false],
] as const) {
  test(`an agent at work is ${what}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const { later, stateDir, sessionId } = await closedThread((fake) => fake.working(WRITER, true));
    later.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }, { id: WRITER, workingState: 'thinking' }];
    const h = await reopen(later, stateDir, sessionId);
    later.on(call, () => {
      if (passes) later.off(call);
      throw new Error('Request timed out');
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    await h.prompt(sessionId, 'And?');
    await untilRetried(t, () => (passes ? later.listeners.has(WRITER) : states(h, sessionId, WRITER).at(-1) === 'idle'), passes ? 'Writer to be followed' : 'the end of its work');
    await tick();
    const { state } = h.of(sessionId, 'subagent_update').at(-1)!;
    assert.deepEqual([state.state, state.error?.message], passes ? ['running', undefined] : ['idle', 'Lost sight of this agent. It may still be running.']);
  });
}
