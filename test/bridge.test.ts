import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/state.ts';
import { AGENT, FakeDroid, harness, ORCHESTRATOR, recording, stored, tick } from './fake.ts';

const GOAL = [{ type: 'text' as const, text: 'Write a word' }];
const FIRST_TURN = recording.findIndex((l) => l.who === 'answered');
const QUESTION = recording.findIndex((l) => l.who === 'nbask');
const states = (h: ReturnType<typeof harness>, id: string) => h.of(id, 'state_update').map((u) => u.state);
const names = (fake: FakeDroid) => fake.calls.map((c) => c.name);

async function started() {
  const fake = new FakeDroid();
  const h = harness(fake);
  await h.initialize();
  const { sessionId } = await h.agent.request('session/new', { cwd: '/work' });
  return { fake, h, sessionId };
}

test('a recorded run reaches the client as one thread with one agent', async () => {
  const { fake, h, sessionId } = await started();
  let settle!: (r: unknown) => void;
  h.onAsk(() => new Promise((resolve) => (settle = resolve)));

  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  assert.equal(fake.calls[0]!.name, 'start');
  assert.equal((fake.calls[0]!.args[0] as any).autonomyLevel, 'high');

  await fake.play(0, FIRST_TURN);
  assert.deepEqual(states(h, sessionId), ['running', 'requires_action'], 'an open question must not end the turn');
  assert.equal(h.asked[0].sessionId, sessionId);
  settle({ action: 'accept', content: { q1: 'alpha' } });
  await tick();
  assert.deepEqual(fake.calls.at(-1), { name: 'respond', args: [{ answers: [{ index: 1, question: 'Which word should the agent write to word.txt?', answer: 'alpha' }] }] });
  assert.deepEqual(states(h, sessionId), ['running', 'requires_action', 'running'], 'the answer carries the turn on');

  await fake.play(FIRST_TURN, recording.length);
  const cards = h.of(sessionId, 'subagent_update');
  assert.deepEqual([cards[0]!.title, cards[0]!.state.state, cards.at(-1)!.state.state], ['Write alpha file', 'running', 'idle']);
  const last = h.of(sessionId, 'state_update').at(-1)!;
  assert.deepEqual([last.state, last.stopReason, last.background], ['idle', 'end_turn', []]);
  assert.match(h.texts(sessionId).at(-1)!, /^The word you chose, alpha/);
  assert.match(h.texts(AGENT).at(-1)!, /^`TASK-1` is done/);
  assert.deepEqual(h.of(sessionId, 'plan_update').at(-1)!.plan.entries.map((e: any) => e.status), ['completed']);

  const everything = JSON.stringify(h.seen);
  assert.doesNotMatch(everything, /hidden context|Answered queued questions/);
  assert.equal(new Set(h.texts(sessionId)).size, h.texts(sessionId).length, 'no text twice');
});

test('opening a thread costs nothing until the first prompt', async () => {
  const { fake } = await started();
  assert.deepEqual(fake.calls, []);
});

test('disconnecting detaches and never closes, which would end the workstream', async () => {
  const { fake, h, sessionId } = await started();
  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  await h.bridge.shutdown();
  assert.ok(names(fake).includes(`detach ${ORCHESTRATOR}`));
  assert.ok(!names(fake).some((n) => n.startsWith('close') || n.startsWith('interrupt')));
});

test('an unanswered question is left open when the client goes away', async () => {
  const { fake, h, sessionId } = await started();
  h.onAsk(() => new Promise(() => {}));
  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  await fake.play(0, QUESTION + 1);
  h.disconnect();
  await tick();
  await h.bridge.shutdown();
  await tick();
  assert.ok(!names(fake).includes('respond'));
});

test('Stop closes an open question without answering it', async () => {
  const { fake, h, sessionId } = await started();
  // T3 answers a cancelled request with "cancel".
  let settle!: (r: unknown) => void;
  h.onAsk(() => new Promise((resolve) => (settle = resolve)));
  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  await fake.play(0, FIRST_TURN);
  await h.agent.notify('session/cancel', { sessionId });
  await tick();
  settle({ action: 'cancel' });
  await tick();
  assert.deepEqual(states(h, sessionId), ['running', 'requires_action', 'running', 'idle'], 'T3 needs running before idle to clear its own step');
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.stopReason, 'cancelled');
  assert.ok(!names(fake).includes('respond'));
});

test('the orchestrator gets what the user typed, not the instructions T3 wraps around it', async () => {
  const { fake, h, sessionId } = await started();
  const wrap = (mode: string, rule: string, text: string) =>
    `<t3_code_instructions>\n## T3 Code interaction mode: ${mode}\n\n${rule}\n\n## T3 Code orchestration\n\n- No subagents unless your task says to.\n</t3_code_instructions>\n\n<user_request>\n${text}\n</user_request>`;
  const runtime = "<runtime_info>In case you're asked: you are running in T3 Code v1.</runtime_info>\n\n<pull_request_linking>\nLink it.\n</pull_request_linking>";
  const send = async (...texts: string[]) => {
    await h.agent.request('session/prompt', { sessionId, prompt: texts.map((text) => ({ type: 'text' as const, text })) });
    await tick();
    return fake.calls.at(-1)!.args[0];
  };
  assert.equal(await send(wrap('Default', 'Go ahead.', 'Fix the login\nand the logout'), runtime), 'Fix the login\nand the logout');
  assert.equal((fake.calls[0]!.args[0] as any).title, 'Fix the login');
  assert.equal(await send(wrap('Plan', 'Do not edit files.', 'Look at signup')), 'Look at signup\n\n(Interaction mode is now "plan": Do not edit files.)');
  assert.equal(await send('More', runtime), 'More');
  assert.match(String(await send(wrap('Default', 'Go ahead.', 'Build it'))), /^Build it\n\n\(Interaction mode is now "default": Go ahead\.\)$/);
  await send(wrap('Default', 'Go ahead.', '/agents'));
  assert.equal(h.texts(sessionId).at(-1), 'This workstream has no agents yet.');
});

test('the instructions of a T3 mode come with the retry when a message did not go out, and once', async () => {
  const { fake, h, sessionId } = await started();
  const review = '<t3_code_instructions>\n## T3 Code interaction mode: Review\n\nOnly review.\n</t3_code_instructions>\n\n<user_request>\nLook at it\n</user_request>';
  const send = async () => {
    await h.prompt(sessionId, review);
    return fake.calls.findLast((c) => c.name.startsWith('queueMessage'))!.args[0];
  };
  fake.on('queueMessage', () => {
    throw new Error('the daemon is busy');
  });
  await assert.rejects(send());
  fake.off('queueMessage');
  assert.equal(await send(), 'Look at it\n\n(Interaction mode is now "review": Only review.)');
  assert.equal(await send(), 'Look at it');
  await h.bridge.shutdown();
  assert.equal(new Store(h.stateDir).load(sessionId)!.mode, 'review');
});

test('after a reconnect the missed work follows the resume, and only once', async () => {
  const { fake, h, sessionId } = await started();
  h.onAsk(async () => ({ action: 'accept', content: { q1: 'alpha' } }));
  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  await fake.play(0, FIRST_TURN);
  const before = h.texts(sessionId);
  await h.bridge.shutdown();

  const later = new FakeDroid();
  later.history.set(ORCHESTRATOR, stored('orch')).set(AGENT, stored('agent'));
  later.listed = [{ id: ORCHESTRATOR, cwd: '/work', settings: {}, agents: [{ id: AGENT, title: 'Write alpha file', modifiedTime: new Date(Date.now() + 60_000) }], modifiedTime: new Date() }];
  const again = harness(later, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work', replayFrom: { type: 'start' } });
  assert.deepEqual(again.texts(sessionId), before, 'the replay is what the client already has');
  assert.ok(again.of(sessionId, 'replay_complete').length === 1);

  await again.agent.request('session/prompt', { sessionId, prompt: GOAL });
  await tick();
  const kinds = again.seen.map((s) => s.update.sessionUpdate);
  assert.ok(kinds.lastIndexOf('subagent_update') > kinds.indexOf('replay_complete'));
  assert.match(again.texts(sessionId).at(-1)!, /^The word you chose, alpha/);
  assert.equal(new Set(again.texts(sessionId)).size, again.texts(sessionId).length);
  assert.match(again.texts(AGENT).at(-1)!, /^`TASK-1` is done/);
  assert.ok(!names(later).includes(`resume ${AGENT}`), 'a closed agent is read, not started');
});

test('an idle from earlier work does not end the turn a new prompt began', async () => {
  const { fake, h, sessionId } = await started();
  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  fake.send(ORCHESTRATOR, { type: 'droid_working_state_changed', newState: 'idle' });
  await tick();
  assert.deepEqual(states(h, sessionId), ['running']);
  await fake.play(0, 3);
  fake.send(ORCHESTRATOR, { type: 'droid_working_state_changed', newState: 'idle' });
  await tick();
  assert.deepEqual(states(h, sessionId), ['running', 'idle']);
});

test('an approval shows the whole command, and anything but a yes is a no', async () => {
  const { fake, h, sessionId } = await started();
  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  const command = `echo ${'x'.repeat(300)}\nrm -rf build`;
  const request = {
    toolUses: [{ toolUse: { type: 'tool_use', id: 't1', name: 'Execute', input: { command } }, confirmationType: 'exec', details: {} }],
    options: [
      { value: 'proceed_once', label: 'Yes' },
      { value: 'proceed_edit', label: 'Edit' },
      { value: 'cancel', label: 'No' },
    ],
  };
  const { permissionHandler } = fake.handlers.get(ORCHESTRATOR);
  h.onAsk(async () => ({ outcome: { outcome: 'selected', optionId: 'proceed_once' } }));
  assert.equal(await permissionHandler(request), 'proceed_once');
  assert.equal(h.asked[0].description, command);
  assert.deepEqual(h.asked[0].options.map((o: any) => o.optionId), ['proceed_once', 'cancel']);
  h.onAsk(async () => ({ outcome: { outcome: 'selected', optionId: 'proceed_edit' } }));
  assert.equal(await permissionHandler(request), 'cancel');
  h.onAsk(async () => ({ outcome: { outcome: 'cancelled' } }));
  assert.equal(await permissionHandler(request), 'cancel');
});

test('slash commands reach agents without a turn of the orchestrator', async () => {
  const { fake, h, sessionId } = await started();
  h.onAsk(async () => ({ action: 'accept', content: { q1: 'alpha' } }));
  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  await fake.play(0, recording.length);
  const say = async (text: string) => {
    await h.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    await tick();
    return h.texts(sessionId).at(-1);
  };
  assert.equal(await say('/agents'), '1. **Write alpha file**: idle');
  assert.equal(await say('/tell 1 use beta instead'), 'Sent to Write alpha file.');
  assert.deepEqual(fake.calls.at(-1), { name: `queueMessage ${AGENT}`, args: ['use beta instead'] });
  assert.match((await say('/stop nobody'))!, /No single agent matches/);
  assert.equal(names(fake).filter((n) => n === `queueMessage ${ORCHESTRATOR}`).length, 1);
  assert.equal(states(h, sessionId).at(-1), 'idle');
});

test('a workstream from the Factory app resumes under its own id, with its models', async () => {
  const fake = new FakeDroid();
  fake.history.set(ORCHESTRATOR, stored('orch'));
  const metadata = { kind: 'orchestrator', orchestratorModel: 'small', agentModel: 'big', agentReasoningEffort: 'high' };
  fake.listed = [{ id: ORCHESTRATOR, title: 'From the app', cwd: '/work', settings: {}, tags: [{ name: 'mission-v2', metadata }], agents: [{ id: AGENT, title: 'Old agent', modifiedTime: new Date() }], modifiedTime: new Date() }];
  const h = harness(fake);
  await h.initialize();
  const { sessions } = await h.agent.request('session/list', {});
  assert.deepEqual(sessions.map((s) => [s.sessionId, s.title]), [[ORCHESTRATOR, 'From the app']]);
  const { configOptions } = await h.agent.request('session/resume', { sessionId: ORCHESTRATOR, cwd: '/work', replayFrom: { type: 'start' } });
  assert.deepEqual(configOptions!.map((o) => [o.configId, (o as any).currentValue]), [['model', 'small'], ['agent_model', 'big'], ['agent_effort', 'high'], ['autonomy', 'keep'], ['collaboration_mode', 'default']]);
  assert.match(h.texts(ORCHESTRATOR).at(-1)!, /^The word you chose, alpha/);
  assert.ok(!names(fake).includes(`resume ${AGENT}`), 'its closed agents are not started');
});

test('options set before the first prompt start the workstream; later ones update it', async () => {
  const { fake, h, sessionId } = await started();
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
  await set('effort', 'high');
  const { configOptions } = await set('agent_model', 'small');
  assert.ok(!configOptions.some((o) => o.configId === 'agent_effort'), 'a model without efforts offers none');
  await assert.rejects(set('model', 'missing'));
  await h.agent.request('session/prompt', { sessionId, prompt: GOAL });
  const { modelId, reasoningEffort, agentModel } = fake.calls[0]!.args[0] as any;
  assert.deepEqual([modelId, reasoningEffort, agentModel], ['big', 'high', 'small']);
  await set('agent_model', 'default');
  assert.deepEqual(fake.calls.at(-1), { name: 'agentSettings', args: [{ agentModel: null, agentReasoningEffort: null }] });
});
