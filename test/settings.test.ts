import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JsonRpcRequestError } from '@factory/droid-sdk';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, until } from './fake.ts';

const refusal = (message: string) => new JsonRpcRequestError(message, { code: -32602, message }, '1');
const valueOf = (options: any[], id: string) => options.find((o) => o.configId === id)?.currentValue;

async function running(fake = new FakeDroid()) {
  const { h, sessionId } = await openThread(fake);
  await h.prompt(sessionId, 'Go');
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
  const changes = (name: string) => fake.calls.filter((c) => c.name === name).map((c) => c.args[0]);
  return { fake, h, sessionId, set, changes };
}

async function withAgent() {
  const all = await running();
  all.fake.opened = [{ id: AGENT, workingState: 'thinking' }];
  all.fake.spawn(AGENT, 'Writer');
  await until(() => all.fake.listeners.has(AGENT), 'the agent');
  all.fake.calls.length = 0;
  return all;
}

test('going back to a model tells Droid its default effort', async () => {
  const { set, changes } = await running();
  await set('effort', 'high');
  await set('model', 'small');
  await set('model', 'big');
  assert.deepEqual(changes(`updateSettings ${ORCHESTRATOR}`).at(-1), { modelId: 'big', reasoningEffort: 'low' });
  assert.deepEqual(changes(`updateSettings ${ORCHESTRATOR}`)[1], { modelId: 'small', reasoningEffort: 'none' });
});

test('a change made elsewhere shows in T3, and one made in T3 is not told twice', async () => {
  const { fake, h, sessionId, set } = await running();
  const updates = () => h.of(sessionId, 'config_option_update');
  await set('autonomy', 'low');
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'low' } });
  assert.equal(updates().length, 0);

  fake.configure(ORCHESTRATOR, { modelId: 'small', reasoningEffort: 'none' });
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { modelId: 'small' } });
  await until(() => updates().length === 1, 'the update');
  assert.equal(valueOf(updates()[0]!.configOptions, 'model'), 'small');
});

test('a resumed workstream shows the model it really has', async () => {
  const { fake, h, sessionId } = await running();
  await h.bridge.shutdown();
  fake.configure(ORCHESTRATOR, { modelId: 'small' });
  const again = harness(fake, h.stateDir);
  await again.initialize();
  const { configOptions } = await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  assert.equal(valueOf(configOptions!, 'model'), 'small');
});

test('a model that Droid refuses is a wrong choice, and the list is read again', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on('updateSettings', () => {
    throw refusal('Unknown model: small');
  });
  fake.models = fake.models.filter((m) => m.id !== 'small');
  await assert.rejects(set('model', 'small'), (error: any) => error.code === -32602 && /Unknown model: small/.test(error.message));
  await until(() => h.of(sessionId, 'config_option_update').length === 1, 'the new list');
  const model = h.of(sessionId, 'config_option_update')[0]!.configOptions.find((o: any) => o.configId === 'model');
  assert.equal(model.currentValue, 'big');
  assert.ok(!model.options.some((o: any) => o.value === 'small'));
});

test('a model switch does not dismiss a lower level that Droid cannot apply', async () => {
  const fake = new FakeDroid();
  fake.defaults = { missionOrchestratorModel: 'big', availableAutonomyLevels: ['off', 'high'] };
  const { h, sessionId, set } = await running(fake);
  await set('autonomy', 'low');
  await set('model', 'small');
  await assert.rejects(h.prompt(sessionId, 'Wait'), /does not offer Autonomy Low.*not sent/);
  await set('autonomy', 'off');
  await h.prompt(sessionId, 'Go');
  assert.equal(fake.settings.get(ORCHESTRATOR).autonomyLevel, 'off');
});

for (const id of ['model', 'agent_model']) {
  test(`an open thread can pick a newly available ${id} without reopening`, async () => {
    const { fake, set, changes } = await running();
    fake.models.push({ id: 'new', displayName: 'New' });
    const { configOptions } = await set(id, 'new');
    assert.equal(valueOf(configOptions, id), 'new');
    if (id === 'model') assert.equal(fake.settings.get(ORCHESTRATOR).modelId, 'new');
    else assert.partialDeepStrictEqual(changes('agentSettings').at(-1), { agentModel: 'new' });
    await assert.rejects(set(id, 'unknown'), (error: any) => error.code === -32602);
  });
}

test('running agents follow the autonomy and the model they share with the orchestrator', async () => {
  const { set, changes } = await withAgent();
  await set('autonomy', 'low');
  await set('model', 'small');
  assert.deepEqual(changes(`set ${AGENT}`), [{ autonomyLevel: 'low' }, { modelId: 'small', reasoningEffort: 'none' }]);
});

test('an agent with a model of its own keeps it when the orchestrator changes', async () => {
  const { set, changes } = await withAgent();
  await set('agent_model', 'big');
  await set('agent_effort', 'high');
  const before = changes(`set ${AGENT}`).length;
  await set('model', 'small');
  assert.equal(changes(`set ${AGENT}`).length, before);
});

test('a helper keeps the model it was started with', async () => {
  const { fake, set, changes } = await withAgent();
  const helper = 'b3b3b3b3-0000-4000-8000-000000000003';
  fake.opened.push({ id: helper, workingState: 'thinking' });
  fake.send(ORCHESTRATOR, { type: 'child_session_available', childSessionId: helper, description: 'Look', toolUseId: 'task-1' });
  await until(() => fake.listeners.has(helper), 'the helper');
  await set('model', 'small');
  assert.equal(changes(`set ${AGENT}`).length, 1);
  assert.deepEqual(changes(`set ${helper}`), []);
});

test('a new thread starts on the autonomy from the Droid settings', async () => {
  const fake = new FakeDroid();
  fake.defaults = { missionOrchestratorModel: 'big', autonomyLevel: 'medium' };
  const { h, sessionId } = await openThread(fake, { defaultAutonomy: undefined });
  await h.prompt(sessionId, 'Go');
  assert.equal((fake.calls[0]!.args[0] as any).autonomyLevel, 'medium');
});

test('a default that cannot run a workstream is replaced by the worker model, and T3 shows which', async () => {
  const fake = new FakeDroid();
  fake.models = [{ id: 'auto', displayName: 'Auto', kind: 'router' }, { id: 'first', displayName: 'First' }, { id: 'worker', displayName: 'Worker' }];
  fake.defaults = { modelId: 'auto', newSessionModelId: 'auto', missionSettings: { workerModel: 'worker' } };
  const h = harness(fake);
  await h.initialize();
  const { configOptions } = await h.agent.request('session/new', { cwd: '/work' });
  assert.equal(valueOf(configOptions!, 'model'), 'worker');
});
