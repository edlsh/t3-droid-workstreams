import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DaemonError } from '../src/daemon.ts';
import { FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

test('a command still running when T3 reopens stays listed until it finishes', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  await h.bridge.shutdown();
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle', activity: 'awaiting_background_work' }];
  const again = harness(fake, h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, '/agents');
  const last = () => again.of(sessionId, 'state_update').at(-1)!;
  await until(() => last()?.state === 'idle');
  assert.deepEqual(last().background.map((item: { type: string }) => item.type), ['terminal']);
  fake.working(ORCHESTRATOR, false, { backgroundWork: 0 });
  await until(() => last().background.length === 0);
});

for (const [when, happens, state] of [
  ['it wakes Droid', ({ fake }) => fake.working(ORCHESTRATOR, true), 'running'],
  ['nothing is left of it', ({ fake }) => fake.working(ORCHESTRATOR, false, { backgroundWork: 0 }), 'idle'],
  ['the workstream is closed in the Factory app', ({ fake }) => fake.send(ORCHESTRATOR, { type: 'session_closed' }), 'idle'],
  ['the connection is lost', ({ lose }) => lose(), 'idle'],
] as [string, (o: { fake: FakeDroid; lose: () => void }) => void, string][]) {
  test(`T3 lists what Droid left running until ${when}`, async () => {
    let lose!: () => void;
    const fake = new FakeDroid();
    const { h, sessionId } = await openThread(fake, {
      connect: async (onLost) => {
        lose = () => onLost?.(new DaemonError('unavailable', 'The connection to the droid daemon was lost.'));
        return fake.droid;
      },
    });
    const last = () => h.of(sessionId, 'state_update').at(-1)!;
    await h.prompt(sessionId, 'Go');
    fake.takePrompt();
    fake.working(ORCHESTRATOR, true);
    fake.working(ORCHESTRATOR, false, { activity: 'awaiting_background_work', backgroundWork: 1 });
    await tick();
    // T3 keeps the bridge for as long as something is listed.
    assert.deepEqual([last().state, last().stopReason, last().background?.length], ['idle', 'end_turn', 1]);
    happens({ fake, lose });
    await tick();
    assert.deepEqual([last().state, last().background], [state, []]);
  });
}
