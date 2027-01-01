import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const OTHER = '11111111-2222-4333-8444-555555555555';
/** What T3 does with a form it cannot show, as long as it stays. */
const DECLINES = async () => ({ action: 'decline' });
const NEVER = () => new Promise<never>(() => {});

/** A workstream at work, in a daemon that also runs somebody else's session. */
async function working() {
  const fake = new FakeDroid();
  const { h, sessionId } = await openThread(fake);
  await h.prompt(sessionId, 'Go');
  fake.listed = [{ id: ORCHESTRATOR, cwd: '/work', settings: {}, agents: [{ id: AGENT, title: 'Writer', modifiedTime: new Date() }], modifiedTime: new Date() }];
  fake.opened = [ORCHESTRATOR, AGENT, OTHER].map((id) => ({ id, workingState: 'thinking' }));
  const stopped: string[] = [];
  fake.on('sessions.interrupt', (id: string) => {
    stopped.push(id);
    fake.opened.find((s) => s.id === id)!.workingState = 'idle';
  });
  const close = () => h.agent.request('session/close', { sessionId });
  return { fake, h, sessionId, stopped, close };
}

test('Stop has stopped the orchestrator and its agents by the time T3 hears back', async () => {
  const { h, stopped, close } = await working();
  h.onAsk(DECLINES);
  await close();
  assert.deepEqual(stopped, [ORCHESTRATOR, AGENT]);
});

test('quitting T3 stops nothing, whether the connection ends before or after the reply', async () => {
  const before = await working();
  before.h.onAsk(NEVER);
  void before.close().catch(() => {});
  await until(() => before.h.asked.length > 0, 'the question to T3');
  before.h.disconnect();

  const after = await working();
  after.h.onAsk(NEVER);
  await after.close();
  after.h.disconnect();

  await sleep(2300);
  assert.deepEqual([before.stopped, after.stopped], [[], []]);
});

test('ending the process while it is still unclear stops nothing', async () => {
  const { h, stopped, close } = await working();
  h.onAsk(NEVER);
  await close();
  await h.bridge.shutdown();
  await sleep(2300);
  assert.deepEqual(stopped, []);
});

test('a T3 that stays but does not answer in time still gets its Stop', async () => {
  const { h, stopped, close } = await working();
  let withdrawn = false;
  h.onAsk((_request, signal) => {
    signal.addEventListener('abort', () => (withdrawn = true));
    return NEVER();
  });
  await close();
  assert.deepEqual(stopped, [], 'T3 gets its reply first, or it could not go on to quit');
  await until(() => stopped.length === 2, 'the stop', 4000);
  await until(() => withdrawn, 'the question to be taken back');
});

test('a cancel does not show that T3 stays, since it cancels everything when it quits', async () => {
  const { h, stopped, close } = await working();
  h.onAsk(async () => ({ action: 'cancel' }));
  await close();
  h.disconnect();
  await sleep(2300);
  assert.deepEqual(stopped, []);
});

test('an agent that starts while its orchestrator is stopped is stopped as well', async () => {
  const { fake, h, stopped, close } = await working();
  h.onAsk(DECLINES);
  const late = '99999999-2222-4333-8444-555555555555';
  fake.on('sessions.interrupt', (id: string) => {
    stopped.push(id);
    fake.opened.find((s) => s.id === id)!.workingState = 'idle';
    if (id !== ORCHESTRATOR) return;
    fake.listed[0].agents.push({ id: late, title: 'Late', modifiedTime: new Date() });
    fake.opened.push({ id: late, workingState: 'thinking' });
  });
  await close();
  assert.ok(stopped.includes(late));
});

test('a Stop that failed says so, and can be tried again', async () => {
  const { fake, h, sessionId, stopped, close } = await working();
  h.onAsk(DECLINES);
  const { opened } = fake;
  fake.on('sessions.listOpened', () => {
    throw new Error('the daemon is busy');
  });
  await assert.rejects(close(), /busy/);
  fake.off('sessions.listOpened').opened = opened;
  await close();
  assert.deepEqual(new Set(stopped), new Set([ORCHESTRATOR, AGENT]));
  assert.equal(h.status(sessionId).attached, false);
});

test('a thread that was opened again meanwhile is left alone', async () => {
  const { h, sessionId, stopped, close } = await working();
  h.onAsk(NEVER);
  await close();
  await h.agent.request('session/resume', { sessionId, cwd: '/work' });
  await sleep(2300);
  assert.deepEqual(stopped, []);
});

async function surveying() {
  const thread = await working();
  const { fake, h, close } = thread;
  h.onAsk(DECLINES);
  const survey = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  fake.on('sessions.listOpened', async () => {
    fake.off('sessions.listOpened');
    started.resolve();
    await survey.promise;
    return fake.opened;
  });
  const closed = close();
  await started.promise;
  return { ...thread, closed, finish: survey.resolve };
}

test('an expired Stop cannot interrupt a later prompt when its survey finishes', async () => {
  const { h, sessionId, stopped, closed, finish } = await surveying();
  await assert.rejects(closed, /did not stop in time/);
  await h.prompt(sessionId, 'New work');
  finish();
  await tick();
  assert.deepEqual(stopped, []);
});

test('a resume during confirmed Stop leaves a usable replacement session', async () => {
  const { h, sessionId, closed, finish } = await surveying();
  const resumed = h.agent.request('session/resume', { sessionId, cwd: '/work' });
  await tick();
  finish();
  await Promise.all([closed, resumed]);
  await h.prompt(sessionId, 'New work');
});

test('a prompt during confirmed Stop is refused before delivery', async () => {
  const { fake, h, sessionId, closed, finish } = await surveying();
  try {
    await assert.rejects(h.prompt(sessionId, 'New work'), /stopping/i);
    assert.equal(fake.calls.filter((c) => c.name === `queueMessage ${ORCHESTRATOR}`).length, 1);
  } finally {
    finish();
    await closed;
  }
});

test('a prompt waits for the user to retry after an outstanding interrupt settles', async (t) => {
  const { fake, h, sessionId, close } = await working();
  h.onAsk(DECLINES);
  const interrupt = Promise.withResolvers<void>();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  fake.on('sessions.interrupt', (id: string) => {
    if (id === ORCHESTRATOR) return interrupt.promise;
    t.mock.timers.tick(10_000);
  });
  await assert.rejects(close(), /did not stop in time/);
  try {
    await assert.rejects(h.prompt(sessionId, 'Too soon'), /stopping/i);
  } finally {
    interrupt.resolve();
  }
  await tick();
  await h.prompt(sessionId, 'Try again');
});

test('closing a thread that never started a workstream asks T3 nothing', async () => {
  const { h, sessionId } = await openThread();
  await h.agent.request('session/close', { sessionId });
  assert.deepEqual(h.asked, []);
});

/** Where a first message can be when T3 closes the thread, by the call it waits for. */
const STEPS = ['start', 'queueMessage'] as const;

/** A thread whose first message waits at a step until the test lets it go on. */
async function starting(step: (typeof STEPS)[number]) {
  const fake = new FakeDroid();
  const { h, sessionId } = await openThread(fake);
  const { promise: held, resolve: goOn } = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const orchestrator = { id: ORCHESTRATOR, workingState: 'idle' };
  const state = { messages: 0, interrupted: false };
  fake.listed = [{ id: ORCHESTRATOR, cwd: '/work', settings: {}, agents: [], modifiedTime: new Date() }];
  fake.opened = [orchestrator];
  const archived = () => fake.calls.some((c) => c.name === `archive ${ORCHESTRATOR}`);
  const wait = async () => (reached.resolve(), held);
  if (step === 'start') fake.beforeStart = wait;
  fake.on('queueMessage', async () => {
    if (step === 'queueMessage') await wait();
    state.messages += 1;
    return { requestId: 'first' };
  });
  // Droid has the message but still calls the session idle.
  fake.on('sessions.interrupt', () => void (state.interrupted ||= state.messages > 0));
  const prompt = h.prompt(sessionId, 'Go').catch(() => {});
  await reached.promise;
  const close = () => h.agent.request('session/close', { sessionId });
  return { h, sessionId, state, archived, goOn, prompt, close };
}

for (const how of ['Stop', 'deleting the thread']) {
  test(`${how} does not wait for Droid to start the workstream, which is put away once it is there`, async () => {
    const { h, sessionId, state, archived, goOn, prompt, close } = await starting('start');
    h.onAsk(DECLINES);
    await (how === 'Stop' ? close() : h.agent.request('session/delete', { sessionId }));
    await prompt;
    goOn();
    await until(archived, 'the archive');
    assert.equal(state.messages, 0);
    if (how !== 'Stop') assert.equal(existsSync(join(h.stateDir, `${sessionId}.json`)), false);
  });
}

test('Stop while Droid takes the first message leaves nothing at work', async () => {
  const { h, state, goOn, prompt, close } = await starting('queueMessage');
  h.onAsk(DECLINES);
  const closed = close();
  await until(() => h.asked.length > 0, 'the question to T3');
  await sleep(20);
  goOn();
  await Promise.all([closed, prompt]);
  assert.deepEqual(state, { messages: 1, interrupted: true });
});

for (const step of STEPS) {
  test(`quitting T3 while the first message waits for ${step} still sends it`, async () => {
    const { h, state, goOn, close } = await starting(step);
    h.onAsk(NEVER);
    void close().catch(() => {});
    await until(() => h.asked.length > 0, 'the question to T3');
    h.disconnect();
    const gone = h.bridge.shutdown();
    await sleep(20);
    goOn();
    await gone;
    assert.deepEqual(state, { messages: 1, interrupted: false });
  });
}

test('a first message waits until it is clear that T3 did not stop it', async () => {
  const { h, state, goOn, prompt, close } = await starting('start');
  h.onAsk(NEVER);
  await close();
  goOn();
  await prompt;
  assert.equal(state.messages, 0);
});

test('a first message does not go out when T3 opens the stopped thread again at once', async () => {
  const { h, sessionId, state, goOn, prompt, close } = await starting('start');
  h.onAsk(NEVER);
  await close();
  await h.agent.request('session/resume', { sessionId, cwd: '/work' });
  goOn();
  await prompt;
  assert.equal(state.messages, 0);
});

for (const [how, refuse, reason] of [
  ['fails', () => Promise.reject(new Error('Request timed out')), /Request timed out/],
  ['gets no answer', NEVER, /did not stop in time/],
] as const) {
  for (const state of ['thinking', 'idle']) {
    test(`when interrupting an orchestrator that Droid calls ${state} ${how}, its agent is stopped and T3 hears of the failure`, async (t) => {
      const { fake, h, stopped, close } = await working();
      h.onAsk(DECLINES);
      // Droid also says idle when it has the message but did not begin with it.
      fake.opened[0]!.workingState = state;
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      fake.on('sessions.interrupt', (id: string) => {
        if (id === ORCHESTRATOR) return refuse();
        stopped.push(id);
        fake.opened.find((s) => s.id === id)!.workingState = 'idle';
        t.mock.timers.tick(10_000);
      });
      await assert.rejects(close(), reason);
      assert.deepEqual(stopped, [AGENT]);
    });
  }
}

test('Stop also stops a message that Droid holds since before the bridge was started again', async () => {
  const { fake, h, sessionId } = await working();
  await h.bridge.shutdown();
  // Droid calls the orchestrator idle until it begins with the message.
  const next = new FakeDroid();
  next.listed = fake.listed;
  next.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }];
  const again = harness(next, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  again.onAsk(DECLINES);
  await again.agent.request('session/close', { sessionId });
  assert.deepEqual(next.calls.filter((c) => c.name === 'sessions.interrupt').map((c) => c.args[0]), [ORCHESTRATOR]);
});

test('Stop tries again when Droid could not be reached once', async () => {
  const { fake, h, stopped, close } = await working();
  h.onAsk(DECLINES);
  let failed = false;
  fake.on('sessions.interrupt', (id: string) => {
    if (id === ORCHESTRATOR && !failed) {
      failed = true;
      throw new Error('Request timed out');
    }
    stopped.push(id);
    fake.opened.find((s) => s.id === id)!.workingState = 'idle';
  });
  await close();
  assert.deepEqual(new Set(stopped), new Set([ORCHESTRATOR, AGENT]));
});

test('Stop leaves no session that Droid would set going again when a background command ends', async () => {
  const { fake, h, close } = await working();
  h.onAsk(DECLINES);
  fake.on('sessions.interrupt', (id: string) => {
    const session = fake.opened.find((s) => s.id === id)!;
    session.workingState = 'idle';
    session.activity = 'awaiting_background_work';
  });
  await close();
  assert.deepEqual(fake.opened.map((s) => s.id), [OTHER]);
});

for (const recipient of [ORCHESTRATOR, AGENT])
  test(`Stop reaches everyone even when the ${recipient === AGENT ? 'agent' : 'orchestrator'} never confirms a message`, async () => {
    const { fake, h, sessionId, stopped, close } = await working();
    h.onAsk(DECLINES);
    fake.spawn(AGENT, 'Writer');
    await until(() => fake.listeners.has(AGENT), 'the agent');
    const started = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<{ requestId: string }>();
    fake.on(`queueMessage ${recipient}`, () => {
      started.resolve();
      return receipt.promise;
    });
    const send = h.prompt(sessionId, recipient === AGENT ? '/tell Writer More' : 'More').catch(() => {});
    await started.promise;
    const closing = close();
    try {
      await until(() => stopped.includes(ORCHESTRATOR) && stopped.includes(AGENT), 'interrupt both sessions', 2000);
      assert.ok(!stopped.includes(OTHER));
    } finally {
      receipt.resolve({ requestId: 'late' });
      await Promise.all([closing, send]);
    }
  });

test('Stop waits until Droid has a message to an agent, and then stops that agent', async () => {
  const { fake, h, sessionId, stopped, close } = await working();
  h.onAsk(DECLINES);
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  for (const s of fake.opened) s.workingState = 'idle';
  const { promise: taken, resolve: take } = Promise.withResolvers<{ requestId: string }>();
  let asked = false;
  fake.on(`queueMessage ${AGENT}`, () => ((asked = true), taken));
  const told = h.prompt(sessionId, '/tell Writer Do more').catch(() => {});
  await until(() => asked, 'the message');
  const closed = close();
  await sleep(50);
  assert.ok(!stopped.includes(AGENT));
  take({ requestId: 'told' });
  await Promise.all([closed, told]);
  assert.ok(stopped.includes(AGENT));
});

test('the bridge does not end in the middle of a Stop that only showed after the reply', async () => {
  const { fake, h, close } = await working();
  h.onAsk(NEVER);
  const { promise: held, resolve: goOn } = Promise.withResolvers<void>();
  let begun = false;
  fake.on('sessions.interrupt', async (id: string) => {
    begun = true;
    await held;
    fake.opened.find((s) => s.id === id)!.workingState = 'idle';
  });
  await close();
  await until(() => begun, 'the stop', 4000);
  let ended = false;
  const over = h.bridge.shutdown().then(() => (ended = true));
  await sleep(50);
  assert.equal(ended, false);
  goOn();
  await over;
});

test('a message that Droid is taking is stopped before its thread is deleted', async () => {
  const { fake, h, sessionId } = await working();
  for (const s of fake.opened) s.workingState = 'idle';
  const order: string[] = [];
  const { promise: held, resolve: goOn } = Promise.withResolvers<void>();
  let asked = false;
  fake.on('queueMessage', async () => {
    asked = true;
    await held;
    order.push('message');
    return { requestId: 'more' };
  });
  fake.on('sessions.interrupt', () => void order.push('interrupt'));
  fake.on('sessions.archive', () => void order.push('archive'));
  const prompt = h.prompt(sessionId, 'More').catch(() => {});
  await until(() => asked, 'the message');
  const deleted = h.agent.request('session/delete', { sessionId });
  await sleep(50);
  goOn();
  await Promise.all([deleted, prompt]);
  assert.deepEqual(order.slice(0, 3), ['message', 'interrupt', 'archive']);
});

test('a prompt that is cancelled before Droid began with it ends, also when Droid cannot be reached', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.on('interrupt', () => {
    throw new Error('Request timed out');
  });
  await h.agent.notify('session/cancel', { sessionId });
  await tick();
  const last = h.of(sessionId, 'state_update').at(-1)!;
  assert.deepEqual([last.state, last.stopReason], ['idle', 'cancelled']);
});
