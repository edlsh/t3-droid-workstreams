import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectionError } from '@factory/droid-sdk';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

async function worker() {
  const thread = await openThread();
  const { fake, h, sessionId } = thread;
  await h.prompt(sessionId, 'Go');
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT));
  await tick();
  fake.working(AGENT, false);
  return thread;
}

test('a /tell timeout keeps Stop available but the next explicit send uses a fresh handle', async () => {
  const { fake, h, sessionId } = await worker();
  const sent: string[] = [];
  fake.on(`queueMessage ${AGENT}`, (text: string) => {
    sent.push(text);
    throw new ConnectionError('Receipt timed out');
  });
  fake.on(`resume ${AGENT}`, () => {
    fake.on(`queueMessage ${AGENT}`, (text: string) => {
      sent.push(text);
      return { requestId: 'new' };
    });
  });
  await h.prompt(sessionId, '/tell 1 First');
  await h.prompt(sessionId, '/stop all');
  await h.prompt(sessionId, '/tell 1 Second');
  await tick();
  assert.equal(h.texts(sessionId).at(-1), 'Sent to Writer.');
  assert.deepEqual(sent, ['First', 'Second']);
  assert.ok(fake.calls.some((c) => c.name === 'sessions.interrupt' && c.args[0] === AGENT));
  assert.match(h.texts(sessionId)[0]!, /not confirm|unknown/i);
});

test('restart shows an accepted /tell with a lost receipt once, without repeating confirmed prompts', async () => {
  const { fake, h, sessionId } = await worker();
  const later = new FakeDroid();
  later.opened = [{ id: AGENT, workingState: 'idle' }];
  const history: unknown[] = [];
  later.history.set(AGENT, history);
  fake.on(`queueMessage ${AGENT}`, (text: string) => {
    history.push({ id: text, seq: history.length + 2, role: 'user', content: [{ type: 'text', text }] });
    if (text === 'Second') throw new ConnectionError('Receipt timed out');
    return { requestId: 'first' };
  });
  const prompts = (client: typeof h) => client.of(AGENT, 'session_message').map((u) => u.content[0].text).filter((text) => text === 'First' || text === 'Second');
  await h.prompt(sessionId, '/tell 1 First');
  await h.prompt(sessionId, '/tell 1 Second');
  await h.bridge.shutdown();
  assert.deepEqual(prompts(h), ['First']);
  const again = harness(later, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, 'Continue');
  await until(() => later.listeners.has(AGENT));
  await tick();
  assert.deepEqual(prompts(again), ['Second']);
});

test('a refused /tell leaves no work to stop or matching input to hide after restart', async () => {
  const { fake, h, sessionId } = await worker();
  fake.on(`queueMessage ${AGENT}`, () => {
    throw new Error('Message refused');
  });
  await h.prompt(sessionId, '/tell 1 First');
  await tick();
  assert.match(h.texts(sessionId).at(-1)!, /refused/);
  await h.bridge.shutdown();
  const later = new FakeDroid();
  later.opened = [{ id: AGENT, workingState: 'idle' }];
  const again = harness(later, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, '/stop all');
  await until(() => later.listeners.has(AGENT));
  later.send(AGENT, { type: 'create_message', message: { id: 'other', seq: 3, role: 'user', content: [{ type: 'text', text: 'First' }] } });
  await tick();
  assert.equal(again.texts(sessionId).at(-1), 'No agent is working.');
  assert.ok(again.of(AGENT, 'session_message').some((u) => u.messageId === 'other'));
  assert.ok(!h.of(AGENT, 'session_message').some((u) => u.content[0].text === 'First'));
});

for (const resume of [false, true]) {
  test(`a helper finishing during history load keeps its reply${resume ? ' and its new invocation' : ''}`, async () => {
    const { h, fake, sessionId } = await openThread();
    await h.prompt(sessionId, 'Go');
    const page = Promise.withResolvers<unknown[]>();
    const reading = Promise.withResolvers<void>();
    fake.on('sessions.getMessages', () => {
      reading.resolve();
      return page.promise;
    });
    const child = { childSessionId: AGENT, toolUseId: 'first' };
    fake.send(ORCHESTRATOR, { type: 'child_session_available', ...child });
    await reading.promise;
    const message = { id: 'result', seq: 2, role: 'assistant', content: [{ type: 'text', text: 'First reply' }] };
    fake.send(AGENT, { type: 'create_message', message });
    fake.send(ORCHESTRATOR, { type: 'child_session_settled', ...child, status: 'completed' });
    if (resume) {
      fake.send(ORCHESTRATOR, { type: 'child_session_available', childSessionId: AGENT, toolUseId: 'second' });
      fake.working(AGENT, true);
    }
    page.resolve([message]);
    await tick();
    assert.deepEqual(h.of(AGENT, 'agent_message').map((u) => u.content[0].text), ['First reply']);
    const state = () => h.of(sessionId, 'subagent_update').at(-1)!.state;
    if (resume) {
      assert.equal(state().state, 'running');
      fake.send(ORCHESTRATOR, { type: 'child_session_settled', childSessionId: AGENT, toolUseId: 'second', status: 'failed' });
      await tick();
    }
    assert.equal(state().stopReason, resume ? 'error' : 'end_turn');
    assert.equal(fake.calls.filter((c) => c.name === `detach ${AGENT}`).length, 1);
  });
}

test('worker failure retains the cause and terminal code for that turn only', async () => {
  const { h, fake, sessionId } = await worker();
  const error = () => h.of(sessionId, 'subagent_update').at(-1)!.state.error;
  fake.working(AGENT, true);
  fake.send(AGENT, { type: 'error', message: 'Monthly quota reached' });
  fake.working(AGENT, false);
  fake.send(AGENT, { type: 'agent_turn_completed', reason: 'model_usage_exhausted', turnId: 'first' });
  await tick();
  assert.deepEqual(error(), { code: -32003, message: 'Monthly quota reached' });
  fake.working(AGENT, true);
  fake.send(AGENT, { type: 'agent_turn_completed', reason: 'model_request_rejected' });
  fake.working(AGENT, false);
  await tick();
  assert.equal(error().message, 'Droid stopped: model request rejected');
});
