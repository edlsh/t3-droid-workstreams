import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import type { SavedSession } from '../src/state.ts';
import { T3Turn } from '../src/t3-turn.ts';
import { FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

type Harness = ReturnType<typeof harness>;

const titles = (h: Harness, sessionId: string) => h.news(sessionId).map((n) => n.title);
const server = (name: string, more: Record<string, unknown>) => ({ name, source: 'user', serverType: 'http', isManaged: false, status: 'failed', ...more });

/** A thread in its first turn. */
async function working() {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();
  const send = (n: Record<string, unknown>) => fake.send(ORCHESTRATOR, n);
  const finish = (reason = 'completed') => {
    send({ type: 'agent_turn_completed', reason });
    fake.working(ORCHESTRATOR, false);
  };
  return { fake, h, sessionId, send, finish };
}

async function reopened(h: Harness, sessionId: string) {
  await h.bridge.shutdown();
  const again = harness(new FakeDroid(), h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  return again;
}

test('a problem between turns shows once, with the next prompt, also after a restart', async () => {
  const { h, sessionId, send, finish } = await working();
  finish();
  send({ type: 'mcp_auth_required', serverName: 'Linear', authUrl: 'https://example.com', message: '', state: '' });
  send({ type: 'mcp_auth_required', serverName: 'Linear', authUrl: 'https://example.com', message: '', state: '' });
  await tick();
  assert.deepEqual(titles(h, sessionId), []);

  const again = await reopened(h, sessionId);
  assert.deepEqual(titles(again, sessionId), []);
  await again.prompt(sessionId, 'Go on');
  await until(() => titles(again, sessionId).length > 0, 'the notice');
  await again.prompt(sessionId, 'Go on');
  await tick();
  assert.deepEqual(titles(again, sessionId), ['Sign in to Linear']);
  assert.match(again.news(sessionId)[0]!.description, /droid mcp auth Linear$/);
  await again.bridge.shutdown();
});

test('a problem between turns shows also with a message that does not go out', async () => {
  const { fake, h, sessionId, send, finish } = await working();
  finish();
  send({ type: 'mcp_auth_required', serverName: 'Linear', authUrl: 'https://example.com', message: '', state: '' });
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('the daemon is busy');
  });
  await h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value: 'low' });
  await assert.rejects(h.prompt(sessionId, 'Go on'), /the daemon is busy/);
  await tick();
  assert.deepEqual(titles(h, sessionId), ['Sign in to Linear']);
});

test('a sign-in that is done before T3 could ask for it is not asked for', async () => {
  const { h, sessionId, send, finish } = await working();
  finish();
  send({ type: 'mcp_auth_required', serverName: 'Linear', authUrl: 'https://example.com', message: '', state: '' });
  send({ type: 'mcp_auth_completed', serverName: 'Linear', outcome: 'success', message: '' });
  await h.prompt(sessionId, 'Go on');
  await tick();
  assert.deepEqual(titles(h, sessionId), []);
});

test('only a sign-in that ran out is worth a warning, and one is enough', async () => {
  const { h, sessionId, send } = await working();
  const servers = [server('Never used', { requiresAuth: true, hasAuthTokens: false }), server('Ran out', { requiresAuth: true, hasAuthTokens: true }), server('Broken', { error: 'not found' })];
  for (let i = 0; i < 3; i++) send({ type: 'mcp_status_changed', servers, summary: {} });
  await until(() => titles(h, sessionId).length > 0, 'the notice');
  assert.deepEqual(titles(h, sessionId), ['Sign in to Ran out']);
  assert.match(h.news(sessionId)[0]!.description, /droid mcp auth "Ran out"$/);
});

test('retries show once in a turn', async () => {
  const { h, sessionId, send, finish } = await working();
  for (let attempt = 1; attempt <= 4; attempt++) send({ type: 'llm_retry', attempt, reason: attempt === 1 ? 'overloaded' : 'network' });
  await tick();
  assert.deepEqual(titles(h, sessionId), ['The model is overloaded']);
  finish();
  await h.prompt(sessionId, 'Again');
  send({ type: 'llm_retry', attempt: 1, reason: 'something new' });
  await tick();
  assert.deepEqual(titles(h, sessionId), ['The model is overloaded', 'The model did not answer']);
});

test('an error that ends the turn shows there, and nowhere else', async () => {
  const { fake, h, sessionId, send, finish } = await working();
  send({ type: 'error', message: 'Could not connect to 127.0.0.1:9', errorType: 'Error', timestamp: '' });
  finish('model_provider_unreachable');
  await until(() => h.of(sessionId, 'state_update').at(-1)!.state === 'idle', 'the end');
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.error.message, 'Could not connect to 127.0.0.1:9');
  assert.deepEqual(titles(h, sessionId), []);

  // The orchestrator goes to work by itself.
  fake.working(ORCHESTRATOR, true);
  finish('model_provider_unavailable');
  await until(() => h.of(sessionId, 'state_update').filter((u) => u.state === 'idle').length === 2, 'the second end');
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.error.message, 'Droid stopped: model provider unavailable', 'an error belongs to one turn');
});

test('an error the turn got over still shows, before the turn ends', async () => {
  const { h, sessionId, send, finish } = await working();
  send({ type: 'error', message: 'A tool broke', errorType: 'Error', timestamp: '' });
  finish();
  await until(() => h.of(sessionId, 'state_update').at(-1)!.state === 'idle', 'the end');
  const kinds = h.of(sessionId).map((u) => u.sessionUpdate);
  assert.equal(h.news(sessionId)[0]!.description, 'A tool broke');
  assert.ok(kinds.indexOf('notice') < kinds.lastIndexOf('state_update'));
});

test('a failed /compact shows its error once, and leaves none for a later turn', async () => {
  const { fake, h, sessionId, send, finish } = await working();
  finish();
  const message = 'Nothing to compact.';
  fake.on('compact', () => {
    fake.working(ORCHESTRATOR, true);
    send({ type: 'error', message, errorType: 'Error', timestamp: '' });
    fake.working(ORCHESTRATOR, false);
    throw new Error(`RPC Error: ${message}`);
  });
  await h.prompt(sessionId, '/compact');
  await until(() => h.of(sessionId, 'state_update').at(-1)!.error !== undefined, 'the end');
  await tick();
  assert.equal(h.of(sessionId).filter((u) => JSON.stringify(u).includes(message)).length, 1);

  fake.working(ORCHESTRATOR, true);
  finish('max_turns');
  await tick();
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.error.message, 'Droid stopped: max turns');
});

test('an error before the one a turn fails with shows too', async () => {
  const { fake, h, sessionId, send, finish } = await working();
  finish();
  fake.on('compact', () => {
    send({ type: 'error', message: 'A hook broke', errorType: 'Error', timestamp: '' });
    throw new Error('Compaction failed');
  });
  await h.prompt(sessionId, '/compact');
  await until(() => h.of(sessionId, 'state_update').at(-1)!.error !== undefined, 'the end');
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.error.message, 'Compaction failed');
  assert.deepEqual(h.news(sessionId).map((n) => n.description), ['A hook broke']);
});

test("a message that a cancel threw away is mentioned in the next turn; an agent's is not", async () => {
  const { fake, h, sessionId, send, finish } = await working();
  let next = 0;
  fake.on('queueMessage', () => ({ requestId: `later-${++next}` }));
  await h.prompt(sessionId, 'And also the docs');
  const dropped = [{ requestId: 'later-1', text: 'And also the docs\n\n(hidden)' }, { requestId: 'from-an-agent', text: 'I am done' }];
  // Droid says so while it stops, before the turn is over.
  fake.on('interrupt', () => {
    send({ type: 'queued_messages_discarded', text: 'both', messages: dropped, drainedRequestIds: ['later-1', 'from-an-agent'] });
    send({ type: 'queued_messages_discarded', text: 'both', messages: dropped, drainedRequestIds: [] });
  });
  await h.agent.notify('session/cancel', { sessionId });
  await until(() => fake.calls.some((c) => c.name.startsWith('interrupt ')), 'the interrupt', 4000);
  finish('cancelled');
  await tick();
  assert.deepEqual(titles(h, sessionId), [], 'T3 has no turn for it');
  await h.prompt(sessionId, 'Go on');
  await tick();
  assert.deepEqual(titles(h, sessionId), ['Droid never got to your message']);
  assert.match(h.news(sessionId)[0]!.description, /And also the docs$/);
});

/** As Droid hands back one message: the copy is for clients that do not know the first. */
const handBack = (requestId: string, text: string, message?: string) => [
  { type: 'queued_message_handed_back', requestId, text, ...(message === undefined ? {} : { message }) },
  { type: 'queued_messages_discarded', requestId, text, messages: [{ requestId, text }], drainedRequestIds: [] },
];

for (const [order, arrange] of [
  ['before', (all: object[]) => all.toReversed()],
  ['after', (all: object[]) => all],
] as const)
  test(`a message that Droid hands back is mentioned once, with the reason, when the copy comes ${order} it`, async () => {
    const { fake, h, sessionId, send } = await working();
    fake.on('queueMessage', () => ({ requestId: 'r2' }));
    await h.prompt(sessionId, 'Second');
    for (const n of arrange(handBack('r2', 'Second', 'The session is closing.'))) send(n as Record<string, unknown>);
    await tick();
    assert.deepEqual(titles(h, sessionId), ['Droid never got to your message']);
    assert.match(h.news(sessionId)[0]!.description, /^The session is closing\.[^]*Second$/);
  });

test("an agent's report that is handed back is not called the user's message", async () => {
  const { h, sessionId, send } = await working();
  for (const n of handBack('agent-report', 'Report of Writer: all done')) send(n);
  await tick();
  assert.deepEqual(titles(h, sessionId), []);
});

for (const [what, notification] of [
  ['handed back', handBack('r2', 'Second')[0]!],
  ['thrown away', { type: 'queued_messages_discarded', text: 'Second', messages: [{ requestId: 'r2', text: 'Second' }], drainedRequestIds: ['r2'] }],
] as const)
  test(`a message that is ${what} before Droid confirmed it is mentioned`, async () => {
    const { fake, h, sessionId, send } = await working();
    fake.on('queueMessage', () => {
      send(notification);
      return { requestId: 'r2' };
    });
    await h.prompt(sessionId, 'Second');
    await tick();
    assert.deepEqual(titles(h, sessionId), ['Droid never got to your message']);
  });

test('a new title reaches T3 at any time, and after a restart', async () => {
  const { h, sessionId, send, finish } = await working();
  finish();
  send({ type: 'session_title_updated', title: 'Better name' });
  await until(() => h.of(sessionId, 'session_info_update').length > 0, 'the title');
  assert.equal(h.of(sessionId, 'session_info_update')[0]!.title, 'Better name');
  await h.bridge.shutdown();

  const fake = new FakeDroid();
  fake.listed = [{ id: ORCHESTRATOR, title: 'Renamed in the app', cwd: '/work', settings: {}, tags: [], agents: [], modifiedTime: new Date(5000) }];
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  assert.deepEqual(again.of(sessionId, 'session_info_update').map((u) => [u.title, u.updatedAt]), [['Renamed in the app', '1970-01-01T00:00:05.000Z']]);
  await again.bridge.shutdown();
});

/** A thread whose orchestrator still has the limits of a Plan T3 no longer asks for, and Droid will not lift them. */
async function stuckInPlan() {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();
  fake.working(ORCHESTRATOR, false);
  await h.agent.request('session/set_config_option', { sessionId, configId: 'collaboration_mode', type: 'id', value: 'plan' });
  await h.bridge.shutdown();
  fake.on('updateSettings', () => {
    throw new Error('daemon is busy');
  });
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  const signIn = () => fake.send(ORCHESTRATOR, { type: 'mcp_auth_required', serverName: 'Linear', authUrl: 'https://example.com', message: '', state: '' });
  return { fake, h: again, sessionId, signIn };
}

test('a command that cannot run ends its turn, so a notice after it waits for the next one', async () => {
  const { fake, h, sessionId, signIn } = await stuckInPlan();
  const ends = () => h.of(sessionId, 'state_update').filter((u) => /daemon is busy/.test(u.error?.message));
  await assert.rejects(h.prompt(sessionId, '/tell Writer Hi'), /daemon is busy/);
  await assert.rejects(h.prompt(sessionId, '/tell Writer Hi'), /daemon is busy/);
  await until(() => ends().length === 2, 'the end of both turns');
  signIn();
  await tick();
  assert.deepEqual(titles(h, sessionId), []);
  fake.off('updateSettings');
  await h.prompt(sessionId, 'Go on');
  await until(() => titles(h, sessionId).length > 1, 'the notices');
  assert.deepEqual(titles(h, sessionId), ['Sign in to Linear', 'Plan is off']);
  await h.bridge.shutdown();
});

test('a command that cannot run says why while the orchestrator works, whose turn goes on', async () => {
  const { fake, h, sessionId } = await stuckInPlan();
  fake.working(ORCHESTRATOR, true);
  await assert.rejects(h.prompt(sessionId, '/tell Writer Hi'), /daemon is busy/);
  const [refused, now] = h.of(sessionId, 'state_update').slice(-2);
  assert.match(String(refused!.error?.message), /daemon is busy.*your message was not sent/);
  assert.equal(now!.state, 'running');
  await h.bridge.shutdown();
});

/** T3's turn on a clock the test moves, and what T3 got. */
function onClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const got: string[] = [];
  const saved = {} as SavedSession;
  const turn = new T3Turn(saved, { send: (u) => got.push(u.sessionUpdate === 'notice' ? (u as { title: string }).title : u.sessionUpdate), save: () => {} });
  const notice = (title: string) => turn.pass({ sessionUpdate: 'notice', severity: 'warning', title });
  const state = (state: string) => turn.pass({ sessionUpdate: 'state_update', state } as SessionUpdate);
  return { turn, got, saved, notice, state, pass: (ms: number) => t.mock.timers.tick(ms) };
}

test('when Droid goes to work by itself, a notice waits until T3 surely opened its turn', (t) => {
  const { turn, got, notice, state, pass } = onClock(t);
  turn.prompted();
  state('idle');
  state('running');
  notice('Early');
  pass(4000);
  assert.deepEqual(got, ['state_update', 'state_update']);
  pass(1000);
  assert.deepEqual(got.slice(2), ['Early']);
  notice('Late');
  assert.deepEqual(got.slice(2), ['Early', 'Late']);
});

test('a notice that waited through a short turn shows in the next one', (t) => {
  const { turn, got, saved, notice, state, pass } = onClock(t);
  turn.prompted();
  state('idle');
  state('running');
  notice('Short');
  state('idle');
  pass(10_000);
  assert.deepEqual([got.includes('Short'), saved.notices?.length], [false, 1]);
  turn.prompted();
  assert.deepEqual([got.at(-1), saved.notices?.length], ['Short', 0]);
});

test('a notice that waits for the next message shows only when that is settled, or after a while', (t) => {
  const { turn, got, notice, pass } = onClock(t);
  notice('One');
  notice('Wrong by then');
  turn.prompted(true);
  assert.deepEqual(got, []);
  turn.withdraw('Wrong by then');
  turn.settled();
  assert.deepEqual(got, ['One']);
  // A message sent into a turn that T3 has open already.
  turn.prompted(true);
  notice('Two');
  assert.deepEqual(got, ['One', 'Two']);
  turn.close();
  notice('Three');
  turn.prompted(true);
  pass(5000);
  assert.deepEqual(got, ['One', 'Two', 'Three']);
});

test('after Stop T3 ignores what Droid does by itself, so a notice waits for the next prompt', (t) => {
  const { turn, got, notice, state, pass } = onClock(t);
  turn.prompted();
  turn.stopped();
  state('idle');
  state('running');
  notice('After Stop');
  pass(10_000);
  assert.ok(!got.includes('After Stop'));
  turn.prompted();
  assert.equal(got.at(-1), 'After Stop');
});

test('a problem that comes back while its notice waits is told once', (t) => {
  const { turn, got, notice } = onClock(t);
  notice('Same');
  notice('Same');
  notice('Other');
  turn.prompted();
  assert.deepEqual(got, ['Same', 'Other']);
});
