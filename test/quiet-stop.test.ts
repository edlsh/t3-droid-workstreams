import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const EDITOR = '22222222-2222-4222-8222-222222222222';
const LATE = '33333333-3333-4333-8333-333333333333';
const STAYS = async () => ({ action: 'decline' });

const listed = (...agents: string[]) => [
  { id: ORCHESTRATOR, cwd: '/work', settings: {}, agents: agents.map((id) => ({ id, title: 'Agent', modifiedTime: new Date() })), modifiedTime: new Date() },
];
const command = (fake: FakeDroid, id: string) => fake.toolCall(id, `command-${id}`, 'Execute', { command: 'sleep 60' });
const commandFails = (fake: FakeDroid, id: string) => fake.send(id, { type: 'tool_result', toolUseId: `command-${id}`, content: 'Error: Tool execution cancelled by user', isError: true });
/** The same as `command` and `commandFails`, as Droid keeps them. */
const calls = (id: string, seq: number) => ({ id: `call-${id}`, role: 'assistant', seq, content: [{ type: 'tool_use', id, name: 'Execute', input: { command: 'rm -r build' } }] });
const results = (id: string, seq: number) => ({ id: `result-${id}`, role: 'user', visibility: 'llm_only', seq, content: [{ type: 'tool_result', toolUseId: id, content: 'Error: Tool execution cancelled by user', isError: true }] });
const turnEnds = (fake: FakeDroid, id: string) => {
  fake.send(id, { type: 'agent_turn_completed', reason: 'cancelled', tokenUsage: {} });
  fake.working(id, false);
};

/** An orchestrator and two agents, each in the middle of a command. */
async function atWork() {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();
  fake.working(ORCHESTRATOR, true);
  for (const id of [AGENT, EDITOR]) {
    fake.spawn(id, id === AGENT ? 'Writer' : 'Editor');
    await until(() => fake.listeners.has(id), 'the agent');
    await tick();
    fake.working(id, true);
    command(fake, id);
  }
  command(fake, ORCHESTRATOR);
  fake.listed = listed(AGENT, EDITOR);
  fake.opened = [ORCHESTRATOR, AGENT, EDITOR].map((id) => ({ id, workingState: 'executing_tool' }));
  h.onAsk(STAYS);
  await tick();
  const interrupted = (id: string) => void (fake.opened.find((s) => s.id === id)!.workingState = 'idle');
  fake.on('sessions.interrupt', (id: string) => {
    interrupted(id);
    commandFails(fake, id);
    turnEnds(fake, id);
  });
  const close = () => h.agent.request('session/close', { sessionId });
  return { fake, h, sessionId, interrupted, close };
}
type AtWork = Awaited<ReturnType<typeof atWork>>;

const orchestratorEnds = async ({ fake, interrupted }: AtWork) => {
  interrupted(ORCHESTRATOR);
  fake.working(ORCHESTRATOR, false);
  await tick();
};

const cases: Record<string, (thread: AtWork) => Promise<void> | void> = {
  'the orchestrator and two agents work': () => {},
  "an agent's command ends after its turn": ({ fake, interrupted }) => {
    fake.on('sessions.interrupt', (id: string) => {
      interrupted(id);
      turnEnds(fake, id);
      commandFails(fake, id);
    });
  },
  'an agent starts meanwhile': ({ fake, interrupted }) => {
    fake.on('sessions.interrupt', (id: string) => {
      interrupted(id);
      if (id === ORCHESTRATOR) {
        fake.spawn(LATE, 'Late');
        fake.listed = listed(AGENT, EDITOR, LATE);
        fake.opened.push({ id: LATE, workingState: 'thinking' });
      }
      turnEnds(fake, id);
    });
  },
  'the orchestrator left a command running after its turn': orchestratorEnds,
  'only agents work': async (thread) => {
    commandFails(thread.fake, ORCHESTRATOR);
    await orchestratorEnds(thread);
  },
};

for (const [when, arrange] of Object.entries(cases)) {
  test(`T3 hears nothing between Stop and the reply when ${when}`, async () => {
    const thread = await atWork();
    await arrange(thread);
    const before = thread.h.seen.length;
    await thread.close();
    await tick();
    assert.deepEqual(thread.h.seen.slice(before).map((s) => s.update), []);
    assert.ok(thread.fake.opened.every((s) => s.workingState === 'idle'));
  });
}

test('T3 hears nothing either while the bridge asks whether this is Stop', async () => {
  const { fake, h, close } = await atWork();
  await tick();
  const before = h.seen.length;
  h.onAsk(async () => {
    commandFails(fake, ORCHESTRATOR);
    await tick();
    return { action: 'decline' };
  });
  await close();
  assert.deepEqual(h.seen.slice(before).map((s) => s.update), []);
});

test('a question that comes up during Stop opens no card', async () => {
  const { fake, h, interrupted, close } = await atWork();
  fake.on('sessions.interrupt', (id: string) => {
    if (id === AGENT) fake.ask(id, [{ index: 1, topic: 'Word', question: 'Which word?', options: ['a', 'b'] }]);
    interrupted(id);
  });
  await close();
  await tick();
  assert.equal(h.asked.length, 1, 'only the one that tells Stop from quitting');
});

test('after a Stop that failed T3 gets all it missed, and hears about the thread again', async () => {
  const { fake, h, sessionId, close } = await atWork();
  fake.on('sessions.listOpened', () => {
    if (fake.opened.some((s) => s.workingState !== 'idle')) return fake.opened;
    throw new Error('the daemon is busy');
  });
  await assert.rejects(close(), /busy/);
  const rows = (id: string) => h.of(id, 'tool_call_update').filter((u) => u.toolCallId.startsWith('command-')).map((u) => u.status);
  await until(() => h.of(sessionId, 'state_update').at(-1)!.state === 'idle', 'the end of the turn');
  for (const id of [sessionId, AGENT, EDITOR]) assert.deepEqual(rows(id), ['in_progress', 'failed']);
  fake.working(ORCHESTRATOR, true);
  await until(() => h.of(sessionId, 'state_update').at(-1)!.state === 'running', 'the next turn');
});

/** Stops the workstream at work, and opens the thread again. */
async function stopped(thread: AtWork, ...more: string[]) {
  await thread.close();
  return reopened(thread, ...more);
}

/** Opens the thread in the next bridge, as T3 does. */
async function reopened({ fake, h, sessionId }: AtWork, ...more: string[]) {
  await h.bridge.shutdown();
  const next = new FakeDroid();
  next.listed = listed(AGENT, EDITOR, ...more);
  next.history = fake.history;
  const again = harness(next, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  return { again, next };
}

test('opening the thread after Stop starts nothing in T3, and the next message brings what Stop held back once', async () => {
  const thread = await atWork();
  const { fake, h, sessionId } = thread;
  const said = { id: 'last-words', role: 'assistant', seq: 9, createdAt: Date.now(), content: [{ type: 'text', text: 'Almost done.' }] };
  fake.history.set(ORCHESTRATOR, [said]);
  fake.on('sessions.interrupt', (id: string) => {
    fake.opened.find((s) => s.id === id)!.workingState = 'idle';
    if (id === ORCHESTRATOR) fake.send(id, { type: 'create_message', message: said });
    turnEnds(fake, id);
  });
  const { again } = await stopped(thread);
  await tick();
  assert.deepEqual(h.texts(sessionId), []);
  assert.deepEqual(again.of(sessionId).filter((u) => u.sessionUpdate !== 'available_commands_update' && u.sessionUpdate !== 'usage_update'), []);
  await again.prompt(sessionId, 'Go on');
  await tick();
  assert.deepEqual(again.texts(sessionId), ['Almost done.']);
});

test('a command that Droid began and ended during Stop shows with the next message, and one T3 knows does not come back', async () => {
  const thread = await atWork();
  const { fake, sessionId } = thread;
  const known = `command-${ORCHESTRATOR}`;
  fake.send(ORCHESTRATOR, { type: 'create_message', message: calls(known, 4) });
  fake.on('sessions.interrupt', (id: string) => {
    thread.interrupted(id);
    if (id !== ORCHESTRATOR) return;
    commandFails(fake, id);
    fake.toolCall(id, 'late', 'Execute', { command: 'rm -r build' }, 'Error: Tool execution cancelled by user', true);
  });
  fake.history.set(ORCHESTRATOR, [calls(known, 4), results(known, 5), calls('late', 6), results('late', 7)]);
  const { again } = await stopped(thread);
  await again.prompt(sessionId, 'Go on');
  await tick();
  assert.deepEqual(again.of(sessionId, 'tool_call_update').map((u) => [u.toolCallId, u.status]), [['late', 'in_progress'], ['late', 'failed']]);
});

test('a result that comes while T3 quits shows with the next message', async () => {
  const thread = await atWork();
  const { fake, h, sessionId, close } = thread;
  const known = `command-${ORCHESTRATOR}`;
  fake.send(ORCHESTRATOR, { type: 'create_message', message: calls(known, 4) });
  const asked = h.asked.length;
  h.onAsk(() => new Promise<never>(() => {}));
  void close().catch(() => {});
  await until(() => h.asked.length > asked, 'the bridge to ask whether T3 stays');
  commandFails(fake, ORCHESTRATOR);
  await tick();
  h.disconnect();
  fake.history.set(ORCHESTRATOR, [calls(known, 4), results(known, 5)]);
  const { again } = await reopened(thread);
  await again.prompt(sessionId, 'Go on');
  await tick();
  assert.deepEqual(again.of(sessionId, 'tool_call_update').map((u) => [u.toolCallId, u.status]), [[known, 'failed']]);
});

test('what an agent did shows with the next message when the bridge was reading it during Stop', async () => {
  const thread = await atWork();
  const { fake, h, sessionId } = thread;
  const reading = Promise.withResolvers<void>();
  const did = [
    { id: LATE, role: 'user', seq: 1, createdAt: Date.now(), sender: { kind: 'orchestrator' }, content: [{ type: 'text', text: 'Do Late' }] },
    { id: 'half', role: 'assistant', seq: 2, createdAt: Date.now(), content: [{ type: 'text', text: 'Half of it is written.' }] },
  ];
  let reads = 0;
  fake.on('sessions.getMessages', async (id: string) => {
    if (id !== LATE) return [];
    reads += 1;
    await reading.promise;
    return [...did].reverse();
  });
  fake.spawn(LATE, 'Late');
  fake.opened.push({ id: LATE, workingState: 'thinking' });
  await until(() => reads === 1, 'the reading');
  fake.on('sessions.interrupt', async (id: string) => {
    thread.interrupted(id);
    reading.resolve();
    await tick();
  });
  fake.history.set(LATE, did);
  const { again } = await stopped(thread, LATE);
  await again.prompt(sessionId, 'Go on');
  await until(() => again.texts(LATE).length > 0, 'the steps of the agent');
  assert.deepEqual([...h.texts(LATE), ...again.texts(LATE)], ['Half of it is written.']);
});

test('the status file says that the agents are stopped, also once their last steps were read', async () => {
  const thread = await atWork();
  const { fake, h, sessionId } = thread;
  fake.on('sessions.interrupt', (id: string) => {
    fake.opened.find((s) => s.id === id)!.workingState = 'idle';
    // Nothing is heard of the other one.
    if (id === AGENT) turnEnds(fake, id);
  });
  const interruption = { role: 'user', seq: 7, visibility: 'llm_only', createdAt: Date.now(), content: [{ type: 'text', text: 'Request interrupted by user' }] };
  for (const id of [AGENT, EDITOR]) fake.history.set(id, [{ ...interruption, id: `interruption-${id}` }]);
  const { again, next } = await stopped(thread);
  const states = (of: typeof h) => of.status(sessionId).agents.map((a: any) => a.state);
  assert.deepEqual(states(h), ['stopped', 'stopped']);
  await again.prompt(sessionId, 'Go on');
  await until(() => again.of(AGENT, 'session_message').length > 0 && again.of(EDITOR, 'session_message').length > 0, 'both agents');
  await tick();
  await again.bridge.shutdown();
  assert.deepEqual(states(again), ['stopped', 'stopped']);
  assert.ok(next.calls.length > 0);
});
