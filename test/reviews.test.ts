import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const DOCS = '/shared/my docs';
const request = (requestId: string, path: string, note = 'Please check', heading: { slug: string; text: string } | null = null) => ({ requestId, path, heading, note, requestedAt: 0 });

/** A thread in its first turn, with shared documents. */
async function working() {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { sharedFolderPath: DOCS } });
  const asks = (...requests: unknown[]) => fake.send(ORCHESTRATOR, { type: 'attention_requests_changed', requests });
  const says = (id: string, text: string) => fake.send(ORCHESTRATOR, { type: 'create_message', message: { id, role: 'assistant', content: [{ type: 'text', text }] } });
  const finish = async () => {
    fake.working(ORCHESTRATOR, false);
    await tick();
  };
  return { fake, h, sessionId, asks, says, finish };
}

test('a review request ends the answer with a link that opens the document', async () => {
  const { h, sessionId, asks, says, finish } = await working();
  asks(request('a', 'plan/the (new) plan.md', 'Two open\nquestions', { slug: 'open-questions', text: 'Open questions' }));
  says('m1', 'The plan is ready.');
  await finish();
  assert.deepEqual(h.texts(sessionId), ['The plan is ready.\n\n**To review:** [plan/the (new) plan.md › Open questions](/shared/my%20docs/plan/the%20%28new%29%20plan.md): Two open questions']);
  const kinds = h.of(sessionId).map((u) => u.sessionUpdate);
  assert.ok(kinds.lastIndexOf('agent_message_chunk') < kinds.lastIndexOf('state_update'), 'T3 closes the turn on idle');
});

test('each request shows once, however often Droid repeats the list', async () => {
  const { h, sessionId, asks, says, finish } = await working();
  asks(request('a', 'one.md'));
  asks(request('a', 'one.md'), request('b', 'two.md'));
  says('m1', 'Both are ready.');
  await finish();
  assert.equal(h.texts(sessionId)[0], `Both are ready.\n\n**To review:**\n- [one.md](/shared/my%20docs/one.md): Please check\n- [two.md](/shared/my%20docs/two.md): Please check`);
  await h.prompt(sessionId, 'Thanks');
  asks(request('a', 'one.md'), request('b', 'two.md'), request('c', 'three.md'));
  says('m2', 'One more.');
  await finish();
  assert.equal(h.texts(sessionId).at(-1), 'One more.\n\n**To review:** [three.md](/shared/my%20docs/three.md): Please check');
});

for (const [path, target] of [
  ['one.md', '/shared/my%20docs/one.md'],
  ['one.md', '/shared/my%20docs/one.md#L3'],
  ['one.md', '/shared/my%20docs/one.md:42'],
  ['one.md', '/shared/my%20docs/one.md:42:7'],
  ['one.md', '/shared/my%20docs/one.md:42-50'],
  ['one.md', '</shared/my docs/one.md>'],
  ['one.md', '<file:///shared/my%20docs/one.md:42>'],
  ['the (new) plan.md', '</shared/my docs/the (new) plan.md#top>'],
  ['plan(new).md', '/shared/my%20docs/plan(new).md'],
  ['log:42', '/shared/my%20docs/log:42'],
] as const)
  test(`an answer that links the document itself stays as it is: ${target}`, async () => {
    const { h, sessionId, asks, says, finish } = await working();
    asks(request('a', path));
    says('m1', `See [the plan](${target}).`);
    await finish();
    assert.deepEqual(h.texts(sessionId), [`See [the plan](${target}).`]);
  });

for (const target of ['document://one.md', '/shared/my docs/one.md', '/shared/my%20docs/one.md.bak', '/shared/my%20docs/one.md:top'])
  test(`a link that does not open the document in T3 does not count: ${target}`, async () => {
    const { h, sessionId, asks, says, finish } = await working();
    asks(request('a', 'one.md'));
    says('m1', `See [the plan](${target}).`);
    await finish();
    assert.match(h.texts(sessionId)[0]!, /To review:\*\* \[one\.md\]/);
  });

test('a turn that said nothing still shows the request', async () => {
  const { h, sessionId, asks, finish } = await working();
  asks(request('a', 'one.md'));
  await finish();
  assert.deepEqual(h.texts(sessionId), ['**To review:** [one.md](/shared/my%20docs/one.md): Please check']);
});

test('the status file has every open request, and none once Droid takes it back', async () => {
  const { h, sessionId, asks } = await working();
  asks(request('a', 'one.md', 'First', { slug: 'top', text: 'Top' }), request('b', 'two.md', 'Second'));
  await until(() => h.status(sessionId)?.attention?.length === 2, 'the requests');
  assert.deepEqual(h.status(sessionId).attention, [{ path: 'one.md', heading: 'Top', note: 'First' }, { path: 'two.md', note: 'Second' }]);
  asks(request('b', 'two.md', 'Second'));
  await until(() => h.status(sessionId).attention.length === 1, 'the shorter list');
  await h.bridge.shutdown();
});

test("an agent's request shows too, and does not replace the orchestrator's", async () => {
  const { fake, h, sessionId, asks, says, finish } = await working();
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  asks(request('a', 'one.md'));
  fake.send(AGENT, { type: 'attention_requests_changed', requests: [request('b', 'two.md')] });
  await tick();
  says('m1', 'Ready.');
  await finish();
  assert.match(h.texts(sessionId).at(-1)!, /- \[one\.md\].*\n- \[two\.md\]/);
});

for (const when of ['was closed', 'opened the thread'])
  test(`a request made while T3 ${when} shows at the end of the next answer`, async () => {
    const { fake, h, sessionId, finish } = await working();
    fake.send(ORCHESTRATOR, { type: 'create_message', message: { id: 'm1', role: 'assistant', seq: 1, content: [{ type: 'text', text: 'Working.' }] } });
    await finish();
    await h.bridge.shutdown();

    const later = new FakeDroid();
    const ask = () => void later.reviews.set(ORCHESTRATOR, [request('call_1', 'one.md', 'Please check', { slug: 'top', text: 'Top' })]);
    if (when === 'was closed') ask();
    // By then the bridge has its connection, but does not listen yet.
    else later.on('sessions.listOpened', () => (ask(), []));
    const use = { type: 'tool_use', id: 'call_1', name: 'RequestAttention', input: { note: 'Please check', target: 'document://one.md#top' } };
    later.history.set(ORCHESTRATOR, [
      { id: 'm1', role: 'assistant', seq: 1, content: [{ type: 'text', text: 'Working.' }] },
      { id: 'm2', role: 'assistant', visibility: 'user_only', seq: 2, content: [use] },
      { id: 'm3', role: 'tool', seq: 3, content: [{ type: 'tool_result', toolUseId: 'call_1', content: '{"path":"one.md","heading":{"slug":"top","text":"Top"}}' }] },
    ]);
    const again = harness(later, h.stateDir);
    await again.initialize();
    await again.agent.request('session/resume', { sessionId, cwd: '/work' });
    await again.prompt(sessionId, 'What is new?');
    later.takePrompt();
    later.send(ORCHESTRATOR, { type: 'create_message', message: { id: 'm4', role: 'assistant', seq: 5, content: [{ type: 'text', text: 'The plan.' }] } });
    later.working(ORCHESTRATOR, false);
    await tick();
    assert.equal(again.texts(sessionId).at(-1), 'The plan.\n\n**To review:** [one.md › Top](/shared/my%20docs/one.md): Please check');
    await again.bridge.shutdown();
  });

test('what was dealt with while T3 was closed is gone after a restart, and what is still open does not show again', async () => {
  const { fake, h, sessionId, asks, says, finish } = await working();
  const agents = [AGENT, 'agent-2'];
  for (const id of agents) fake.spawn(id, id);
  await until(() => agents.every((id) => fake.listeners.has(id)), 'the agents');
  await tick();
  asks(request('a', 'one.md'));
  fake.send(AGENT, { type: 'attention_requests_changed', requests: [request('b', 'two.md')] });
  fake.send('agent-2', { type: 'attention_requests_changed', requests: [request('c', 'three.md')] });
  says('m1', 'Ready.');
  await finish();
  assert.match(h.texts(sessionId).at(-1)!, /one\.md[^]*two\.md[^]*three\.md/);
  await h.bridge.shutdown();

  const later = new FakeDroid();
  // Asked and dealt with, all while T3 was closed.
  later.history.set(ORCHESTRATOR, [
    { id: 'asks', role: 'assistant', seq: 8, content: [{ type: 'tool_use', id: 'd', name: 'RequestAttention', input: { note: 'Please check', target: 'document://four.md' } }] },
    { id: 'done', role: 'tool', seq: 9, content: [{ type: 'tool_result', toolUseId: 'd', content: '{"path":"four.md","heading":null}' }] },
  ]);
  later.reviews.set('agent-2', [request('c', 'three.md')]);
  later.opened = [ORCHESTRATOR, ...agents].map((id) => ({ id, workingState: 'idle' }));
  const again = harness(later, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, 'What is new?');
  later.takePrompt();
  await until(() => agents.every((id) => later.listeners.has(id)), 'the agents');
  later.send(ORCHESTRATOR, { type: 'create_message', message: { id: 'm2', role: 'assistant', seq: 10, content: [{ type: 'text', text: 'Nothing.' }] } });
  later.working(ORCHESTRATOR, false);
  await until(() => again.status(sessionId)?.attention?.length === 1, 'the one that is open');
  assert.equal(again.status(sessionId).attention[0].path, 'three.md');
  assert.equal(again.texts(sessionId).at(-1), 'Nothing.');
  await again.bridge.shutdown();
});

test("after a restart an agent's new request shows, and one that was dealt with does not come back", async () => {
  const { fake, h, sessionId, says, finish } = await working();
  const asked = (seq: number, id: string, path: string) => [
    { id: `asks-${id}`, role: 'assistant', seq, content: [{ type: 'tool_use', id, name: 'RequestAttention', input: { note: 'Please check', target: `document://${path}` } }] },
    { id: `done-${id}`, role: 'tool', seq: seq + 1, content: [{ type: 'tool_result', toolUseId: id, content: JSON.stringify({ path, heading: null }) }] },
  ];
  const first = [{ id: AGENT, role: 'user', seq: 1, sender: { kind: 'orchestrator' }, content: [{ type: 'text', text: 'Write' }] }, ...asked(2, 'old', 'old.md')];
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  await tick();
  for (const message of first) fake.send(AGENT, { type: 'create_message', message });
  fake.send(AGENT, { type: 'attention_requests_changed', requests: [request('old', 'old.md')] });
  fake.send(AGENT, { type: 'attention_requests_changed', requests: [] });
  fake.working(AGENT, false);
  says('m1', 'Ready.');
  await finish();
  assert.deepEqual(h.texts(sessionId), ['Ready.']);
  await h.bridge.shutdown();

  const later = new FakeDroid();
  later.history.set(AGENT, [...first, ...asked(4, 'new', 'new.md')]);
  later.listed = [{ id: ORCHESTRATOR, cwd: '/work', settings: {}, modifiedTime: new Date(), agents: [{ id: AGENT, title: 'Writer', modifiedTime: new Date(Date.now() + 60_000) }] }];
  const again = harness(later, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, 'What is new?');
  later.takePrompt();
  await until(() => again.status(sessionId)?.attention?.length > 0, 'the request');
  later.send(ORCHESTRATOR, { type: 'create_message', message: { id: 'm2', role: 'assistant', seq: 5, content: [{ type: 'text', text: 'Writer is done.' }] } });
  later.working(ORCHESTRATOR, false);
  await tick();
  assert.equal(again.texts(sessionId).at(-1), 'Writer is done.\n\n**To review:** [new.md](/shared/my%20docs/new.md): Please check');
  await again.bridge.shutdown();
});

/** A thread whose orchestrator and agent each wait for a review, reopened after `change`. */
async function reopened(change: (later: FakeDroid, savedFile: string) => void) {
  const { fake, h, sessionId, asks, finish } = await working();
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  await tick();
  asks(request('a', 'one.md'));
  fake.send(AGENT, { type: 'attention_requests_changed', requests: [request('b', 'two.md')] });
  await finish();
  await h.bridge.shutdown();

  const later = new FakeDroid();
  later.opened = [ORCHESTRATOR, AGENT].map((id) => ({ id, workingState: 'idle' }));
  // Asked while T3 was closed.
  later.history.set(ORCHESTRATOR, [
    { id: 'asks', role: 'assistant', seq: 8, content: [{ type: 'tool_use', id: 'c', name: 'RequestAttention', input: { note: 'Please check', target: 'document://three.md' } }] },
    { id: 'done', role: 'tool', seq: 9, content: [{ type: 'tool_result', toolUseId: 'c', content: '{"path":"three.md","heading":null}' }] },
  ]);
  change(later, join(h.stateDir, `${sessionId}.json`));
  const again = harness(later, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, 'What is new?');
  later.takePrompt();
  await until(() => later.listeners.has(AGENT), 'the agent');
  later.send(ORCHESTRATOR, { type: 'create_message', message: { id: 'm9', role: 'assistant', seq: 10, content: [{ type: 'text', text: 'Hello.' }] } });
  later.working(ORCHESTRATOR, false);
  await tick();
  const answer = again.texts(sessionId).at(-1);
  await again.bridge.shutdown();
  return { answer, attention: again.status(sessionId).attention.map((r: { path: string }) => r.path) };
}

const answers = (answer: () => unknown) => ({ getSessionStateManager: () => ({ getPendingAttentionRequestsForSession: answer }) });

for (const [name, controller] of Object.entries({
  'no controller': undefined,
  'a controller without the state': {},
  'no state': { getSessionStateManager: () => undefined },
  'a state without the call': { getSessionStateManager: () => ({}) },
  'a call that answers nothing': answers(() => undefined),
  'a call that answers later': answers(async () => []),
  'a call that throws': answers(() => assert.fail('gone')),
  'entries that are nothing': answers(() => [null]),
  'entries without a path': answers(() => [{ requestId: 'a', note: 'Please check', heading: null }]),
  'headings of another shape': answers(() => [{ ...request('a', 'one.md'), heading: { text: 1 } }]),
}))
  test(`a thread opens and keeps its requests when the SDK has ${name}`, async () => {
    const { answer, attention } = await reopened((later) => Object.defineProperty(later.droid, 'controller', { value: controller }));
    assert.deepEqual(attention, ['one.md', 'two.md', 'three.md']);
    assert.equal(answer, 'Hello.\n\n**To review:** [three.md](/shared/my%20docs/three.md): Please check');
  });

for (const reviews of [null, {}, 'one.md', [null, { id: 'a' }, { id: 'a', path: 'one.md', note: 'Please check', heading: {} }]])
  test(`a thread opens when its saved requests are damaged: ${JSON.stringify(reviews)}`, async () => {
    const { answer, attention } = await reopened((later, file) => {
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), reviews }));
      later.reviews.set(AGENT, [request('b', 'two.md')]);
    });
    assert.deepEqual(attention, ['two.md']);
    assert.equal(answer, 'Hello.\n\n**To review:** [two.md](/shared/my%20docs/two.md): Please check');
  });
