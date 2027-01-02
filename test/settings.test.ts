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

function effortFake() {
  const fake = new FakeDroid();
  fake.models = [
    { id: 'big', displayName: 'Big', supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
    { id: 'deepseek', displayName: 'DeepSeek', supportedReasoningEfforts: ['off', 'low', 'high'], defaultReasoningEffort: 'high', isCustom: true },
    { id: 'flash', displayName: 'Flash', supportedReasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high', isCustom: true },
  ];
  fake.defaults = { missionOrchestratorModel: 'big' };
  return fake;
}
const effortOption = (options: any[], id = 'agent_effort') => options.find((o) => o.configId === id);
const effortValues = (options: any[]) => effortOption(options)?.options.map((o: any) => o.value);

test('an unsupported agent effort is surfaced before the first prompt instead of normalized', async () => {
  const fake = effortFake();
  const { h, sessionId } = await openThread(fake);
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value }) as Promise<any>;
  const { configOptions: afterModel } = await set('agent_model', 'deepseek');
  assert.deepEqual(effortValues(afterModel), ['default', 'off', 'low', 'high']);

  const { configOptions: afterMax } = await set('agent_effort', 'max');
  assert.deepEqual(effortValues(afterMax), ['default', 'off', 'low', 'high']);
  assert.equal(effortOption(afterMax)!.currentValue, 'default', 'max is not silently stored as high');
  assert.match(effortOption(afterMax)!.description ?? '', /Max is not supported by DeepSeek/);
  await assert.rejects(h.prompt(sessionId, 'Go'), (error: any) => error.code === -32603 && /Agent effort Max is not supported by DeepSeek.*message was not sent/i.test(error.message));
  assert.ok(!fake.calls.some((c) => c.name === 'start' || c.name.startsWith('queueMessage')), 'no workstream started or message spent');
  assert.ok(!fake.calls.some((c) => JSON.stringify(c.args).includes('max')));

  const { configOptions: afterHigh } = await set('agent_effort', 'high');
  assert.equal(valueOf(afterHigh, 'agent_effort'), 'high');
  await h.prompt(sessionId, 'Go');
  const start = fake.calls.find((c) => c.name === 'start')!.args[0] as any;
  assert.deepEqual([start.modelId, start.agentModel, start.agentReasoningEffort], ['big', 'deepseek', 'high']);
  assert.ok(fake.calls.some((c) => c.name.startsWith('queueMessage')));
});

test('a stale ACP client sending max after resume is rejected before spend', async () => {
  const fake = effortFake();
  const open = await running(fake);
  await open.set('agent_model', 'deepseek');
  await open.set('agent_effort', 'high');
  await open.h.bridge.shutdown();
  const again = harness(fake, open.h.stateDir);
  await again.initialize();
  const resumed = await again.agent.request('session/resume', { sessionId: open.sessionId, cwd: '/work' });
  assert.equal(valueOf(resumed.configOptions as any[], 'agent_effort'), 'high');
  const { configOptions } = await again.agent.request('session/set_config_option', {
    sessionId: open.sessionId,
    configId: 'agent_effort',
    type: 'id',
    value: 'max',
  });
  const option = effortOption(configOptions as any[])!;
  assert.equal(option.currentValue, 'high');
  assert.deepEqual(effortValues(configOptions as any[]), ['default', 'off', 'low', 'high']);
  assert.match(option.description ?? '', /Max is not supported by DeepSeek/);
  const before = fake.calls.filter((c) => c.name.startsWith('queueMessage')).length;
  await assert.rejects(again.prompt(open.sessionId, 'More'), (error: any) => error.code === -32603 && /Agent effort Max is not supported by DeepSeek.*message was not sent/i.test(error.message));
  assert.equal(fake.calls.filter((c) => c.name.startsWith('queueMessage')).length, before, 'the stale prompt is not spent');
  assert.ok(!fake.calls.some((c) => JSON.stringify(c.args).includes('max')));
});

test('a saved stale max survives resume when Droid reports high', async () => {
  const fake = effortFake();
  const open = await running(fake);
  await open.set('agent_model', 'deepseek');
  await open.set('agent_effort', 'max');
  fake.configure(ORCHESTRATOR, { tags: [{ name: 'mission-v2', metadata: { kind: 'orchestrator', agentModel: 'deepseek', agentReasoningEffort: 'high' } }] });
  await open.h.bridge.shutdown();
  const again = harness(fake, open.h.stateDir);
  await again.initialize();
  const { configOptions } = await again.agent.request('session/resume', { sessionId: open.sessionId, cwd: '/work' });
  const option = effortOption(configOptions as any[])!;
  assert.equal(option.currentValue, 'high');
  assert.deepEqual(effortValues(configOptions as any[]), ['default', 'off', 'low', 'high']);
  assert.match(option.description ?? '', /Max is not supported by DeepSeek/);
  const before = fake.calls.filter((c) => c.name.startsWith('queueMessage')).length;
  await assert.rejects(again.prompt(open.sessionId, 'More'), (error: any) => error.code === -32603 && /Agent effort Max is not supported by DeepSeek.*message was not sent/i.test(error.message));
  assert.equal(fake.calls.filter((c) => c.name.startsWith('queueMessage')).length, before, 'the saved stale request still blocks after resume');
  assert.ok(!fake.calls.some((c) => JSON.stringify(c.args).includes('max')));
});

test('a supported max stays selected and reaches the workstream start unchanged', async () => {
  const fake = effortFake();
  const { h, sessionId } = await openThread(fake);
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value }) as Promise<any>;
  const { configOptions: afterModel } = await set('agent_model', 'flash');
  assert.ok(effortValues(afterModel).includes('max'));
  const { configOptions: afterMax } = await set('agent_effort', 'max');
  assert.equal(valueOf(afterMax, 'agent_effort'), 'max');
  await h.prompt(sessionId, 'Go');
  const start = fake.calls.find((c) => c.name === 'start')!.args[0] as any;
  assert.deepEqual([start.modelId, start.agentModel, start.agentReasoningEffort], ['big', 'flash', 'max']);
  assert.ok(fake.calls.some((c) => c.name.startsWith('queueMessage')));
});

const agentTags = (effort: string) => [{ name: 'mission-v2', metadata: { kind: 'orchestrator', agentModel: 'flash', agentReasoningEffort: effort } }];

test('a Droid refusal of an explicit start effort blocks the first prompt until it is changed', async () => {
  const fake = effortFake();
  fake.beforeStart = async () => fake.configure(ORCHESTRATOR, { tags: agentTags('high') });
  const { h, sessionId } = await openThread(fake);
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value }) as Promise<any>;
  await set('agent_model', 'flash');
  await set('agent_effort', 'max');
  await assert.rejects(
    h.prompt(sessionId, 'Go'),
    (error: any) => error.code === -32603 && /Agent effort Max was not accepted by Flash \(the effective level is High\), so your message was not sent/.test(error.message),
  );
  const start = fake.calls.find((c) => c.name === 'start')!.args[0] as any;
  assert.deepEqual([start.agentModel, start.agentReasoningEffort], ['flash', 'max']);
  assert.ok(!fake.calls.some((c) => c.name.startsWith('queueMessage')), 'no message is spent after the refusal');
  const shown = effortOption(h.of(sessionId, 'config_option_update').at(-1)!.configOptions as any[])!;
  assert.equal(shown.currentValue, 'high');
  assert.match(shown.description ?? '', /Requested Max was not accepted by Flash/);

  await set('agent_effort', 'high');
  await h.prompt(sessionId, 'Go again');
  assert.equal(fake.calls.filter((c) => c.name.startsWith('queueMessage')).length, 1);
});

test('Droid refusing a supported max on update blocks the next prompt until it is changed', async () => {
  const fake = effortFake();
  fake.on('unstable.workstreams.updateSettings', (_orchestrator: unknown, settings: any) => {
    fake.configure(ORCHESTRATOR, { tags: agentTags(settings.agentReasoningEffort === 'max' ? 'high' : settings.agentReasoningEffort) });
  });
  const { h, sessionId } = await openThread(fake);
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value }) as Promise<any>;
  await set('agent_model', 'flash');
  await h.prompt(sessionId, 'Go');
  const sent = () => fake.calls.filter((c) => c.name.startsWith('queueMessage')).length;
  const before = sent();
  const { configOptions } = await set('agent_effort', 'max');
  const shown = effortOption(configOptions as any[])!;
  assert.equal(shown.currentValue, 'high');
  assert.match(shown.description ?? '', /Requested Max was not accepted by Flash \(the effective level is High\)/);
  await assert.rejects(
    h.prompt(sessionId, 'More'),
    (error: any) => error.code === -32603 && /Agent effort Max was not accepted by Flash \(the effective level is High\), so your message was not sent/.test(error.message),
  );
  assert.equal(sent(), before, 'the refused request blocks the prompt');

  fake.configure(ORCHESTRATOR, { tags: agentTags('low') });
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { tags: agentTags('low') } });
  const latest = () => {
    const update = h.of(sessionId, 'config_option_update').at(-1);
    return update === undefined ? undefined : effortOption(update.configOptions as any[]);
  };
  await until(() => latest()?.currentValue === 'low', 'the later report');
  assert.match(latest()!.description ?? '', /Requested Max was not accepted by Flash \(the effective level is Low\)/);
  await assert.rejects(
    h.prompt(sessionId, 'Still blocked'),
    (error: any) => error.code === -32603 && /Agent effort Max was not accepted by Flash \(the effective level is Low\), so your message was not sent/.test(error.message),
  );
  assert.equal(sent(), before, 'a later Droid report does not clear the refused request');

  const fixed = await set('agent_effort', 'high');
  assert.equal(effortOption(fixed.configOptions as any[])!.description, undefined);
  await h.prompt(sessionId, 'Go again');
  assert.equal(sent(), before + 1);
});

test('a supported max update is sent unchanged and remains selected', async () => {
  const fake = effortFake();
  const { h, sessionId } = await openThread(fake);
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value }) as Promise<any>;
  await set('agent_model', 'flash');
  await h.prompt(sessionId, 'Go');
  fake.on('unstable.workstreams.updateSettings', (_orchestrator: unknown, settings: any) => {
    if (settings.agentReasoningEffort === 'max') fake.configure(ORCHESTRATOR, { tags: agentTags('max') });
  });
  const { configOptions } = await set('agent_effort', 'max');
  const shown = effortOption(configOptions as any[])!;
  assert.equal(shown.currentValue, 'max');
  assert.equal(shown.description, undefined);
  const patch = fake.calls.findLast((c) => c.name === 'agentSettings')!.args[0] as any;
  assert.deepEqual([patch.agentModel, patch.agentReasoningEffort], ['flash', 'max']);
  await h.prompt(sessionId, 'More');
  assert.equal(fake.calls.filter((c) => c.name.startsWith('queueMessage')).length, 2);
});

test('a later report from Droid is an independent edit, not a refusal of an accepted request', async () => {
  const fake = effortFake();
  fake.beforeStart = async () => fake.configure(ORCHESTRATOR, { tags: agentTags('max') });
  const { h, sessionId } = await openThread(fake);
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value }) as Promise<any>;
  await set('agent_model', 'flash');
  await set('agent_effort', 'max');
  await h.prompt(sessionId, 'Go');
  assert.equal((fake.calls.find((c) => c.name === 'start')!.args[0] as any).agentReasoningEffort, 'max');

  fake.configure(ORCHESTRATOR, { tags: agentTags('low') });
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { tags: agentTags('low') } });
  const latest = () => h.of(sessionId, 'config_option_update').at(-1)?.configOptions as any[] | undefined;
  await until(() => {
    const options = latest();
    return options !== undefined && effortOption(options)?.currentValue === 'low';
  }, 'the reported level');
  const shown = effortOption(latest()!)!;
  assert.equal(shown.description, undefined, 'the later edit is not described as a refusal');
  await h.prompt(sessionId, 'Go on');
  assert.equal(fake.calls.filter((c) => c.name.startsWith('queueMessage')).length, 2);
});
