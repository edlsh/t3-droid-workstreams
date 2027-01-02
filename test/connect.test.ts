import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect, DaemonError, findDroid, type DaemonOptions } from '../src/daemon.ts';
import { openRequests } from '../src/reviews.ts';
import { FakeDroid, harness, until } from './fake.ts';
import { KEY, REVIEW, stub, type StubOptions } from './stub-daemon.ts';

async function setUp(t: TestContext, options?: Omit<StubOptions, 'starts'>) {
  const droid = await stub(options);
  t.after(() => droid.remove());
  const settings: DaemonOptions = { apiKey: KEY, port: droid.port, droidPath: droid.droidPath, logDir: droid.dir, patience: 10_000 };
  return { droid, settings };
}

const failure = (reason: string, message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof DaemonError, String(error));
  assert.equal(error.reason, reason);
  assert.match(error.message, message);
  return true;
};

test('without a key it says so, and starts nothing', async (t) => {
  const { droid, settings } = await setUp(t);
  await assert.rejects(connect({ ...settings, apiKey: '' }), failure('no-key', /FACTORY_API_KEY is not set/));
  assert.deepEqual(droid.started(), []);
});

test('a refused key is told apart from other failures', async (t) => {
  const { settings } = await setUp(t);
  await assert.rejects(connect({ ...settings, apiKey: 'fk-wrong' }), failure('key-refused', /Authentication failed/));
  await assert.rejects(connect({ ...settings, apiKey: 'fk-someone-else' }), failure('key-refused', /same account and organization/));
});

/** What T3 hides in the errors it shows, from `redactProviderFailureText` in its `failure.ts`: the word after the name of a secret. */
const HIDDEN_BY_T3 = /((?<![\w-])[\w-]*(?:access[_-]?token|api[_-]?key|authorization|credential|password|secret|token)\b\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu;

test('T3 hides no word of what is wrong with the key', async (t) => {
  const { settings } = await setUp(t);
  const signedOut = await setUp(t, { signedOut: true });
  for (const options of [{ ...settings, apiKey: '' }, { ...settings, apiKey: 'fk-wrong' }, signedOut.settings]) {
    const { message } = await connect(options).then(() => assert.fail('it connected'), (error: Error) => error);
    assert.match(message, /FACTORY_API_KEY/);
    assert.equal(message.replace(HIDDEN_BY_T3, '$1[REDACTED]'), message);
  }
});

test('sign-in tells T3 why the key was refused without sending credentials quoted by the daemon', async (t) => {
  const { settings } = await setUp(t);
  for (const apiKey of ['not-a-factory-key', 'fk-someone-else']) {
    const h = harness(new FakeDroid(), undefined, { connect: () => connect({ ...settings, apiKey }) });
    await h.initialize();
    await assert.rejects(h.agent.request('auth/login', { methodId: 'factory-api-key' }), { code: -32000, message: /Droid refused FACTORY_API_KEY/ });
    const reply = JSON.stringify(h.wire);
    assert.ok(!reply.includes(apiKey) && !reply.includes('private-marker'), 'the daemon quoted credentials in its refusal');
  }
});

test('a machine where droid is not signed in is told apart from a wrong key', async (t) => {
  const { settings } = await setUp(t, { signedOut: true });
  await assert.rejects(connect(settings), failure('signed-out', /not signed in on this machine.*\/login/));
  await assert.rejects(connect({ ...settings, apiKey: 'fk-wrong' }), failure('key-refused', /Authentication failed/));
});

test('when Factory cannot be reached, it does not tell the user to stop the daemon, which would end workstreams', async (t) => {
  const { settings } = await setUp(t, { offline: true });
  await assert.rejects(connect({ ...settings, patience: 1500 }), (error: DaemonError) => {
    assert.doesNotMatch(error.message, /stop/);
    return failure('unavailable', /could not check FACTORY_API_KEY with Factory/)(error);
  });
});

test('a lost connection is reported once, and connecting again starts a new daemon', async (t) => {
  const { droid, settings } = await setUp(t);
  const lost: DaemonError[] = [];
  const first = await connect({ ...settings, onLost: (error) => lost.push(error) });
  droid.kill();
  // Longer than the SDK's first reconnect attempt, which must not report it again.
  await sleep(2000);
  assert.equal(lost.length, 1);
  failure('unavailable', /was lost/)(lost[0]);
  await assert.rejects(first.models.list());

  const second = await connect(settings);
  assert.equal((await second.models.list()).length, 2);
  second.disconnect();
  assert.equal(droid.started().length, 2);
});

test('disconnecting on purpose is not a lost connection', async (t) => {
  const { settings } = await setUp(t);
  const lost: DaemonError[] = [];
  const droid = await connect({ ...settings, onLost: (error) => lost.push(error) });
  droid.disconnect();
  await sleep(200);
  assert.deepEqual(lost, []);
});

/** Runs `work` and fails if it takes as long as waiting for a daemon that never comes would. */
async function quickly(work: Promise<unknown>) {
  const from = Date.now();
  await work;
  assert.ok(Date.now() - from < 5000, `took ${Date.now() - from} ms`);
}

test('bridges that start together end up with one daemon', async (t) => {
  const { droid, settings } = await setUp(t, { slow: 700 });
  const connections = await Promise.all(Array.from({ length: 6 }, () => connect(settings)));
  assert.equal(droid.started().length, 1);
  for (const connection of connections) connection.disconnect();
  assert.deepEqual(readdirSync(droid.dir).filter((name) => name.endsWith('.lock')), []);
});

test('a claim left by a bridge that died does not block the next ones, which still end up with one daemon', async (t) => {
  const { droid, settings } = await setUp(t, { slow: 300 });
  // No process has this id: it is above the limit of macOS and Linux.
  writeFileSync(join(droid.dir, `daemon-${droid.port}.lock`), '99999999');
  const connections = await Promise.all(Array.from({ length: 6 }, () => connect(settings)));
  assert.equal(droid.running().length, 1);
  for (const connection of connections) connection.disconnect();
});

for (const daemonRuns of [false, true]) {
  test(`a claim that another bridge took over ${daemonRuns ? 'after' : 'before'} the daemon ran stays with that bridge`, async (t) => {
    const { droid, settings } = await setUp(t, { slow: 700 });
    const lock = join(droid.dir, `daemon-${droid.port}.lock`);
    const owner = () => (existsSync(lock) ? readFileSync(lock, 'utf8') : undefined);
    const connecting = connect(settings);
    await until(() => owner() === String(daemonRuns ? droid.started()[0] : process.pid), 'the claim');
    // As another bridge does after a minute, for example when the machine slept.
    rmSync(lock);
    writeFileSync(lock, String(process.ppid));
    (await connecting).disconnect();
    assert.equal(owner(), String(process.ppid));
  });
}

test('a droid that cannot start fails at once, with what it said', async (t) => {
  const { settings } = await setUp(t, { broken: `cannot start with ${KEY}` });
  await quickly(
    assert.rejects(connect(settings), (error: DaemonError) => {
      assert.ok(!error.message.includes(KEY));
      return failure('unavailable', /stopped while starting: cannot start with \[key\]/)(error);
    }),
  );
});

test('a key in what a droid said stays hidden when only its end is shown', async (t) => {
  // 300 characters are shown, so the cut goes through the key.
  const { settings } = await setUp(t, { broken: `${KEY} ${'x'.repeat(290)}` });
  await assert.rejects(connect(settings), (error: DaemonError) => {
    assert.doesNotMatch(error.message, /abcdef/);
    return failure('unavailable', /stopped while starting: .*x{290}\n/)(error);
  });
});

test('a droid that is not there fails at once, and says what to set', async (t) => {
  const { droid, settings } = await setUp(t);
  await quickly(assert.rejects(connect({ ...settings, droidPath: undefined }), failure('unavailable', /DROID_WS_DROID/)));
  await quickly(assert.rejects(connect({ ...settings, droidPath: droid.dir }), failure('unavailable', /DROID_WS_DROID/)));
});

test('a state folder that cannot be written says so, and starts nothing', async (t) => {
  const { droid, settings } = await setUp(t);
  const file = join(droid.dir, 'not-a-folder');
  writeFileSync(file, '');
  const logDir = join(file, 'state');
  await quickly(
    assert.rejects(connect({ ...settings, logDir }), (error: unknown) => {
      assert.ok(error instanceof DaemonError, String(error));
      assert.equal(error.reason, 'unavailable');
      assert.ok(error.message.includes(logDir), error.message);
      assert.match(error.message, /permissions/i);
      assert.match(error.message, /XDG_STATE_HOME/);
      return true;
    }),
  );
  assert.deepEqual(droid.started(), []);
});

test('another program on the port fails at once, and starts nothing', async (t) => {
  const { droid, settings } = await setUp(t);
  const other = createServer((_, response) => void response.writeHead(404).end());
  await new Promise<void>((resolve) => other.listen(droid.port, '127.0.0.1', resolve));
  t.after(() => other.close());
  await quickly(assert.rejects(connect(settings), failure('unavailable', new RegExp(`Port ${droid.port} .*DROID_WS_PORT`))));
  assert.deepEqual(droid.started(), []);
});

test('agents can run the droid that runs the daemon, after everything the user put on PATH', async (t) => {
  const { droid, settings } = await setUp(t);
  (await connect(settings)).disconnect();
  assert.equal(droid.path(), `${process.env.PATH}:${droid.dir}`);
});

test('a long daemon log is set aside when a daemon starts', async (t) => {
  const { droid, settings } = await setUp(t);
  const log = join(droid.dir, 'daemon.log');
  writeFileSync(log, Buffer.alloc(6 * 1024 * 1024, 'x'));
  (await connect(settings)).disconnect();
  assert.ok(statSync(log).size < 1000);
  assert.equal(statSync(`${log}.1`).size, 6 * 1024 * 1024);
});

test('droid is never taken from the current folder', async (t) => {
  const { droid } = await setUp(t);
  const before = process.cwd();
  process.chdir(droid.dir);
  t.after(() => process.chdir(before));
  // By another name, because the usual install in the home folder comes first where there is one.
  writeFileSync('other-droid', '#!/bin/sh\n', { mode: 0o755 });
  for (const PATH of ['', ':', '.']) assert.equal(findDroid({ PATH, DROID_WS_DROID: 'other-droid' }), undefined);
  assert.equal(findDroid({ PATH: `:${droid.dir}`, DROID_WS_DROID: 'other-droid' }), join(droid.dir, 'other-droid'));
});

test('after a session is opened, the SDK knows which reviews it waits for', async (t) => {
  const { settings } = await setUp(t);
  const connection = await connect(settings);
  t.after(() => connection.disconnect());
  const id = randomUUID();
  assert.deepEqual(openRequests(connection, id), []);
  await connection.sessions.resume(id);
  assert.deepEqual(openRequests(connection, id), [REVIEW]);
});
