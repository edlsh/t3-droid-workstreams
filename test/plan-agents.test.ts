// What happens around an agent that does not take the Plan or the level the user picked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JsonRpcRequestError } from '@factory/droid-sdk';
import { PLAN_TOOLS } from '../src/options.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const refuse = (message = 'daemon is busy') => () => {
  throw new JsonRpcRequestError(`RPC Error: ${message}`, { code: -32603, message }, 'r1');
};
const didCall = (fake: FakeDroid, name: string) => fake.calls.some((c) => c.name === name);

/** A thread at `high` between two turns. The bridge follows the agent Writer, which is at work. */
async function withWriter() {
  const { fake, h, sessionId } = await openThread();
  fake.on(`queueMessage ${ORCHESTRATOR}`, () => ({ requestId: 'first' }));
  await h.prompt(sessionId, 'Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }, { id: AGENT, workingState: 'thinking' }];
  fake.listed = [{ id: ORCHESTRATOR, agents: [{ id: AGENT, title: 'Writer', modifiedTime: new Date() }] }];
  fake.configure(AGENT, { autonomyLevel: 'high' });
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  await tick();
  fake.send(ORCHESTRATOR, { type: 'create_message', requestId: 'first', message: { id: 'm-first', role: 'user', content: [{ type: 'text', text: 'Go' }] } });
  fake.working(ORCHESTRATOR, false);
  await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'the end of the turn');
  fake.off(`queueMessage ${ORCHESTRATOR}`);
  fake.calls.length = 0;
  const pick = (value: string, configId = 'autonomy') => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
  return { fake, h, sessionId, pick };
}

// --- stopping agents ------------------------------------------------------------

for (const [what, broken] of [['the orchestrator refuses Plan', `updateSettings ${ORCHESTRATOR}`], ['the agents cannot be listed', 'unstable.workstreams.list']] as const)
  test(`/stop and /agents work while ${what}`, async () => {
    for (const command of ['/stop Writer', '/stop all']) {
      const { fake, h, sessionId, pick } = await withWriter();
      fake.on(broken, refuse());
      await pick('plan');
      await h.prompt(sessionId, '/agents');
      assert.match(h.texts(sessionId).at(-1)!, /Writer.*working/);
      await h.prompt(sessionId, command);
      assert.ok(didCall(fake, `interrupt ${AGENT}`), command);
    }
  });

test('/stop does not wait until Plan has reached every agent', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  let go!: () => void;
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => new Promise<void>((resolve) => (go = resolve)));
  const picked = pick('plan');
  await until(() => go !== undefined, 'the change');
  await h.prompt(sessionId, '/stop all');
  assert.ok(didCall(fake, `interrupt ${AGENT}`));
  go();
  await picked;
});

// --- messages while an agent may do more than was picked ---------------------------

const levels = [['plan', /could not make Writer read-only.*Writer can still change files/], ['off', /could not set Autonomy to Off for Writer.*Writer may still do more/]] as const;
const isLimited = (fake: FakeDroid, id = AGENT) => fake.settings.get(id)?.restrictToolIds === PLAN_TOOLS;
const levelOf = (fake: FakeDroid, id = AGENT) => fake.settings.get(id)?.autonomyLevel;
const messages = (fake: FakeDroid) => fake.calls.filter((c) => c.name === `queueMessage ${ORCHESTRATOR}`).map((c) => String(c.args[0]));
const writerRefuses = (fake: FakeDroid) => fake.on(`set ${AGENT}`, refuse()).on(`updateSettings ${AGENT}`, refuse());
const writerAgrees = (fake: FakeDroid) => fake.off(`set ${AGENT}`).off(`updateSettings ${AGENT}`);
const warnings = (h: ReturnType<typeof harness>, sessionId: string) => h.of(sessionId, 'notice').filter((n) => n.severity === 'warning').map((n) => n.title);

test('each pick that an agent refuses holds one message back, and so does an agent that agreed in between', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  writerRefuses(fake);
  for (const [value, wanted] of levels) {
    fake.calls.length = 0;
    await pick(value);
    await assert.rejects(h.prompt(sessionId, 'One'), wanted);
    await h.prompt(sessionId, 'Two');
    await h.prompt(sessionId, 'Three');
    assert.equal(messages(fake).length, 2, value);
  }
  writerAgrees(fake);
  await h.prompt(sessionId, 'Four');
  assert.equal(levelOf(fake), 'off');
  await pick('high');
  writerRefuses(fake);
  await pick('off');
  await assert.rejects(h.prompt(sessionId, 'Five'), /Writer/);
});

/** T3 ends the bridge two minutes after a turn, and starts it again for the next message. */
async function restarted(fake: FakeDroid, h: ReturnType<typeof harness>, sessionId: string, threadId?: string) {
  await h.bridge.shutdown();
  const again = harness(fake, h.stateDir, { threadId });
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  return { again, pick: (value: string) => again.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value }) };
}

test('the same agent and the same pick hold one message back, also across restarts', async () => {
  for (const [value, wanted] of levels) {
    const { fake, h, sessionId, pick } = await withWriter();
    writerRefuses(fake);
    await pick(value);
    await assert.rejects(h.prompt(sessionId, 'One'), wanted);
    let now = await restarted(fake, h, sessionId);
    await now.again.prompt(sessionId, 'Two');
    now = await restarted(fake, now.again, sessionId);
    await now.again.prompt(sessionId, 'Three');
    assert.equal(messages(fake).length, 2, value);
    // Another pick asks anew, and so does an agent that agreed in between.
    await now.pick('low');
    await assert.rejects(now.again.prompt(sessionId, 'Four'), /Writer/);
    writerAgrees(fake);
    await now.again.prompt(sessionId, 'Five');
    fake.configure(AGENT, { autonomyLevel: 'high' });
    await now.pick('high');
    writerRefuses(fake);
    await now.pick('low');
    now = await restarted(fake, now.again, sessionId);
    await assert.rejects(now.again.prompt(sessionId, 'Six'), /Writer/);
  }
});

test('a pick that the user comes back to holds a message back again', async () => {
  for (const [value, wanted] of levels) {
    const { fake, h, sessionId, pick } = await withWriter();
    writerRefuses(fake);
    await pick(value);
    await assert.rejects(h.prompt(sessionId, 'One'), wanted);
    await h.prompt(sessionId, 'Two');
    await pick('high');
    await pick(value);
    await assert.rejects(h.prompt(sessionId, 'Three'), wanted);
    await h.prompt(sessionId, 'Four');
    assert.equal(messages(fake).length, 2, value);
  }
});

test('the same while the bridge has no connection to Droid', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  writerRefuses(fake);
  await pick('low');
  await assert.rejects(h.prompt(sessionId, 'One'), /Writer/);
  await h.bridge.shutdown();
  fake.on('sessions.resume', refuse());
  const now = await restarted(fake, h, sessionId);
  await now.pick('high');
  await now.pick('low');
  fake.off('sessions.resume');
  writerRefuses(fake);
  await assert.rejects(now.again.prompt(sessionId, 'Two'), /Writer/);
});

test('a level that changes outside T3 is no new pick, so the same agent holds nothing back again', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  const elsewhere = async (autonomyLevel: string) => {
    fake.configure(ORCHESTRATOR, { autonomyLevel });
    fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel } });
    await tick();
  };
  await elsewhere('low');
  writerRefuses(fake);
  await pick('plan', 'collaboration_mode');
  await pick('default', 'collaboration_mode');
  await assert.rejects(h.prompt(sessionId, 'One'), /could not set Autonomy to Low for Writer/);
  await h.prompt(sessionId, 'Two');
  await elsewhere('medium');
  await h.prompt(sessionId, 'Three');
  assert.equal(messages(fake).length, 2);
});

test('an agent that was named while it was still limited holds a message back once it may do more', async () => {
  for (const [value, wanted] of levels) {
    const { fake, h, sessionId, pick } = await withWriter();
    const raised = async (id: string) => {
      fake.configure(id, { restrictToolIds: null, autonomyLevel: 'high' });
      fake.send(id, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
      await tick();
    };
    await pick('plan');
    await h.prompt(sessionId, 'One');
    writerRefuses(fake);
    if (value === 'plan') await raised(ORCHESTRATOR);
    else await pick(value);
    await h.prompt(sessionId, 'Two');
    await raised(AGENT);
    let now = await restarted(fake, h, sessionId);
    await assert.rejects(now.again.prompt(sessionId, 'Three'), wanted);
    now = await restarted(fake, now.again, sessionId);
    await now.again.prompt(sessionId, 'Four');
    assert.equal(messages(fake).length, 3, value);
  }
});

test('an agent that took the pick and is raised after that holds a message back again', async () => {
  for (const [value, wanted] of levels) {
    const { fake, h, sessionId, pick } = await withWriter();
    writerRefuses(fake);
    await pick(value);
    await assert.rejects(h.prompt(sessionId, 'One'), wanted);
    writerAgrees(fake);
    await h.prompt(sessionId, 'Two');
    writerRefuses(fake);
    fake.configure(AGENT, { restrictToolIds: null, autonomyLevel: 'high' });
    await assert.rejects(h.prompt(sessionId, 'Three'), wanted);
    assert.equal(messages(fake).length, 1, value);
  }
});

test('an agent that was named as read-only is named again when it wakes with more than was picked', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  await pick('plan');
  writerRefuses(fake);
  await pick('low');
  await h.prompt(sessionId, 'One');
  assert.deepEqual(warnings(h, sessionId), ['Writer may still be read-only']);
  fake.send(AGENT, { type: 'session_closed' });
  fake.configure(AGENT, { restrictToolIds: null, autonomyLevel: 'high' });
  fake.toolCall(ORCHESTRATOR, 'send', 'SendMessage', { sessionId: AGENT, message: 'Go on' }, 'ok');
  await until(() => warnings(h, sessionId).length > 1, 'the second warning');
  assert.deepEqual(warnings(h, sessionId), ['Writer may still be read-only', 'Writer may do more than you picked']);
});

test('an agent that started while no bridge was there has the limits of Plan before a message goes out, or holds it back', async () => {
  const LATE = 'd4d4d4d4-0000-4000-8000-000000000004';
  for (const isRefusing of [false, true]) {
    const { fake, h, sessionId, pick } = await withWriter();
    await pick('plan');
    await h.prompt(sessionId, 'One');
    await h.bridge.shutdown();
    fake.opened.push({ id: LATE, workingState: 'thinking' });
    fake.listed[0].agents.push({ id: LATE, title: 'Late', modifiedTime: new Date() });
    fake.configure(LATE, { autonomyLevel: 'high' });
    // The bridge is on its way to the agent for longer than the message waits.
    fake.on(`resume ${LATE}`, () => new Promise(() => {}));
    if (isRefusing) fake.on(`set ${LATE}`, refuse()).on(`updateSettings ${LATE}`, refuse()).on(`resume ${LATE}`, refuse());
    const again = harness(fake, h.stateDir);
    await again.initialize();
    await again.agent.request('session/resume', { sessionId, cwd: '/work' });
    if (isRefusing) await assert.rejects(again.prompt(sessionId, 'Two'), /could not make Late read-only/);
    else {
      await again.prompt(sessionId, 'Two');
      assert.deepEqual(fake.settings.get(LATE), { restrictToolIds: PLAN_TOOLS, autonomyLevel: 'off' });
      fake.calls.length = 0;
      await again.prompt(sessionId, 'Three');
      assert.ok(!didCall(fake, `set ${LATE}`), 'once is enough');
    }
  }
});

test('another T3 thread that takes over the workstream hears of the agent too', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  writerRefuses(fake);
  await pick('plan');
  const { again: first } = await restarted(fake, h, sessionId, 'first');
  await assert.rejects(first.prompt(sessionId, 'One'), /Writer/);
  const { again: second } = await restarted(fake, first, sessionId, 'second');
  await assert.rejects(second.prompt(sessionId, 'Two'), /Writer/);
});

/** Closed, and its folder is gone. */
function lost(fake: FakeDroid) {
  const id = 'lost';
  fake.listed[0].agents.push({ id, title: 'Lost', modifiedTime: new Date(0) });
  fake.configure(id, { autonomyLevel: 'high' });
  fake.on(`resume ${id}`, refuse('no such folder')).on(`set ${id}`, refuse('no such folder'));
  return id;
}

test('nobody is told to stop an agent that is not open', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  const id = lost(fake);
  await pick('plan');
  await assert.rejects(h.prompt(sessionId, 'One'), /Lost can still change files and run commands\. Send your message again to go on all the same\.$/);
  await h.prompt(sessionId, 'Two');
  // Nobody can follow it, so it may be at work, but Droid does not have it open.
  fake.toolCall(ORCHESTRATOR, 'send', 'SendMessage', { sessionId: id, message: 'Go on' }, 'Sent');
  await until(() => h.of(sessionId, 'notice').some((n) => n.title === 'Cannot follow Agent'), 'the failure', 10_000);
  await pick('off');
  await assert.rejects(h.prompt(sessionId, 'Three'), /Agent may still do more than that\. Send your message again to go on all the same\.$/);
});

test('an agent that the user stopped by name holds nothing back, and is named with the message', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  lost(fake);
  await pick('plan');
  const { again } = await restarted(fake, h, sessionId);
  await again.prompt(sessionId, '/stop Lost');
  await again.prompt(sessionId, 'One');
  assert.match(messages(fake).at(-1)!, /give them no work: Lost/);
  await until(() => warnings(again, sessionId).length > 0, 'the warning');
  assert.deepEqual(warnings(again, sessionId), ['Plan does not hold Lost']);
});

test('an agent that /stop all did not mention holds a message back', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  lost(fake);
  await pick('plan');
  await h.prompt(sessionId, '/stop all');
  await assert.rejects(h.prompt(sessionId, 'One'), /Lost/);
});

test('stopping an agent says nothing about a pick after that, or about a later message', async () => {
  for (const isLater of [false, true]) {
    const { fake, h, sessionId, pick } = await withWriter();
    if (isLater) await pick('plan');
    fake.working(AGENT, false);
    await h.prompt(sessionId, '/stop Writer');
    if (isLater) await h.prompt(sessionId, 'One');
    writerRefuses(fake);
    if (isLater) {
      for (const id of [ORCHESTRATOR, AGENT]) fake.configure(id, { restrictToolIds: null, autonomyLevel: 'high' });
      fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
    } else await pick('plan');
    await assert.rejects(h.prompt(sessionId, 'Two'), /Writer/, `later: ${isLater}`);
  }
});

test('an agent that cannot be stopped still holds a message back', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  writerRefuses(fake);
  fake.on(`interrupt ${AGENT}`, refuse());
  await pick('plan');
  await h.prompt(sessionId, '/stop Writer').catch(() => {});
  await assert.rejects(h.prompt(sessionId, 'One'), /or stop Writer first\./);
});

test('a subagent that is done holds nothing back, and is left alone', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  const id = 'e5e5e5e5-0000-4000-8000-000000000005';
  fake.opened.push({ id, workingState: 'thinking' });
  fake.send(ORCHESTRATOR, { type: 'child_session_available', childSessionId: id, toolUseId: 'task', description: 'Look around' });
  await until(() => fake.listeners.has(id), 'the subagent');
  await tick();
  fake.send(ORCHESTRATOR, { type: 'child_session_settled', childSessionId: id, toolUseId: 'task', status: 'completed' });
  fake.opened.pop();
  fake.on(`resume ${id}`, refuse('this session cannot be resumed'));
  fake.calls.length = 0;
  await pick('plan');
  await h.prompt(sessionId, 'One');
  assert.ok(!fake.calls.some((c) => c.name.endsWith(id)));
});

for (const [value, warning] of [['plan', 'Plan does not hold Look around'], ['low', 'Look around may do more than you picked']] as const)
  test(`a subagent that an agent resumes after ${value} was picked gets that too, or the user is warned`, async () => {
    for (const isRefused of [false, true]) {
      const { fake, h, sessionId, pick } = await withWriter();
      const id = 'e5e5e5e5-0000-4000-8000-000000000005';
      const available = (toolUseId: string) => fake.send(AGENT, { type: 'child_session_available', childSessionId: id, toolUseId, description: 'Look around' });
      const run = async (toolUseId: string) => {
        available(toolUseId);
        await until(() => fake.listeners.has(id), 'the subagent');
        await tick();
      };
      const finish = async (toolUseId: string) => {
        fake.working(id, false);
        // Droid may say so once more.
        available(toolUseId);
        fake.send(AGENT, { type: 'child_session_settled', childSessionId: id, toolUseId, status: 'completed' });
        await tick();
      };
      fake.configure(id, { autonomyLevel: 'high' });
      await run('task-1');
      await finish('task-1');
      await pick(value);
      await h.prompt(sessionId, 'One');
      fake.listeners.delete(id);
      if (isRefused) fake.on(`updateSettings ${id}`, refuse());
      await run('task-2');
      assert.equal(value === 'plan' ? isLimited(fake, id) : levelOf(fake, id) === 'low', !isRefused);
      assert.deepEqual(warnings(h, sessionId), isRefused ? [warning] : []);
      await finish('task-2');
      await h.prompt(sessionId, 'Two');
      assert.deepEqual(h.of(AGENT, 'subagent_update').filter((u) => u.sessionId === id).map((u) => u.state.state), ['running', 'idle', 'running', 'idle']);
      assert.deepEqual(h.of(id, 'session_message').map((u) => u.messageId), ['task-1']);
    }
  });

test('a subagent that started while no bridge was there holds nothing back either once it is done', async () => {
  const helper = 'b3b3b3b3-0000-4000-8000-000000000003';
  const { fake, h, sessionId } = await withWriter();
  await h.bridge.shutdown();
  fake.opened.push({ id: helper, title: 'Look around', workingState: 'thinking', parentSessionId: ORCHESTRATOR } as any);
  const now = await restarted(fake, h, sessionId);
  await now.again.prompt(sessionId, 'One');
  await until(() => fake.listeners.has(helper), 'the subagent');
  await tick();
  fake.send(ORCHESTRATOR, { type: 'child_session_settled', childSessionId: helper, toolUseId: 'task', status: 'completed' });
  fake.opened.pop();
  fake.on(`resume ${helper}`, refuse('this session cannot be resumed'));
  await now.pick('plan');
  await now.again.prompt(sessionId, 'Two');
  assert.equal(messages(fake).length, 2);
});

test('several that refuse are named in one go', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  writerRefuses(fake);
  for (let i = 0; i < 6; i++) {
    fake.listed[0].agents.push({ id: `closed-${i}`, title: `Old ${i}`, modifiedTime: new Date() });
    fake.on(`resume closed-${i}`, refuse('no such folder'));
  }
  await pick('plan');
  await assert.rejects(h.prompt(sessionId, 'One'), /read-only \(.*no such folder.*daemon is busy\).* and 2 more can still change files.*or stop Writer first/);
  await h.prompt(sessionId, 'Two');
  assert.equal(messages(fake).length, 1);
});

test('nobody is told that an agent is read-only that Plan does not hold, and the orchestrator is to leave it alone', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  writerRefuses(fake);
  await pick('plan');
  await assert.rejects(h.prompt(sessionId, 'One'));
  await h.prompt(sessionId, 'Two');
  assert.match(messages(fake)[0]!, new RegExp(`you and your other agents can read but not .*give them no work: Writer \\(${AGENT}\\)`));
  await until(() => h.news(sessionId).length > 0, 'the notice');
  assert.match(h.news(sessionId)[0]!.description, /and its other agents can read but not change anything\. Plan does not hold Writer\./);
});

test('the orchestrator hears of an agent that stops agreeing later on', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  await pick('plan');
  await h.prompt(sessionId, 'One');
  writerRefuses(fake);
  fake.configure(ORCHESTRATOR, { restrictToolIds: null, autonomyLevel: 'high' });
  fake.configure(AGENT, { restrictToolIds: null, autonomyLevel: 'high' });
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
  await until(() => warnings(h, sessionId).length > 0, 'the warning, for work that runs already');
  assert.deepEqual(warnings(h, sessionId), ['Plan does not hold Writer']);
  await assert.rejects(h.prompt(sessionId, 'Two'), /Writer/);
  await h.prompt(sessionId, 'Three');
  assert.match(messages(fake).at(-1)!, /give them no work: Writer/);
});

test('a lift between turns brings one warning, also when the next message is held back for the same agent', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  await pick('plan');
  writerRefuses(fake);
  for (const id of [ORCHESTRATOR, AGENT]) fake.configure(id, { restrictToolIds: null, autonomyLevel: 'high' });
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
  await until(() => isLimited(fake, ORCHESTRATOR), 'the limits');
  await assert.rejects(h.prompt(sessionId, 'One'), /Writer/);
  await h.prompt(sessionId, 'Two');
  await tick();
  assert.deepEqual(warnings(h, sessionId), ['Plan does not hold Writer']);
});

const LATE = 'd4d4d4d4-0000-4000-8000-000000000004';

/** In Plan, between two turns: Writer, still at work, wakes an agent that does not take the limits. */
async function wokenByWriter(meanwhile: (all: Awaited<ReturnType<typeof withWriter>>) => unknown = () => {}) {
  const all = await withWriter();
  const { fake, h, sessionId, pick } = all;
  await pick('plan');
  await h.prompt(sessionId, 'One');
  fake.takePrompt();
  fake.working(ORCHESTRATOR, false);
  await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'the end of the turn');
  await meanwhile(all);
  fake.configure(LATE, { autonomyLevel: 'high' });
  fake.opened.push({ id: LATE, workingState: 'thinking' });
  fake.listed[0].agents.push({ id: LATE, title: 'Late', modifiedTime: new Date() });
  fake.on(`updateSettings ${LATE}`, refuse()).on(`set ${LATE}`, refuse());
  fake.toolCall(AGENT, 'send', 'SendMessage', { sessionId: LATE, message: 'Go on' }, 'Sent');
  await until(() => didCall(fake, `updateSettings ${LATE}`), 'the change');
  await tick();
  return all;
}

test('an agent that refuses Plan between turns is named also when the orchestrator goes on by itself', async () => {
  const goesOn = async ({ fake, h, sessionId }: Awaited<ReturnType<typeof withWriter>>) => {
    fake.working(ORCHESTRATOR, true);
    await tick();
    fake.toolCall(ORCHESTRATOR, 'more', 'SendMessage', { sessionId: LATE, message: 'And this' }, 'Sent');
    // It takes 5 seconds until T3 surely has its turn open.
    await until(() => warnings(h, sessionId).length > 0, 'the warning', 15_000);
    await tick();
    assert.deepEqual(warnings(h, sessionId), ['Plan does not hold Agent']);
  };
  const afterQuestion = async () => {
    let answer!: (reply: any) => void;
    const all = await wokenByWriter(async ({ fake, h, sessionId }) => {
      h.onAsk(() => new Promise((resolve) => (answer = resolve)));
      fake.ask(ORCHESTRATOR, [{ index: 0, topic: 'Way', question: 'Which way?', options: ['Left', 'Right'] }]);
      await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'requires_action', 'the question');
    });
    answer({ action: 'cancel' });
    await tick();
    await goesOn(all);
  };
  await Promise.all([wokenByWriter().then(goesOn), afterQuestion()]);
});

test('the warning about it outlasts a restart of the bridge', async () => {
  const { fake, h, sessionId } = await wokenByWriter();
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }];
  const { again } = await restarted(fake, h, sessionId);
  await again.prompt(sessionId, '/agents');
  await until(() => warnings(again, sessionId).length > 0, 'the warning');
  assert.deepEqual(warnings(again, sessionId), ['Plan does not hold Agent']);
});

test('a warning that waits over a restart is taken back when the agent agrees before the next message, or after another pick', async () => {
  for (const next of ['agrees', 'high', 'refuses']) {
    const { fake, h, sessionId } = await wokenByWriter();
    if (next === 'agrees') fake.off(`updateSettings ${LATE}`).off(`set ${LATE}`);
    const now = await restarted(fake, h, sessionId);
    if (next === 'high') await now.pick(next);
    const sending = now.again.prompt(sessionId, 'Two');
    // By now Droid lists it with its title.
    if (next === 'refuses') await assert.rejects(sending, /could not make Late read-only/);
    else await sending;
    await tick();
    assert.deepEqual(warnings(now.again, sessionId), next === 'refuses' ? ['Plan does not hold Agent'] : [], next);
  }
});

test('a warning that waits does not follow the workstream into another T3 thread', async () => {
  const { fake, h, sessionId } = await wokenByWriter();
  const { again: first } = await restarted(fake, h, sessionId, 'first');
  const { again: second } = await restarted(fake, first, sessionId, 'second');
  await second.prompt(sessionId, '/agents');
  await until(() => warnings(second, sessionId).length > 0, 'the warning of the second thread');
  await tick();
  // It asked the agent itself, and Droid lists that with its title by now.
  assert.deepEqual(warnings(second, sessionId), ['Plan does not hold Late']);
});

test('a warning that waits is taken back when the agent agrees, or after another pick', async () => {
  for (const [value, agrees] of [['plan', true], ['high', false], ['low', false]] as const) {
    const { fake, h, sessionId, pick } = await wokenByWriter();
    if (agrees) {
      fake.off(`updateSettings ${LATE}`).off(`set ${LATE}`);
      fake.toolCall(AGENT, 'more', 'SendMessage', { sessionId: LATE, message: 'And this' }, 'Sent');
      await until(() => isLimited(fake, LATE), 'the limits');
    } else await pick(value);
    await h.prompt(sessionId, '/agents');
    await tick();
    assert.deepEqual(warnings(h, sessionId), [], value);
    if (value === 'low') await assert.rejects(h.prompt(sessionId, 'Two'), /could not set Autonomy to Low for Agent/);
  }
});

test('the warning about one agent stays when another one with the same title agrees', async () => {
  const other = 'a7a7a7a7-0000-4000-8000-000000000007';
  const { fake, h, sessionId } = await wokenByWriter();
  fake.configure(other, { autonomyLevel: 'high' });
  fake.opened.push({ id: other, workingState: 'thinking' });
  fake.on(`updateSettings ${other}`, refuse()).on(`set ${other}`, refuse());
  fake.toolCall(AGENT, 'send-2', 'SendMessage', { sessionId: other, message: 'You too' }, 'Sent');
  await until(() => didCall(fake, `updateSettings ${other}`), 'the change');
  await tick();
  fake.off(`updateSettings ${other}`).off(`set ${other}`);
  fake.toolCall(AGENT, 'send-3', 'SendMessage', { sessionId: other, message: 'And this' }, 'Sent');
  await until(() => isLimited(fake, other), 'the limits');
  await h.prompt(sessionId, '/agents');
  await tick();
  assert.deepEqual(warnings(h, sessionId), ['Plan does not hold Agent']);
});

test('an agent that is found at rest after Plan does not get it is named to the orchestrator when the user stopped it', async () => {
  const { fake, h, sessionId } = await wokenByWriter();
  fake.working(LATE, false);
  await h.prompt(sessionId, '/stop Agent');
  await h.prompt(sessionId, 'Two');
  assert.match(messages(fake).at(-1)!, /Two[^]*give them no work: Agent/);
  await tick();
  assert.deepEqual(warnings(h, sessionId), ['Plan does not hold Agent']);
});

test('the orchestrator hears of a new agent that does not take a Plan it knows of', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  await pick('plan');
  await h.prompt(sessionId, 'One');
  fake.configure(LATE, { autonomyLevel: 'high' });
  fake.opened.push({ id: LATE, workingState: 'thinking' });
  fake.on(`updateSettings ${LATE}`, refuse()).on(`set ${LATE}`, refuse());
  fake.spawn(LATE, 'Late');
  await until(() => warnings(h, sessionId).length > 0, 'the warning');
  assert.deepEqual(warnings(h, sessionId), ['Plan does not hold Late']);
  await assert.rejects(h.prompt(sessionId, 'Two'), /Late/);
  await h.prompt(sessionId, 'Three');
  assert.match(messages(fake).at(-1)!, /give them no work: Late/);
});

/** An agent that slept at a higher level gets work, and nobody can open its session. */
async function wokenUnseen(error: () => never) {
  const all = await withWriter();
  const { fake, h, sessionId, pick } = all;
  const id = 'f6f6f6f6-0000-4000-8000-000000000006';
  fake.listed[0].agents.push({ id, title: 'Sleeper', modifiedTime: new Date(0) });
  fake.configure(id, { autonomyLevel: 'high' });
  await pick('low');
  await h.prompt(sessionId, 'One');
  fake.on(`resume ${id}`, error).on(`set ${id}`, error);
  fake.opened.push({ id, workingState: 'thinking' });
  fake.toolCall(ORCHESTRATOR, 'send', 'SendMessage', { sessionId: id, message: 'Go on' }, 'Sent');
  await until(() => h.of(sessionId, 'notice').some((n) => /^Cannot follow/.test(n.title)), 'the failure', 10_000);
  return { ...all, id };
}

test('an agent at a higher level that wakes and cannot be joined holds one message back', async () => {
  const { fake, h, sessionId, id } = await wokenUnseen(refuse());
  assert.deepEqual(warnings(h, sessionId), ['Agent may do more than you picked', 'Cannot follow Agent']);
  await assert.rejects(h.prompt(sessionId, 'Two'), /could not set Autonomy to Low for Agent.*Agent may still do more than that.*or stop Agent first/);
  await h.prompt(sessionId, 'Three');
  assert.equal(messages(fake).length, 2);
  await h.prompt(sessionId, `/tell Agent look at the build`);
  assert.match(h.texts(sessionId).at(-1)!, /not sent\. Agent did not take Autonomy Low/);
  fake.off(`set ${id}`);
  await h.prompt(sessionId, 'Four');
  assert.equal(levelOf(fake, id), 'low');
});

test('an agent that is still read-only after Plan holds nothing back when it wakes unseen, and gets its tools later', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  const id = 'f6f6f6f6-0000-4000-8000-000000000006';
  fake.listed[0].agents.push({ id, title: 'Sleeper', modifiedTime: new Date(0) });
  await pick('plan');
  fake.on(`resume ${id}`, refuse()).on(`set ${id}`, refuse());
  await pick('low');
  fake.opened.push({ id, workingState: 'thinking' });
  fake.toolCall(ORCHESTRATOR, 'send', 'SendMessage', { sessionId: id, message: 'Go on' }, 'Sent');
  fake.working(ORCHESTRATOR, true);
  await tick();
  await h.prompt(sessionId, 'One');
  await until(() => h.of(sessionId, 'notice').some((n) => /^Cannot follow/.test(n.title)), 'the failure', 10_000);
  await h.prompt(sessionId, 'Two');
  assert.deepEqual([messages(fake).length, isLimited(fake, id)], [2, true]);
  fake.off(`set ${id}`);
  await h.prompt(sessionId, 'Three');
  assert.deepEqual([isLimited(fake, id), levelOf(fake, id)], [false, 'low']);
});

test('an agent that is gone when it is to be joined holds nothing back', async () => {
  const { fake, h, sessionId } = await wokenUnseen(() => {
    throw Object.assign(new Error('Session not found'), { code: 'SESSION_NOT_FOUND' });
  });
  await h.prompt(sessionId, 'Two');
  assert.deepEqual([messages(fake).length, warnings(h, sessionId)], [2, ['Cannot follow Agent']]);
});

test('an agent that has less than was picked holds nothing back, and is named once', async () => {
  for (const isFollowed of [true, false]) {
    const { fake, h, sessionId, pick } = await withWriter();
    const id = isFollowed ? AGENT : 'closed';
    if (!isFollowed) fake.listed[0].agents.push({ id, title: 'Writer', modifiedTime: new Date() });
    await pick('plan');
    fake.on(isFollowed ? `updateSettings ${id}` : `resume ${id}`, refuse()).on(`set ${id}`, refuse());
    await pick('low');
    for (const text of ['One', 'Two']) await h.prompt(sessionId, text);
    await tick();
    assert.deepEqual([messages(fake).length, warnings(h, sessionId)], [2, ['Writer may still be read-only']], `followed: ${isFollowed}`);
  }
});

test('an agent that does not take a higher level holds nothing back', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  await pick('low');
  writerRefuses(fake);
  await pick('medium');
  await h.prompt(sessionId, 'One');
  await tick();
  assert.deepEqual([messages(fake).length, warnings(h, sessionId)], [1, ['Writer keeps its old autonomy']]);
});

test('there is no warning about an agent that agreed before the message went out, or after another pick', async () => {
  for (const next of [undefined, 'high']) {
    const { fake, h, sessionId, pick } = await withWriter();
    writerRefuses(fake);
    await pick('plan');
    writerAgrees(fake);
    if (next !== undefined) await pick(next);
    await h.prompt(sessionId, 'One');
    await tick();
    assert.deepEqual([messages(fake).length, warnings(h, sessionId)], [1, []]);
  }
});

// --- giving such an agent work --------------------------------------------------

test('/tell to an agent that may do more than was picked is refused with the reason, each time', async () => {
  for (const [value, wanted] of [['plan', /not sent\. Plan does not hold Writer .*daemon is busy/], ['off', /not sent\. Writer did not take Autonomy Off .*daemon is busy/]] as const) {
    const { fake, h, sessionId, pick } = await withWriter();
    writerRefuses(fake);
    await pick(value);
    for (let i = 0; i < 2; i++) {
      await h.prompt(sessionId, '/tell Writer look at the build');
      assert.match(h.texts(sessionId).at(-1)!, wanted);
    }
    assert.ok(!didCall(fake, `queueMessage ${AGENT}`));
    writerAgrees(fake);
    await h.prompt(sessionId, '/tell Writer look at the build');
    assert.ok(didCall(fake, `queueMessage ${AGENT}`));
    assert.equal(levelOf(fake), 'off');
  }
});

test('/tell is refused also when the agent refuses only as the bridge joins it', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  await pick('off');
  await h.bridge.shutdown();
  fake.opened.pop();
  fake.configure(AGENT, { autonomyLevel: 'high' });
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  writerRefuses(fake);
  await again.prompt(sessionId, '/tell Writer look at the build');
  assert.match(again.texts(sessionId).at(-1)!, /Writer did not take Autonomy Off/);
  assert.ok(!didCall(fake, `queueMessage ${AGENT}`));
});

test('/tell goes out when the agent agrees as the bridge joins it', async () => {
  const { fake, h, sessionId } = await withWriter();
  await h.bridge.shutdown();
  fake.opened.pop();
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  let refusals = 2;
  fake.on(`resume ${AGENT}`, () => (refusals-- > 0 ? refuse()() : undefined));
  await again.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value: 'plan' });
  await again.prompt(sessionId, '/tell Writer look at the build');
  assert.equal(refusals, -1);
  assert.ok(didCall(fake, `queueMessage ${AGENT}`) && isLimited(fake));
});

test('an agent that refused is asked again when the orchestrator gives it work', async () => {
  for (const [value] of levels) {
    const { fake, h, sessionId, pick } = await withWriter();
    writerRefuses(fake);
    await pick(value);
    await assert.rejects(h.prompt(sessionId, 'One'));
    writerAgrees(fake);
    fake.toolCall(ORCHESTRATOR, 'send', 'SendMessage', { sessionId: AGENT, message: 'Fix the build' }, 'Sent');
    await until(() => levelOf(fake) === 'off', value);
    assert.equal(isLimited(fake), value === 'plan');
  }
});

test('a lower level reaches an agent the bridge follows whose process Droid has ended', async () => {
  const { fake, h, sessionId, pick } = await withWriter();
  fake.working(AGENT, false);
  fake.opened.pop();
  await pick('off');
  assert.equal(levelOf(fake), 'off');
  await h.prompt(sessionId, 'Careful');
  assert.equal(messages(fake).length, 1);
});
