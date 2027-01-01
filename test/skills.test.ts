import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FakeDroid, harness, openThread, tick, until } from './fake.ts';

const SKILLS = [
  { name: 'review', description: 'Reviews code', location: 'personal', enabled: true, userInvocable: true },
  { name: 'deploy', location: 'project', filePath: '/work/deploy' },
  { name: 'off', location: 'personal', enabled: false },
  { name: 'internal', location: 'builtin', userInvocable: false },
];

const offered = (h: ReturnType<typeof harness>, id: string) => h.of(id, 'available_commands_update').at(-1)?.availableCommands.map((c: any) => c.name) as string[] | undefined;
const skills = (names: string[] | undefined) => names?.filter((n) => n.startsWith('$'));

test('T3 is offered compact and the skills a user can call, also in the next new thread', async () => {
  const fake = new FakeDroid();
  fake.skills = SKILLS;
  const { h, sessionId } = await openThread(fake);
  await until(() => offered(h, sessionId), 'the commands');
  assert.ok(offered(h, sessionId)!.includes('compact'), 'T3 refuses to compact otherwise');
  assert.deepEqual(skills(offered(h, sessionId)), [], 'Droid lists skills only for a workstream that runs');

  await h.prompt(sessionId, 'Go');
  await until(() => skills(offered(h, sessionId))?.length, 'the skills');
  assert.deepEqual(skills(offered(h, sessionId)), ['$deploy', '$review']);
  await h.bridge.shutdown();

  // T3 has one menu for all threads, so what a new thread sends replaces it.
  const later = harness(new FakeDroid(), h.stateDir);
  await later.initialize();
  const open = async (cwd: string) => {
    const { sessionId: id } = await later.agent.request('session/new', { cwd });
    await until(() => offered(later, id), 'the commands');
    return skills(offered(later, id));
  };
  assert.deepEqual(await open('/work'), ['$deploy', '$review']);
  assert.deepEqual(await open('/elsewhere'), ['$review'], "another project's skills stay out");
});

test('a workstream starts even when its skills cannot be listed', async () => {
  const fake = new FakeDroid();
  fake.on('skills.list', () => {
    throw new Error('no such method');
  });
  const { h, sessionId } = await openThread(fake);
  await h.prompt(sessionId, 'Go');
  await tick();
  assert.equal(h.of(sessionId, 'state_update').at(-1)!.state, 'running');
});

test('skills.json lives in stateDir rather than hardcoding ~/.local/state', async (t) => {
  const customState = mkdtempSync(join(tmpdir(), 't3ws-skills-state-'));
  t.after(() => rmSync(customState, { recursive: true, force: true }));

  const fake = new FakeDroid();
  fake.skills = SKILLS;
  const h = harness(fake, undefined, { stateDir: customState });
  await h.initialize();
  const { sessionId } = await h.agent.request('session/new', { cwd: '/work' });
  await h.prompt(sessionId, 'Go');
  await until(() => skills(offered(h, sessionId))?.length, 'the skills');
  await h.bridge.shutdown();

  assert.ok(existsSync(join(customState, 'skills.json')));
  assert.ok(!existsSync(join(h.home, '.local', 'state', 't3-droid-workstreams', 'skills.json')));

  const otherHome = mkdtempSync(join(tmpdir(), 't3ws-skills-home-'));
  t.after(() => rmSync(otherHome, { recursive: true, force: true }));
  const later = harness(new FakeDroid(), undefined, { home: otherHome, stateDir: customState });
  await later.initialize();
  const { sessionId: id } = await later.agent.request('session/new', { cwd: '/work' });
  await until(() => offered(later, id), 'the commands');
  assert.deepEqual(skills(offered(later, id)), ['$deploy', '$review']);
  await later.bridge.shutdown();
});
