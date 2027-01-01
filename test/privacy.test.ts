import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { format } from 'node:util';
import { AuthenticationError } from '@factory/droid-sdk';
import { Compaction } from '../src/compaction.ts';
import { doctor } from '../src/doctor.ts';
import { requestError } from '../src/errors.ts';
import { redact, setRedactedKey } from '../src/redact.ts';
import { traced } from '../src/trace.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, until } from './fake.ts';
import { KEY, stub } from './stub-daemon.ts';

const marker = 'private-marker';

test('a model lookup that requires sign-in does not quote credentials in the reply', async () => {
  const fake = new FakeDroid().on('models.list', () => {
    throw new AuthenticationError(marker);
  });
  const h = harness(fake);
  await h.initialize();
  await assert.rejects(h.agent.request('auth/login', { methodId: 'factory-api-key' }), { code: -32000 });
  assert.ok(!JSON.stringify(h.wire).includes(marker));
});

test('a failed model refresh logs no authentication details, including wrapped errors', async (t) => {
  const { fake, h } = await openThread();
  const log = t.mock.method(console, 'error', () => {});
  fake.on('models.list', () => {
    throw new Error(marker, { cause: new AuthenticationError(marker) });
  });
  await h.agent.request('session/new', { cwd: '/work' });
  const lines = log.mock.calls.map((call) => format(...call.arguments)).join('\n');
  assert.match(lines, /models/);
  assert.ok(!lines.includes(marker));
});

test('doctor does not print a model lookup authentication refusal from the daemon', async (t) => {
  const droid = await stub({ modelAuthFailure: marker });
  t.after(() => droid.remove());
  const lines: string[] = [];
  const passed = await doctor({ apiKey: KEY, port: droid.port, droidPath: droid.droidPath, logDir: droid.dir }, (line) => lines.push(line));
  assert.equal(passed, false);
  assert.match(lines.join('\n'), /FAILED +.*models/);
  assert.ok(!lines.join('\n').includes(marker));
});

test('MCP authentication failures keep private text out of live notices and session files', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();
  const failed = (serverName: string) => fake.send(ORCHESTRATOR, { type: 'mcp_auth_completed', serverName, outcome: 'failed', message: marker });
  failed('First');
  await until(() => h.news(sessionId).length === 1, 'the live warning');
  fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'completed' });
  fake.working(ORCHESTRATOR, false);
  await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'the turn to end');
  failed('Second');
  await h.bridge.shutdown();
  const saved = readFileSync(join(h.stateDir, `${sessionId}.json`), 'utf8');
  assert.match(saved, /Signing in to Second failed/);
  assert.ok(!saved.includes(marker));
  assert.match(h.news(sessionId)[0]!.title, /First/);
  assert.ok(!JSON.stringify(h.wire).includes(marker));
});

test('resuming a failed MCP sign-in notice from an older bridge does not repeat its private text', async () => {
  const { h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  await h.bridge.shutdown();
  const path = join(h.stateDir, `${sessionId}.json`);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  saved.notices = [{ sessionUpdate: 'notice', severity: 'warning', title: 'Signing in to Example failed', description: marker }];
  writeFileSync(path, JSON.stringify(saved));
  const again = harness(new FakeDroid(), h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await again.prompt(sessionId, 'Go on');
  await until(() => again.news(sessionId).some((n) => n.title === saved.notices[0].title), 'the resumed warning');
  assert.ok(!JSON.stringify(again.wire).includes(marker));
});

test('debug traces error codes in both directions without copying error text or changing the reply', async () => {
  const lines: string[] = [];
  const loop = traced(new TransformStream(), (line) => lines.push(line));
  const reply = { jsonrpc: '2.0' as const, id: 1, error: { code: -32603, message: `${marker}\nsecond line` } };
  const received = loop.readable.getReader().read();
  await loop.writable.getWriter().write(reply);
  assert.deepEqual((await received).value, reply);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, /#1 error -32603$/);
});

test('redact scrubs Factory keys, registered keys, and Bearer tokens without false positives on prose', (t) => {
  t.after(() => setRedactedKey(''));
  setRedactedKey('custom-active-secret');
  const sampleKey = ['fk', '1234567890abcdef'].join('-');

  assert.equal(redact(`bad ${sampleKey} key`), 'bad [key] key');
  assert.equal(redact('using custom-active-secret and explicit-secret', 'explicit-secret'), 'using [key] and [key]');
  assert.equal(redact('Authorization: Bearer tokHead123.tokBody456.sig_789012.'), 'Authorization: Bearer [token].');
  assert.equal(redact('header bearer tok_test_abc123456789'), 'header bearer [token]');
  assert.equal(redact('token Bearer YWJjZGVmZ2hpamts='), 'token Bearer [token]');
  assert.equal(redact('token Bearer AbCdEfGhIjKlMnOp'), 'token Bearer [token]');
  assert.equal(redact(`Authorization: Bearer ${sampleKey}`), 'Authorization: Bearer [key]');

  for (const prose of [
    'Missing Bearer token in header',
    'Invalid Bearer authentication header',
    'Bearer authorization failed',
    'Expected Bearer credentials',
    'Bearer Authentication required',
    'Bearer REQUIRED in header',
    'The standard bearer of bad news',
  ]) {
    assert.equal(redact(prose), prose, prose);
  }
});

test('turn, notice, compaction, command, plan, roster, and RPC errors redact keys and Bearer tokens', async (t) => {
  const fk = ['fk', '9876543210abcdef'].join('-');
  const bearer = 'tokHead123.tokBody456.secret_sig_99';
  const leaked = `Upstream failed with ${fk} and Authorization: Bearer ${bearer}`;

  // 1. requestError
  const rpcErr = requestError(new Error(leaked));
  assert.ok(!rpcErr.message.includes(fk) && !rpcErr.message.includes(bearer));
  assert.match(rpcErr.message, /\[key\].*Bearer \[token\]/);

  // 2. Compaction (orchestrator + worker)
  const compactionEvents: any[] = [];
  for (const worker of [false, true]) {
    const c = new Compaction((u) => compactionEvents.push(u), worker);
    c.handle({ type: 'droid_working_state_changed', newState: 'compacting_conversation' } as any);
    c.handle({ type: 'error', message: leaked } as any);
  }
  assert.equal(compactionEvents.filter((e) => e.status === 'failed').length, 2);
  assert.ok(!JSON.stringify(compactionEvents).includes(fk) && !JSON.stringify(compactionEvents).includes(bearer));

  // 3. Turn + Notices + Roster + Commands + PlanMode end to end
  const { fake, h, sessionId } = await openThread();
  t.mock.method(console, 'error', () => {});
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();

  // Agent error and process exit
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.handlers.has(AGENT), 'the agent');
  fake.working(AGENT, true);
  fake.send(AGENT, { type: 'session_process_exited', message: leaked });
  await until(() => h.status(sessionId)?.agents?.some((a: any) => a.id === AGENT && a.state === 'failed'), 'failed agent status');
  assert.ok(!JSON.stringify(h.status(sessionId)).includes(fk) && !JSON.stringify(h.status(sessionId)).includes(bearer));

  // Slash command failure (/rename)
  fake.on('rename', () => {
    throw new Error(leaked);
  });
  await h.prompt(sessionId, '/rename New title');
  await until(() => h.of(sessionId, 'agent_message_chunk').some((u) => u.content.text.includes('That did not work:')), 'command error reply');

  // Plan mode refusal persisted to session file
  fake.on('updateSettings', (id: string) => {
    if (id === AGENT) throw new Error(leaked);
  });
  await h.agent.request('session/set_config_option', { sessionId, configId: 'collaboration_mode', type: 'id', value: 'plan' });

  // Orchestrator error during turn + notice outside turn
  fake.send(ORCHESTRATOR, { type: 'error', message: leaked });
  fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'error' });
  fake.working(ORCHESTRATOR, false);
  await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'turn failure');
  fake.send(ORCHESTRATOR, { type: 'error', message: leaked });

  await h.bridge.shutdown();
  const saved = readFileSync(join(h.stateDir, `${sessionId}.json`), 'utf8');
  assert.ok(!saved.includes(fk) && !saved.includes(bearer), 'saved session file must not contain secrets');
  assert.ok(!JSON.stringify(h.wire).includes(fk) && !JSON.stringify(h.wire).includes(bearer), 'wire output must not contain secrets');
  assert.match(saved, /\[key\].*Bearer \[token\]/);
});
