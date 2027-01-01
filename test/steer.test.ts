import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ConnectionError, DroidSession, JsonRpcRequestError } from '@factory/droid-sdk';
import type { BridgeOptions } from '../src/agent.ts';
import { DaemonError } from '../src/daemon.ts';
import { PLAN_TOOLS } from '../src/options.ts';
import { Store } from '../src/state.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

/** Longer than the bridge waits for the message that T3 cancelled for. */
const NO_MESSAGE_MS = 2300;

/** How T3's open prompt is answered when T3 cancels: its message may still be taken back. */
const cancelledFirst = (answer: Promise<unknown>) => assert.rejects(answer, { code: -32800 });

/** Sends messages in T3's order: the next one goes out once its turn is over and the one before is answered. */
function sender({ h, sessionId }: Awaited<ReturnType<typeof openThread>>) {
  let answered: Promise<unknown> = Promise.resolve();
  const states = () => h.of(sessionId, 'state_update').map((u) => u.stopReason ?? u.state);
  const send = (text: string) => {
    const answer = h.prompt(sessionId, text);
    answered = answer.catch(() => {});
    return answer;
  };
  const cancel = async () => {
    const before = states().length;
    await h.agent.notify('session/cancel', { sessionId });
    await until(() => states().slice(before).includes('cancelled'), 'the end of the turn');
  };
  const steer = async (text: string) => {
    await cancel();
    let isAnswered = false;
    void answered.then(() => (isAnswered = true));
    await until(() => isAnswered, 'the answer to the message before', 1000);
    return { answer: send(text) };
  };
  return { send, cancel, steer, states };
}

/** An orchestrator in the middle of a command, whose messages Droid takes in when the test says so. */
async function atWork(droid?: FakeDroid, options: Partial<BridgeOptions> = {}) {
  const opened = await openThread(droid, options);
  const { fake, h, sessionId } = opened;
  const { send, cancel, steer, states } = sender(opened);
  let messages = 0;
  fake.on('queueMessage', () => ({ requestId: `r${++messages}` }));
  await send('Go');
  fake.takePrompt('r1');
  fake.working(ORCHESTRATOR, true);
  fake.toolCall(ORCHESTRATOR, 'build', 'Execute', { command: 'make' });
  await tick();
  const built = () => fake.send(ORCHESTRATOR, { type: 'tool_result', toolUseId: 'build', content: 'built', isError: false });
  const says = (text: string) => fake.send(ORCHESTRATOR, { type: 'create_message', message: { id: `says-${text}`, role: 'assistant', content: [{ type: 'text', text }] } });
  const ends = () => {
    fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'completed', tokenUsage: {} });
    fake.working(ORCHESTRATOR, false);
  };
  const interrupts = () => fake.calls.filter((c) => /interrupt/.test(c.name)).length;
  const sent = () => sentTo(fake);
  const rows = () => h.of(sessionId, 'tool_call_update').filter((u) => u.toolCallId === 'build').map((u) => u.status);
  return { fake, h, sessionId, send, cancel, steer, built, says, ends, interrupts, sent, states, rows };
}

const sentTo = (fake: FakeDroid) => fake.calls.filter((c) => c.name === `queueMessage ${ORCHESTRATOR}`).map((c) => c.args[0]);

test('a message sent while Droid works reaches it without cutting off its step', async () => {
  const { h, fake, sessionId, cancel, built, says, ends, interrupts, sent, states, rows } = await atWork();
  await cancel();
  assert.deepEqual(states(), ['running', 'cancelled'], 'T3 sends the message only once its turn is over');
  await h.prompt(sessionId, 'And the docs');
  await tick();
  assert.deepEqual([sent(), rows()], [['Go', 'And the docs'], ['in_progress', 'in_progress']], 'T3 ended the row with its turn');
  built();
  fake.takePrompt('r2');
  says('Both done');
  ends();
  await sleep(NO_MESSAGE_MS);
  assert.equal(interrupts(), 0);
  assert.deepEqual(states(), ['running', 'cancelled', 'running', 'end_turn']);
  assert.deepEqual([rows().at(-1), h.texts(sessionId)], ['completed', ['Both done']]);
});

test('what Droid does between the cancel and the message shows in the turn of the message, in order', async () => {
  const { fake, h, sessionId, cancel, built, says, ends, states } = await atWork();
  await cancel();
  const before = h.seen.length;
  built();
  says('Built');
  fake.spawn(AGENT, 'Writer');
  ends();
  await tick();
  assert.deepEqual(h.seen.slice(before), [], 'T3 would open a turn of its own for it');
  await h.prompt(sessionId, 'And the docs');
  await tick();
  assert.deepEqual(h.texts(sessionId), ['Built']);
  assert.equal(states().at(-1), 'running', 'the end of the earlier work is not the end of this turn');
  fake.takePrompt('r2');
  fake.working(ORCHESTRATOR, true);
  says('Documented');
  ends();
  await tick();
  assert.deepEqual([h.texts(sessionId), states().at(-1)], [['Built', 'Documented'], 'end_turn']);
});

test('a cancel without a message stops Droid, and T3 gets what it missed with the next message', async () => {
  const { fake, h, sessionId, cancel, interrupts, states, rows } = await atWork();
  fake.on('interrupt', () => {
    fake.send(ORCHESTRATOR, { type: 'tool_result', toolUseId: 'build', content: 'Error: cancelled by user', isError: true });
    fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'cancelled', tokenUsage: {} });
    fake.working(ORCHESTRATOR, false);
  });
  await cancel();
  const before = h.seen.length;
  await until(() => interrupts() === 1, 'the interrupt', 4000);
  await tick();
  assert.deepEqual(h.seen.slice(before), []);
  await h.prompt(sessionId, 'Go on');
  fake.takePrompt('r2');
  fake.working(ORCHESTRATOR, true);
  await tick();
  assert.deepEqual([rows().at(-1), states().at(-1), interrupts()], ['failed', 'running', 1]);
});

test('Droid that goes to work by itself after a cancel shows again', async () => {
  const { fake, h, sessionId, cancel, interrupts, says, states } = await atWork();
  fake.on('interrupt', () => fake.working(ORCHESTRATOR, false));
  await cancel();
  await until(() => interrupts() === 1, 'the interrupt', 4000);
  await tick();
  fake.working(ORCHESTRATOR, true);
  says('An agent reported');
  await tick();
  assert.deepEqual([h.texts(sessionId), states().at(-1)], [['An agent reported'], 'running']);
});

test('a message sent during a compaction reaches Droid without cutting it off, and its turn goes on after that', async () => {
  const { fake, send, steer, ends, interrupts, says, sent, states } = await atWork();
  ends();
  let finish!: () => void;
  fake.on('compact', () => {
    fake.send(ORCHESTRATOR, { type: 'droid_working_state_changed', newState: 'compacting_conversation' });
    return new Promise<void>((resolve) => (finish = resolve));
  });
  // T3 holds messages back during a plain `/compact`, but not during this.
  const compacting = send('/compact keep the notes');
  await until(() => finish !== undefined, 'the compaction');
  await (await steer('And the docs')).answer;
  await sleep(NO_MESSAGE_MS);
  fake.working(ORCHESTRATOR, false);
  finish();
  await cancelledFirst(compacting);
  await tick();
  assert.deepEqual([sent(), interrupts(), states().at(-1)], [['Go', 'And the docs'], 0, 'running']);
  fake.takePrompt('r2');
  fake.working(ORCHESTRATOR, true);
  says('Documented');
  ends();
  await tick();
  assert.equal(states().at(-1), 'end_turn');
});

test('a command sent as a compaction ends does not leave the thread at work', async () => {
  const { fake, h, sessionId, send, steer, cancel, ends, states } = await atWork();
  ends();
  let finish!: () => void;
  fake.on('compact', () => {
    fake.working(ORCHESTRATOR, true);
    return new Promise<void>((resolve) => (finish = resolve));
  });
  const compacting = send('/compact');
  await until(() => finish !== undefined, 'the compaction');
  await cancel();
  fake.working(ORCHESTRATOR, false);
  finish();
  await cancelledFirst(compacting);
  await h.prompt(sessionId, '/agents');
  await tick();
  assert.deepEqual([h.texts(sessionId), states().at(-1)], [['This workstream has no agents yet.'], 'end_turn']);
});

/** A thread whose first message is on its way: Droid is slow to start the workstream, or to take a setting or the message. */
async function onItsWay(slow: 'start' | 'updateSettings' | 'queueMessage') {
  const opened = await openThread();
  const { fake, h, sessionId } = opened;
  const t3 = sender(opened);
  const slowly = Promise.withResolvers<void>();
  const isAt = () => fake.calls.some((c) => c.name.startsWith(slow));
  let n = 0;
  let starts = 0;
  fake.beforeStart = async () => {
    if (slow === 'start' && starts++ === 0) await slowly.promise;
    // Picked while the workstream starts, so the message waits until Droid has it.
    if (slow === 'updateSettings') await h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value: 'low' });
  };
  if (slow === 'updateSettings') fake.on('updateSettings', () => slowly.promise);
  if (slow === 'queueMessage') fake.on('queueMessage', async () => (n++ === 0 ? await slowly.promise : undefined, { requestId: `r${n}` }));
  const first = t3.send('One');
  await until(isAt, 'the slow part');
  return { ...opened, ...t3, first, goOn: () => slowly.resolve(), fail: (error: Error) => slowly.reject(error) };
}

for (const slow of ['start', 'updateSettings', 'queueMessage'] as const) {
  test(`messages in quick succession all reach Droid, in order and once, while ${slow} takes long`, async () => {
    const { fake, h, sessionId, steer, first, goOn, states } = await onItsWay(slow);
    await steer('Two');
    const { answer } = await steer('Three');
    await cancelledFirst(first);
    await sleep(NO_MESSAGE_MS);
    goOn();
    await answer;
    assert.deepEqual(sentTo(fake), ['One', 'Two', 'Three']);
    assert.equal(fake.calls.filter((c) => c.name === 'start').length, 1);
    assert.ok(!fake.calls.some((c) => /interrupt/.test(c.name)));
    const shown = h.of(sessionId, 'user_message').map((u) => u.content[0].text);
    assert.deepEqual([shown.at(-1), shown.includes('Two'), states().at(-1)], ['Three', false, 'running'], 'T3 has no turn for the second any more, and would show it twice');
  });
}

test('a cancel without a message takes back what Droid does not have, and the next turn says so', async () => {
  const { fake, h, sessionId, cancel, send, goOn } = await onItsWay('start');
  await cancel();
  await sleep(NO_MESSAGE_MS);
  goOn();
  await tick();
  assert.deepEqual(sentTo(fake), []);
  await send('Start over');
  assert.deepEqual(sentTo(fake), ['Start over']);
  await until(() => h.news(sessionId).length > 0, 'the notice');
  assert.deepEqual(h.news(sessionId).map((n) => [n.title, n.description.split('\n').at(-1)]), [['Droid never got to your message', 'One']]);
});

test('Stop takes back a message that Droid has not read, and also stops right after a cancel', async () => {
  const unread = await atWork();
  await unread.cancel();
  await unread.h.prompt(unread.sessionId, 'And the docs');
  const early = await atWork();
  await early.cancel();
  for (const { fake, h, sessionId, interrupts } of [unread, early]) {
    fake.opened = [{ id: ORCHESTRATOR, workingState: 'executing_tool' }];
    const stopped: string[] = [];
    fake.on('sessions.interrupt', (id: string) => {
      stopped.push(id);
      fake.opened = [];
    });
    h.onAsk(async () => ({ action: 'decline' }));
    const before = h.seen.length;
    await h.agent.request('session/close', { sessionId });
    // Interrupting makes Droid discard what waits in its queue.
    assert.deepEqual([stopped, interrupts(), h.seen.slice(before)], [[ORCHESTRATOR], 1, []]);
  }
});

test('when Droid refuses a message after T3 went on to the next one, the turn of that one says so', async () => {
  const { fake, h, sessionId, steer, fail } = await onItsWay('start');
  const { answer } = await steer('Two');
  fail(new Error('No room.'));
  await answer;
  assert.deepEqual(sentTo(fake), ['Two']);
  await until(() => h.news(sessionId).length > 0, 'the notice');
  const [notice] = h.news(sessionId);
  assert.deepEqual([notice!.title, notice!.description.split('\n').filter(Boolean)], ['Droid never got to your message', ['No room.', 'Send it again if it still matters:', 'One']]);
});

for (const picked of ['low', 'plan']) {
  test(`a message cancelled during reconnect cannot lift ${picked} for a level T3 remembered`, async () => {
    const first = new FakeDroid();
    const next = new FakeDroid();
    let lose: (() => void) | undefined;
    const opened = await openThread(first, {
      connect: async (onLost) => {
        if (lose) return next.droid;
        lose = () => {
          first.drop({ final: true });
          onLost?.(new DaemonError('unavailable', 'The connection to the droid daemon was lost.'));
        };
        return first.droid;
      },
    });
    const { h, sessionId } = opened;
    const { send, steer } = sender(opened);
    const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
    await set('autonomy', picked);
    await send('Go');
    next.configure(ORCHESTRATOR, { ...first.settings.get(ORCHESTRATOR) });
    next.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }];
    lose!();
    const back = Promise.withResolvers<void>();
    next.on(`resume ${ORCHESTRATOR}`, () => back.promise);
    await set('model', 'small');
    await set('autonomy', 'high');
    const one = send('One');
    await until(() => next.calls.some((c) => c.name === `resume ${ORCHESTRATOR}`), 'the reconnect');
    const { answer } = await steer('Two');
    await cancelledFirst(one);
    back.resolve();
    await assert.rejects(answer, /T3 remembered Autonomy High.*not sent/);
    assert.deepEqual(sentTo(next), []);
    await send('Two');
    assert.equal(next.settings.get(ORCHESTRATOR)?.autonomyLevel, 'high');
    assert.equal(sentTo(next).length, 1);
  });
}

/** T3 closes the thread and ends the bridge, or only ends it. `cli.ts` gives that 3 seconds. */
async function quits({ h, sessionId }: Awaited<ReturnType<typeof openThread>>, closes: boolean, meanwhile = () => {}) {
  h.onAsk(() => new Promise(() => {}));
  if (closes) {
    void h.agent.request('session/close', { sessionId }).catch(() => {});
    await until(() => h.asked.length > 0, 'the question to T3');
  }
  // The bridge still gets what T3 sent before.
  await tick();
  h.disconnect();
  const over = h.bridge.shutdown().then(() => 'over');
  await tick();
  meanwhile();
  assert.equal(await Promise.race([over, sleep(3000, 'still waits')]), 'over');
}

/** What the thread says Droid never got, once T3 opens it again. */
async function namedLater({ fake, h, sessionId }: Awaited<ReturnType<typeof openThread>>) {
  const next = harness(fake, h.stateDir);
  await next.initialize();
  await next.agent.request('session/resume', { sessionId, cwd: '/work' });
  await next.prompt(sessionId, 'Go on');
  const named = next.of(sessionId, 'notice').filter((n) => n.title === 'Droid never got to your message');
  await next.bridge.shutdown();
  return named.map((n) => n.description.split('\n').at(-1));
}

for (const closes of [false, true]) {
  const how = closes ? 'closes the thread and quits' : 'quits';
  test(`messages that wait reach Droid when T3 ${how}, unless it cancelled last`, async () => {
    for (const isCancelled of [false, true]) {
      const waiting = await onItsWay('start');
      const { fake, steer, cancel, goOn } = waiting;
      await steer('Two');
      if (isCancelled) await cancel();
      await quits(waiting, closes, goOn);
      assert.deepEqual(sentTo(fake), isCancelled ? [] : ['One', 'Two']);
      assert.deepEqual(await namedLater(waiting), isCancelled ? ['One', 'Two'] : []);
    }
  });

  test(`only the orchestrator stops when T3 cancels and then ${how}, as for a message to another provider`, async () => {
    const working = await withAgent();
    const { fake, cancel, steer } = working;
    await (await steer('And the docs')).answer;
    fake.on('interrupt', async () => {
      await tick();
      fake.send(ORCHESTRATOR, { type: 'queued_messages_discarded', text: 'And the docs', messages: [{ requestId: 'r2', text: 'And the docs' }], drainedRequestIds: ['r2'] });
    });
    await cancel();
    await quits(working, closes);
    const stopped = fake.calls.flatMap(({ name, args }) => (/interrupt/.test(name) ? [name, ...args] : []));
    assert.deepEqual(stopped, [`interrupt ${ORCHESTRATOR}`]);
    assert.deepEqual(await namedLater(working), ['And the docs']);
  });
}

for (const scenario of ['dispatch', 'confirmation', 'disconnect', 'Stop'] as const) {
  const name = scenario === 'Stop' ? 'Stop interrupts Droid before message confirmation' : `switching provider stops Droid during message ${scenario}`;
  test(name, { timeout: 6000 }, async (t) => {
    const dispatched = scenario !== 'dispatch';
    const fake = new FakeDroid();
    let connections = 0;
    let lose!: () => void;
    const working = await atWork(fake, {
      connect: async (onLost) => {
        connections++;
        lose = () => {
          fake.drop();
          onLost?.(new DaemonError('unavailable', 'Connection lost'));
        };
        return fake.droid;
      },
    });
    const { h, sessionId, steer, cancel } = working;
    const sent: string[] = [];
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const interrupt = async () => void sent.push('interrupt');
    // The SDK, not the daemon, holds back an interrupt while it waits for a prompt's answer.
    const session = new DroidSession(ORCHESTRATOR, {
      handlers: {},
      attach() {},
      release: async () => {},
      controller: {
        async addUserMessage(_id: string, message: { text: string }, _key: string, admission: { beforeDispatch(): boolean; onDispatch(): void }) {
          pending.resolve();
          if (!dispatched) await release.promise;
          if (!admission.beforeDispatch()) return;
          admission.onDispatch();
          sent.push(message.text);
          await release.promise;
        },
        interruptSession: interrupt,
      },
    } as never);
    fake.on('queueMessage', (text: string) => session.queueMessage(text));
    fake.on('interrupt', () => session.interrupt());
    fake.on('detach', () => session.detach());
    fake.on('sessions.interrupt', async (id: string) => {
      assert.equal(id, ORCHESTRATOR);
      if (scenario === 'disconnect' && connections === 1) {
        const error = new ConnectionError('Disconnected');
        release.reject(error);
        queueMicrotask(lose);
        throw error;
      }
      await interrupt();
    });
    if (scenario === 'disconnect') t.mock.method(console, 'error', () => {});
    const { answer } = await steer('Two');
    await pending.promise;
    await cancel();
    await cancelledFirst(answer);
    const expected = dispatched ? ['Two', 'interrupt'] : ['interrupt'];
    try {
      if (scenario === 'Stop') {
        h.onAsk(async () => ({ action: 'decline' }));
        const closed = h.agent.request('session/close', { sessionId });
        await until(() => sent.includes('interrupt'), 'Stop before acknowledgement', 1500);
        await closed;
        await h.bridge.shutdown();
      } else {
        await quits(working, true);
      }
      assert.deepEqual(sent, expected);
      assert.equal(connections, scenario === 'disconnect' ? 2 : 1);
      const notices = new Store(h.stateDir).load(sessionId)?.notices ?? [];
      assert.ok(notices.some((n) => n.title === 'Droid did not confirm your message' && n.description?.endsWith('Two')));
    } finally {
      release.resolve();
      await tick();
      await session.detach();
    }
    assert.deepEqual(sent, expected, 'no message or second interrupt after shutdown');
  });
}

for (const what of ['does not answer', 'refuses']) {
  test(`a thread is let go in time, with what T3 still has to hear, when T3 quits after a cancel that Droid ${what}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const { fake, h, sessionId, cancel } = await atWork();
    const late = Promise.withResolvers<void>();
    const answer = () => (what === 'refuses' ? Promise.reject(new Error('No.')) : late.promise);
    fake.on('interrupt', answer);
    fake.on('sessions.interrupt', answer);
    const says = (seq: number) => fake.send(ORCHESTRATOR, { type: 'create_message', message: { id: `m${seq}`, seq, role: 'assistant', content: [{ type: 'text', text: `Part ${seq}` }] } });
    says(41);
    await cancel();
    says(42);
    h.disconnect();
    try {
      assert.equal(await Promise.race([h.bridge.shutdown().then(() => 'over'), sleep(2500, 'still waiting')]), 'over');
      assert.deepEqual([h.status(sessionId).attached, new Store(h.stateDir).load(sessionId)?.lastSeq], [false, 41]);
    } finally {
      if (what === 'does not answer') late.reject(new ConnectionError('Disconnected'));
    }
    await tick();
    if (what === 'does not answer') assert.equal(fake.calls.filter((c) => /interrupt/.test(c.name)).length, 1, 'a late retry could stop a later turn');
  });
}

for (const [when, leaves] of [
  ['no message follows', false],
  ['T3 quits', true],
] as const) {
  for (const isLate of [false, true]) {
    test(`a cancel stops Droid when ${when} and the connection is lost ${isLate ? 'as it is stopped' : 'before'}`, async (t) => {
      t.mock.method(console, 'error', () => {});
      const back = Promise.withResolvers<void>();
      let lose!: () => void;
      let connections = 0;
      const fake = new FakeDroid();
      const working = await atWork(fake, {
        connect: async (onLost) => {
          if (connections++ > 0) await back.promise;
          lose = () => {
            fake.drop();
            onLost?.(new DaemonError('unavailable', 'The connection to the droid daemon was lost.'));
          };
          return fake.droid;
        },
      });
      const { h, sessionId, send, cancel, sent } = working;
      const stopped: string[] = [];
      fake.on('sessions.interrupt', (id: string) => {
        if (connections < 2) throw new ConnectionError('The connection was closed');
        stopped.push(id);
      });
      if (isLate) {
        fake.on('interrupt', () => {
          setImmediate(lose);
          throw new ConnectionError('The connection was closed');
        });
      } else {
        lose();
        await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'the end of the turn');
        void send('And the docs').catch(() => {});
        await tick();
      }
      await cancel();
      if (leaves) await quits(working, true, () => setTimeout(back.resolve, 1200));
      else {
        await sleep(NO_MESSAGE_MS);
        back.resolve();
        await until(() => stopped.length > 0, 'the interrupt');
      }
      assert.deepEqual([stopped, sent()], [[ORCHESTRATOR], ['Go']]);
    });
  }
}

test('messages that wait as T3 cancels do not go out when the user stops right after', async () => {
  const { h, fake, sessionId, cancel, steer, goOn } = await onItsWay('start');
  await steer('Two');
  await cancel();
  h.onAsk(async () => ({ action: 'decline' }));
  const closed = h.agent.request('session/close', { sessionId });
  await until(() => h.asked.length > 0, 'the question to T3');
  goOn();
  await closed;
  await h.bridge.shutdown();
  assert.deepEqual(sentTo(fake), []);
});

const APPROVAL = {
  toolUses: [{ toolUse: { type: 'tool_use', id: 'remove', name: 'Execute', input: { command: 'rm -r build' } }, confirmationType: 'exec', details: {} }],
  options: [
    { value: 'proceed_once', label: 'Yes' },
    { value: 'cancel', label: 'No' },
  ],
};

test('a message sent while an approval is open refuses that step and still arrives', async () => {
  const { fake, h, sessionId, cancel, interrupts, sent, states } = await atWork();
  // T3 answers its own card with "cancelled" before it cancels the turn.
  h.onAsk((_, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ outcome: { outcome: 'cancelled' } }))));
  const answer = fake.handlers.get(ORCHESTRATOR).permissionHandler(APPROVAL);
  await until(() => h.asked.length === 1, 'the card');
  await cancel();
  assert.equal(await answer, 'cancel');
  await until(() => states().at(-1) === 'cancelled', 'the end of the turn');
  await h.prompt(sessionId, 'Leave it');
  assert.deepEqual([sent(), interrupts()], [['Go', 'Leave it'], 0]);
});

test('an approval that comes up between the cancel and the message opens in the turn of the message', async () => {
  const { fake, h, sessionId, cancel } = await atWork();
  h.onAsk(async () => ({ outcome: { outcome: 'selected', optionId: 'proceed_once' } }));
  await cancel();
  const answer = fake.handlers.get(ORCHESTRATOR).permissionHandler(APPROVAL);
  await tick();
  assert.equal(h.asked.length, 0);
  await h.prompt(sessionId, 'And the docs');
  assert.equal(await answer, 'proceed_once');
});

test('a message sent while Droid works waits for Plan like any other, and one that is held back leaves the work alone', async () => {
  const { fake, h, sessionId, cancel, says, ends, interrupts, sent, states } = await atWork();
  fake.configure(AGENT, { autonomyLevel: 'high' });
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'executing_tool' }, { id: AGENT, workingState: 'thinking' }];
  fake.listed = [{ id: ORCHESTRATOR, agents: [{ id: AGENT, title: 'Writer', modifiedTime: new Date() }] }];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  const refuse = () => {
    throw new JsonRpcRequestError('RPC Error: daemon is busy', { code: -32603, message: 'daemon is busy' }, 'r');
  };
  fake.on(`set ${AGENT}`, refuse).on(`updateSettings ${AGENT}`, refuse);
  await cancel();
  await h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value: 'plan' });
  await assert.rejects(h.prompt(sessionId, 'And the docs'), /could not make Writer read-only/);
  await tick();
  assert.deepEqual([sent(), interrupts(), states().slice(-2)], [['Go'], 0, ['error', 'running']]);
  says('Built');
  ends();
  await tick();
  assert.deepEqual([h.texts(sessionId), states().at(-1)], [['Built'], 'end_turn']);

  await h.prompt(sessionId, 'And the docs');
  assert.deepEqual([sent().length, fake.settings.get(ORCHESTRATOR)?.restrictToolIds], [2, PLAN_TOOLS]);
});

/** What T3 does with a pick: it passes it on after the cancel, and then sends the message. */
const pick = ({ h, sessionId }: Awaited<ReturnType<typeof atWork>>, value: string) =>
  h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value });

async function withAgent() {
  const working = await atWork();
  const { fake } = working;
  fake.opened = [ORCHESTRATOR, AGENT].map((id) => ({ id, workingState: 'executing_tool' }));
  fake.listed = [{ id: ORCHESTRATOR, agents: [{ id: AGENT, title: 'Writer', modifiedTime: new Date() }] }];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  fake.working(AGENT, true);
  return working;
}

test('the message that begins Plan stops the running command first, and the thread names what Droid had not read', async () => {
  const working = await withAgent();
  const { fake, h, sessionId, send, cancel, steer, says, ends, interrupts, states } = working;
  fake.on('interrupt', () => {
    fake.send(ORCHESTRATOR, { type: 'queued_messages_discarded', text: 'And the docs', messages: [{ requestId: 'r2', text: 'And the docs' }], drainedRequestIds: ['r2'] });
    fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'cancelled', tokenUsage: {} });
    fake.working(ORCHESTRATOR, false);
  });
  await (await steer('And the docs')).answer;
  await cancel();
  await pick(working, 'plan');
  assert.equal(interrupts(), 0, 'nothing was sent yet');
  await send('Only plan from here');
  await tick();
  const order = fake.calls.flatMap(({ name, args }) => (/^(interrupt|queueMessage) /.test(name) ? `${name.split(' ')[0]} ${String(args[0] ?? '').split('\n')[0]}`.trim() : []));
  assert.deepEqual(order, ['queueMessage Go', 'queueMessage And the docs', 'interrupt', 'queueMessage Only plan from here']);
  assert.equal(states().at(-1), 'running', 'the end of what was stopped is not the end of this turn');
  const notices = new Map(h.of(sessionId, 'notice').map((n) => [n.title, n.description]));
  assert.match(notices.get('Droid never got to your message'), /And the docs$/);
  assert.match(notices.get('Plan is on'), /Commands that agents already started run to their end\./);

  fake.takePrompt('r3');
  fake.working(ORCHESTRATOR, true);
  await (await steer('And be brief')).answer;
  assert.equal(interrupts(), 1, 'Plan was on already');
  fake.takePrompt('r4');
  says('Planned');
  ends();
  await tick();
  assert.deepEqual([h.texts(sessionId), states().at(-1)], [['Planned'], 'end_turn']);
});

for (const [who, id] of [['the orchestrator', ORCHESTRATOR], ['an agent', AGENT]] as const) {
  test(`an approval of ${who} that comes up between the cancel and Plan is refused`, async () => {
    const working = await withAgent();
    const { fake, h, send, cancel } = working;
    // As T3 does under Full access.
    h.onAsk(async () => ({ outcome: { outcome: 'selected', optionId: 'proceed_once' } }));
    await cancel();
    const answer = fake.handlers.get(id).permissionHandler(APPROVAL);
    await tick();
    await pick(working, 'plan');
    await send('Only plan from here');
    assert.equal(await answer, 'cancel');
  });
}

test('a step is not cut off because Droid takes long with a setting that T3 passes on before the message', async () => {
  const working = await atWork();
  const { fake, send, cancel, interrupts, sent } = working;
  const slowly = Promise.withResolvers<void>();
  fake.on('updateSettings', () => slowly.promise);
  await cancel();
  const picked = pick(working, 'low');
  await sleep(NO_MESSAGE_MS);
  slowly.resolve();
  await picked;
  await send('And the docs');
  assert.deepEqual([sent(), interrupts()], [['Go', 'And the docs'], 0]);
});

test('an agent that asks for approval after a cancel without a message still gets its card', async () => {
  const { fake, h, cancel, interrupts } = await withAgent();
  h.onAsk(async () => ({ outcome: { outcome: 'selected', optionId: 'proceed_once' } }));
  await cancel();
  await until(() => interrupts() === 1, 'the interrupt', 4000);
  await tick();
  assert.equal(await Promise.race([fake.handlers.get(AGENT).permissionHandler(APPROVAL), sleep(1000, 'no card')]), 'proceed_once');
});
