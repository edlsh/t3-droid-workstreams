import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JsonRpcRequestError } from '@factory/droid-sdk';
import { findAgents, splitTarget } from '../src/commands.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const SECOND = '11111111-2222-4333-8444-555555555555';
const PNG = { type: 'image' as const, data: 'aW1n', mimeType: 'image/png' };
const states = (h: ReturnType<typeof harness>, id: string) => h.of(id, 'state_update').map((u) => (u.state === 'idle' ? `idle:${u.stopReason}` : u.state));
const called = (fake: FakeDroid, name: string) => fake.calls.filter((c) => c.name === name);

/** A thread whose orchestrator is idle again after its first prompt. */
async function running(fake = new FakeDroid()) {
  const opened = await openThread(fake);
  const { h, sessionId } = opened;
  const requestId = 'first';
  fake.on('queueMessage', () => ({ requestId }));
  await h.prompt(sessionId, 'Go');
  fake.send(ORCHESTRATOR, { type: 'create_message', requestId, message: { id: 'first', role: 'user', seq: 1, content: [{ type: 'text', text: 'Go' }] } });
  fake.working(ORCHESTRATOR, false);
  await until(() => states(h, sessionId).at(-1) === 'idle:end_turn', 'the first turn to end');
  const say = async (text: string) => {
    const before = h.texts(sessionId).length;
    await h.prompt(sessionId, text);
    await until(() => h.texts(sessionId).length > before, `an answer to ${text}`);
    return h.texts(sessionId).at(-1)!;
  };
  return { ...opened, say };
}

test('compacting is a turn that lasts until the daemon is done', async () => {
  const { fake, h, sessionId } = await running();
  let finish!: () => void;
  fake.on('compact', () => new Promise<void>((resolve) => (finish = resolve)));
  const compacting = h.prompt(sessionId, '/compact keep the API names');
  await until(() => called(fake, `compact ${ORCHESTRATOR}`).length === 1, 'the compaction');
  assert.deepEqual(fake.calls.at(-1)!.args, [{ customInstructions: 'keep the API names' }]);
  fake.working(ORCHESTRATOR, false);
  await tick();
  assert.equal(states(h, sessionId).at(-1), 'running', 'an idle that comes first must not end it');
  finish();
  await compacting;
  await until(() => states(h, sessionId).at(-1) === 'idle:end_turn', 'the end');
  assert.equal(called(fake, `queueMessage ${ORCHESTRATOR}`).length, 1, 'it is not sent as a prompt');
});

test('a compaction that fails is a failed turn, or T3 would show it as done', async () => {
  const { fake, h, sessionId } = await running();
  fake.on('compact', () => {
    fake.working(ORCHESTRATOR, false);
    throw Object.assign(new Error('No credits left.'), { reason: 'compute_limit_exceeded' });
  });
  await h.prompt(sessionId, '/compact');
  await until(() => states(h, sessionId).at(-1) === 'idle:error', 'the failure');
  assert.deepEqual(h.of(sessionId, 'state_update').at(-1)!.error, { code: -32003, message: 'No credits left.' }, 'T3 knows a used up quota by its code');

  const { h: fresh, sessionId: unused } = await openThread();
  await fresh.prompt(unused, '/compact');
  await until(() => states(fresh, unused).at(-1) === 'idle:error', 'the failure of a thread without a workstream');
});

test('Stop ends a compaction, and the prompt after it is a normal turn', async () => {
  const { fake, h, sessionId } = await running();
  let refuse!: (error: Error) => void;
  fake.on('compact', () => new Promise((_, reject) => (refuse = reject)));
  fake.on('interrupt', () => refuse(new Error('Session compaction was cancelled.')));
  const compacting = assert.rejects(h.prompt(sessionId, '/compact'), { code: -32800 });
  await until(() => called(fake, `compact ${ORCHESTRATOR}`).length === 1, 'the compaction');
  await h.agent.notify('session/cancel', { sessionId });
  await compacting;
  await until(() => called(fake, `interrupt ${ORCHESTRATOR}`).length === 1, 'the stop', 4000);
  assert.equal(states(h, sessionId).at(-1), 'idle:cancelled');
  await h.prompt(sessionId, 'Go on');
  await until(() => states(h, sessionId).at(-1) === 'running', 'the next turn');
});

/** A thread with these agents, all at work. */
async function withTeam(...titles: string[]) {
  const opened = await running();
  const { fake } = opened;
  const ids = titles.map((_, i) => `${i}aaaaaaa-0000-4000-8000-000000000000`);
  titles.forEach((title, i) => fake.spawn(ids[i]!, title));
  await until(() => ids.every((id) => fake.listeners.has(id)), 'the agents');
  for (const id of ids) fake.working(id, true);
  await tick();
  const reached = (name: string) => fake.calls.filter((c) => c.name.startsWith(`${name} `) && !c.name.includes(ORCHESTRATOR)).map((c) => c.name.slice(name.length + 1));
  return { ...opened, ids, reached };
}

test('a stale agent effort blocks /compact and /tell before any paid dispatch', async () => {
  const { fake, h, sessionId } = await running();
  fake.opened = [{ id: AGENT, workingState: 'idle' }];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
  const { configOptions } = await set('agent_effort', 'max');
  const shown = (configOptions as any[]).find((o) => o.configId === 'agent_effort')!;
  assert.match(shown.description ?? '', /Max is not supported by Big/);
  const prompts = called(fake, `queueMessage ${ORCHESTRATOR}`).length;

  await h.prompt(sessionId, '/compact');
  await until(() => states(h, sessionId).at(-1) === 'idle:error', 'the refusal');
  assert.match(h.of(sessionId, 'state_update').at(-1)!.error?.message ?? '', /Agent effort Max is not supported by Big.*message was not sent/);
  assert.equal(called(fake, `compact ${ORCHESTRATOR}`).length, 0, 'no compaction is dispatched');

  await assert.rejects(h.prompt(sessionId, '/tell 1 do it'), (error: any) => error.code === -32603 && /Agent effort Max is not supported by Big.*message was not sent/.test(error.message));
  assert.equal(called(fake, `queueMessage ${AGENT}`).length, 0, 'no direct agent message is dispatched');
  assert.equal(called(fake, `queueMessage ${ORCHESTRATOR}`).length, prompts, 'no prompt is dispatched');
});

test('a turn the orchestrator begins by itself during a compaction goes on after it', async () => {
  for (const failure of [undefined, new Error('No credits left.')]) {
    const { fake, h, sessionId } = await running();
    fake.on('compact', () => {
      fake.send(ORCHESTRATOR, { type: 'droid_working_state_changed', newState: 'compacting_conversation' });
      for (const working of [false, true]) fake.working(ORCHESTRATOR, working);
      if (failure !== undefined) throw failure;
    });
    await h.prompt(sessionId, '/compact');
    await tick();
    assert.deepEqual(states(h, sessionId).slice(-2), [failure === undefined ? 'idle:end_turn' : 'idle:error', 'running']);
    fake.working(ORCHESTRATOR, false);
    await tick();
    assert.equal(states(h, sessionId).at(-1), 'idle:end_turn');
  }
});

test('an agent is found by number, id, quoted title or part of one, and by nothing else', () => {
  const agents = [
    { id: 'aaaaaaaa-1', title: 'API client' },
    { id: 'bbbbbbbb-2', title: 'API client tests' },
    { id: 'cccccccc-3', title: 'Fix "login" page' },
    { id: 'dddddddd-4', title: '2' },
    { id: 'eeeeeeee-5', title: 'Docs' },
    { id: 'ffffffff-6', title: 'Docs' },
    { id: 'abababab-7', title: 'Phase 12: API' },
    { id: 'facade12-8', title: 'Other' },
    { id: '99999999-9', title: 'Facade' },
  ];
  const ids = (query: string) => findAgents(agents, query).map((a) => a.id.slice(-1)).join('');
  const cases: [string, string][] = [
    ['2', '2'],
    ['#3', '3'],
    ['"2"', '4'],
    ['"API client"', '1'],
    ['“api client”', '1'],
    ["'API client tests'", '2'],
    ['"Fix "login" page"', '3'],
    ['eeeeeeee-5', '5'],
    ['dddddddd-4', '4'],
    ['2:', '2'],
    ['12', ''],
    ['#12', ''],
    ['12:', ''],
    ['phase 12', '7'],
    ['facade', '9'],
    ['facade1', '8'],
    ['client', '12'],
    ['"Docs"', '56'],
    ['0', ''],
    ['nobody', ''],
    ['""', ''],
  ];
  for (const [query, expected] of cases) assert.equal(ids(query), expected, query);

  assert.deepEqual(splitTarget(agents, 'API client tests run them'), { target: 'API client tests', message: 'run them' });
  assert.deepEqual(splitTarget(agents, '"Fix "login" page" use OAuth'), { target: '"Fix "login" page"', message: 'use OAuth' });
  assert.deepEqual(splitTarget(agents, '1: two\nlines'), { target: '1', message: 'two\nlines' });
  assert.deepEqual(splitTarget(agents, '"API client": run'), { target: '"API client"', message: 'run' });
  assert.deepEqual(splitTarget(agents, 'eeeeeeee-5: run'), { target: 'eeeeeeee-5', message: 'run' });
  assert.deepEqual(splitTarget([{ id: 'a', title: '2 factor login' }], '2 factor login use OAuth'), { target: '2 factor login', message: 'use OAuth' });
  assert.equal(splitTarget(agents, 'Docs'), undefined);
});

for (const command of ['/stop all', '/stop 1']) {
  test(`${command} withdraws a /tell while the agent reconnects`, async () => {
    const { fake, ids, say, reached, h, sessionId } = await withTeam('Writer');
    const writer = ids[0]!;
    fake.working(writer, false);
    fake.send(writer, { type: 'session_closed' });
    await tick();
    const resume = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    fake.on('sessions.resume', () => {
      started.resolve();
      return resume.promise;
    });
    const cancelled = assert.rejects(h.prompt(sessionId, '/tell 1 Write more'), { code: -32800 });
    await started.promise;
    await h.agent.notify('session/cancel', { sessionId });
    await cancelled;
    await until(() => states(h, sessionId).at(-1) === 'idle:cancelled');
    const answer = await say(command);
    resume.resolve();
    await until(() => fake.listeners.has(writer));
    await tick();
    assert.deepEqual(reached('queueMessage'), []);
    assert.equal(answer, 'Stopped Writer.');
    assert.equal(await say('/tell 1 New request'), 'Sent to Writer.');
    assert.deepEqual(reached('queueMessage'), [writer]);
  });

  test(`${command} interrupts a queued /tell before the agent reports working`, async () => {
    const { fake, ids, say, reached } = await withTeam('Writer', 'Tester');
    for (const id of ids) fake.working(id, false);
    assert.equal(await say('/tell 1 Write more'), 'Sent to Writer.');
    const answer = await say(command);
    assert.deepEqual(reached('interrupt'), [ids[0]]);
    assert.equal(answer, 'Stopped Writer.');
  });
}

test('/stop stops the agent that is meant, and says what to use when it is not clear', async () => {
  const { fake, say } = await running();
  assert.match(await say('/stop "Docs"'), /no agents yet/);
  fake.spawn(AGENT, 'Docs');
  fake.spawn(SECOND, 'Docs');
  await until(() => fake.listeners.has(AGENT) && fake.listeners.has(SECOND), 'the agents');
  for (const id of [AGENT, SECOND]) fake.working(id, true);

  const unclear = await say('/stop "Docs"');
  assert.ok(unclear.includes(AGENT) && unclear.includes(SECOND), unclear);
  assert.match(await say('/stop nobody'), /1\. \*\*Docs\*\*: working\n2\. \*\*Docs\*\*: working/);
  assert.equal(fake.calls.filter((c) => c.name.startsWith('interrupt')).length, 0);

  assert.match(await say(`/stop ${SECOND}\n\n[Attached image "a.png" is saved at: /tmp/a.png]`), /^Stopped Docs\.\n\n.*attachments did not reach anyone/);
  assert.deepEqual(fake.calls.filter((c) => c.name.startsWith('interrupt')).map((c) => c.name), [`interrupt ${SECOND}`]);
  fake.working(SECOND, false);
  await tick();
  assert.equal(await say('/STOP all'), 'Stopped Docs.');
  assert.equal(called(fake, `interrupt ${AGENT}`).length, 1);
});

test('a number without an agent reaches nobody, while a quoted number and an id do', async () => {
  const { say, ids, reached } = await withTeam('Writer', 'GPT-5 review', 'Tester', '5');
  assert.match(await say('/stop 5'), /^There is no agent number 5\. These are the agents:\n\n1\. \*\*Writer/);
  assert.match(await say('/tell 5: stop that'), /no agent number 5/);
  assert.deepEqual([reached('interrupt'), reached('queueMessage')], [[], []]);
  // What an external client's Stop button sends.
  await say('/stop "5"');
  await say(`/stop ${ids[3]}`);
  assert.deepEqual(reached('interrupt'), [ids[3], ids[3]]);
});

test('/tell 1: goes to the first agent, not to one with that in its title', async () => {
  const { fake, say, ids, reached } = await withTeam('Writer', 'Tester', 'Phase 1: API');
  assert.equal(await say('/tell 1: hurry up'), 'Sent to Writer.');
  assert.deepEqual(reached('queueMessage'), [ids[0]]);
  assert.equal(called(fake, `queueMessage ${ids[0]}`)[0]!.args[0], 'hurry up');
});

test('/stop also stops an agent it cannot follow, and does not claim so when it cannot reach it', async () => {
  const { fake, say } = await running();
  const gone = () => {
    throw new Error('gone');
  };
  fake.on('sessions.resume', gone);
  fake.on('sessions.interrupt', gone);
  fake.spawn(AGENT, 'Writer');
  await tick();
  assert.match(await say('/stop 1'), /Could not reach Writer/);
  assert.match(await say('/stop all'), /Could not stop Writer: Could not reach Writer/);

  const stopped: string[] = [];
  fake.on('sessions.interrupt', (id: string) => void stopped.push(id));
  assert.equal(await say('/stop 1'), 'Stopped Writer.');
  assert.deepEqual(stopped, [AGENT]);
});

test('/stop, /stop all: an agent whose session already ended is stopped, cards and all, while other failures leave it running', async () => {
  const UNFOLLOWED = '33333333-4444-4555-8666-777777777777';
  const { fake, h, sessionId, say } = await running();
  const card = (id: string) => h.of(sessionId, 'subagent_update').filter((u: any) => u.sessionId === id).at(-1);
  const notRunning = () => new JsonRpcRequestError('RPC Error: No active session found for ID', { code: -32603, message: 'No active session found for ID' }, 'r1');
  const gone = () => new JsonRpcRequestError('Session not found', { code: -32004, message: 'Session not found' }, 'r1');

  fake.spawn(AGENT, 'Writer');
  fake.spawn(SECOND, 'Tester');
  await until(() => fake.listeners.has(AGENT) && fake.listeners.has(SECOND), 'the agents');
  for (const id of [AGENT, SECOND]) fake.working(id, true);
  await tick();

  const closed: AbortSignal[] = [];
  h.onAsk((_request, signal) => new Promise((resolve) => {
    closed.push(signal);
    signal.addEventListener('abort', () => resolve({ action: 'cancel' }), { once: true });
  }));
  fake.ask(AGENT, [{ index: 1, topic: 'T', question: 'Which?', options: ['a', 'b'] }]);
  const approval = fake.handlers.get(AGENT).permissionHandler({
    toolUses: [{ toolUse: { type: 'tool_use', id: 't1', name: 'Execute', input: { command: 'rm -rf build' } }, confirmationType: 'exec', details: { type: 'exec' } }],
    options: ['proceed_once', 'proceed_always', 'cancel'].map((value) => ({ value, label: value })),
  });
  await until(() => closed.length === 2, 'the question and approval cards');

  fake.on('interrupt', () => {
    throw new Error('daemon is busy');
  });
  assert.match(await say('/stop 1'), /Could not reach Writer/);
  assert.deepEqual([card(AGENT)?.state.state, closed.some((signal) => signal.aborted)], ['running', false], 'an agent that may still run stays as it is');

  fake.on('interrupt', () => {
    throw notRunning();
  });
  assert.equal(await say('/stop 1'), 'Stopped Writer.');
  await until(() => closed.every((signal) => signal.aborted) && card(AGENT)?.state.state === 'idle' && card(AGENT)?.state.stopReason === 'cancelled', 'Writer to stop and its cards to close');
  assert.equal(await approval, 'cancel');

  fake.on(`resume ${UNFOLLOWED}`, () => {
    throw gone();
  });
  fake.on('sessions.interrupt', () => {
    throw notRunning();
  });
  fake.spawn(UNFOLLOWED, 'Unfollowed');
  await until(() => card(UNFOLLOWED)?.state.state === 'idle', 'the agent the bridge could not follow');
  assert.equal(card(UNFOLLOWED)?.state.stopReason, 'error');
  assert.equal(fake.listeners.has(UNFOLLOWED), false);
  assert.equal(await say('/stop "Unfollowed"'), 'Stopped Unfollowed.');
  await until(() => card(UNFOLLOWED)?.state.state === 'idle' && card(UNFOLLOWED)?.state.stopReason === 'cancelled', 'the unfollowed agent to stop');

  fake.on(`interrupt ${SECOND}`, () => {
    throw gone();
  });
  assert.equal(await say('/stop all'), 'Stopped Tester.');
  await until(() => card(SECOND)?.state.state === 'idle' && card(SECOND)?.state.stopReason === 'cancelled', 'Tester to stop');
});

test('/tell passes on what is attached', async () => {
  const { fake, h, sessionId } = await running();
  fake.spawn(AGENT, 'Fix the page');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  const text = '/tell "Fix the page" like this\n\n[Attached image "a.png" is saved at: /tmp/a.png]';
  await h.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }, PNG] });
  const [sent] = called(fake, `queueMessage ${AGENT}`);
  assert.deepEqual(sent!.args, ['like this\n\n[Attached image "a.png" is saved at: /tmp/a.png]', { images: [{ type: 'base64', data: 'aW1n', mediaType: 'image/png' }] }]);
});

test('a command does not end a turn the orchestrator began while it ran', async () => {
  const { fake, h, sessionId } = await running();
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  let finish!: () => void;
  fake.on(`queueMessage ${AGENT}`, () => new Promise<void>((resolve) => (finish = resolve)));
  const telling = h.prompt(sessionId, '/tell Writer hurry');
  await until(() => called(fake, `queueMessage ${AGENT}`).length === 1, 'the message');
  fake.working(ORCHESTRATOR, true);
  finish();
  await telling;
  await until(() => h.texts(sessionId).at(-1) === 'Sent to Writer.', 'the answer');
  assert.equal(states(h, sessionId).at(-1), 'running');
});

test('/tasks, /status and /rename answer from the workstream', async () => {
  const { h: fresh, sessionId: unused } = await openThread();
  await fresh.prompt(unused, '/status');
  await until(() => fresh.texts(unused).length === 1, 'the status');
  assert.match(fresh.texts(unused)[0]!, /starts with your first message/);

  const { fake, say } = await running();
  assert.equal(await say('/tasks'), 'This workstream has no tasks yet.');
  const task = { id: 'TASK-1', title: 'Fix_it', status: 'in_progress' };
  fake.toolCall(ORCHESTRATOR, 't1', 'CreateTask', { title: task.title }, JSON.stringify({ task }));
  await tick();
  assert.equal(await say('/tasks'), '- `TASK-1` Fix\\_it: in progress');

  fake.on('getContextStats', () => ({ used: 50_000, limit: 200_000 }));
  const status = await say('/status');
  for (const part of [ORCHESTRATOR, '**Orchestrator model:** Big', '`/work`', '**Tasks:** 1 in progress', '50,000 of 200,000 tokens (25%)']) assert.ok(status.includes(part), `${part} in ${status}`);

  fake.on('rename', () => undefined);
  await say('/rename Better name');
  assert.deepEqual(called(fake, `rename ${ORCHESTRATOR}`).map((c) => c.args), [[{ title: 'Better name' }]]);
});

test('a command that has no use for a text or files says that nobody got them', async () => {
  const { fake, h, sessionId, say } = await running();
  for (const name of ['tasks', 'agents', 'status']) {
    const answer = await say(`/${name} please add the *login* page\nand logout`);
    const note = `\n\n\`/${name}\` takes no text or attachments, so your text "please add the \\*login\\* page" did not reach anyone.`;
    assert.ok(answer.includes(note), answer);
    assert.doesNotMatch(await say(`/${name}`), /did not reach/);
  }
  const line = '[Attached file "plan.pdf" is saved at: /tmp/plan.pdf]';
  assert.match(await say(`/tasks\n\n${line}`), /takes no attachments, so your attachments did not reach anyone/);
  assert.match(await say(`/tasks add this\n\n${line}`), /so your text "add this" and your attachments did not reach anyone/);

  const before = h.texts(sessionId).length;
  await h.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/space plan' }, PNG] });
  await until(() => h.texts(sessionId).length > before, 'the answer');
  assert.match(h.texts(sessionId).at(-1)!, /`\/space` takes no attachments/, 'the text is what it looks for');
  assert.equal(called(fake, `queueMessage ${ORCHESTRATOR}`).length, 1, 'only the first prompt');
});

test('/space links the shared documents, and copes with a folder that is not there', async () => {
  const { fake, h, say } = await running();
  assert.match(await say('/space'), /no Shared File Space yet/);
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { tags: [{ name: 'mission-v2', metadata: { spaceId: 'space-1' } }] } });
  await tick();
  const root = join(h.home, '.factory', 'spaces', 'space-1', 'docs');
  assert.equal(await say('/space'), `The Shared File Space is not on this machine yet. It belongs in \`${root}\`.`);

  mkdirSync(join(root, 'plan'), { recursive: true });
  mkdirSync(join(root, 'tasks', 'TASK-1'), { recursive: true });
  for (const path of ['plan/the plan (v2).md', 'notes.md', 'tasks/TASK-1/task.json']) writeFileSync(join(root, path), 'x');
  assert.equal(await say('/space'), `- [notes.md](${root}/notes.md)\n- [plan/the plan (v2).md](${root}/plan/the%20plan%20%28v2%29.md)`);
  assert.equal(await say('/space NOTES'), `- [notes.md](${root}/notes.md)`);
});
