// What happens to a message when Droid does not take the Plan or the level the user picked for it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JsonRpcRequestError } from '@factory/droid-sdk';
import { PLAN_TOOLS } from '../src/options.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const CLOSED = 'c1c1c1c1-0000-4000-8000-000000000001';
const HELPER = 'b3b3b3b3-0000-4000-8000-000000000003';
const LATE = 'd4d4d4d4-0000-4000-8000-000000000004';

const isLimited = (fake: FakeDroid, id: string) => fake.settings.get(id)?.restrictToolIds === PLAN_TOOLS && fake.settings.get(id)?.autonomyLevel === 'off';
const levelOf = (fake: FakeDroid, id = ORCHESTRATOR) => fake.settings.get(id)?.autonomyLevel;
const sent = (fake: FakeDroid) => fake.calls.filter((c) => c.name === `queueMessage ${ORCHESTRATOR}`).length;
const refusal = (message = 'daemon is busy', code = -32603) => new JsonRpcRequestError(`RPC Error: ${message}`, { code, message }, 'r1');
const refuse = (message?: string, code?: number) => () => {
  throw refusal(message, code);
};
const setter = (h: ReturnType<typeof harness>, sessionId: string) => (configId: string, value: string) =>
  h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
const shown = (options: any[] | null | undefined, id = 'autonomy') => options!.find((o) => o.configId === id).currentValue;
const code = (expected: number, message = /./) => (error: any) => error.code === expected && message.test(error.message);

/** What T3 0.1.18 does with a pick before each message: it only logs -32602. */
async function pickAndSend(h: ReturnType<typeof harness>, sessionId: string, configId: string, value: string, text: string) {
  try {
    await setter(h, sessionId)(configId, value);
  } catch (error: any) {
    if (error.code !== -32602) throw error;
  }
  await h.prompt(sessionId, text);
}

/** A running workstream at `high`, with a closed agent. */
async function running() {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }];
  fake.listed = [{ id: ORCHESTRATOR, agents: [{ id: CLOSED, title: 'Sleeper', modifiedTime: new Date() }] }];
  fake.configure(CLOSED, { autonomyLevel: 'high' });
  fake.calls.length = 0;
  const warnings = (on = h) => on.of(sessionId, 'notice').filter((n) => n.severity === 'warning').map((n) => n.title);
  return { fake, h, sessionId, set: setter(h, sessionId), warnings };
}

/** The same with an agent at work that the bridge follows. */
async function withAgent() {
  const all = await running();
  all.fake.opened.push({ id: AGENT, workingState: 'thinking' });
  all.fake.spawn(AGENT, 'Writer');
  await until(() => all.fake.listeners.has(AGENT), 'the agent');
  await tick();
  all.fake.calls.length = 0;
  return all;
}

async function reopen(fake: FakeDroid, h: ReturnType<typeof harness>, sessionId: string) {
  await h.bridge.shutdown();
  const again = harness(fake, h.stateDir);
  await again.initialize();
  return { again, open: () => again.agent.request('session/resume', { sessionId, cwd: '/work' }) };
}

// --- a pick that Droid refuses ------------------------------------------------

for (const [what, value, code] of [['Plan', 'plan', -32603], ['a lower level', 'off', -32603], ['a level it calls wrong', 'off', -32602]] as const)
  test(`the message for which the user picked ${what} is not sent when Droid refuses`, async () => {
    const { fake, h, sessionId } = await running();
    fake.on(`updateSettings ${ORCHESTRATOR}`, refuse('daemon is busy', code));
    await assert.rejects(pickAndSend(h, sessionId, 'autonomy', value, 'Careful'), { code: -32603 });
    assert.equal(sent(fake), 0);
  });

test('a refused pick is tried again with every message, and only that fails, with how to go on', async () => {
  for (const [value, wanted] of [['plan', /could not switch to Plan.*daemon is busy.*pick another level/], ['off', /could not set Autonomy to Off.*daemon is busy.*pick another level/]] as const) {
    const { fake, h, sessionId, set } = await running();
    fake.on(`updateSettings ${ORCHESTRATOR}`, refuse());
    await set('autonomy', value);
    // T3 shows no reason when an option fails. It has the pick down as applied, and sends it no more.
    await assert.rejects(h.prompt(sessionId, 'One'), code(-32603, wanted));
    await assert.rejects(h.prompt(sessionId, '/tell Sleeper wake up'), code(-32603, wanted));
    assert.equal(sent(fake), 0);
    fake.off(`updateSettings ${ORCHESTRATOR}`);
    await h.prompt(sessionId, 'Two');
    assert.equal(sent(fake), 1);
    assert.equal(levelOf(fake), 'off');
    assert.equal(isLimited(fake, ORCHESTRATOR), value === 'plan');
  }
});

test('a refused pick outlives a restart, whatever the session is set to by then', async () => {
  for (const value of ['plan', 'off']) {
    const { fake, h, sessionId, set } = await running();
    fake.on(`updateSettings ${ORCHESTRATOR}`, refuse());
    await set('autonomy', value);
    const { again, open } = await reopen(fake, h, sessionId);
    assert.equal(shown((await open()).configOptions), 'picked');
    fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
    await assert.rejects(again.prompt(sessionId, 'One'), { code: -32603 });
    assert.equal(sent(fake), 0);
    fake.off(`updateSettings ${ORCHESTRATOR}`);
    await again.prompt(sessionId, 'Two');
    assert.equal(levelOf(fake), 'off');
    assert.equal(isLimited(fake, ORCHESTRATOR), value === 'plan');
    await again.bridge.shutdown();
  }
});

test('a pick that was refused is saved at once, for a bridge that is killed', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, refuse());
  await set('autonomy', 'plan');
  const again = harness(fake, h.stateDir);
  await again.initialize();
  assert.equal(shown((await again.agent.request('session/resume', { sessionId, cwd: '/work' })).configOptions), 'picked');
});

test('another pick ends a refused one, also when that is the level from before', async () => {
  for (const refused of ['plan', 'off'])
    for (const value of ['low', 'high']) {
      const { fake, h, sessionId, set } = await running();
      fake.on(`updateSettings ${ORCHESTRATOR}`, refuse());
      await set('autonomy', refused);
      fake.off(`updateSettings ${ORCHESTRATOR}`);
      await set('autonomy', value);
      await h.prompt(sessionId, 'Go on');
      assert.deepEqual([levelOf(fake), fake.settings.get(ORCHESTRATOR).restrictToolIds, sent(fake)], [value, undefined, 1], `${refused}, then ${value}`);
    }
});

test('messages go out while Droid refuses every change, once the user is back at what it has', async () => {
  for (const refused of ['plan', 'off']) {
    const { fake, h, sessionId, set } = await running();
    fake.on(`updateSettings ${ORCHESTRATOR}`, refuse('settings are locked'));
    await set('autonomy', refused);
    await assert.rejects(h.prompt(sessionId, 'One'), /settings are locked/);
    await set('autonomy', 'low');
    await assert.rejects(h.prompt(sessionId, 'Two'), /settings are locked/);
    await set('autonomy', 'high');
    await h.prompt(sessionId, 'Three');
    assert.deepEqual([levelOf(fake), sent(fake)], ['high', 1], refused);
  }
});

test('a connection that fails holds the message back also when Droid had the level already', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('timed out');
  });
  await set('autonomy', 'plan');
  await set('autonomy', 'high');
  await assert.rejects(h.prompt(sessionId, 'One'), /timed out/);
  assert.equal(sent(fake), 0);
});

test('T3 hears that a refused pick stands, so that it sends whatever the user picks next', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, refuse());
  await set('autonomy', 'off');
  await until(() => h.of(sessionId, 'config_option_update').length > 0, 'the update');
  assert.equal(shown(h.of(sessionId, 'config_option_update').at(-1)!.configOptions), 'picked');
});

test('a Plan that T3 itself asks for and Droid refuses holds back every message, until T3 ends it', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, refuse('daemon is busy', -32602));
  await assert.rejects(pickAndSend(h, sessionId, 'collaboration_mode', 'plan', 'Plan this'), code(-32603, /could not switch to Plan/));
  // T3 asks for it once, and has that down as applied.
  await assert.rejects(h.prompt(sessionId, 'Plan this'), code(-32603, /could not switch to Plan/));
  assert.equal(sent(fake), 0);
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  await set('collaboration_mode', 'default');
  await h.prompt(sessionId, 'Go on');
  assert.deepEqual([sent(fake), fake.settings.get(ORCHESTRATOR).restrictToolIds, levelOf(fake)], [1, undefined, 'high']);
});

test('a model that Droid refuses still lets T3 send the message', async () => {
  const { fake, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, refuse('This model is turned off'));
  await assert.rejects(set('model', 'small'), code(-32602, /turned off/));
});

test('of two quick picks the last one holds, also when Droid refuses both at first', async () => {
  for (const [first, last] of [['plan', 'off'], ['off', 'plan'], ['high', 'plan']] as const) {
    const { fake, h, sessionId, set } = await running();
    fake.on(`updateSettings ${ORCHESTRATOR}`, async () => {
      await tick();
      throw refusal();
    });
    await Promise.allSettled([set('autonomy', first), set('autonomy', last)]);
    fake.off(`updateSettings ${ORCHESTRATOR}`);
    await h.prompt(sessionId, 'Go on');
    assert.equal(levelOf(fake), 'off');
    assert.equal(isLimited(fake, ORCHESTRATOR), last === 'plan', `${first}, then ${last}`);
  }
});

test('a pick that comes while Droid still starts the workstream holds for the first message', async () => {
  for (const value of ['plan', 'off']) {
    const { fake, h, sessionId } = await openThread();
    let picked!: Promise<unknown>;
    fake.on('start', async (options: any) => {
      picked = setter(h, sessionId)('autonomy', value);
      await picked;
      fake.off('start');
      return (fake.droid as any).unstable.workstreams.start(options);
    });
    let level: unknown;
    fake.on(`queueMessage ${ORCHESTRATOR}`, () => {
      level = [levelOf(fake), isLimited(fake, ORCHESTRATOR)];
      return { requestId: 'r' };
    });
    await h.prompt(sessionId, 'Go');
    assert.deepEqual(level, ['off', value === 'plan'], value);
  }
});

test('a level that was raised elsewhere while the user picked a lower one does not hold for the next message', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, (change: any) => {
    fake.configure(ORCHESTRATOR, { ...change, autonomyLevel: 'high' });
    fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
    fake.off(`updateSettings ${ORCHESTRATOR}`);
  });
  await set('autonomy', 'low');
  await h.prompt(sessionId, 'Go on');
  assert.equal(levelOf(fake), 'low');
});

test('a change that Droid takes without a report counts, and does not block the thread', async () => {
  for (const value of ['plan', 'off']) {
    const { fake, h, sessionId, set } = await running();
    fake.on(`updateSettings ${ORCHESTRATOR}`, () => undefined);
    await set('autonomy', value);
    await h.prompt(sessionId, 'One');
    await h.prompt(sessionId, 'Two');
    assert.equal(sent(fake), 2);
    assert.equal(shown((await set('model', 'big')).configOptions), 'picked');
  }
});

test('no message goes out when Droid takes a level and then goes by a higher one', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => fake.configure(ORCHESTRATOR, { autonomyLevel: 'high' }));
  await set('autonomy', 'low');
  await assert.rejects(h.prompt(sessionId, 'Careful'), code(-32603, /kept its old settings/));
  assert.equal(sent(fake), 0);
});

test('Plan that got through although Droid reported a failure ends with the next level', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, (change: any) => {
    fake.configure(ORCHESTRATOR, change);
    throw new Error('Request timed out');
  });
  await set('autonomy', 'plan');
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  await set('autonomy', 'low');
  await h.prompt(sessionId, 'Build it');
  assert.deepEqual([fake.settings.get(ORCHESTRATOR).restrictToolIds, levelOf(fake)], [undefined, 'low']);
});

test('an agent that was limited for a Plan that Droid then refused is free again with the next level', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`updateSettings ${ORCHESTRATOR}`, refuse());
  await set('autonomy', 'plan');
  fake.opened.push({ id: AGENT, workingState: 'thinking' });
  fake.spawn(AGENT, 'Writer');
  await until(() => isLimited(fake, AGENT), 'the limits');
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  await set('autonomy', 'low');
  await h.prompt(sessionId, 'Build it');
  assert.deepEqual([fake.settings.get(AGENT).restrictToolIds, levelOf(fake, AGENT)], [undefined, 'low']);
  assert.ok(!h.of(sessionId, 'notice').some((n) => n.title === 'Plan is off'), 'it was never on');
});

// --- agents and subagents that do not take it -----------------------------------

test('a subagent that refuses Plan leaves it on for the rest, holds one message back, and is asked again', async () => {
  const { fake, h, sessionId } = await running();
  fake.opened.push({ id: HELPER, workingState: 'thinking', title: 'Look around' } as any);
  fake.on('sessions.listSubagentIds', (id) => (id === ORCHESTRATOR ? [HELPER] : []));
  fake.on(`set ${HELPER}`, refuse());
  await assert.rejects(pickAndSend(h, sessionId, 'autonomy', 'plan', 'Only plan this'), code(-32603, /could not make Look around read-only/));
  assert.ok(isLimited(fake, ORCHESTRATOR) && isLimited(fake, CLOSED));
  await h.prompt(sessionId, 'More');
  fake.off(`set ${HELPER}`);
  await h.prompt(sessionId, 'And more');
  assert.equal(fake.settings.get(HELPER).restrictToolIds, PLAN_TOOLS);
});

test('a subagent that ends while Plan starts is no problem', async () => {
  const { fake, h, sessionId, warnings } = await running();
  fake.opened.push({ id: HELPER, workingState: 'thinking' });
  fake.on('sessions.listSubagentIds', (id) => (id === ORCHESTRATOR ? [HELPER] : []));
  fake.on(`set ${HELPER}`, () => {
    fake.opened.pop();
    throw refusal(`No active session found for ID: ${HELPER}`);
  });
  await pickAndSend(h, sessionId, 'autonomy', 'plan', 'Only plan this');
  await h.prompt(sessionId, 'More');
  assert.ok(isLimited(fake, ORCHESTRATOR));
  assert.deepEqual(warnings(), []);
});

test('an agent that refuses Plan or a lower level holds one message back and is asked again with the next', async () => {
  for (const [value, wanted] of [['plan', /could not make Writer read-only.*or stop Writer first/], ['off', /could not set Autonomy to Off for Writer.*or stop Writer first/]] as const) {
    const { fake, h, sessionId, warnings } = await withAgent();
    fake.on(`set ${AGENT}`, refuse()).on(`updateSettings ${AGENT}`, refuse());
    await assert.rejects(pickAndSend(h, sessionId, 'autonomy', value, 'Careful'), code(-32603, wanted));
    assert.equal(sent(fake), 0);
    await h.prompt(sessionId, 'More');
    await h.prompt(sessionId, 'Even more');
    assert.deepEqual([sent(fake), warnings()], [2, []]);
    fake.off(`set ${AGENT}`).off(`updateSettings ${AGENT}`);
    fake.calls.length = 0;
    await h.prompt(sessionId, 'And more');
    assert.equal(levelOf(fake, AGENT), 'off');
    assert.ok(!fake.calls.some((c) => c.name === `resume ${CLOSED}`), 'the others are left alone');
    await h.prompt(sessionId, 'The end');
    assert.equal(fake.calls.filter((c) => c.name === `set ${AGENT}`).length, 1);
  }
});

test('an agent that was deleted does not count as one that Plan does not hold', async () => {
  const { fake, h, sessionId, set, warnings } = await running();
  fake.on(`resume ${CLOSED}`, () => {
    throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' });
  });
  await set('autonomy', 'plan');
  await h.prompt(sessionId, 'Plan it');
  await tick();
  assert.deepEqual(warnings(), []);
});

for (const list of ['unstable.workstreams.list', 'sessions.listOpened', 'sessions.listSubagentIds'])
  test(`no message goes out in Plan while the agents are not known: ${list}`, async () => {
    const { fake, h, sessionId } = await running();
    fake.on(list, refuse());
    await assert.rejects(pickAndSend(h, sessionId, 'autonomy', 'plan', 'Only plan this'), { code: -32603 });
    await assert.rejects(h.prompt(sessionId, 'Again'), code(-32603, /Plan.*daemon is busy/));
    assert.equal(sent(fake), 0);
    fake.off(list);
    await h.prompt(sessionId, 'And again');
    assert.ok(isLimited(fake, ORCHESTRATOR) && isLimited(fake, CLOSED));
  });

test('no message goes out at a lower level while the agents at work are not known', async () => {
  const { fake, h, sessionId } = await withAgent();
  fake.on('sessions.listOpened', refuse());
  await assert.rejects(pickAndSend(h, sessionId, 'autonomy', 'off', 'Careful'), { code: -32603 });
  assert.equal(sent(fake), 0);
  fake.off('sessions.listOpened');
  await h.prompt(sessionId, 'Again');
  assert.equal(levelOf(fake, AGENT), 'off');
});

test('Plan put back after a lift reaches the agents, however often listing them fails, also after another restart', async () => {
  const { fake, h, sessionId, set } = await running();
  await set('autonomy', 'plan');
  const lifted = await reopen(fake, h, sessionId);
  for (const id of [ORCHESTRATOR, CLOSED]) fake.configure(id, { restrictToolIds: null, autonomyLevel: 'high' });
  fake.on('sessions.listSubagentIds', refuse());
  await lifted.open();
  await until(() => isLimited(fake, ORCHESTRATOR), 'the limits');
  await assert.rejects(lifted.again.prompt(sessionId, 'Go on planning'));
  const { again, open } = await reopen(fake, lifted.again, sessionId);
  await open();
  await assert.rejects(again.prompt(sessionId, 'Go on planning'));
  assert.equal(sent(fake), 0);
  fake.off('sessions.listSubagentIds');
  await again.prompt(sessionId, 'Go on planning');
  assert.ok(isLimited(fake, CLOSED), 'Sleeper can write while Plan is on');
});

test('the warning about a Plan that was lifted elsewhere names whom it does not hold', async () => {
  for (const [broken, whom] of [['sessions.listSubagentIds', /its agents could not be listed/], [`updateSettings ${ORCHESTRATOR}`, /^The orchestrator could not/]] as const) {
    const { fake, h, sessionId, set } = await running();
    await set('autonomy', 'plan');
    await h.prompt(sessionId, 'Plan it');
    fake.on(broken, refuse());
    fake.configure(ORCHESTRATOR, { restrictToolIds: null, autonomyLevel: 'high' });
    fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
    const warnings = () => h.of(sessionId, 'notice').filter((n) => n.severity === 'warning');
    await until(() => warnings().length > 0, 'the warning');
    assert.deepEqual(warnings().map((n) => n.title), ['Plan was lifted elsewhere']);
    assert.match(warnings()[0]!.description, whom);
  }
});

test('an agent or subagent that starts while Plan spreads is held too', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on(`resume ${CLOSED}`, () => {
    if (fake.opened.length > 1) return;
    fake.configure(LATE, { autonomyLevel: 'high' });
    fake.listed[0].agents.push({ id: LATE, title: 'Late', modifiedTime: new Date() });
    fake.opened.push({ id: HELPER, workingState: 'thinking' });
    fake.on('sessions.listSubagentIds', (id) => (id === LATE ? [HELPER] : []));
  });
  await set('autonomy', 'plan');
  await h.prompt(sessionId, 'Plan it');
  assert.ok(isLimited(fake, LATE));
  assert.equal(fake.settings.get(HELPER)?.restrictToolIds, PLAN_TOOLS);
});

test('an agent whose connection opens while Plan starts is held too', async () => {
  const { fake, set } = await running();
  fake.configure(AGENT, { autonomyLevel: 'high' });
  // The bridge lowers it to the level of the thread, and meanwhile the user picks Plan.
  await set('autonomy', 'medium');
  let picked: Promise<unknown> | undefined;
  fake.on(`updateSettings ${AGENT}`, async (change: any) => {
    picked ??= set('autonomy', 'plan');
    await tick();
    fake.configure(AGENT, change);
  });
  fake.spawn(AGENT, 'Writer');
  await until(() => picked !== undefined, 'the agent');
  await picked;
  assert.ok(isLimited(fake, AGENT));
});

test('an agent that refuses while the others are not known does not count as the last one left', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on('unstable.workstreams.list', refuse());
  await set('autonomy', 'plan');
  fake.on(`updateSettings ${AGENT}`, refuse());
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  fake.off('unstable.workstreams.list').off(`updateSettings ${AGENT}`);
  await h.prompt(sessionId, 'Plan it');
  for (const id of [AGENT, CLOSED]) assert.ok(isLimited(fake, id), id);
});

test('an agent that cannot be limited when it wakes is followed all the same, named and tried again', async () => {
  const { fake, h, sessionId, set, warnings } = await running();
  await set('autonomy', 'off');
  await h.prompt(sessionId, 'Careful');
  fake.configure(AGENT, { autonomyLevel: 'high' });
  fake.on(`updateSettings ${AGENT}`, refuse());
  fake.opened.push({ id: AGENT, workingState: 'thinking' });
  fake.spawn(AGENT, 'Writer');
  await until(() => warnings().length > 0, 'the warning');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  assert.deepEqual(warnings(), ['Writer may do more than you picked']);
  await h.prompt(sessionId, 'More');
  assert.equal(levelOf(fake, AGENT), 'off');
});

// --- ending Plan ------------------------------------------------------------------

test('Plan that ends halfway is ended for the rest with the next message', async () => {
  const { fake, h, sessionId, set } = await running();
  await set('autonomy', 'plan');
  await h.prompt(sessionId, 'Plan it');
  const before = sent(fake);
  fake.on('unstable.workstreams.list', refuse());
  await set('autonomy', 'low');
  await assert.rejects(h.prompt(sessionId, 'Build it'), { code: -32603 });
  assert.equal(sent(fake), before);
  fake.off('unstable.workstreams.list');
  await h.prompt(sessionId, 'Build it');
  await until(() => h.of(sessionId, 'notice').some((n) => n.title === 'Plan is off'), 'the notice');
  for (const id of [ORCHESTRATOR, CLOSED]) assert.deepEqual([fake.settings.get(id).restrictToolIds, levelOf(fake, id)], [undefined, 'low'], id);
});

test('a Plan that Droid will not end stays on, and one picked again on the way out holds everyone', async () => {
  const { fake, h, sessionId, set } = await running();
  await set('autonomy', 'plan');
  fake.on(`updateSettings ${ORCHESTRATOR}`, refuse());
  await set('autonomy', 'high');
  await assert.rejects(h.prompt(sessionId, 'Build it'));
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  fake.on('unstable.workstreams.list', refuse());
  await set('autonomy', 'high');
  fake.off('unstable.workstreams.list');
  await set('autonomy', 'plan');
  await h.prompt(sessionId, 'Plan it');
  for (const id of [ORCHESTRATOR, CLOSED]) assert.ok(isLimited(fake, id), id);
});
