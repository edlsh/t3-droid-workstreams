import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLAN_TOOLS } from '../src/options.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const LIMITS = { restrictToolIds: PLAN_TOOLS, autonomyLevel: 'off' };
const CLOSED = 'c1c1c1c1-0000-4000-8000-000000000001';
const ARCHIVED = 'a2a2a2a2-0000-4000-8000-000000000002';
const HELPER = 'b3b3b3b3-0000-4000-8000-000000000003';

const held = (fake: FakeDroid, id: string) => {
  const { restrictToolIds, autonomyLevel } = fake.settings.get(id) ?? {};
  return restrictToolIds === PLAN_TOOLS && autonomyLevel === 'off';
};
const shown = (options: any[] | null | undefined, id: string) => options!.find((o) => o.configId === id).currentValue;
const names = (fake: FakeDroid) => fake.calls.map((c) => c.name);
const setter = (h: ReturnType<typeof harness>, sessionId: string) => (configId: string, value: string) =>
  h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });

/** A running workstream with an agent at work, a closed one and an archived one. */
async function busy() {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }, { id: AGENT, workingState: 'thinking' }];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  await tick();
  const agent = (id: string, title: string, more = {}) => ({ id, title, modifiedTime: new Date(), ...more });
  fake.listed = [{ id: ORCHESTRATOR, agents: [agent(AGENT, 'Writer'), agent(CLOSED, 'Sleeper'), agent(ARCHIVED, 'Old one', { archivedTime: new Date() })] }];
  fake.calls.length = 0;
  return { fake, h, sessionId, set: setter(h, sessionId) };
}

const ask = (fake: FakeDroid, id: string, name: string) =>
  fake.handlers.get(id).permissionHandler({ toolUses: [{ toolUse: { id: 't', name, input: {} } }], options: [{ label: 'Yes', value: 'proceed_once' }] });

test('Plan holds the orchestrator and every agent, also those a message could wake', async () => {
  const { fake, set } = await busy();
  await set('collaboration_mode', 'plan');
  for (const id of [ORCHESTRATOR, AGENT, CLOSED, ARCHIVED]) assert.ok(held(fake, id), id);
  const about = (id: string) => names(fake).filter((n) => n.endsWith(id));
  assert.deepEqual(about(CLOSED), [`resume ${CLOSED}`, `updateSettings ${CLOSED}`, `close ${CLOSED}`]);
  assert.deepEqual(about(ARCHIVED), [`unarchive ${ARCHIVED}`, `resume ${ARCHIVED}`, `updateSettings ${ARCHIVED}`, `close ${ARCHIVED}`, `archive ${ARCHIVED}`]);
  assert.ok(!names(fake).includes(`close ${AGENT}`), 'an agent at work goes on');
});

test('Plan reaches the subagents that an agent has at work', async () => {
  const { fake, set } = await busy();
  fake.opened.push({ id: HELPER, workingState: 'thinking' });
  fake.on('sessions.listSubagentIds', (id) => (id === AGENT ? [HELPER, 'one that is done'] : []));
  await set('collaboration_mode', 'plan');
  assert.deepEqual(fake.settings.get(HELPER)?.restrictToolIds, PLAN_TOOLS);
  assert.ok(!names(fake).includes('set one that is done'));
});

test('leaving Plan lifts the limits and brings the level picked meanwhile', async () => {
  const { fake, set } = await busy();
  await set('collaboration_mode', 'plan');
  await set('autonomy', 'low');
  assert.ok(held(fake, ORCHESTRATOR) && held(fake, AGENT), 'a pick does not loosen Plan');
  await set('collaboration_mode', 'default');
  for (const id of [ORCHESTRATOR, AGENT, CLOSED, ARCHIVED]) assert.deepEqual([fake.settings.get(id).restrictToolIds, fake.settings.get(id).autonomyLevel], [undefined, 'low'], id);
});

test('a workstream started in Plan is limited from the start, and so is an agent it spawns', async () => {
  const { fake, h, sessionId } = await openThread();
  await setter(h, sessionId)('collaboration_mode', 'plan');
  await h.prompt(sessionId, 'Look around');
  const { restrictToolIds, autonomyLevel } = fake.calls[0]!.args[0] as any;
  assert.deepEqual({ restrictToolIds, autonomyLevel }, LIMITS);
  fake.configure(AGENT, { autonomyLevel: 'off' });
  fake.spawn(AGENT, 'Reader');
  await until(() => held(fake, AGENT), 'the limits');
});

test('while Plan is on, a write is refused without asking T3, whose Full access says yes', async () => {
  const { fake, h, set } = await busy();
  h.onAsk(async (request) => ({ outcome: { outcome: 'selected', optionId: request.options[0].optionId } }));
  await set('collaboration_mode', 'plan');
  assert.equal(await ask(fake, ORCHESTRATOR, 'Execute'), 'cancel');
  assert.equal(await ask(fake, AGENT, 'Create'), 'cancel');
  assert.equal(h.asked.length, 0);
  assert.equal(await ask(fake, AGENT, 'FetchUrl'), 'proceed_once', 'reading may still ask');
  await set('collaboration_mode', 'default');
  assert.equal(await ask(fake, AGENT, 'Execute'), 'proceed_once');
});

test('the thread says which agent Plan does not hold, and that agent gets no approvals', async () => {
  const { fake, h, sessionId, set } = await busy();
  h.onAsk(async (request) => ({ outcome: { outcome: 'selected', optionId: request.options[0].optionId } }));
  const broken = () => {
    throw new Error('daemon is busy');
  };
  fake.on(`set ${AGENT}`, broken).on(`updateSettings ${AGENT}`, broken);
  await set('collaboration_mode', 'plan');
  await assert.rejects(h.prompt(sessionId, 'Plan it'), /Writer/);
  await h.prompt(sessionId, 'Plan it');
  await until(() => h.news(sessionId).length > 0, 'the notice');
  assert.match(h.news(sessionId)[0]!.description, /its other agents can read but not change anything\. Plan does not hold Writer\./);
  assert.equal(await ask(fake, AGENT, 'Script'), 'cancel');
});

test('a Plan that T3 asked for shows as on also when Droid refused it, because T3 ends only what it sees', async () => {
  const { fake, h, sessionId, set } = await busy();
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('daemon is busy');
  });
  const { configOptions } = await set('collaboration_mode', 'plan');
  assert.equal(shown(configOptions, 'collaboration_mode'), 'plan');
  assert.ok(!held(fake, AGENT));
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  await set('collaboration_mode', 'default');
  await h.prompt(sessionId, 'Go on');
  assert.ok(!held(fake, ORCHESTRATOR) && !held(fake, AGENT));
});

test('Plan comes back when someone lifts it in the Factory app', async () => {
  const { fake, set } = await busy();
  await set('collaboration_mode', 'plan');
  fake.configure(ORCHESTRATOR, { restrictToolIds: null, autonomyLevel: 'high' });
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
  await until(() => held(fake, ORCHESTRATOR), 'the limits');
});

test('after T3 restarts, a Plan it no longer asks for ends with the next prompt', async () => {
  const { fake, h, sessionId, set } = await busy();
  await set('collaboration_mode', 'plan');
  await h.bridge.shutdown();
  const again = harness(fake, h.stateDir);
  await again.initialize();
  const { configOptions } = await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  assert.deepEqual([shown(configOptions, 'collaboration_mode'), shown(configOptions, 'autonomy')], ['default', 'keep']);
  assert.ok(held(fake, ORCHESTRATOR), 'nothing is loosened before T3 has said what it wants');
  await again.prompt(sessionId, 'Build it');
  assert.equal(fake.settings.get(ORCHESTRATOR).autonomyLevel, 'high');
  assert.equal(fake.settings.get(CLOSED).restrictToolIds, undefined);
  const order = names(fake);
  assert.ok(order.lastIndexOf(`updateSettings ${ORCHESTRATOR}`) < order.lastIndexOf(`queueMessage ${ORCHESTRATOR}`));
});

test('Plan holds an archived agent that this bridge still follows', async () => {
  const { fake, h, sessionId, set } = await busy();
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }];
  fake.listed[0].agents[0].archivedTime = new Date();
  fake.on(`resume ${AGENT}`, () => {
    throw new Error('Session is already attached on this connection');
  });
  await set('collaboration_mode', 'plan');
  assert.ok(held(fake, AGENT));
  assert.deepEqual(names(fake).filter((n) => n.endsWith(AGENT)), [`unarchive ${AGENT}`, `updateSettings ${AGENT}`, `archive ${AGENT}`]);
  await h.prompt(sessionId, 'Plan it');
  assert.deepEqual(h.of(sessionId, 'notice').filter((n) => n.severity === 'warning'), []);
});

test('the orchestrator is told once when Plan starts and once when it ends', async () => {
  const { fake, h, sessionId, set } = await busy();
  const send = async (text: string) => {
    await h.prompt(sessionId, text);
    return String(fake.calls.findLast((c) => c.name === `queueMessage ${ORCHESTRATOR}`)!.args[0]);
  };
  await set('collaboration_mode', 'plan');
  assert.match(await send('Look around'), /^Look around\n\n\(Plan mode is on:/);
  assert.equal(await send('More'), 'More');
  await set('collaboration_mode', 'default');
  assert.match(await send('Build it'), /^Build it\n\n\(Plan mode is off: .* all your tools again.*Your agents were not told/);
  assert.equal(await send('More'), 'More');
});

test('an orchestrator without agents that go on is not asked to tell them that Plan ended', async () => {
  const { fake, h, sessionId } = await openThread();
  const set = setter(h, sessionId);
  await h.prompt(sessionId, 'Go');
  fake.spawn(CLOSED, 'Old one');
  await until(() => fake.listeners.has(CLOSED), 'the agent');
  fake.toolCall(ORCHESTRATOR, 'away', 'ArchiveAgent', { sessionId: CLOSED }, 'archived');
  // A subagent is done with its work before anyone could tell it.
  fake.configure(AGENT, { autonomyLevel: 'low' });
  fake.opened = [{ id: AGENT, workingState: 'thinking' }];
  fake.send(ORCHESTRATOR, { type: 'child_session_available', childSessionId: AGENT, toolUseId: 'task', description: 'Look around' });
  await until(() => fake.listeners.has(AGENT), 'the subagent');
  await set('autonomy', 'plan');
  await h.prompt(sessionId, 'Look around');
  await set('autonomy', 'high');
  await h.prompt(sessionId, 'Build it');
  const sent = String(fake.calls.findLast((c) => c.name === `queueMessage ${ORCHESTRATOR}`)!.args[0]);
  assert.match(sent, /^Build it\n\n\(Plan mode is off: .*missing before\.\)$/);
});

test('Plan picked under Autonomy holds everyone until a level is picked, whatever mode T3 asks for', async () => {
  const { fake, h, sessionId, set } = await busy();
  const everyone = [ORCHESTRATOR, AGENT, CLOSED, ARCHIVED];
  assert.equal(shown((await set('autonomy', 'plan')).configOptions, 'autonomy'), 'picked');
  for (const id of everyone) assert.ok(held(fake, id), id);
  assert.equal(await ask(fake, ORCHESTRATOR, 'Execute'), 'cancel');
  await set('collaboration_mode', 'default');
  await h.prompt(sessionId, 'Plan it');
  for (const id of everyone) assert.ok(held(fake, id), `${id} after a message`);
  await set('autonomy', 'medium');
  for (const id of everyone) assert.deepEqual([fake.settings.get(id).restrictToolIds, fake.settings.get(id).autonomyLevel], [undefined, 'medium'], id);
});

test('a picked Plan outlives a restart of T3, also when it was lifted meanwhile', async () => {
  for (const lifted of [false, true]) {
    const { fake, h, sessionId, set } = await busy();
    await set('autonomy', 'plan');
    await h.bridge.shutdown();
    if (lifted) for (const id of [ORCHESTRATOR, CLOSED]) fake.configure(id, { restrictToolIds: null, autonomyLevel: 'high' });
    const again = harness(fake, h.stateDir);
    await again.initialize();
    const { configOptions } = await again.agent.request('session/resume', { sessionId, cwd: '/work' });
    assert.equal(shown(configOptions, 'autonomy'), 'picked');
    await again.prompt(sessionId, 'Go on planning');
    for (const id of [ORCHESTRATOR, CLOSED]) assert.ok(held(fake, id), `${id}, lifted: ${lifted}`);
    await setter(again, sessionId)('autonomy', 'high');
    assert.equal(fake.settings.get(ORCHESTRATOR).restrictToolIds, undefined);
    await again.bridge.shutdown();
  }
});

test('the picker goes on showing Plan after a change in the Factory app', async () => {
  const { fake, h, sessionId, set } = await busy();
  await set('autonomy', 'plan');
  fake.configure(ORCHESTRATOR, { restrictToolIds: null, autonomyLevel: 'high', modelId: 'small' });
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
  await until(() => held(fake, ORCHESTRATOR), 'the limits');
  const updates = h.of(sessionId, 'config_option_update');
  assert.deepEqual(updates.map((u) => [shown(u.configOptions, 'autonomy'), shown(u.configOptions, 'model')]), [['picked', 'small']]);
});

test('a level picked while Plan still reaches agents leaves none of them limited', async () => {
  const { fake, set } = await busy();
  fake.on(`resume ${CLOSED}`, () => new Promise((resolve) => setTimeout(resolve, 20)));
  await Promise.all([set('autonomy', 'plan'), set('autonomy', 'low')]);
  for (const id of [ORCHESTRATOR, AGENT, CLOSED, ARCHIVED]) assert.deepEqual([fake.settings.get(id).restrictToolIds, fake.settings.get(id).autonomyLevel], [undefined, 'low'], id);
});

test('the thread says once that Plan is on, also in a new thread that starts with it, and once that it is off', async () => {
  const { h, sessionId } = await openThread();
  const set = setter(h, sessionId);
  const titles = () => h.of(sessionId, 'notice').map((n) => n.title);
  await set('autonomy', 'plan');
  await h.prompt(sessionId, 'Look around');
  await h.prompt(sessionId, 'More');
  await until(() => titles().length > 0, 'the notice');
  assert.deepEqual(titles(), ['Plan is on']);
  await set('autonomy', 'high');
  await h.prompt(sessionId, 'Build it');
  await until(() => titles().length > 1, 'the second notice');
  assert.deepEqual(titles(), ['Plan is on', 'Plan is off']);
});

test('the notice says how this Plan ends', async () => {
  for (const [option, how] of [['autonomy', /pick a level/], ['collaboration_mode', /ends with your next message/]] as const) {
    const { h, sessionId } = await openThread();
    await setter(h, sessionId)(option, 'plan');
    await h.prompt(sessionId, 'Look around');
    await until(() => h.of(sessionId, 'notice').length > 0, 'the notice');
    assert.match(h.of(sessionId, 'notice')[0]!.description, how);
  }
});

test('no message goes out while a picked Plan cannot be put back', async () => {
  const { fake, h, sessionId, set } = await busy();
  await set('autonomy', 'plan');
  await h.bridge.shutdown();
  fake.configure(ORCHESTRATOR, { restrictToolIds: null, autonomyLevel: 'high' });
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('daemon is busy');
  });
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  fake.calls.length = 0;
  await assert.rejects(again.prompt(sessionId, 'Go on planning'));
  assert.ok(!names(fake).includes(`queueMessage ${ORCHESTRATOR}`));
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  await again.prompt(sessionId, 'Go on planning');
  assert.ok(held(fake, ORCHESTRATOR));
});
