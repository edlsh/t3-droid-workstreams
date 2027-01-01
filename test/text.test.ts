import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { FakeDroid, harness, until } from './fake.ts';

const CWD = '/tmp/t3-acp-text-Ab12Cd';
const DROID = 'd0000000-0000-4000-8000-000000000000';

/** T3 asks for a title, and Droid answers with what `reply` yields. */
async function request(reply: (prompt: string, signal: AbortSignal) => AsyncGenerator<any>) {
  const fake = new FakeDroid();
  const events: string[] = [];
  fake.on('sessions.create', () => ({
    id: DROID,
    stream: (prompt: string, { abortSignal }: { abortSignal: AbortSignal }) => reply(prompt, abortSignal),
    close: async () => void events.push('close'),
  }));
  fake.on('sessions.archive', (id) => void events.push(`archive ${id}`));
  const h = harness(fake);
  await h.initialize({});
  const { sessionId } = await h.agent.request('session/new', { cwd: CWD });
  return { fake, h, sessionId, events };
}

test('a title comes from a plain session that can do nothing else, never from a workstream', async () => {
  const { fake, h, sessionId, events } = await request(async function* (prompt) {
    yield { type: 'result', success: true, text: `{"title":"${prompt}"}` };
  });
  await h.agent.request('session/set_config_option', { sessionId, configId: 'model', type: 'id', value: 'big' });
  await h.prompt(sessionId, 'Fix the login');
  assert.deepEqual(h.texts(sessionId), ['{"title":"Fix the login"}']);
  assert.deepEqual(h.of(sessionId, 'state_update').map((u) => u.stopReason ?? u.state), ['running', 'end_turn']);

  assert.ok(!fake.calls.some((c) => c.name === 'start'));
  const options = fake.calls.find((c) => c.name === 'sessions.create')!.args[0] as any;
  assert.deepEqual(
    [options.cwd, options.modelId, options.reasoningEffort, options.autonomyLevel, options.autoRejectPermissionRequests, options.disableBuiltinSkills],
    [CWD, 'big', 'low', 'off', true, true],
  );
  assert.deepEqual(options.restrictToolIds, ['TodoWrite']);
  await h.agent.request('session/delete', { sessionId });
  assert.deepEqual(events, ['close', `archive ${DROID}`]);
  assert.deepEqual(readdirSync(h.stateDir), []);
});

test('a title that fails says why, and its session is closed all the same', async () => {
  const { h, sessionId, events } = await request(async function* () {
    yield { type: 'result', success: false, error: { message: 'No credits left' } };
  });
  await assert.rejects(h.prompt(sessionId, 'Fix the login'), /No credits left/);
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.error.message, 'No credits left');
  await until(() => events.length === 2, 'the session to be put away');
});

test('deleting it while it writes stops it, and returns once its session is gone', async () => {
  const { h, sessionId, events } = await request(async function* (_, signal) {
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const prompt = h.prompt(sessionId, 'Fix the login');
  await until(() => h.of(sessionId, 'state_update').length === 1, 'the start');
  await h.agent.request('session/delete', { sessionId });
  assert.deepEqual(events, ['close', `archive ${DROID}`]);
  await prompt;
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.stopReason, 'cancelled');
});
