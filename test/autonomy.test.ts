// Which autonomy level a message runs at, and what the thread says about it. T3 shows only what was picked in the thread,
// sends the picks with the next message, and sends them all again when it opens the thread.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const levelOf = (fake: FakeDroid, id = ORCHESTRATOR) => fake.settings.get(id)?.autonomyLevel;
/** Someone picks a level in the Factory app. */
const elsewhere = (fake: FakeDroid, level: string, id = ORCHESTRATOR) => {
  fake.configure(id, { autonomyLevel: level });
  fake.send(id, { type: 'settings_updated', settings: { autonomyLevel: level } });
};

const limited = (fake: FakeDroid, id = ORCHESTRATOR) => fake.settings.get(id)?.restrictToolIds !== undefined;

function inT3(fake: FakeDroid, h: ReturnType<typeof harness>, sessionId: string) {
  const set = (configId: string, value: string) => h.agent.request('session/set_config_option', { sessionId, configId, type: 'id', value });
  const seen: string[] = [];
  let told = h.of(sessionId, 'notice').length;
  fake.on(`queueMessage ${ORCHESTRATOR}`, () => (seen.push(levelOf(fake)), { requestId: 'r' }));
  /** The level the message ran at, and the notices that came with it. */
  const send = async (text = 'Go on') => {
    await h.prompt(sessionId, text);
    await tick();
    const notices = h.of(sessionId, 'notice');
    const news = notices.slice(told).map((n) => `${n.title}: ${n.description}`);
    told = notices.length;
    return { at: seen.at(-1), news };
  };
  const reopen = async (pick?: string, threadId?: string) => {
    await h.bridge.shutdown();
    const again = harness(fake, h.stateDir, { threadId });
    await again.initialize();
    await again.agent.request('session/resume', { sessionId, cwd: '/work' });
    const thread = inT3(fake, again, sessionId);
    if (pick !== undefined) await thread.set('autonomy', pick);
    return thread;
  };
  return { fake, h, sessionId, set, send, reopen };
}

/** A workstream that started at `high`, where the user then picked `pick`, with an agent at work. */
async function running(pick?: string, threadId?: string) {
  const { fake, h, sessionId } = await openThread(undefined, { threadId });
  const thread = inT3(fake, h, sessionId);
  await thread.send('Go');
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }, { id: AGENT, workingState: 'thinking' }];
  fake.configure(AGENT, { autonomyLevel: levelOf(fake) });
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  await tick();
  if (pick !== undefined) await thread.set('autonomy', pick);
  return thread;
}

test('a level raised elsewhere is brought down to the one picked in T3 before a message goes out, and the thread says so once', async () => {
  for (const isReopened of [false, true]) {
    const { fake, ...open } = await running('low');
    assert.deepEqual(await open.send(), { at: 'low', news: [] });
    for (const id of [ORCHESTRATOR, AGENT]) elsewhere(fake, 'high', id);
    await tick();
    assert.equal(levelOf(fake), 'high', 'what someone does there goes on until then');
    const { send } = isReopened ? await open.reopen('low') : open;
    const { at, news } = await send();
    assert.deepEqual([at, levelOf(fake, AGENT)], ['low', 'low'], `reopened: ${isReopened}`);
    assert.equal(news.length, 1);
    assert.match(news[0]!, /^Autonomy is Low again: .*raised to High outside T3/);
    assert.deepEqual(await send(), { at: 'low', news: [] });
  }
});

test('an agent raised elsewhere is brought down too, and one that was set lower is left alone', async () => {
  const { fake, send } = await running('low');
  elsewhere(fake, 'high', AGENT);
  const { at, news } = await send();
  assert.deepEqual([at, levelOf(fake, AGENT)], ['low', 'low']);
  assert.match(news.join('\n'), /^Autonomy is Low again: Writer was raised to High outside T3/);

  elsewhere(fake, 'off', AGENT);
  elsewhere(fake, 'high');
  assert.equal((await send()).at, 'low');
  assert.equal(levelOf(fake, AGENT), 'off');
});

test('no message goes out while Droid does not take back a level that was raised elsewhere', async () => {
  const { fake, send } = await running('low');
  elsewhere(fake, 'high');
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('daemon is busy');
  });
  await assert.rejects(send(), /could not set Autonomy to Low.*daemon is busy/);
  await assert.rejects(send(), /could not set Autonomy to Low/);
  fake.off(`updateSettings ${ORCHESTRATOR}`);
  const { at, news } = await send();
  assert.deepEqual([at, news.length], ['low', 1]);
});

test('a level lowered elsewhere stays when T3 sends the old pick again, until the user picks another one', async () => {
  const { fake, ...open } = await running('high');
  elsewhere(fake, 'low');
  const { send, set } = await open.reopen('high');
  const { at, news } = await send();
  assert.equal(at, 'low');
  assert.equal(news.length, 1);
  assert.match(news[0]!, /^Autonomy is Low, not High: .*Factory app.*another level and then pick High/);
  assert.deepEqual(await send(), { at: 'low', news: [] });

  for (const level of ['medium', 'high']) {
    await set('autonomy', level);
    const raised = await send();
    assert.deepEqual([raised.at, raised.news.length], [level, 1]);
    assert.match(raised.news[0]!, new RegExp(`^Autonomy is ${level}: `, 'i'));
  }
});

test('a thread without a pick keeps the level it has, and its first message says which', async () => {
  const { fake, h, sessionId } = await openThread();
  const { send, reopen } = inT3(fake, h, sessionId);
  const first = await send('Go');
  assert.equal(first.at, 'high');
  assert.equal(first.news.length, 1);
  assert.match(first.news[0]!, /^Autonomy is High: .*without asking.*pick a level under Autonomy/);
  assert.deepEqual(await send(), { at: 'high', news: [] });

  elsewhere(fake, 'low');
  assert.match((await send()).news.join('\n'), /^Autonomy is Low: /);
  elsewhere(fake, 'high');
  const raised = await send();
  assert.equal(raised.at, 'high');
  assert.match(raised.news.join('\n'), /^Autonomy is High: /);

  const again = await reopen();
  assert.deepEqual(await again.send(), { at: 'high', news: [] }, 'T3 ends a bridge after two idle minutes');
  await again.set('autonomy', 'high');
  assert.deepEqual(await again.send(), { at: 'high', news: [] });
  assert.ok(!fake.calls.some((c) => c.name === `updateSettings ${ORCHESTRATOR}`));
});

test('Plan says nothing about the level behind it, and ends at the one picked in T3', async () => {
  const { fake, send, set } = await running('low');
  elsewhere(fake, 'high');
  await set('collaboration_mode', 'plan');
  const { at, news } = await send('Plan it');
  assert.deepEqual([at, news.map((n) => n.split(':')[0])], ['off', ['Plan is on']]);
  await set('collaboration_mode', 'default');
  assert.equal((await send('Build it')).at, 'low');
});

for (const value of ['plan', 'low']) {
  const name = value === 'plan' ? 'Plan' : 'Low';
  const holds = (fake: FakeDroid) => [levelOf(fake), limited(fake)];
  const expected = value === 'plan' ? ['off', true] : ['low', false];

  test(`${name} still holds when T3 sends its neutral choice, and the thread says so once`, async () => {
    const { fake, ...open } = await running(value);
    await open.send();
    // T3 sends it also when the user changed another option.
    await open.set('agent_effort', 'low');
    await open.set('autonomy', 'keep');
    const { news } = await open.send();
    assert.deepEqual(holds(fake), expected);
    assert.equal(news.length, 1);
    assert.match(news[0]!, new RegExp(`^${name === 'Plan' ? name : 'Autonomy'} is still ${name === 'Plan' ? 'on' : name}: .*pick a level under Autonomy`));
    const again = await open.reopen('keep');
    assert.deepEqual((await again.send()).news.filter((n) => n.includes('still')), []);
    assert.deepEqual(holds(fake), expected);
  });

  test(`a level that T3 remembered for another model does not end ${name} unasked`, async () => {
    const { fake, send, set } = await running(value);
    await send();
    await set('model', 'small');
    await set('autonomy', 'high');
    // T3 shows the reason only when the message fails, not when an option does.
    const still = name === 'Plan' ? 'Plan is still on' : 'Autonomy is still Low';
    await assert.rejects(send(), (error: any) => error.code === -32603 && error.message.startsWith(`T3 remembered Autonomy High for this model, so your message was not sent. ${still}. Send it again to use High`));
    assert.deepEqual(holds(fake), expected);
    // It has the level down as applied, so it does not send that again.
    const { at, news } = await send();
    assert.deepEqual([at, limited(fake), news.length], ['high', false, 1]);
    assert.match(news[0]!, name === 'Plan' ? /^Plan is off: Autonomy is High\./ : /^Autonomy is High: /);
  });

  test(`a model change that brings no level along leaves ${name} on, and the thread says so`, async () => {
    const { fake, send, set } = await running(value);
    await send();
    await set('model', 'small');
    assert.match((await send()).news.join('\n'), /^(Plan is still on|Autonomy is still Low): /);
    assert.deepEqual(holds(fake), expected);
    await set('autonomy', 'high');
    assert.equal((await send()).at, 'high');
  });
}

test('a thread without a pick is not raised by a level that T3 remembered for another model', async () => {
  const { fake, h, sessionId } = await openThread();
  const { send, set } = inT3(fake, h, sessionId);
  await set('model', 'small');
  await set('autonomy', 'low');
  assert.equal((await send('Go')).at, 'low', 'the first message comes with all that was picked for it');

  const other = await openThread();
  const thread = inT3(other.fake, other.h, other.sessionId);
  await thread.send('Go');
  elsewhere(other.fake, 'low');
  await thread.send();
  await thread.set('model', 'small');
  await thread.set('autonomy', 'high');
  await assert.rejects(thread.send(), /Autonomy is still Low/);
  assert.equal(levelOf(other.fake), 'low');
  assert.equal((await thread.send()).at, 'high');
});

test('a level that T3 remembered waits for the same message again, also across restarts, when T3 sends it anew', async () => {
  const thread = await running('low');
  await thread.send();
  await thread.set('model', 'small');
  await thread.set('autonomy', 'high');
  const unread = await thread.reopen('high');
  await assert.rejects(unread.send(), /T3 remembered Autonomy High/);
  assert.equal(levelOf(thread.fake), 'low');
  assert.equal((await (await unread.reopen('high')).send()).at, 'high');
});

test('a level that T3 remembered waits for a message that T3 did not cancel before it could show why', async () => {
  for (const text of ['One', '/tell Writer One']) {
    const { fake, h, sessionId, set, send } = await running('low');
    await send();
    const { promise: slow, resolve: go } = Promise.withResolvers<void>();
    fake.on(`updateSettings ${ORCHESTRATOR}`, () => slow);
    const picks = [set('model', 'small'), set('autonomy', 'high')];
    const cancelled = h.prompt(sessionId, text).catch(() => {});
    await tick();
    await h.agent.notify('session/cancel', { sessionId });
    await tick();
    fake.off(`updateSettings ${ORCHESTRATOR}`);
    go();
    await Promise.all([...picks, cancelled]);
    await assert.rejects(send('Two'), /T3 remembered Autonomy High.*not sent/, text);
    assert.equal(levelOf(fake), 'low');
    assert.equal((await send('Two')).at, 'high');
  }
});

test('whoever goes back after a level that T3 remembered has not agreed to it', async () => {
  for (const value of ['low', 'keep', 'plan']) {
    const { fake, send, set } = await running('low');
    await send();
    await set('model', 'small');
    const { configOptions } = await set('autonomy', 'high');
    assert.equal((configOptions.find((o: any) => o.configId === 'autonomy') as any).currentValue, 'picked', 'T3 sends only what is not the current value');
    await assert.rejects(send());
    await set('autonomy', value);
    assert.equal((await send()).at, value === 'plan' ? 'off' : 'low', value);
    assert.equal(limited(fake), value === 'plan');
  }
});

test('no message goes out for a level that Droid does not offer, until something else is picked', async () => {
  const { fake, send, set } = await running('low');
  await send();
  await set('autonomy', 'highest');
  for (let i = 0; i < 2; i += 1) await assert.rejects(send(), /Droid does not offer Autonomy highest here, so your message was not sent\. Autonomy is still Low\./);
  assert.equal(levelOf(fake), 'low');
  await set('autonomy', 'medium');
  assert.equal((await send()).at, 'medium');
});

test('a level lowered elsewhere stays when a model change brings the old pick along', async () => {
  const { fake, send, set } = await running('high');
  await send();
  elsewhere(fake, 'low');
  await set('model', 'small');
  await set('autonomy', 'high');
  const { at, news } = await send();
  assert.deepEqual([at, news.length], ['low', 1]);
  assert.match(news[0]!, /^Autonomy is Low, not High: /);
});

test('after its neutral choice was on screen, T3 can send the same level as a new pick', async () => {
  const { fake, send, set } = await running('high');
  elsewhere(fake, 'low');
  await set('autonomy', 'keep');
  assert.equal((await send()).at, 'low');
  await set('autonomy', 'high');
  assert.equal((await send()).at, 'high');
});

test('a Plan that T3 asks for goes on and ends as before when the neutral choice comes along', async () => {
  const { fake, send, set } = await running();
  await set('collaboration_mode', 'plan');
  const { configOptions } = (await set('autonomy', 'keep')) as any;
  assert.equal(configOptions.find((o: any) => o.configId === 'autonomy').currentValue, 'keep');
  await send('Plan it');
  assert.ok(limited(fake));
  await set('collaboration_mode', 'default');
  const { at, news } = await send('Build it');
  assert.deepEqual([at, limited(fake), news.map((n) => n.split(':')[0])], ['high', false, ['Plan is off']]);
});

/** Whether Droid can change this agent. */
const canChange = (fake: FakeDroid, id: string, can: boolean) => {
  const refuse = () => {
    throw new Error('daemon is busy');
  };
  for (const call of [`set ${id}`, `updateSettings ${id}`]) can ? fake.off(call) : fake.on(call, refuse);
};

for (const how of ['live', 'reopened', 'refused High', 'another agent refused High'])
  test(`a level sent with a model change only lowers agents: ${how}`, async () => {
    const thread = await running(how.includes('refused') ? 'low' : undefined);
    const { fake } = thread;
    const other = '99999999-9999-4999-8999-999999999999';
    fake.opened.push({ id: other, workingState: 'thinking' });
    fake.configure(other, { autonomyLevel: levelOf(fake) });
    fake.spawn(other, 'Other');
    await until(() => fake.listeners.has(other), 'the other agent');
    if (how.includes('refused')) {
      const id = how === 'refused High' ? AGENT : other;
      canChange(fake, id, false);
      await thread.set('autonomy', 'high');
      await thread.send();
      canChange(fake, id, true);
      elsewhere(fake, 'medium');
    }
    elsewhere(fake, 'off', AGENT);
    elsewhere(fake, 'high', other);
    const { set, send } = how === 'reopened' ? await thread.reopen() : thread;
    await set('model', 'small');
    await set('autonomy', 'medium');
    assert.equal(levelOf(fake, AGENT), 'off');
    for (let i = 0; i < 2; i++) {
      assert.equal((await send()).at, 'medium');
      assert.deepEqual([levelOf(fake, AGENT), levelOf(fake, other)], ['off', 'medium']);
    }
    await set('autonomy', 'high');
    await send();
    assert.equal(levelOf(fake, AGENT), 'high', 'an explicit pick still raises agents');
  });

for (const how of ['the same pick again', 'a restart', 'a restart and the same pick again'])
  test(`an agent set lower elsewhere is not raised because an old one did not take the end of Plan: ${how}`, async () => {
    const { fake, ...open } = await running('high');
    fake.listed = [{ id: ORCHESTRATOR, agents: [{ id: AGENT, title: 'Writer', modifiedTime: new Date() }, { id: 'old', title: 'Old', modifiedTime: new Date(0) }] }];
    canChange(fake, 'old', false);
    await open.set('autonomy', 'plan');
    await assert.rejects(open.send(), /could not make Old read-only/);
    await open.send();
    await open.set('autonomy', 'high');
    assert.equal((await open.send()).at, 'high');
    elsewhere(fake, 'off', AGENT);
    const { send, set } = how === 'the same pick again' ? open : await open.reopen();
    if (how !== 'a restart') await set('autonomy', 'high');
    assert.deepEqual([(await send()).at, levelOf(fake, AGENT)], ['high', 'off']);
  });

test('retrying a refused lower level after a restart does not raise an agent set even lower elsewhere', async () => {
  const thread = await running('high');
  const { fake } = thread;
  await thread.send();
  canChange(fake, AGENT, false);
  await thread.set('autonomy', 'medium');
  await assert.rejects(thread.send(), /could not set Autonomy to Medium for Writer/);
  await thread.h.bridge.shutdown();
  elsewhere(fake, 'off', AGENT);
  canChange(fake, AGENT, true);
  const again = await thread.reopen('medium');
  await again.send();
  await until(() => fake.listeners.has(AGENT), 'the agent');
  assert.equal(levelOf(fake, AGENT), 'off');
});

test('after a restart a refused raise now above the pick holds the first message back', async () => {
  const thread = await running('low');
  const { fake } = thread;
  await thread.send();
  canChange(fake, AGENT, false);
  await thread.set('autonomy', 'medium');
  await thread.send();
  await thread.h.bridge.shutdown();
  elsewhere(fake, 'high', AGENT);
  const again = await thread.reopen('medium');
  await assert.rejects(again.send(), /could not set Autonomy to Medium for Writer/);
  await again.send();
});

for (const [what, lowered, threadId, wanted] of [
  ['gets it after a restart', undefined, 'first', 'high'],
  ['does not get it any more once it is set lower elsewhere', 'off', 'first', 'off'],
  ['does not get it from another T3 thread', undefined, 'second', 'low'],
] as const)
  test(`an agent that did not take a higher level ${what}`, async () => {
    const { fake, ...open } = await running('low', 'first');
    await open.send();
    canChange(fake, AGENT, false);
    await open.set('autonomy', 'high');
    assert.equal((await open.send()).at, 'high');
    if (lowered !== undefined) elsewhere(fake, lowered, AGENT);
    await open.h.bridge.shutdown();
    canChange(fake, AGENT, true);
    const { h, send } = await open.reopen(undefined, threadId);
    await send();
    await until(() => fake.listeners.has(AGENT), 'the agent');
    await tick();
    assert.equal(levelOf(fake, AGENT), wanted);
    assert.ok(!h.of(open.sessionId, 'notice').some((n) => /Writer/.test(n.title)), 'nothing was taken from it');
  });

for (const [what, had, change, wanted] of [
  ['picks a lower one that the orchestrator has already', 'low', async ({ fake, set, send }) => {
    elsewhere(fake, 'medium');
    await set('autonomy', 'medium');
    assert.equal((await send()).at, 'medium');
  }, 'medium'],
  ['picks a lower one that the orchestrator does not take, and the bridge restarts', 'low', async ({ fake, set, send, reopen }) => {
    canChange(fake, ORCHESTRATOR, false);
    await set('autonomy', 'low');
    await assert.rejects(send(), /could not set Autonomy to Low/);
    await assert.rejects((await reopen()).send(), /could not set Autonomy to Low/);
  }, 'low'],
  ['lowers the orchestrator elsewhere', 'medium', async ({ fake, send }) => {
    elsewhere(fake, 'low');
    assert.equal((await send()).at, 'low');
  }, 'medium'],
] satisfies [string, string, (thread: Awaited<ReturnType<typeof running>>) => Promise<void>, string][])
  test(`an agent that did not take a higher level does not get it any more once the user ${what}`, async () => {
    const thread = await running(had);
    const { fake, set, send } = thread;
    await send();
    canChange(fake, AGENT, false);
    await set('autonomy', 'high');
    assert.equal((await send()).at, 'high');
    canChange(fake, AGENT, true);
    await change(thread);
    assert.equal(levelOf(fake, AGENT), wanted);
  });

test('the end of Plan is told also when the bridge restarts before the next message', async () => {
  for (const isPickedAgain of [false, true]) {
    const { fake, ...open } = await running('plan');
    await open.send();
    await open.set('autonomy', 'high');
    const { send, set } = await open.reopen('high');
    if (isPickedAgain) {
      canChange(fake, ORCHESTRATOR, false);
      await set('autonomy', 'plan');
      canChange(fake, ORCHESTRATOR, true);
      await set('autonomy', 'high');
    }
    const { at, news } = await send();
    assert.deepEqual([at, news.map((n) => n.split(':')[0])], ['high', ['Plan is off']], `picked again: ${isPickedAgain}`);
    assert.match(String(fake.calls.findLast((c) => c.name === `queueMessage ${ORCHESTRATOR}`)?.args[0]), /Plan mode is off/);
    assert.deepEqual((await send()).news, []);
  }
});

test('an agent that someone took out of Plan is limited again before the next message, and the thread says so once', async () => {
  const { fake, send, set } = await running();
  await set('autonomy', 'plan');
  await send('Plan it');
  fake.configure(AGENT, { autonomyLevel: 'high', restrictToolIds: null });
  fake.send(AGENT, { type: 'settings_updated', settings: { autonomyLevel: 'high' } });
  const { news } = await send();
  assert.ok(limited(fake, AGENT));
  assert.deepEqual(news.map((n) => n.split(':')[0]), ['Plan holds Writer again']);
  assert.deepEqual((await send()).news, []);
});

test('another T3 thread that takes the workstream over is not held to the pick of the first, but to its Plan', async () => {
  const { fake, ...open } = await running('low', 'first');
  await open.send();
  const second = await open.reopen(undefined, 'second');
  assert.match((await second.send()).news.join('\n'), /^Autonomy is Low: /);
  elsewhere(fake, 'high');
  const raised = await second.send();
  assert.equal(raised.at, 'high');
  assert.match(raised.news.join('\n'), /^Autonomy is High: /);

  await second.set('autonomy', 'plan');
  await second.send();
  await second.set('autonomy', 'keep');
  await second.send();
  const third = await second.reopen('keep', 'third');
  const { news } = await third.send();
  assert.ok(limited(fake));
  assert.match(news.join('\n'), /Plan is (still )?on/);
});

test('/status names what holds in Droid, and a pick that Droid does not have yet', async () => {
  const { fake, h, sessionId, set } = await running();
  fake.on('getContextStats', () => undefined);
  const autonomy = async () => {
    const before = h.texts(sessionId).length;
    await h.prompt(sessionId, '/status');
    await until(() => h.texts(sessionId).length > before, 'the status');
    return /\*\*Autonomy:\*\* (.*)/.exec(h.texts(sessionId).at(-1)!)![1];
  };
  assert.equal(await autonomy(), 'High');
  await set('autonomy', 'low');
  assert.equal(await autonomy(), 'Low');
  await set('autonomy', 'plan');
  assert.equal(await autonomy(), 'Plan');
  await set('autonomy', 'high');
  fake.on(`updateSettings ${ORCHESTRATOR}`, () => {
    throw new Error('daemon is busy');
  });
  await set('autonomy', 'plan');
  assert.equal(await autonomy(), 'High (Plan is not applied yet)');
  await set('autonomy', 'low');
  assert.equal(await autonomy(), 'High (Low is not applied yet)');
});
