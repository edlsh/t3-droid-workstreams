import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, recording, until } from './fake.ts';

const NONE = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, factoryCredits: 0 };
/** `withHelpers` also counts what the session started with its Task tool. */
const spent = (factoryCredits: number, withHelpers = factoryCredits) => ({
  type: 'session_token_usage_changed',
  sessionId: 'x',
  tokenUsage: { ...NONE, factoryCredits },
  inclusiveTokenUsage: { ...NONE, factoryCredits: withHelpers },
  lastCallTokenUsage: NONE,
});

/** A thread whose sessions have the contexts in `context`. The meter waits only on the clock of the test. */
async function metered(fake = new FakeDroid()) {
  const context: Record<string, any> = { [ORCHESTRATOR]: { contextBudget: 1000, usedTokens: 100 }, [AGENT]: { contextBudget: 500, usedTokens: 50 } };
  fake.on('sessions.getContextBreakdown', (id: string) => context[id] ?? assert.fail(`no session ${id}`));
  const { h, sessionId } = await openThread(fake);
  await h.prompt(sessionId, 'Go');
  const meter = (id = sessionId): any[] => h.of(id, 'usage_update').map(({ sessionUpdate: _, ...usage }) => usage);
  return { fake, h, sessionId, context, meter };
}

/** The thread in a new bridge, as when T3 opens again. */
async function restarted(stateDir: string, sessionId: string, context: Record<string, any>, history: object[] = [], working: string[] = []) {
  const next = new FakeDroid().on('sessions.getContextBreakdown', (id: string) => context[id]);
  next.history.set(ORCHESTRATOR, history);
  next.opened = working.map((id) => ({ id, workingState: 'thinking' }));
  const again = harness(next, stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  return { next, again, meter: (id = sessionId): any[] => again.of(id, 'usage_update').map(({ sessionUpdate: _, ...usage }) => usage) };
}

test('the meter shows the tokens in the context against what fits, also where token counts are hidden', async () => {
  for (const [breakdown, used] of [
    // Droid's estimate, which the share of the last call confirms.
    [{ usedTokens: 214, contextUsageRatio: 0.21 }, 214],
    // Estimates that are far off: 31% can be anything from 30.5 to 31.5.
    [{ usedTokens: 150, contextUsageRatio: 0.31 }, 305],
    [{ usedTokens: 700, contextUsageRatio: 0.31 }, 315],
    // The number itself, for a model with its own key.
    [{ usedTokens: 150, contextUsageRatio: 0.31, lastCallCompactionTokens: 312 }, 312],
    [{ usedTokens: 40 }, 40],
  ] as const) {
    const { fake, context, meter } = await metered();
    context[ORCHESTRATOR] = { contextBudget: 1000, ...breakdown };
    fake.send(ORCHESTRATOR, spent(0));
    await until(() => meter().length > 0, 'the meter');
    assert.deepEqual(meter(), [{ used, size: 1000 }]);
  }
});

test('the meter does not go down while the context grows', async (t) => {
  const { fake, h, meter, context } = await metered();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  for (const [usedTokens, contextUsageRatio] of [[26_000, 0.1], [27_384, 0.1], [28_100, 0.1], [28_400, 0.11], [28_900, 0.12]] as const) {
    context[ORCHESTRATOR] = { contextBudget: 250_000, usedTokens, contextUsageRatio };
    fake.send(ORCHESTRATOR, spent(0));
    t.mock.timers.tick(3000);
    await h.agent.request('session/list', {});
  }
  assert.deepEqual(meter().map(({ used }) => used), [26_000, 26_250, 28_400, 28_900]);
});

test('the numbers from before a compaction do not come back after it', async () => {
  const { fake, h, sessionId, context, meter } = await metered();
  context[ORCHESTRATOR] = { contextBudget: 1000, usedTokens: 890, contextUsageRatio: 0.9 };
  fake.send(ORCHESTRATOR, spent(0));
  await until(() => meter().length === 1, 'the meter');
  fake.send(ORCHESTRATOR, { type: 'droid_working_state_changed', newState: 'compacting_conversation' });
  context[ORCHESTRATOR] = { contextBudget: 1000, usedTokens: 120, contextUsageRatio: 0.9 };
  fake.send(ORCHESTRATOR, { type: 'session_compacted', summaryId: 's1' });
  await until(() => meter().length === 2, 'the meter after it');
  assert.deepEqual(meter()[1], { used: 120, size: 1000 });

  // T3 empties its meter whenever a compaction completes.
  fake.send(ORCHESTRATOR, { type: 'session_compacted', summaryId: 's2' });
  await until(() => meter().length === 3, 'the same numbers again');
  const kinds = h.of(sessionId).map((u) => u.sessionUpdate);
  assert.ok(kinds.lastIndexOf('usage_update') > kinds.lastIndexOf('compaction_update'), 'or T3 would drop them');
});

test('a slow answer from before a compaction does not replace the numbers after it', async () => {
  const { fake, h, meter } = await metered();
  const answers: ((breakdown: object) => void)[] = [];
  fake.on('sessions.getContextBreakdown', () => new Promise((resolve) => answers.push(resolve)));
  fake.send(ORCHESTRATOR, spent(0));
  await until(() => answers.length === 1, 'the first question');
  fake.send(ORCHESTRATOR, { type: 'session_compacted', summaryId: 's1' });
  await until(() => answers.length === 2, 'the question after the compaction');
  answers[1]!({ contextBudget: 1000, usedTokens: 120 });
  await until(() => meter().length === 1, 'the meter');
  answers[0]!({ contextBudget: 1000, usedTokens: 890 });
  await h.agent.request('session/list', {});
  assert.deepEqual(meter(), [{ used: 120, size: 1000 }]);
});

test('the numbers from before a compaction do not come back after a restart, until they are true again', async (t) => {
  const { fake, h, sessionId, context, meter } = await metered();
  context[ORCHESTRATOR] = { contextBudget: 1000, usedTokens: 120, contextUsageRatio: 0.9 };
  fake.send(ORCHESTRATOR, { type: 'session_compacted', summaryId: 's1' });
  await until(() => meter().length === 1, 'the meter');
  await h.bridge.shutdown();

  const { next, again, meter: later } = await restarted(h.stateDir, sessionId, context);
  await until(() => later().length === 1, 'the meter after the restart');
  await again.prompt(sessionId, 'More');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  for (const [usedTokens, contextUsageRatio] of [[200, 0.3], [600, 0.9]] as const) {
    const before = later().length;
    context[ORCHESTRATOR] = { contextBudget: 1000, usedTokens, contextUsageRatio };
    next.send(ORCHESTRATOR, spent(0));
    t.mock.timers.tick(3000);
    for (let turn = 0; later().length === before && turn < 1000; turn++) await new Promise(setImmediate);
  }
  assert.deepEqual(later().map(({ used }) => used), [120, 295, 895]);
});

test('the meter comes back after a compaction that happened while T3 was closed', async () => {
  const first = { id: 'one', role: 'assistant', seq: 1, content: [{ type: 'text', text: 'First' }] };
  const notice = { id: '__internal__system-notice__compaction::sum1', role: 'user', seq: 2, content: [{ type: 'text', text: 'Compacted' }] };
  const next = { id: 'two', role: 'assistant', seq: 3, content: [{ type: 'text', text: 'Next' }] };
  // A share that was reported before the compaction says nothing, and one from after it does.
  for (const [history, contextUsageRatio, used] of [[[first, notice], 0.9, 120], [[first, notice, next], 0.2, 195]] as const) {
    const { fake, h, sessionId, context } = await metered();
    fake.send(ORCHESTRATOR, { type: 'create_message', message: first });
    await h.bridge.shutdown();
    context[ORCHESTRATOR] = { contextBudget: 1000, usedTokens: 120, contextUsageRatio };
    const { again, meter } = await restarted(h.stateDir, sessionId, context, [...history]);
    await again.prompt(sessionId, 'More');
    const kinds = () => again.of(sessionId).map((u) => u.sessionUpdate);
    await until(() => kinds().includes('compaction_update') && kinds().lastIndexOf('usage_update') > kinds().lastIndexOf('compaction_update'), 'the meter after the compaction');
    assert.deepEqual(meter().at(-1), { used, size: 1000 });
    await again.bridge.shutdown();
  }
});

test('a thread costs what all its sessions cost, also after a restart', async () => {
  const { fake, h, sessionId, context, meter } = await metered();
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  fake.send(AGENT, spent(40));
  await until(() => meter(AGENT).length > 0 && meter().length > 0, 'both meters');
  assert.deepEqual(meter(AGENT), [{ used: 50, size: 500, cost: { amount: 40, currency: 'credits' } }]);
  assert.deepEqual(meter().at(-1), { used: 100, size: 1000, cost: { amount: 40, currency: 'credits' } });
  fake.send(ORCHESTRATOR, spent(2));
  await h.bridge.shutdown();

  const { meter: later } = await restarted(h.stateDir, sessionId, context);
  await until(() => later().length > 0, 'the meter without a new turn');
  assert.deepEqual(later()[0].cost, { amount: 42, currency: 'credits' });
});

test('what a helper of the Task tool costs is in the total of the session that started it', async () => {
  const { fake, h, sessionId, context, meter } = await metered();
  fake.spawn(AGENT, 'Helper');
  await until(() => fake.listeners.has(AGENT), 'the helper');
  fake.send(ORCHESTRATOR, { type: 'child_session_available', childSessionId: AGENT, toolUseId: 'task1' });
  fake.send(AGENT, spent(4));
  fake.send(ORCHESTRATOR, spent(6, 10));
  await until(() => meter(AGENT).length > 0, 'the meter of the helper');
  assert.deepEqual(meter(AGENT)[0].cost, { amount: 4, currency: 'credits' });
  await h.bridge.shutdown();

  // Droid tells of a helper only once.
  const { next, again, meter: later } = await restarted(h.stateDir, sessionId, context, [], [AGENT]);
  await until(() => later().length > 0, 'the meter after the restart');
  assert.deepEqual(later()[0].cost, { amount: 10, currency: 'credits' });
  await again.prompt(sessionId, 'More');
  await until(() => next.listeners.has(AGENT), 'the helper');
  next.send(AGENT, spent(5));
  next.send(ORCHESTRATOR, { type: 'session_compacted', summaryId: 's1' });
  await until(() => later().length > 1, 'the next numbers');
  assert.deepEqual(later().at(-1).cost, { amount: 10, currency: 'credits' });
});

test('many usage changes in a row cost T3 few writes', async (t) => {
  const { fake, h, meter, context } = await metered();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const settle = () => h.agent.request('session/list', {});
  for (let step = 1; step <= 100; step++) {
    context[ORCHESTRATOR] = { contextBudget: 1000, usedTokens: step };
    fake.send(ORCHESTRATOR, spent(step));
    t.mock.timers.tick(100);
    await settle();
  }
  assert.ok(meter().length >= 3 && meter().length <= 5, `${meter().length} updates in 10 seconds`);
});

test('a session that is not loaded has no meter, and that is no error', async () => {
  const { fake, h, sessionId, meter } = await metered();
  let asked = 0;
  fake.on('sessions.getContextBreakdown', () => {
    if (++asked === 1) throw new Error('Session not found');
    return { contextBudget: 1000, usedTokens: 70 };
  });
  fake.send(ORCHESTRATOR, spent(0));
  await until(() => asked === 1, 'the first try');
  fake.send(ORCHESTRATOR, { type: 'session_compacted', summaryId: 's1' });
  await until(() => meter().length > 0, 'the meter once the session is there');
  assert.deepEqual([meter(), h.news(sessionId)], [[{ used: 70, size: 1000 }], []]);
});

test('a turn tells what it used once, without its agents and only when Droid says', async () => {
  const { fake, h, sessionId } = await metered();
  const turn = async (tokenUsage: any, childTokenUsage?: any) => {
    const before = h.wire.length;
    fake.working(ORCHESTRATOR, true);
    fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'completed', turnId: 't', tokenUsage, childTokenUsage });
    fake.working(ORCHESTRATOR, false);
    const states = () => h.wire.slice(before).flatMap((m) => (m.params?.update?.sessionUpdate === 'state_update' ? [m.params.update] : []));
    await until(() => states().at(-1)?.state === 'idle', 'the end of the turn');
    return states().map((s) => s.usage);
  };
  // The daemon has recorded the prompt, so its turns are those of the thread.
  await fake.play(0, recording.findIndex((l) => l.who === 'orch' && l.n.requestId !== undefined) + 1);
  const all = { inputTokens: 100, outputTokens: 30, cacheCreationTokens: 7, cacheReadTokens: 50, thinkingTokens: 10, factoryCredits: 9 };
  const child = { inputTokens: 40, outputTokens: 10, cacheCreationTokens: 0, cacheReadTokens: 20, thinkingTokens: 4, factoryCredits: 3 };
  assert.deepEqual((await turn(all, child)).filter(Boolean), [
    { inputTokens: 97, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 7, thoughtTokens: 6, totalTokens: 117 },
  ]);
  assert.deepEqual((await turn({ ...NONE, factoryCredits: 5 })).filter(Boolean), [], 'zero would read as a free turn');
  assert.deepEqual((await turn(undefined, undefined)).filter(Boolean), [], 'and the turn ends all the same');
});
