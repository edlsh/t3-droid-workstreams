// What agents and helpers have after Plan: no more than before it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLAN_TOOLS } from '../src/options.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const HELPER = 'b3b3b3b3-0000-4000-8000-000000000003';
const CLOSED = 'c1c1c1c1-0000-4000-8000-000000000001';

const setter = (h: ReturnType<typeof harness>, sessionId: string) => (value: string) =>
  h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value });
const limits = (fake: FakeDroid, id: string) => {
  const { restrictToolIds, autonomyLevel } = fake.settings.get(id) ?? {};
  return [restrictToolIds, autonomyLevel];
};
const names = (fake: FakeDroid) => fake.calls.map((c) => c.name);
const refuse = () => {
  throw new Error('daemon is busy');
};

/** A thread at `high` whose orchestrator runs. */
async function running() {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }];
  const joined = async (id: string) => {
    await until(() => fake.listeners.has(id), id);
    await tick();
  };
  return {
    ...{ fake, h, sessionId, pick: setter(h, sessionId) },
    async agent(id: string, settings: object) {
      fake.opened.push({ id, workingState: 'thinking' });
      fake.configure(id, { ...settings });
      fake.spawn(id, 'Writer');
      await joined(id);
    },
    async helper(settings: object, by = ORCHESTRATOR) {
      fake.opened.push({ id: HELPER, workingState: 'thinking' });
      fake.configure(HELPER, { ...settings });
      fake.send(by, { type: 'child_session_available', childSessionId: HELPER, subagentType: 'explorer', description: 'Look', toolUseId: 'task-1' });
      await joined(HELPER);
    },
  };
}

async function reopened(fake: FakeDroid, h: ReturnType<typeof harness>, sessionId: string) {
  await h.bridge.shutdown();
  fake.listeners.clear();
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  return { again, pick: setter(again, sessionId) };
}

// --- helpers --------------------------------------------------------------------

for (const by of [ORCHESTRATOR, AGENT])
  test(`Plan takes nothing from a helper that only reads, and gives it nothing (started by ${by === AGENT ? 'an agent' : 'the orchestrator'})`, async () => {
    const { fake, pick, agent, helper } = await running();
    await agent(AGENT, { autonomyLevel: 'high' });
    await helper({ restrictToolIds: ['Read', 'Grep'], autonomyLevel: 'low' }, by);
    for (const value of ['plan', 'high']) {
      await pick(value);
      assert.deepEqual(limits(fake, HELPER), [['Read', 'Grep'], 'low'], value);
    }
  });

for (const tools of [['Read', 'Edit'], [], undefined])
  test(`a helper with ${tools === undefined ? 'all tools' : `the tools [${tools}]`} only reads during Plan, and then has its own tools again`, async () => {
    for (const isReopened of [false, true]) {
      const { fake, h, sessionId, pick, helper } = await running();
      await helper({ restrictToolIds: tools, autonomyLevel: 'low' });
      await pick('plan');
      assert.deepEqual(limits(fake, HELPER), [PLAN_TOOLS, 'low']);
      const next = isReopened ? (await reopened(fake, h, sessionId)).pick : pick;
      await next('high');
      assert.deepEqual(limits(fake, HELPER), [tools, 'low'], `reopened: ${isReopened}`);
    }
  });

test('a helper does not go on with more than the level that ends Plan', async () => {
  const { fake, pick, helper } = await running();
  await helper({ restrictToolIds: ['Read', 'Edit'], autonomyLevel: 'high' });
  await pick('plan');
  await pick('low');
  assert.deepEqual(limits(fake, HELPER), [['Read', 'Edit'], 'low']);
});

for (const missing of ['connection', 'level'])
  test(`a helper stays limited until it can be checked after a restart: missing ${missing}`, async () => {
    const { fake, h, sessionId, pick, helper } = await running();
    await helper({ restrictToolIds: ['Read', 'Edit'], autonomyLevel: 'high' });
    await pick('plan');
    const { again, pick: next } = await reopened(fake, h, sessionId);
    if (missing === 'connection') fake.on(`resume ${HELPER}`, refuse);
    else fake.configure(HELPER, { autonomyLevel: undefined });
    await next('low');
    for (const text of ['One', 'Two']) {
      await assert.rejects(again.prompt(sessionId, text), /check.*(daemon is busy|autonomy)/i);
      assert.deepEqual(limits(fake, HELPER)[0], PLAN_TOOLS);
    }
    fake.off(`resume ${HELPER}`);
    fake.configure(HELPER, { autonomyLevel: 'high' });
    await again.prompt(sessionId, 'Three');
    assert.deepEqual(limits(fake, HELPER), [['Read', 'Edit'], 'low']);
  });

test('starting Plan before reconnecting preserves narrower helper tools and an agent’s lower level', async () => {
  const { fake, h, sessionId, agent, helper } = await running();
  await agent(AGENT, { autonomyLevel: 'off' });
  await helper({ restrictToolIds: ['Read'], autonomyLevel: 'low' }, AGENT);
  const { pick } = await reopened(fake, h, sessionId);
  await pick('plan');
  assert.deepEqual(limits(fake, HELPER), [['Read'], 'low']);
  await pick('high');
  assert.deepEqual(limits(fake, HELPER), [['Read'], 'low']);
  assert.deepEqual(limits(fake, AGENT), [undefined, 'off']);
});

test('a helper that starts during Plan gets its tool list and keeps its own level, and nobody knows what else to give it later', async () => {
  const { fake, pick, helper } = await running();
  await pick('plan');
  await helper({ autonomyLevel: 'low' });
  assert.deepEqual(limits(fake, HELPER), [PLAN_TOOLS, 'low']);
  await pick('high');
  assert.deepEqual(limits(fake, HELPER), [PLAN_TOOLS, 'low']);
});

test('Plan does not wake a helper that is done', async () => {
  const { fake, h, sessionId, pick, helper } = await running();
  await helper({ autonomyLevel: 'low' });
  fake.send(ORCHESTRATOR, { type: 'child_session_settled', childSessionId: HELPER, toolUseId: 'task-1', status: 'completed' });
  fake.opened.pop();
  await tick();
  fake.calls.length = 0;
  await pick('plan');
  const { again, pick: next } = await reopened(fake, h, sessionId);
  await next('high');
  await again.prompt(sessionId, 'Go on');
  assert.deepEqual(names(fake).filter((n) => n.endsWith(HELPER)), []);
});

for (const by of [ORCHESTRATOR, AGENT])
  test(`a helper that started while T3 was closed is no agent either (started by ${by === AGENT ? 'an agent' : 'the orchestrator'})`, async () => {
    const { fake, h, sessionId, agent } = await running();
    await agent(AGENT, { autonomyLevel: 'high' });
    await h.bridge.shutdown();
    fake.opened.push({ id: HELPER, workingState: 'thinking', parentSessionId: by } as any);
    fake.configure(HELPER, { restrictToolIds: ['Read', 'Edit'], autonomyLevel: 'low' });
    fake.on('sessions.listSubagentIds', (id) => (id === by ? [HELPER] : []));
    const { again, pick } = await reopened(fake, h, sessionId);
    await again.prompt(sessionId, 'Go on');
    await until(() => fake.listeners.has(HELPER), 'the helper');
    await tick();
    await pick('plan');
    assert.deepEqual(limits(fake, HELPER), [PLAN_TOOLS, 'low']);
    await pick('high');
    assert.deepEqual(limits(fake, HELPER), [['Read', 'Edit'], 'low']);
  });

test('Plan ends also when the agent that started a helper is gone', async () => {
  const { fake, h, sessionId, pick, agent } = await running();
  await agent(AGENT, { autonomyLevel: 'high' });
  await pick('plan');
  fake.on('sessions.listSubagentIds', () => {
    throw Object.assign(new Error('gone'), { code: 'SESSION_NOT_FOUND' });
  });
  await pick('high');
  assert.deepEqual(limits(fake, AGENT), [undefined, 'high']);
  await h.prompt(sessionId, 'Go on');
});

// --- agents ---------------------------------------------------------------------

test('an agent that was set lower gets no more than that when Plan ends, whichever level is picked', async () => {
  for (const [picked, wanted] of [['high', 'low'], ['medium', 'low'], ['low', 'low'], ['off', 'off']] as const) {
    const { fake, pick, agent } = await running();
    await agent(AGENT, { autonomyLevel: 'high' });
    fake.configure(AGENT, { autonomyLevel: 'low' });
    await pick('plan');
    assert.deepEqual(limits(fake, AGENT), [PLAN_TOOLS, 'off']);
    await pick(picked);
    assert.deepEqual(limits(fake, AGENT), [undefined, wanted], picked);
  }
});

test('the same for one that asks before everything, and after T3 was restarted during Plan', async () => {
  const { fake, h, sessionId, pick, agent } = await running();
  await agent(AGENT, { autonomyLevel: 'high' });
  fake.configure(AGENT, { autonomyLevel: 'off' });
  await pick('plan');
  const { pick: next } = await reopened(fake, h, sessionId);
  await next('high');
  assert.deepEqual(limits(fake, AGENT), [undefined, 'off']);
});

test('the same for one that is closed or archived', async () => {
  for (const more of [{}, { archivedTime: new Date() }]) {
    const { fake, pick } = await running();
    fake.listed = [{ id: ORCHESTRATOR, agents: [{ id: CLOSED, title: 'Sleeper', modifiedTime: new Date(), ...more }] }];
    fake.configure(CLOSED, { autonomyLevel: 'low' });
    await pick('plan');
    assert.deepEqual(limits(fake, CLOSED), [PLAN_TOOLS, 'off']);
    await pick('high');
    assert.deepEqual(limits(fake, CLOSED), [undefined, 'low']);
  }
});

test('the same when Droid first refuses to end Plan and the user picks Plan again', async () => {
  const { fake, pick, agent } = await running();
  await agent(AGENT, { autonomyLevel: 'high' });
  fake.configure(AGENT, { autonomyLevel: 'low' });
  await pick('plan');
  fake.on(`updateSettings ${ORCHESTRATOR}`, refuse);
  await pick('high');
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  await pick('plan');
  await pick('high');
  assert.deepEqual(limits(fake, AGENT), [undefined, 'low']);
});

test('the same for one that takes the end of Plan only later: with the next message, or when it wakes', async () => {
  for (const isWoken of [false, true]) {
    const { fake, h, sessionId, pick, agent } = await running();
    if (isWoken) fake.listed = [{ id: ORCHESTRATOR, agents: [{ id: AGENT, title: 'Writer', modifiedTime: new Date() }] }];
    else await agent(AGENT, { autonomyLevel: 'high' });
    fake.configure(AGENT, { autonomyLevel: 'low' });
    await pick('plan');
    const calls = ['set', 'updateSettings', 'resume'].map((name) => `${name} ${AGENT}`);
    for (const call of calls) fake.on(call, refuse);
    await pick('high');
    assert.deepEqual(limits(fake, AGENT), [PLAN_TOOLS, 'off']);
    for (const call of calls) fake.off(call);
    if (isWoken) fake.toolCall(ORCHESTRATOR, 'send', 'SendMessage', { sessionId: AGENT, message: 'Go on' }, 'Sent');
    else await h.prompt(sessionId, 'Go on');
    await until(() => limits(fake, AGENT)[1] !== 'off', 'the end of Plan');
    await tick();
    assert.deepEqual(limits(fake, AGENT), [undefined, 'low'], `woken: ${isWoken}`);
  }
});

test('an agent with a tool list of its own has that again after Plan', async () => {
  const { fake, pick, agent } = await running();
  await agent(AGENT, { autonomyLevel: 'high', restrictToolIds: ['Read'] });
  await pick('plan');
  assert.deepEqual(limits(fake, AGENT), [PLAN_TOOLS, 'off']);
  await pick('high');
  assert.deepEqual(limits(fake, AGENT), [['Read'], 'high']);
});

test('agents that were level with the thread, or started during Plan, get the level that ends it', async () => {
  const { fake, pick, agent } = await running();
  await agent(AGENT, { autonomyLevel: 'high' });
  await pick('low');
  await pick('plan');
  await agent(CLOSED, { autonomyLevel: 'off' });
  await pick('high');
  for (const id of [AGENT, CLOSED]) assert.deepEqual(limits(fake, id), [undefined, 'high'], id);
});

test('an agent that refused a raise gets the higher level after Plan but keeps its own tools', async () => {
  const { fake, pick, agent } = await running();
  await agent(AGENT, { autonomyLevel: 'low', restrictToolIds: ['Read'] });
  await pick('low');
  fake.on(`set ${AGENT}`, refuse).on(`updateSettings ${AGENT}`, refuse);
  await pick('high');
  fake.off(`set ${AGENT}`).off(`updateSettings ${AGENT}`);
  assert.deepEqual(limits(fake, AGENT), [['Read'], 'low']);
  await pick('plan');
  await pick('high');
  assert.deepEqual(limits(fake, AGENT), [['Read'], 'high']);
});

test('what an agent had before an earlier Plan does not count in the next one', async () => {
  const { fake, pick, agent } = await running();
  await agent(AGENT, { autonomyLevel: 'high' });
  fake.configure(AGENT, { autonomyLevel: 'low' });
  await pick('plan');
  await pick('high');
  fake.configure(AGENT, { autonomyLevel: 'high' });
  await pick('plan');
  await pick('high');
  assert.deepEqual(limits(fake, AGENT), [undefined, 'high']);
});
