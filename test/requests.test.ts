import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConnectionError, JsonRpcRequestError } from '@factory/droid-sdk';
import type { BridgeOptions } from '../src/agent.ts';
import { DaemonError } from '../src/daemon.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, temporaryDir, until } from './fake.ts';

const NOBODY = '99999999-9999-4999-8999-999999999999';
const TEXT = [{ type: 'text' as const, text: 'Go' }];

const code = (expected: number, message?: RegExp) => (error: any) => {
  assert.equal(error.code, expected, error.message);
  if (message !== undefined) assert.match(error.message, message);
  return true;
};
const refusal = (number: number, message: string) => new JsonRpcRequestError(message, { code: number, message }, '1');
const names = (fake: FakeDroid) => fake.calls.map((c) => c.name);

/** A thread whose workstream runs and has one agent. */
async function running(options: Partial<BridgeOptions> = {}, fake = new FakeDroid()) {
  const thread = await openThread(fake, options);
  await thread.h.prompt(thread.sessionId, 'Go');
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  fake.listed = [{ id: ORCHESTRATOR, cwd: '/work', settings: {}, agents: [{ id: AGENT, title: 'Writer', modifiedTime: new Date() }], modifiedTime: new Date() }];
  return thread;
}

test('only the workstream takes requests, not one of its agents', async () => {
  const { fake, h } = await running();
  const before = fake.calls.length;
  const { agent } = h;
  await assert.rejects(agent.request('session/prompt', { sessionId: AGENT, prompt: TEXT }), code(-32602));
  await assert.rejects(agent.request('session/set_config_option', { sessionId: AGENT, configId: 'model', type: 'id', value: 'small' }), code(-32602));
  await assert.rejects(agent.request('session/close', { sessionId: AGENT }), code(-32602));
  await assert.rejects(agent.request('session/delete', { sessionId: AGENT }), code(-32602));
  await assert.rejects(agent.request('session/resume', { sessionId: AGENT, cwd: '/work' }), code(-32602));
  assert.equal(fake.calls.length, before, 'the workstream was left alone');

  // T3 deletes from another bridge process, which has nothing open.
  const other = harness(fake);
  await other.initialize();
  await assert.rejects(other.agent.request('session/delete', { sessionId: AGENT }), code(-32602));
});

test('an unknown session is not found, and closing or deleting it succeeds', async () => {
  const { fake, h, sessionId } = await openThread();
  const notFound = (error: any) => code(-32002)(error) && (assert.deepEqual(error.data, { sessionId: NOBODY }), true);
  await assert.rejects(h.agent.request('session/prompt', { sessionId: NOBODY, prompt: TEXT }), notFound);
  await assert.rejects(h.agent.request('session/set_config_option', { sessionId: NOBODY, configId: 'model', type: 'id', value: 'small' }), notFound);
  await assert.rejects(h.agent.request('session/resume', { sessionId: NOBODY, cwd: '/work' }), notFound);
  for (const id of [NOBODY, sessionId, sessionId]) await h.agent.request('session/close', { sessionId: id });
  await h.agent.request('session/delete', { sessionId: NOBODY });
  await assert.rejects(h.agent.request('session/prompt', { sessionId, prompt: TEXT }), code(-32002));
  assert.ok(!names(fake).some((name) => name.startsWith('archive')));
});

test('a folder has to be an absolute path', async () => {
  const { h } = await openThread();
  await assert.rejects(h.agent.request('session/new', { cwd: 'work' }), code(-32602));
  await assert.rejects(h.agent.request('session/resume', { sessionId: NOBODY, cwd: './work' }), code(-32602));
  await assert.rejects(h.agent.request('session/list', { cwd: 'work' }), code(-32602));
});

test('a missing or refused key asks for sign-in, and works without a restart once it is fixed', async () => {
  const fake = new FakeDroid();
  const failures = [new DaemonError('no-key', 'FACTORY_API_KEY is not set.'), new DaemonError('key-refused', 'Droid refused FACTORY_API_KEY.'), new DaemonError('unavailable', 'The daemon did not start.')];
  const h = harness(fake, undefined, {
    connect: async () => {
      const failure = failures.shift();
      if (failure !== undefined) throw failure;
      return fake.droid;
    },
  });
  const { authMethods } = (await h.initialize()) as any;
  assert.deepEqual([authMethods[0].type, authMethods[0].vars[0].name], ['env_var', 'FACTORY_API_KEY']);
  await assert.rejects(h.agent.request('session/new', { cwd: '/work' }), code(-32000, /is not set/));
  await assert.rejects(h.agent.request('session/new', { cwd: '/work' }), code(-32000, /refused/));
  await assert.rejects(h.agent.request('session/new', { cwd: '/work' }), code(-32603, /did not start/));
  await h.agent.request('session/new', { cwd: '/work' });
  await assert.rejects(h.agent.request('auth/logout', {}), code(-32603, /remove FACTORY_API_KEY/));
});

test('a setting Droid refuses is told apart from one it never got', async () => {
  const { fake, h, sessionId } = await running();
  const set = () => h.agent.request('session/set_config_option', { sessionId, configId: 'model', type: 'id', value: 'small' });
  fake.on('updateSettings', () => {
    throw refusal(-32603, 'This model is turned off by your organization');
  });
  await assert.rejects(set(), code(-32602, /turned off/));
  fake.on('updateSettings', () => {
    throw new ConnectionError('Session handle is detached.');
  });
  await assert.rejects(set(), code(-32603));
});

test('a used-up plan is reported as a quota, not as a fault', async () => {
  const { fake, h, sessionId } = await running();
  fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'model_usage_exhausted', unstarted: true });
  await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'the end of the turn');
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.error.code, -32003);
});

test('T3 gets the commands right after a new or resumed session', async () => {
  const { h, sessionId } = await running();
  const commands = (from: typeof h, id: string) => from.of(id, 'available_commands_update');
  await until(() => commands(h, sessionId).length === 1, 'the commands');
  assert.deepEqual(commands(h, sessionId)[0]!.availableCommands.slice(0, 3).map((c: any) => c.name), ['agents', 'tell', 'stop']);

  const again = harness(new FakeDroid(), h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work', replayFrom: { type: 'start' } });
  assert.equal(commands(again, sessionId).length, 0, 'T3 drops what comes before the answer');
  await until(() => commands(again, sessionId).length === 1, 'the commands after a resume');
});

test('deleting a busy workstream stops it and its agents, then archives them all', async () => {
  const { fake, h, sessionId } = await running();
  await until(() => h.status(sessionId) !== undefined, 'the status file');
  const opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }, { id: AGENT, workingState: 'executing_tool' }, { id: NOBODY, workingState: 'thinking' }];
  fake.opened = opened;
  fake.on('sessions.interrupt', (id) => void (opened.find((s) => s.id === id)!.workingState = 'idle'));
  const busy = new Set([ORCHESTRATOR, AGENT]);
  fake.on('sessions.archive', (id) => {
    // As after a stop, when a background command goes on.
    if (busy.delete(id)) throw refusal(-32006, 'The session is busy');
    assert.ok(existsSync(join(h.stateDir, `${sessionId}.json`)), 'the thread is kept until all is archived');
  });
  fake.calls.length = 0;
  await h.agent.request('session/delete', { sessionId });
  const done = names(fake).filter((name) => /^(archive|sessions\.interrupt)/.test(name));
  assert.deepEqual(done.slice(0, 3), ['sessions.interrupt', 'sessions.interrupt', `archive ${AGENT}`], 'it stops before it archives');
  assert.deepEqual([...new Set(done)].slice(1), [`archive ${AGENT}`, `archive ${ORCHESTRATOR}`]);
  assert.equal(opened[2]!.workingState, 'thinking', 'another session is left alone');
  assert.ok(!existsSync(join(h.stateDir, `${sessionId}.json`)));
  assert.equal(h.status(sessionId), undefined);
  fake.listed = [];
  await h.agent.request('session/delete', { sessionId });
});

/** Agents of the workstream that `running` starts, which the bridge has not opened itself. */
const [IDLE, HELPER, ENDED] = ['a', 'b', 'c'].map((c) => `${c.repeat(8)}-1111-4111-8111-111111111111`) as [string, string, string];

/** A workstream with agents in every state, in a daemon that also has somebody else's session. */
async function crowded() {
  const thread = await running();
  const { fake } = thread;
  const agent = (id: string, more = {}) => ({ id, title: 'Agent', modifiedTime: new Date(), ...more });
  fake.listed[0].agents.push(agent(IDLE), agent(ENDED, { archivedTime: new Date() }));
  fake.opened = [
    // The helper comes before the agent that started it.
    { id: HELPER, workingState: 'idle', parentSessionId: IDLE },
    { id: IDLE, workingState: 'idle', parentSessionId: ORCHESTRATOR },
    { id: ORCHESTRATOR, workingState: 'idle' },
    { id: NOBODY, workingState: 'idle' },
  ] as typeof fake.opened;
  return { ...thread, archived: () => names(fake).flatMap((name) => (name.startsWith('archive ') ? [name.slice(8)] : [])) };
}

test('a delete archives every agent, also those the bridge never opened, and the orchestrator last', async () => {
  const { h, sessionId, archived } = await crowded();
  await h.agent.request('session/delete', { sessionId });
  assert.deepEqual(archived().sort(), [AGENT, IDLE, HELPER, ORCHESTRATOR].sort());
  assert.equal(archived().length, 4);

  // T3 also deletes threads it only knows from the list, from a bridge that opened nothing.
  const listed = await crowded();
  const other = harness(listed.fake);
  await other.initialize();
  await other.agent.request('session/delete', { sessionId: ORCHESTRATOR });
  assert.equal(listed.archived().length, 4);
  assert.equal(listed.archived().at(-1), ORCHESTRATOR);
});

test('when one agent cannot be archived the others are, and the delete can be tried again', async () => {
  const { fake, h, sessionId, archived } = await crowded();
  fake.on(`archive ${AGENT}`, () => {
    throw refusal(-32603, 'The disk is full');
  });
  await assert.rejects(h.agent.request('session/delete', { sessionId }), code(-32603, /disk is full/));
  assert.deepEqual(archived().sort(), [AGENT, IDLE, HELPER].sort(), 'the workstream itself stays listed');
  assert.ok(existsSync(join(h.stateDir, `${sessionId}.json`)));

  fake.off(`archive ${AGENT}`).calls.length = 0;
  await h.agent.request('session/delete', { sessionId });
  assert.ok(archived().includes(AGENT));
  assert.equal(archived().at(-1), ORCHESTRATOR);
  assert.ok(!existsSync(join(h.stateDir, `${sessionId}.json`)));
});

test('an agent that starts while its orchestrator is stopped is stopped before anything is archived', async () => {
  const { fake, h, sessionId } = await running();
  const late = { id: IDLE, workingState: 'thinking' };
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }];
  fake.on('sessions.interrupt', (id) => {
    if (id === ORCHESTRATOR) {
      fake.listed[0].agents.push({ id: IDLE, title: 'Late', modifiedTime: new Date() });
      fake.opened.push(late);
    }
    fake.opened.find((s) => s.id === id)!.workingState = 'idle';
  });
  fake.on('sessions.archive', () => assert.equal(late.workingState, 'idle'));
  await h.agent.request('session/delete', { sessionId });
  assert.ok(names(fake).includes(`archive ${IDLE}`));
});

test('a workstream that does not stop is not hidden', async (t) => {
  const { fake, h, sessionId, archived } = await crowded();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  fake.opened[1]!.workingState = 'thinking';
  fake.on('sessions.interrupt', () => t.mock.timers.tick(10_000));
  await assert.rejects(h.agent.request('session/delete', { sessionId }), code(-32603, /did not stop in time/));
  assert.deepEqual(archived(), []);
  assert.ok(existsSync(join(h.stateDir, `${sessionId}.json`)));
});

test('a delete that fails changes nothing and can be tried again', async () => {
  const { fake, h, sessionId } = await running();
  fake.on('sessions.archive', () => {
    throw refusal(-32603, 'The disk is full');
  });
  await assert.rejects(h.agent.request('session/delete', { sessionId }), code(-32603, /disk is full/));
  await h.prompt(sessionId, 'Still there?');
  assert.ok(existsSync(join(h.stateDir, `${sessionId}.json`)));
  fake.off('sessions.archive');
  await h.agent.request('session/delete', { sessionId });
  assert.ok(!existsSync(join(h.stateDir, `${sessionId}.json`)));
});

test('a thread whose saved file is damaged is not reported as deleted while its workstream runs', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { fake, h, sessionId, archived } = await crowded();
  await h.bridge.shutdown();
  const file = join(h.stateDir, `${sessionId}.json`);
  const text = readFileSync(file, 'utf8').slice(0, 60);
  writeFileSync(file, text);
  const other = harness(fake, h.stateDir);
  await other.initialize();
  const remove = (id: string) => other.agent.request('session/delete', { sessionId: id });

  await assert.rejects(remove(sessionId), code(-32603, /cannot be read.*Refresh/));
  rmSync(file);
  await assert.rejects(remove(sessionId), code(-32603, /cannot be read.*Refresh/), 'the copy alone says that there was a thread');
  assert.equal(readFileSync(`${file}.damaged`, 'utf8'), text);
  assert.deepEqual(archived(), []);

  // The way out that the message names.
  const { sessions } = await other.agent.request('session/list', {});
  assert.deepEqual(sessions.map((s) => s.sessionId), [ORCHESTRATOR]);
  await remove(ORCHESTRATOR);
  assert.equal(archived().at(-1), ORCHESTRATOR);
});

test('an open thread knows its workstream, so it can be deleted although its saved file is damaged', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { h, sessionId, archived } = await crowded();
  const file = join(h.stateDir, `${sessionId}.json`);
  writeFileSync(file, '{');
  await h.agent.request('session/delete', { sessionId });
  assert.equal(archived().at(-1), ORCHESTRATOR);
  assert.deepEqual([existsSync(file), existsSync(`${file}.damaged`)], [false, false]);
});

/** A bridge whose daemon connection the test can cut. */
function cuttable(...daemons: FakeDroid[]) {
  let cut!: () => void;
  const used: FakeDroid[] = [];
  const connect: BridgeOptions['connect'] = async (onLost) => {
    const fake = daemons[used.length]!;
    used.push(fake);
    cut = () => {
      fake.drop({ final: true });
      onLost?.(new DaemonError('unavailable', 'The connection to the droid daemon was lost.'));
    };
    return fake.droid;
  };
  return { connect, used, cut: () => cut() };
}

test('after the daemon connection is lost the turn ends, and the next request connects again', async (t) => {
  t.mock.method(console, 'error', () => {});
  const [first, second] = [new FakeDroid(), new FakeDroid()];
  const { connect, used, cut } = cuttable(first, second);
  const { h, sessionId } = await running({ connect }, first);
  const { sessionId: unused } = await h.agent.request('session/new', { cwd: '/work' });
  cut();
  await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'the end of the turn');
  assert.match(h.of(sessionId, 'state_update').at(-1)!.error.message, /was lost/);
  assert.equal(used.length, 1, 'nothing reconnects until it is needed');

  await h.prompt(unused, 'Go');
  assert.equal(used.length, 2);
  assert.ok(names(second).includes('start'), 'a thread opened before works on the new connection');
  await h.agent.request('session/list', {});
  assert.equal(used.length, 2);
});

test('Stop takes back a prompt that still waits for the daemon', async (t) => {
  t.mock.method(console, 'error', () => {});
  const fake = new FakeDroid();
  let arrive: (() => void) | undefined;
  let lose: ((error: DaemonError) => void) | undefined;
  let connections = 0;
  const { h, sessionId } = await openThread(fake, {
    connect: async (onLost) => {
      lose = onLost;
      if (connections++ > 0) await new Promise<void>((resolve) => (arrive = resolve));
      return fake.droid;
    },
  });
  lose!(new DaemonError('unavailable', 'lost'));
  const prompt = assert.rejects(h.prompt(sessionId, 'Go'), code(-32800));
  await until(() => arrive !== undefined, 'the second connection');
  await h.agent.notify('session/cancel', { sessionId });
  await until(() => h.of(sessionId, 'state_update').at(-1)?.stopReason === 'cancelled', 'the cancelled turn');
  arrive!();
  await prompt;
  assert.ok(!names(fake).includes('start'));
});

const workstream = (id: string, cwd: string, time: number) => ({ id, cwd, title: id, settings: {}, agents: [], modifiedTime: new Date(time) });

test('the list finds a folder by any of its paths', async () => {
  const dir = temporaryDir();
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  const { fake, h } = await openThread();
  fake.listed = [workstream('one', join(dir, 'real'), 1), workstream('two', join(dir, 'link'), 2), workstream('other', dir, 3), workstream('blank', ' ', 4), workstream('undated', join(dir, 'real'), NaN)];
  for (const cwd of [join(dir, 'link'), `${join(dir, 'real')}/`]) {
    const { sessions } = await h.agent.request('session/list', { cwd });
    assert.deepEqual(sessions.map((s) => s.sessionId), ['two', 'one', 'undated'], cwd);
  }
});

test('the list comes in pages, newest first, and refuses a cursor that is not its own', async () => {
  const { fake, h } = await openThread();
  // Several share a time, so the order cannot depend on the time alone.
  fake.listed = Array.from({ length: 230 }, (_, i) => workstream(`w${String(i).padStart(3, '0')}`, '/work', 1000 + Math.floor(i / 7)));
  const seen: string[] = [];
  let cursor: string | null | undefined;
  let pages = 0;
  do {
    const page = await h.agent.request('session/list', { cwd: '/work', ...(cursor == null ? {} : { cursor }) });
    seen.push(...page.sessions.map((s) => s.sessionId));
    cursor = page.nextCursor;
    // One that is used in between moves to the front and must not push others off the next page.
    fake.listed = fake.listed.map((w) => (w.id === 'w229' ? workstream('w229', '/work', 9000 + pages) : w)).reverse();
    pages++;
  } while (cursor != null);
  assert.equal(pages, 3);
  assert.deepEqual([seen.length, new Set(seen).size], [230, 230]);

  const { nextCursor } = await h.agent.request('session/list', { cwd: '/work' });
  for (const bad of ['', 'nonsense', `${nextCursor}x`]) await assert.rejects(h.agent.request('session/list', { cwd: '/work', cursor: bad }), code(-32602), bad);
  await assert.rejects(h.agent.request('session/list', { cwd: '/elsewhere', cursor: nextCursor! }), code(-32602));
});
