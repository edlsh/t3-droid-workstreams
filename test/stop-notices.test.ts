import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openThread, ORCHESTRATOR, tick } from './fake.ts';

test('a message that Stop threw away is mentioned after T3 opens the thread again', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();
  fake.on('queueMessage', () => ({ requestId: 'later-1' }));
  await h.prompt(sessionId, 'And also the docs');
  h.onAsk(async () => ({ action: 'decline' }));
  fake.on('sessions.interrupt', () => {
    fake.opened[0]!.workingState = 'idle';
    fake.send(ORCHESTRATOR, { type: 'queued_messages_discarded', text: 'x', messages: [{ requestId: 'later-1', text: 'And also the docs' }], drainedRequestIds: ['later-1'] });
    fake.working(ORCHESTRATOR, false);
  });
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }];
  fake.listed = [{ id: ORCHESTRATOR, cwd: '/work', settings: {}, agents: [], modifiedTime: new Date() }];
  await h.agent.request('session/close', { sessionId });
  await tick();
  const before = h.news(sessionId).length;
  await h.agent.request('session/resume', { sessionId, cwd: '/work' });
  await h.prompt(sessionId, 'Go on');
  await tick();
  assert.equal(h.news(sessionId).length - before, 1);
  assert.equal(before, 0);
  await h.bridge.shutdown();
});
