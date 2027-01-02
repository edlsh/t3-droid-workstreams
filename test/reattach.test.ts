import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ConnectionError, JsonRpcRequestError } from '@factory/droid-sdk';
import type { BridgeOptions } from '../src/agent.ts';
import { DaemonError } from '../src/daemon.ts';
import { PLAN_TOOLS } from '../src/options.ts';
import { FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const WRITER = '11111111-1111-4111-8111-111111111111';
const LIMITS = { restrictToolIds: PLAN_TOOLS, autonomyLevel: 'off' };

const says = (seq: number, text: string) => ({ id: `says-${seq}`, role: 'assistant', seq, content: [{ type: 'text', text }] });
const runs = (seq: number, id: string, command: string) => ({ id: `calls-${id}`, role: 'assistant', seq, content: [{ type: 'tool_use', id, name: 'Execute', input: { command } }] });
const returns = (seq: number, id: string, content: string) => ({ id: `returns-${id}`, role: 'user', visibility: 'llm_only', seq, content: [{ type: 'tool_result', toolUseId: id, content }] });
const names = (fake: FakeDroid) => fake.calls.map((c) => c.name);
const sent = (fake: FakeDroid) => fake.calls.filter((c) => c.name === `queueMessage ${ORCHESTRATOR}`).map((c) => c.args[0]);

/**
 * A thread whose orchestrator is at work with one agent, on a connection the test can cut. The next
 * connection is to `second`, where both go on and have said something since.
 */
async function atWork(t: TestContext) {
  t.mock.method(console, 'error', () => {});
  const [first, second] = [new FakeDroid(), new FakeDroid()];
  const daemons = [first, second];
  let lose!: () => void;
  const connect: BridgeOptions['connect'] = async (onLost) => {
    const fake = daemons.shift()!;
    lose = () => {
      fake.drop({ final: true });
      onLost?.(new DaemonError('unavailable', 'The connection to the droid daemon was lost.'));
    };
    return fake.droid;
  };
  const { h, sessionId } = await openThread(first, { connect });
  await h.prompt(sessionId, 'Go');
  first.spawn(WRITER, 'Writer');
  await until(() => first.listeners.has(WRITER), 'the agent');
  await tick();
  first.send(ORCHESTRATOR, { type: 'create_message', message: says(5, 'Started') });
  first.send(WRITER, { type: 'create_message', message: says(2, 'Draft') });
  first.send(WRITER, { type: 'create_message', message: runs(3, 'build', 'make') });
  await tick();
  second.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }, { id: WRITER, workingState: 'thinking' }];
  second.history.set(ORCHESTRATOR, [says(5, 'Started'), says(6, 'Meanwhile')]);
  second.history.set(WRITER, [says(2, 'Draft'), runs(3, 'build', 'make'), returns(4, 'build', 'built'), says(5, 'Second')]);
  const cut = async () => {
    lose();
    await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'the end of the turn');
  };
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
  return { first, second, h, sessionId, cut, set };
}

const agentState = ({ h, sessionId }: Awaited<ReturnType<typeof atWork>>) => h.of(sessionId, 'subagent_update').at(-1)!.state;

test('after the connection was lost, the next message brings the orchestrator and its agents back', async (t) => {
  const thread = await atWork(t);
  const { second, h, sessionId, cut } = thread;
  await cut();
  assert.match(agentState(thread).error.message, /Lost sight of this agent/);
  assert.deepEqual(h.of(sessionId, 'state_update').at(-1)!.background, []);
  await until(() => h.status(sessionId).agents[0].state === 'failed', 'the status file to say so');

  await h.prompt(sessionId, 'And?');
  await until(() => h.texts(WRITER).includes('Second'), 'what the agent did meanwhile');
  second.send(WRITER, { type: 'create_message', message: says(6, 'Third') });
  await tick();
  assert.deepEqual([h.texts(sessionId), h.texts(WRITER)], [['Started', 'Meanwhile'], ['Draft', 'Second', 'Third']]);
  assert.equal(h.of(WRITER, 'tool_call_update').findLast((u) => u.toolCallId === 'build')!.status, 'completed');
  assert.equal(new Set(h.of(WRITER, 'session_message').map((u) => u.messageId)).size, 1, 'one timeline');
  assert.equal(agentState(thread).state, 'running');
  assert.deepEqual(sent(second), ['And?']);
});

test('when the way back fails, T3 gets the error and the next message tries again', async (t) => {
  const thread = await atWork(t);
  const { second, h, sessionId, cut } = thread;
  await cut();
  second.on('sessions.getMessages', () => {
    throw new Error('the daemon is busy');
  });
  await assert.rejects(h.prompt(sessionId, 'And?'), /busy/);
  second.off('sessions.getMessages');
  assert.deepEqual([sent(second), h.texts(sessionId)], [[], ['Started']]);
  const opened = names(second).filter((n) => /^(resume|detach) /.test(n) && n.endsWith(ORCHESTRATOR));
  assert.ok(opened.every((n, i) => n.startsWith(i % 2 === 0 ? 'resume' : 'detach')), 'one connection cannot open a session twice');

  await h.prompt(sessionId, 'And now?');
  await until(() => h.texts(WRITER).includes('Second'), 'what the agent did meanwhile');
  assert.deepEqual([sent(second), h.texts(sessionId), agentState(thread).state], [['And now?'], ['Started', 'Meanwhile'], 'running']);
});

for (const kept of [true, false]) {
  test(`Plan holds everyone after the connection was lost, ${kept ? 'as Droid still has it' : 'also when it was lifted meanwhile'}`, async (t) => {
    const { second, h, sessionId, cut, set } = await atWork(t);
    h.onAsk(async (request) => ({ outcome: { outcome: 'selected', optionId: request.options[0].optionId } }));
    await set('collaboration_mode', 'plan');
    await cut();
    second.configure(ORCHESTRATOR, kept ? LIMITS : { autonomyLevel: 'high' });
    second.configure(WRITER, { autonomyLevel: 'high' });
    await h.prompt(sessionId, 'Go on planning');
    await until(() => h.texts(WRITER).includes('Second'), 'the agent');
    const handles = names(second).filter((call) => /^(resume|detach) /.test(call) && call.endsWith(WRITER));
    assert.ok(handles.every((call, i) => call.startsWith(i % 2 === 0 ? 'resume' : 'detach')), 'never resume over the live agent');
    for (const id of [ORCHESTRATOR, WRITER]) {
      assert.deepEqual(second.settings.get(id), LIMITS, id);
      const wanted = { toolUses: [{ toolUse: { id: 't', name: 'Execute', input: {} } }], options: [{ label: 'Yes', value: 'proceed_once' }] };
      assert.equal(await second.handlers.get(id).permissionHandler(wanted), 'cancel', id);
    }
    const order = names(second);
    assert.ok(kept || order.indexOf(`updateSettings ${ORCHESTRATOR}`) < order.indexOf(`queueMessage ${ORCHESTRATOR}`), 'before the message goes out');
  });
}

test('an option picked while the connection is gone counts from the next message on', async (t) => {
  const { second, h, sessionId, cut, set } = await atWork(t);
  await cut();
  second.configure(ORCHESTRATOR, { modelId: 'big', autonomyLevel: 'high' });
  assert.equal(current((await set('model', 'small')).configOptions as any[], 'model'), 'small');
  assert.deepEqual(second.calls, [], 'a pick alone does not connect');
  await h.prompt(sessionId, 'And?');
  const order = names(second);
  assert.ok(order.indexOf(`updateSettings ${ORCHESTRATOR}`) < order.indexOf(`queueMessage ${ORCHESTRATOR}`));
  assert.equal(second.settings.get(ORCHESTRATOR).modelId, 'small');
  assert.equal(current(h.of(sessionId, 'config_option_update').at(-1)!.configOptions, 'model'), 'small', 'T3 goes on showing the pick');
});

const refusal = () => {
  throw new JsonRpcRequestError('Internal error', { code: -32603, message: 'Internal error' }, '1');
};
const current = (options: any[], configId: string) => options.find((o) => o.configId === configId).currentValue;
/** What the orchestrator runs with when a message reaches it. */
const settingsAtSend = (fake: FakeDroid) => {
  const seen: any[] = [];
  fake.on(`queueMessage ${ORCHESTRATOR}`, () => (seen.push(fake.settings.get(ORCHESTRATOR)), { requestId: 'r' }));
  return seen;
};

test('models and efforts picked while the connection is gone end up as T3 shows them', async (t) => {
  const { second, h, sessionId, cut, set } = await atWork(t);
  await cut();
  second.models[1].defaultReasoningEffort = 'low';
  second.configure(ORCHESTRATOR, { modelId: 'big', reasoningEffort: 'high', autonomyLevel: 'high' });
  for (const [configId, value] of [['model', 'small'], ['model', 'big'], ['effort', 'high'], ['model', 'small']] as const) await set(configId, value);
  const shown = current((await set('model', 'big')).configOptions as any[], 'effort');
  const at = settingsAtSend(second);
  await h.prompt(sessionId, 'And?');
  assert.deepEqual([at[0].modelId, at[0].reasoningEffort], ['big', shown]);
});

test('picks made while the connection is gone are kept until Droid has them, except a model that it refuses', async (t) => {
  const { second, h, sessionId, cut, set } = await atWork(t);
  await cut();
  second.configure(ORCHESTRATOR, { modelId: 'big', autonomyLevel: 'high' });
  await set('model', 'small');
  await set('agent_model', 'small');
  await set('autonomy', 'off');
  const shown = () => ['model', 'agent_model', 'autonomy'].map((id) => current(h.of(sessionId, 'config_option_update').at(-1)!.configOptions, id));
  second.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('Request timed out');
  });
  await assert.rejects(h.prompt(sessionId, 'One'), /timed out/);
  assert.deepEqual(shown(), ['small', 'small', 'picked'], 'T3 does not send a model again that it already shows');
  second.on(`updateSettings ${ORCHESTRATOR}`, (change: any) => (change.modelId === 'small' ? refusal() : second.configure(ORCHESTRATOR, change)));
  await assert.rejects(h.prompt(sessionId, 'Two'), /Internal error/);
  assert.deepEqual(shown(), ['big', 'small', 'picked']);
  const at = settingsAtSend(second);
  await h.prompt(sessionId, 'Three');
  assert.deepEqual([sent(second), at[0].modelId, at[0].autonomyLevel], [['Three'], 'big', 'off']);
  assert.equal((second.calls.find((c) => c.name === 'agentSettings')!.args[0] as any).agentModel, 'small');
});

test('an explicit agent effort refused while catching up blocks the message until changed', async (t) => {
  const { second, h, sessionId, cut, set } = await atWork(t);
  await cut();
  second.configure(ORCHESTRATOR, { modelId: 'big', autonomyLevel: 'high' });
  await set('agent_model', 'big');
  await set('agent_effort', 'high');
  second.on('unstable.workstreams.updateSettings', (_orchestrator: unknown, settings: any) => {
    if (settings.agentReasoningEffort === 'high') {
      second.configure(ORCHESTRATOR, { tags: [{ name: 'mission-v2', metadata: { kind: 'orchestrator', agentModel: 'big', agentReasoningEffort: 'low' } }] });
    }
  });
  await assert.rejects(
    h.prompt(sessionId, 'And?'),
    (error: any) => error.code === -32603 && /Agent effort High was not accepted by Big \(the effective level is Low\), so your message was not sent/.test(error.message),
  );
  assert.deepEqual(sent(second), [], 'nothing is sent while the refused request stands');
  const shown = h.of(sessionId, 'config_option_update').at(-1)!.configOptions as any[];
  const effort = shown.find((o) => o.configId === 'agent_effort')!;
  assert.equal(effort.currentValue, 'low');
  assert.match(effort.description ?? '', /Requested High was not accepted by Big/);

  second.off('unstable.workstreams.updateSettings');
  await set('agent_effort', 'low');
  await h.prompt(sessionId, 'And now?');
  assert.deepEqual(sent(second), ['And now?']);
});

test('a second message does not overtake the picks that the first one brings to Droid', async (t) => {
  const { second, h, sessionId, cut, set } = await atWork(t);
  await cut();
  second.configure(ORCHESTRATOR, { modelId: 'big', autonomyLevel: 'high' });
  await set('model', 'small');
  await set('agent_model', 'big');
  let isDone = false;
  second.on('unstable.workstreams.updateSettings', async () => {
    for (let i = 0; i < 5; i++) await tick();
    isDone = true;
  });
  const done: boolean[] = [];
  second.on(`queueMessage ${ORCHESTRATOR}`, () => (done.push(isDone), { requestId: 'r' }));
  await Promise.all([h.prompt(sessionId, 'One'), h.prompt(sessionId, 'Two')]);
  assert.deepEqual(done, [true, true]);
});

test('of two picks the later one counts, also when it comes while the thread is on its way back', async (t) => {
  const { second, h, sessionId, cut, set } = await atWork(t);
  second.models.push({ id: 'other', displayName: 'Other' });
  await cut();
  second.configure(ORCHESTRATOR, { modelId: 'big', autonomyLevel: 'high' });
  await set('model', 'small');
  let read: (() => void) | undefined;
  second.on('sessions.getMessages', async () => {
    second.off('sessions.getMessages');
    await new Promise<void>((resolve) => (read = resolve));
    return [];
  });
  const first = assert.rejects(h.prompt(sessionId, 'One'), { code: -32800 });
  await until(() => read !== undefined, 'the way back');
  await h.agent.notify('session/cancel', { sessionId });
  await set('model', 'other');
  const at = settingsAtSend(second);
  const next = h.prompt(sessionId, 'Two');
  await tick();
  read!();
  await Promise.all([first, next]);
  assert.equal(at[0].modelId, 'other');
});

for (const isClosed of [false, true]) {
  test(`a message runs at the level picked in T3, also when it was raised elsewhere ${isClosed ? 'before the thread opened as it was saved' : 'while the connection was gone'}`, async (t) => {
    const { second, h: before, sessionId, cut, set } = await atWork(t);
    await set('autonomy', 'low');
    await cut();
    second.configure(ORCHESTRATOR, { modelId: 'big', autonomyLevel: 'high' });
    let h = before;
    if (isClosed) {
      await before.bridge.shutdown();
      let isDown = true;
      h = harness(second, before.stateDir, {
        connect: async () => {
          if (isDown) throw new DaemonError('key-refused', 'Droid refused FACTORY_API_KEY.');
          return second.droid;
        },
      });
      await h.initialize();
      await h.agent.request('session/resume', { sessionId, cwd: '/work' });
      isDown = false;
    }
    const at = settingsAtSend(second);
    const told = h.of(sessionId, 'notice').length;
    await h.prompt(sessionId, 'And?');
    await tick();
    assert.equal(at[0].autonomyLevel, 'low');
    assert.match(h.of(sessionId, 'notice').slice(told).map((n) => n.title).join(), /^Autonomy is Low again/);
  });
}

for (const [what, method] of [['Stop', 'session/cancel'], ['closing the thread', 'session/close']] as const) {
  test(`${what} takes back a message that waits for the way back`, async (t) => {
    const { second, h, sessionId, cut } = await atWork(t);
    await cut();
    let arrive: (() => void) | undefined;
    second.on(`resume ${ORCHESTRATOR}`, () => new Promise<void>((resolve) => (arrive = resolve)));
    const refused = assert.rejects(h.prompt(sessionId, 'And?'));
    await until(() => arrive !== undefined, 'the way back');
    if (method === 'session/cancel') await h.agent.notify(method, { sessionId });
    else await h.agent.request(method, { sessionId });
    await tick();
    arrive!();
    await refused;
    assert.deepEqual(sent(second), []);
  });
}

/** T3 was closed over a workstream that went on, and opens the thread again in a new bridge process. */
async function closed(t: TestContext, options: Partial<BridgeOptions> = {}) {
  const { h: before, second: fake, sessionId } = await atWork(t);
  await before.bridge.shutdown();
  fake.listed = [{ id: ORCHESTRATOR, cwd: '/work', settings: {}, modifiedTime: new Date(), agents: [{ id: WRITER, title: 'Writer', modifiedTime: new Date(Date.now() + 60_000) }] }];
  fake.configure(ORCHESTRATOR, { modelId: 'big', autonomyLevel: 'high' });
  const h = harness(fake, before.stateDir, options);
  await h.initialize();
  const resume = () => h.agent.request('session/resume', { sessionId, cwd: '/work', replayFrom: { type: 'start' } });
  /** The next message, and what T3 then has of the time it was closed. */
  const goOn = async () => {
    await h.prompt(sessionId, 'And?');
    await until(() => h.texts(WRITER).includes('Second'), 'what the agent did meanwhile');
    assert.deepEqual([sent(fake), h.texts(sessionId).slice(-1), h.texts(WRITER)], [['And?'], ['Meanwhile'], ['Second']]);
    assert.ok(!names(fake).includes('start'), 'no second workstream');
  };
  return { fake, h, sessionId, resume, goOn, replayed: () => h.of(sessionId, 'replay_complete').length };
}

const OPENING = ['models.list', 'settings.getDefaults', 'sessions.resume', 'unstable.workstreams.list', 'sessions.listOpened', 'sessions.getMessages'];

test('a thread opens although one call to the daemon fails', async (t) => {
  await Promise.all(
    OPENING.map(async (call) => {
      const { fake, h, sessionId, resume, goOn, replayed } = await closed(t);
      fake.on(call, () => {
        fake.off(call);
        throw new Error('Request timed out');
      });
      await resume();
      assert.deepEqual([h.texts(sessionId), replayed()], [['Started'], 1], call);
      await goOn();
    }),
  );
});

test('a thread opens as it was saved while the daemon goes on failing, and the next message catches up', async (t) => {
  await Promise.all(
    OPENING.map(async (call) => {
      const { fake, h, sessionId, resume, goOn, replayed } = await closed(t);
      fake.on(call, () => {
        throw new Error('Request timed out');
      });
      await resume();
      assert.equal(replayed(), 1, call);
      await assert.rejects(h.prompt(sessionId, 'And?'), /timed out/, call);
      assert.deepEqual(sent(fake), []);
      fake.off(call);
      await goOn();
      assert.equal(replayed(), 1, call);
    }),
  );
});

test('a thread that opened as it was saved and was closed again still has the work of its agents to show', async (t) => {
  const { fake, h, sessionId, resume } = await closed(t);
  fake.on('sessions.resume', () => {
    throw new Error('the daemon is busy');
  });
  await resume();
  await h.bridge.shutdown();
  fake.off('sessions.resume');
  // Nobody touched it since, so only what was saved says that T3 missed something.
  fake.opened = [];
  fake.listed[0].agents[0].modifiedTime = new Date();
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, 'And?');
  await until(() => again.texts(WRITER).includes('Second'), 'what the agent did meanwhile');
  assert.deepEqual(again.texts(sessionId), ['Meanwhile']);
});

test('a connection that drops while a thread opens is made anew', async (t) => {
  let connections = 0;
  let lose: (() => void) | undefined;
  const { fake, resume, goOn } = await closed(t, {
    connect: async (onLost) => {
      connections++;
      lose = () => onLost?.(new DaemonError('unavailable', 'The connection to the droid daemon was lost.'));
      return fake.droid;
    },
  });
  fake.on('sessions.getMessages', () => {
    fake.off('sessions.getMessages');
    fake.drop();
    lose!();
    throw new ConnectionError('The connection was closed');
  });
  await resume();
  assert.equal(connections, 2);
  await goOn();
});

test('no agent counts as at work once the connection is lost, also before the first message', async (t) => {
  let lose: (() => void) | undefined;
  const { fake, h, sessionId, resume, goOn } = await closed(t, {
    connect: async (onLost) => {
      lose = () => onLost?.(new DaemonError('unavailable', 'The connection to the droid daemon was lost.'));
      return fake.droid;
    },
  });
  fake.opened[0]!.workingState = 'thinking';
  await resume();
  fake.drop();
  lose!();
  await tick();
  assert.deepEqual([h.of(sessionId, 'state_update').at(-1)!.background, h.of(sessionId, 'subagent_update')], [[], []]);
  await goOn();
  assert.equal(h.of(sessionId, 'subagent_update').at(-1)!.state.state, 'running');
});

test('without a daemon a thread opens with its saved options, and takes new picks for later', async (t) => {
  let failure: DaemonError | undefined = new DaemonError('key-refused', 'Droid refused FACTORY_API_KEY.');
  const { fake, h, sessionId, resume, goOn, replayed } = await closed(t, {
    connect: async () => {
      if (failure !== undefined) throw failure;
      return fake.droid;
    },
  });
  const model = (options: any[] | null | undefined) => options!.find((o) => o.configId === 'model');
  const { configOptions } = await resume();
  assert.deepEqual([model(configOptions).currentValue, model(configOptions).options.length, replayed()], ['big', 1, 1]);
  await h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value: 'low' });
  await assert.rejects(h.prompt(sessionId, 'And?'), (error: any) => error.code === -32000 && /refused/.test(error.message));
  failure = undefined;
  await goOn();
  assert.equal(fake.settings.get(ORCHESTRATOR).autonomyLevel, 'low');
  const now = h.of(sessionId, 'config_option_update').at(-1)!.configOptions;
  assert.ok(model(now).options.length > 1, 'the models to choose from come with the connection');
});

test('a thread opens within the 90 seconds that T3 waits, also when the daemon does not answer', async (t) => {
  const { fake, h, resume, sessionId, goOn } = await closed(t);
  let reading = false;
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  fake.on('sessions.getMessages', async () => {
    reading = true;
    await answered;
    fake.off('sessions.getMessages');
    return (fake.droid.sessions as any).getMessages(ORCHESTRATOR, { limit: 100 });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const opening = resume();
  while (!reading) await new Promise(setImmediate);
  t.mock.timers.tick(80_000);
  await opening;
  t.mock.timers.reset();
  answer();
  await goOn();
  assert.deepEqual(h.texts(sessionId), ['Meanwhile'], 'what comes after the end of the replay would show twice');
});

test('a thread is given up only when Droid no longer has its workstream', async (t) => {
  const { fake, sessionId, resume } = await closed(t);
  fake.on(`resume ${ORCHESTRATOR}`, () => {
    throw new JsonRpcRequestError('Session not found', { code: -32004, message: 'Session not found' }, '1');
  });
  await assert.rejects(resume(), (error: any) => error.code === -32002 && error.data.sessionId === sessionId);
  assert.equal(names(fake).filter((n) => n === `resume ${ORCHESTRATOR}`).length, 1);
});

test('work that comes back while T3 quits is kept for the next time', async (t) => {
  const { second, h, sessionId, cut } = await atWork(t);
  await cut();
  const joining = Promise.withResolvers<void>();
  second.on(`resume ${ORCHESTRATOR}`, () => joining.promise);
  const prompt = h.prompt(sessionId, 'And?').catch(() => {});
  await until(() => names(second).includes(`resume ${ORCHESTRATOR}`), 'the way back');
  h.onAsk(() => new Promise<never>(() => {}));
  void h.agent.request('session/close', { sessionId }).catch(() => {});
  await until(() => h.asked.length > 0, 'the bridge to ask whether T3 stays');
  joining.resolve();
  await until(() => sent(second).length > 0, 'the message');
  h.disconnect();
  await prompt;
  await h.bridge.shutdown();

  const again = harness(second, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, 'And now?');
  assert.deepEqual([...h.texts(sessionId), ...again.texts(sessionId)], ['Started', 'Meanwhile']);
});

test('an agent that was being joined as the connection was lost is not said to have refused anything', async (t) => {
  const { first, second, h, sessionId, cut, set } = await atWork(t);
  const late = '33333333-3333-4333-8333-333333333333';
  await set('autonomy', 'low');
  first.on(`resume ${late}`, () => {
    throw new JsonRpcRequestError('RPC Error: busy', { code: -32603, message: 'busy' }, 'r1');
  });
  first.spawn(late, 'Late');
  await until(() => names(first).includes(`resume ${late}`), 'the first try');
  await cut();
  // The second try comes after 100 ms.
  await new Promise((resolve) => setTimeout(resolve, 300));
  second.opened.push({ id: late, workingState: 'thinking' });
  await h.prompt(sessionId, 'And?');
  await tick();
  assert.deepEqual(sent(second), ['And?']);
  assert.ok(!h.of(sessionId, 'notice').some((n) => /may do more/.test(n.title)));
});
