import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectionError } from '@factory/droid-sdk';
import { openThread, ORCHESTRATOR, tick } from './fake.ts';

/** A thread whose first turn runs, or is over. */
async function turn({ over = false } = {}) {
  const o = await openThread();
  await o.h.prompt(o.sessionId, 'Go');
  o.fake.takePrompt();
  o.fake.working(ORCHESTRATOR, true);
  if (over) o.fake.working(ORCHESTRATOR, false);
  await tick();
  const states = () => o.h.of(o.sessionId, 'state_update').map((u) => (u.state === 'idle' ? `${u.state} ${u.stopReason}` : u.state));
  return { ...o, states, last: () => o.h.of(o.sessionId, 'state_update').at(-1)! };
}

for (const [what, notification, reason] of [
  ["Droid's process ends", { type: 'session_process_exited', message: 'droid exited with code 1' }, /droid exited with code 1/],
  ['Droid puts it away as unused', { type: 'session_inactivity', message: 'Session cleaned up after inactivity', timeoutSeconds: 900 }, /cleaned up after inactivity/],
  ['it is closed in the Factory app', { type: 'session_closed' }, /closed outside of T3/],
] as const) {
  test(`a turn ends with the reason when ${what}`, async () => {
    const { fake, states, last } = await turn();
    fake.send(ORCHESTRATOR, notification);
    await tick();
    assert.deepEqual(states(), ['running', 'idle error']);
    assert.match(last().error.message, reason);
  });

  test(`a turn that was over stays as it ended when ${what}`, async () => {
    const { fake, states } = await turn({ over: true });
    fake.send(ORCHESTRATOR, notification);
    await tick();
    assert.deepEqual(states(), ['running', 'idle end_turn']);
  });
}

test('a message reaches a workstream that was closed in the Factory app', async () => {
  const { fake, h, sessionId } = await turn({ over: true });
  fake.send(ORCHESTRATOR, { type: 'session_closed' });
  // As in the SDK, the handle of a closed session refuses every call.
  fake.on(`queueMessage ${ORCHESTRATOR}`, () => {
    if (fake.calls.some((c) => c.name === `resume ${ORCHESTRATOR}`)) return { requestId: 'r2' };
    throw new ConnectionError('Session handle is detached.');
  });
  await h.prompt(sessionId, 'Are you there?');
  assert.deepEqual(fake.calls.map((c) => c.name).slice(-2), [`resume ${ORCHESTRATOR}`, `queueMessage ${ORCHESTRATOR}`]);
});

test('a message that Droid does not confirm in time ends the turn, and the next one connects again', async () => {
  const { fake, h, sessionId, last } = await turn();
  // As in the SDK: it lets go of the session then, says so only in the error, and hears nothing more.
  let isDetached = false;
  const reopened = () => fake.calls.some((c) => c.name === `resume ${ORCHESTRATOR}`);
  fake.on(`queueMessage ${ORCHESTRATOR}`, () => {
    if (reopened()) return { requestId: 'r3' };
    if (isDetached) throw new ConnectionError('Session handle is detached.');
    isDetached = true;
    throw new ConnectionError('The droid did not answer the prompt within 30 s, so the state of session x is unknown. Resume it to continue.');
  });
  await assert.rejects(h.prompt(sessionId, 'Second'), /did not answer the prompt/);
  await tick();
  assert.equal(last().stopReason, 'error', 'nobody would hear when the work ends');
  await h.prompt(sessionId, 'Third');
  assert.ok(reopened());
});

const LOST = [
  ['is handed back', 'cancelled', { type: 'queued_message_handed_back', requestId: 'r2', text: 'Second' }],
  ['is thrown out by a Stop in the Factory app', 'cancelled', { type: 'queued_messages_discarded', text: 'Second', messages: [{ requestId: 'r2', text: 'Second' }], drainedRequestIds: ['r2'] }],
  ['is thrown out by an older daemon', 'cancelled', { type: 'queued_messages_discarded', text: 'Second', requestId: 'r2' }],
  ['is deleted in the Factory app', 'cancelled', { type: 'user_message_settled', requestId: 'r2', turnId: 'r2', cause: 'deleted' }],
  ['fails before it starts', 'error', { type: 'error', message: 'No credits left', errorType: 'Error', timestamp: '2027-01-01T00:00:00Z', turnId: 'r2', unstarted: true }],
] as const;

for (const [what, stopReason, notification] of LOST)
  for (const confirmed of [true, false])
    test(`the turn ends when its message ${what}${confirmed ? '' : ' before Droid confirmed it'}`, async () => {
      const { fake, h, sessionId, states } = await turn({ over: true });
      const lose = () => fake.send(ORCHESTRATOR, notification);
      fake.on('queueMessage', () => {
        if (!confirmed) lose();
        return { requestId: 'r2' };
      });
      await h.prompt(sessionId, 'Second');
      if (confirmed) lose();
      await tick();
      assert.deepEqual(states().slice(2), ['running', `idle ${stopReason}`]);
      // Work of its own, such as on an agent's report, still ends.
      fake.working(ORCHESTRATOR, true);
      fake.working(ORCHESTRATOR, false);
      await tick();
      assert.match(states().at(-1)!, /^idle/);
    });

test('a message that is lost while Droid works leaves the turn to that work', async () => {
  const { fake, h, sessionId, states } = await turn();
  fake.on('queueMessage', () => ({ requestId: 'r2' }));
  await h.prompt(sessionId, 'Second');
  fake.send(ORCHESTRATOR, LOST[0][2]);
  await tick();
  assert.deepEqual(states(), ['running']);
  fake.working(ORCHESTRATOR, false);
  await tick();
  assert.deepEqual(states(), ['running', 'idle end_turn']);
});

test("the turn goes on when an agent's report is lost and not its own message", async () => {
  const { fake, h, sessionId, states } = await turn({ over: true });
  fake.on('queueMessage', () => ({ requestId: 'r2' }));
  await h.prompt(sessionId, 'Second');
  fake.send(ORCHESTRATOR, { type: 'queued_message_handed_back', requestId: 'report', text: 'All done' });
  await tick();
  assert.equal(states().at(-1), 'running');
});
