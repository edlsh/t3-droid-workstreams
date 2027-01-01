// Approvals in Plan that Droid asks for before the bridge has a thread or an agent under control.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const pick = (h: ReturnType<typeof harness>, sessionId: string, value: string, configId = 'autonomy') =>
  h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
/** What T3 answers on Full access. */
const fullAccess = async (request: any) => ({ outcome: { outcome: 'selected', optionId: request.options[0].optionId } });
const askToRun = (handlers: any, name = 'Execute') =>
  handlers.permissionHandler({ toolUses: [{ toolUse: { id: 't', name, input: { command: 'rm -rf build' } } }], options: [{ label: 'Yes', value: 'proceed_once' }] });

/** A thread that was closed after `before`, with an agent that is still at work. */
async function closedThread(before: (h: ReturnType<typeof harness>, sessionId: string) => Promise<unknown> = async () => {}) {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }, { id: AGENT, workingState: 'thinking' }];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  await tick();
  await before(h, sessionId);
  await h.bridge.shutdown();
  fake.listeners.clear();
  const again = harness(fake, h.stateDir);
  again.onAsk(fullAccess);
  await again.initialize();
  return { fake, again, sessionId, open: () => again.agent.request('session/resume', { sessionId, cwd: '/work' }) };
}

/** Droid asks again for an approval that is still open while the bridge opens the session `id`. */
function askWhileOpening(fake: FakeDroid, id: string, tool?: string) {
  const seen: { answer?: unknown } = {};
  fake.on(`resume ${id}`, async (_id: string, handlers: any) => {
    void askToRun(handlers, tool).then((answer: unknown) => (seen.answer = answer));
    await tick();
  });
  return async () => {
    await until(() => seen.answer !== undefined, 'the answer');
    return seen.answer;
  };
}

for (const lifted of [false, true])
  test(`an approval that is open when the thread is opened is refused in Plan (${lifted ? 'limits lifted elsewhere' : 'limits still on'})`, async () => {
    const { fake, open } = await closedThread((h, id) => pick(h, id, 'plan'));
    if (lifted) fake.configure(ORCHESTRATOR, { restrictToolIds: null, autonomyLevel: 'low' });
    const answer = askWhileOpening(fake, ORCHESTRATOR);
    await open();
    assert.equal(await answer(), 'cancel');
  });

test('a script that was waiting when Plan was lifted elsewhere is refused', async () => {
  const { fake, open } = await closedThread((h, id) => pick(h, id, 'plan'));
  fake.configure(ORCHESTRATOR, { restrictToolIds: null, autonomyLevel: 'low' });
  const answer = askWhileOpening(fake, ORCHESTRATOR, 'Script');
  await open();
  assert.equal(await answer(), 'cancel');
});

for (const lifted of [false, true])
  test(`so is one that an agent waits for when the bridge joins it (${lifted ? 'limits lifted elsewhere' : 'limits still on'})`, async () => {
    const { fake, again, sessionId, open } = await closedThread((h, id) => pick(h, id, 'plan'));
    if (lifted) for (const id of [ORCHESTRATOR, AGENT]) fake.configure(id, { restrictToolIds: null, autonomyLevel: 'low' });
    const answer = askWhileOpening(fake, AGENT);
    await open();
    await again.prompt(sessionId, 'Go on planning');
    assert.equal(await answer(), 'cancel');
    assert.equal(again.asked.length, 0);
  });

test('an open approval of an orchestrator that is found under a Plan nobody picked is refused', async () => {
  const { fake, again, open } = await closedThread((h, id) => pick(h, id, 'plan', 'collaboration_mode'));
  const answer = askWhileOpening(fake, ORCHESTRATOR);
  await open();
  assert.equal(await answer(), 'cancel');
  assert.equal(again.asked.length, 0);
});

test('without Plan an open approval still reaches the user when the thread is opened', async () => {
  for (const id of [ORCHESTRATOR, AGENT]) {
    const { fake, again, sessionId, open } = await closedThread(async (h, session) => {
      await pick(h, session, 'plan');
      await pick(h, session, 'low');
    });
    const answer = askWhileOpening(fake, id);
    await open();
    await again.prompt(sessionId, 'Go on');
    assert.equal(await answer(), 'proceed_once', id);
    assert.equal(again.asked.length, 1);
    await again.bridge.shutdown();
  }
});

test('approvals are refused while a picked Plan cannot be put back, those of agents too', async () => {
  const { fake, again, sessionId, open } = await closedThread((h, id) => pick(h, id, 'plan'));
  for (const id of [ORCHESTRATOR, AGENT]) fake.configure(id, { restrictToolIds: null, autonomyLevel: 'low' });
  fake.on('updateSettings', () => {
    throw new Error('daemon is busy');
  });
  await open();
  await tick();
  for (const tool of ['Execute', 'Script']) assert.equal(await askToRun(fake.handlers.get(ORCHESTRATOR), tool), 'cancel', tool);
  await assert.rejects(again.prompt(sessionId, 'Go on planning'));
  await until(() => fake.handlers.has(AGENT), 'the agent');
  for (const tool of ['Execute', 'Script']) assert.equal(await askToRun(fake.handlers.get(AGENT), tool), 'cancel', tool);
});

test('an agent keeps its limits while Plan cannot be put back on the orchestrator', async () => {
  const { fake, again, sessionId, open } = await closedThread((h, id) => pick(h, id, 'plan'));
  const limits = fake.settings.get(AGENT);
  assert.equal(limits.autonomyLevel, 'off');
  fake.configure(ORCHESTRATOR, { restrictToolIds: null, autonomyLevel: 'high' });
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('daemon is busy');
  });
  await open();
  await assert.rejects(again.prompt(sessionId, 'Go on planning'));
  await until(() => fake.handlers.has(AGENT), 'the agent');
  await tick();
  assert.deepEqual(fake.settings.get(AGENT), limits);
});

test('an approval is refused, and not left open, when the workstream cannot be joined', async () => {
  const { fake, again, sessionId, open } = await closedThread();
  let answer: Promise<unknown> | undefined;
  fake.on(`resume ${ORCHESTRATOR}`, async (_id: string, handlers: any) => {
    answer = askToRun(handlers);
    await tick();
    throw new Error('daemon is busy');
  });
  await open();
  assert.equal(await answer, 'cancel');
  assert.equal(again.asked.length, 0);
  // The next try starts afresh.
  const next = askWhileOpening(fake, ORCHESTRATOR);
  await again.prompt(sessionId, 'And?');
  assert.equal(await next(), 'proceed_once');
});

test('a script still reaches the user in Plan once the limits are on', async () => {
  const { fake, h, sessionId } = await openThread();
  h.onAsk(fullAccess);
  await h.prompt(sessionId, 'Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }, { id: AGENT, workingState: 'thinking' }];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  await pick(h, sessionId, 'plan');
  for (const id of [ORCHESTRATOR, AGENT]) {
    assert.equal(await askToRun(fake.handlers.get(id), 'Script'), 'proceed_once', id);
    assert.equal(await askToRun(fake.handlers.get(id)), 'cancel', id);
  }
});

test('a script is refused in Plan when Droid reads a call in it that Plan does not allow', async () => {
  const { fake, h, sessionId } = await openThread();
  h.onAsk(fullAccess);
  await h.prompt(sessionId, 'Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }, { id: AGENT, workingState: 'thinking' }];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  const askWith = (id: string, tools?: string[]) =>
    fake.handlers.get(id).permissionHandler({
      toolUses: [
        {
          toolUse: { id: 't', name: 'Script', input: { script: '…' } },
          ...(tools && { details: { type: 'script', impactLevel: 'high', calls: tools.map((toolName, i) => ({ toolName, line: i + 1, column: 1, toolInput: {} })) } }),
        },
      ],
      options: [{ label: 'Yes', value: 'proceed_once' }],
    });
  await pick(h, sessionId, 'plan');
  for (const id of [ORCHESTRATOR, AGENT]) {
    for (const tools of [['Execute'], ['Read', 'Edit', 'Grep'], ['jira__get_issue']]) assert.equal(await askWith(id, tools), 'cancel', `${id} ${tools}`);
    assert.equal(h.asked.length, 0);
    for (const tools of [undefined, [], ['FetchUrl', 'WaitForScript']]) assert.equal(await askWith(id, tools), 'proceed_once', `${id} ${tools}`);
    h.asked.length = 0;
  }
  await pick(h, sessionId, 'low');
  for (const id of [ORCHESTRATOR, AGENT]) assert.equal(await askWith(id, ['Read', 'Edit', 'Grep']), 'proceed_once', id);
  assert.equal(h.asked.length, 2);
});

test('a script of an agent waits for the limits, and is refused when the agent did not take them', async () => {
  const { fake, h, sessionId } = await openThread();
  h.onAsk(fullAccess);
  await h.prompt(sessionId, 'Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }, { id: AGENT, workingState: 'thinking' }];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  let answer: Promise<unknown> | undefined;
  fake.on(`set ${AGENT}`, async (id: string, change: any) => {
    answer = askToRun(fake.handlers.get(AGENT), 'Script');
    await tick();
    fake.configure(id, change);
  });
  await pick(h, sessionId, 'plan');
  assert.equal(await answer, 'proceed_once');
  fake.off(`set ${AGENT}`);
  await pick(h, sessionId, 'low');
  for (const call of [`set ${AGENT}`, `updateSettings ${AGENT}`])
    fake.on(call, () => {
      throw new Error('daemon is busy');
    });
  await pick(h, sessionId, 'plan');
  assert.equal(await askToRun(fake.handlers.get(AGENT), 'Script'), 'cancel');
});

test('a script of an agent that is joined in Plan reaches the user', async () => {
  const { fake, again, sessionId, open } = await closedThread((h, id) => pick(h, id, 'plan'));
  await open();
  await again.prompt(sessionId, 'Go on planning');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  assert.equal(await askToRun(fake.handlers.get(AGENT), 'Script'), 'proceed_once');
});

test('approvals reach the user in the order they come, once the thread is open', async () => {
  const { fake, h, sessionId } = await openThread();
  h.onAsk(fullAccess);
  await h.prompt(sessionId, 'Go');
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  await Promise.all([ORCHESTRATOR, AGENT].map((id) => askToRun(fake.handlers.get(id))));
  assert.deepEqual(h.asked.map((a) => a.sessionId), [sessionId, AGENT]);
});

test('approvals are refused from the moment Plan is refused, until another level is picked', async () => {
  const { fake, h, sessionId } = await openThread();
  h.onAsk(fullAccess);
  await h.prompt(sessionId, 'Go');
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('daemon is busy');
  });
  await pick(h, sessionId, 'plan');
  assert.equal(await askToRun(fake.handlers.get(ORCHESTRATOR)), 'cancel');
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  await pick(h, sessionId, 'low');
  assert.equal(await askToRun(fake.handlers.get(ORCHESTRATOR)), 'proceed_once');
});
