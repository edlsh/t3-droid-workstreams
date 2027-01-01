import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DaemonError } from '../src/daemon.ts';
import { StatusFile } from '../src/status.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const COLOR = { index: 1, topic: 'Color', question: 'Red or blue?', options: ['Red', 'Blue'] };
const CANCELLED = { cancelled: true, answers: [] };
const T3_CANCEL = { action: 'cancel' };
const YES = { outcome: { outcome: 'selected', optionId: 'proceed_once' } };

const approval = (id = 't1', values = ['proceed_once', 'proceed_always', 'cancel']) => ({
  toolUses: [{ toolUse: { type: 'tool_use', id, name: 'Execute', input: { command: 'rm -rf build' } }, confirmationType: 'exec', details: { type: 'exec' } }],
  options: values.map((value) => ({ value, label: value })),
});

/** A thread whose orchestrator runs, with one agent, and T3's answers in the hands of the test. */
async function running(t: TestContext) {
  const waiting = t.mock.method(StatusFile.prototype, 'setWaiting');
  const droid = new FakeDroid();
  let lost!: (error: DaemonError) => void;
  const { fake, h, sessionId } = await openThread(droid, { connect: async (onLost) => ((lost = onLost!), droid.droid) });
  await h.prompt(sessionId, 'Go');
  // Up to where the daemon has recorded the prompt; an idle before that is not about it.
  await fake.play(0, 3);
  fake.working(ORCHESTRATOR, true);
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  const cards: { answer: (value: unknown) => void; withdrawn: AbortSignal }[] = [];
  h.onAsk((_, withdrawn) => new Promise((answer) => cards.push({ answer, withdrawn })));
  return {
    fake,
    h,
    sessionId,
    cards,
    loseDaemon: () => {
      fake.drop();
      lost(new DaemonError('unavailable', 'The connection to the daemon was lost.'));
    },
    shown: (count = 1) => until(() => cards.length === count, `card ${count}`),
    approve: (session: string, request: unknown = approval()): Promise<unknown> => fake.handlers.get(session).permissionHandler(request),
    ask: (session: string): Promise<unknown> => fake.handlers.get(session).askUserHandler({ toolCallId: 'q', questions: [COLOR] }),
    state: () => h.of(sessionId, 'state_update').at(-1)!,
    /** What the status file was last told that a session waits for. */
    waitsFor: (id: string) => waiting.mock.calls.filter((c) => c.arguments[0] === id).at(-1)?.arguments[1],
    responses: () => fake.calls.filter((c) => c.name === 'respond').map((c) => c.args[0]),
  };
}

const settled = async (promise: Promise<unknown>) => (await Promise.race([promise.then(() => true), tick().then(() => false)])) as boolean;

test('skipping a queued question dismisses it and does not set the thread to work', async (t) => {
  const { fake, cards, shown, state, responses } = await running(t);
  fake.ask(ORCHESTRATOR, [COLOR]);
  await shown();
  fake.working(ORCHESTRATOR, false);
  fake.working(AGENT, false);
  await until(() => state().state === 'requires_action');
  cards[0]!.answer({ action: 'accept', content: {} });
  await until(() => state().state === 'idle', 'the turn to end');
  await tick();
  assert.equal(state().state, 'idle');
  assert.deepEqual(responses(), [CANCELLED]);
});

test('skipping a question that Droid waits for lets it go on with its turn', async (t) => {
  const { ask, cards, shown } = await running(t);
  const answer = ask(ORCHESTRATOR);
  await shown();
  cards[0]!.answer({ action: 'accept', content: { q1_other: ' ' } });
  assert.deepEqual(await answer, { answers: [{ index: 1, question: 'Red or blue?', answer: 'No answer given' }] });
});

test('a client that cannot show forms never swallows a question', async () => {
  const fake = new FakeDroid();
  const h = harness(fake);
  await h.initialize({});
  const { sessionId } = await h.agent.request('session/new', { cwd: '/work' });
  await h.prompt(sessionId, 'Go');
  const handlers = fake.handlers.get(ORCHESTRATOR);
  assert.equal(handlers.nonBlockingAskUserHandler, undefined, 'Droid would hold on to a question nobody sees');
  const { cancelled, answers } = await handlers.askUserHandler({ toolCallId: 'q', questions: [COLOR] });
  assert.equal(cancelled, undefined, 'a dismissal ends the turn of Droid');
  assert.match(answers[0].answer, /cannot see this question/);
});

test('when T3 quits, open questions and approvals stay open for the next time', async (t) => {
  const { fake, h, approve, ask, cards, shown, waitsFor, responses } = await running(t);
  fake.ask(ORCHESTRATOR, [COLOR]);
  const blocking = ask(ORCHESTRATOR);
  const approved = approve(AGENT);
  await shown(3);
  for (const card of cards) card.answer({ ...T3_CANCEL, outcome: { outcome: 'cancelled' } });
  await tick();
  assert.deepEqual(waitsFor(AGENT), { kind: 'approval', toolCallId: 't1' }, 'still waiting while it is unclear');
  h.disconnect();
  await tick();
  await h.bridge.shutdown();
  await tick();
  assert.deepEqual(responses(), []);
  assert.deepEqual([await settled(blocking), await settled(approved)], [false, false]);
});

test("the user's own cancel reaches Droid once T3 turns out to stay", async (t) => {
  const { approve, cards, shown, waitsFor, h, sessionId } = await running(t);
  const [first, second] = [approve(AGENT), approve(ORCHESTRATOR, approval('t2'))];
  await shown(2);
  cards[0]!.answer({ outcome: { outcome: 'cancelled' } });
  cards[1]!.answer(YES);
  assert.equal(await second, 'proceed_once', 'another card is not held up');
  assert.deepEqual(waitsFor(AGENT), { kind: 'approval', toolCallId: 't1' });
  assert.equal(await first, 'cancel');
  assert.equal(waitsFor(AGENT), undefined);
  assert.ok(h.of(sessionId, 'subagent_update').length > 0);
});

test('cancelling the turn while an answer is still unclear leaves the question open', async (t) => {
  const { fake, h, sessionId, cards, shown, responses, waitsFor } = await running(t);
  fake.ask(ORCHESTRATOR, [COLOR]);
  await shown();
  cards[0]!.answer(T3_CANCEL);
  await tick();
  await h.agent.notify('session/cancel', { sessionId });
  await until(() => waitsFor(ORCHESTRATOR) === undefined && waitsFor(sessionId) === undefined);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual(responses(), []);
});

/** What T3 does with the form that tells Stop from quitting, as long as it stays. */
const DECLINES = async () => ({ action: 'decline' });

test('Stop dismisses the questions of the orchestrator and its agents before it stops them', async (t) => {
  const { fake, h, sessionId, cards, shown, responses } = await running(t);
  fake.ask(ORCHESTRATOR, [COLOR]);
  fake.ask(AGENT, [COLOR]);
  await shown(2);
  h.onAsk(DECLINES);
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }];
  let noted = 0;
  let notedAtStop: number | undefined;
  fake.on('respond', () => tick().then(() => void noted++));
  fake.on('sessions.interrupt', () => {
    notedAtStop = noted;
    fake.opened = [];
  });
  await h.agent.request('session/close', { sessionId });
  assert.deepEqual([responses(), notedAtStop], [[CANCELLED, CANCELLED], 2]);
  assert.ok(cards.every((card) => card.withdrawn.aborted));
});

test('Stop goes on when a question cannot be dismissed', async (t) => {
  for (const respond of [() => Promise.reject(new Error('no')), () => new Promise(() => {})]) {
    const { fake, h, sessionId, shown } = await running(t);
    fake.ask(AGENT, [COLOR]);
    await shown();
    h.onAsk(DECLINES);
    fake.on('respond', respond);
    fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }];
    fake.on('sessions.interrupt', () => void (fake.opened = []));
    await h.agent.request('session/close', { sessionId });
    assert.deepEqual(fake.opened, []);
  }
});

test('quitting T3 dismisses nothing, also when it closes the thread first', async (t) => {
  const { fake, h, sessionId, shown, responses } = await running(t);
  fake.ask(ORCHESTRATOR, [COLOR]);
  fake.ask(AGENT, [COLOR]);
  await shown(2);
  await h.agent.request('session/close', { sessionId });
  h.disconnect();
  await h.bridge.shutdown();
  assert.deepEqual(responses(), []);
});

test('a question after a cancel is shown like any other, in the next turn', async (t) => {
  const { fake, h, sessionId, cards, shown, responses } = await running(t);
  await h.agent.notify('session/cancel', { sessionId });
  await tick();
  fake.ask(ORCHESTRATOR, [COLOR]);
  await tick();
  assert.equal(cards.length, 0, 'T3 would open a turn of its own for it');
  await h.prompt(sessionId, 'Go on');
  await shown();
  cards[0]!.answer({ action: 'accept', content: { q1: 'Red' } });
  await until(() => responses().length === 1, 'the answer');
});

test('a question withdrawn while T3 is quiet does not obscure the same question from another session', async (t) => {
  const { fake, h, sessionId, shown, responses } = await running(t);
  await h.agent.notify('session/cancel', { sessionId });
  await tick();
  fake.ask(ORCHESTRATOR, [COLOR]).withdraw();
  await h.prompt(sessionId, 'Go on');
  fake.ask(AGENT, [COLOR]);
  await shown();
  await h.prompt(sessionId, 'Red or blue?\nBlue');
  assert.deepEqual(responses(), [{ answers: [{ index: 1, question: COLOR.question, answer: 'Blue' }] }]);
});

for (const withdraw of [false, true]) {
  test(`when Droid cannot record a card answer the user can retry until ${withdraw ? 'withdrawal' : 'success'}`, async (t) => {
    const { fake, h, cards, shown, responses, state } = await running(t);
    const question = fake.ask(ORCHESTRATOR, [COLOR]);
    await shown();
    fake.working(ORCHESTRATOR, false);
    fake.working(AGENT, false);
    await until(() => state().state === 'requires_action');
    fake.on('respond', () => Promise.reject(new Error('not recorded')));
    cards[0]!.answer({ action: 'accept', content: { q1: 'Red' } });
    await shown(2);
    assert.equal(state().state, 'requires_action');
    assert.match(h.asked[1].requestedSchema.properties.q1.title, /try again/i);
    fake.off('respond');
    if (withdraw) {
      question.withdraw();
      await until(() => cards[1]!.withdrawn.aborted);
    }
    cards[1]!.answer({ action: 'accept', content: { q1: 'Blue' } });
    await until(() => state().state === (withdraw ? 'idle' : 'running'));
    assert.deepEqual(responses(), (withdraw ? ['Red'] : ['Red', 'Blue']).map((answer) => ({ answers: [{ index: 1, question: COLOR.question, answer }] })));
    assert.equal(h.asked.length, 2);
  });
}

test('a question Droid takes back closes at once, and a late answer goes nowhere', async (t) => {
  const { fake, cards, shown, state, responses, sessionId, waitsFor } = await running(t);
  const question = fake.ask(ORCHESTRATOR, [COLOR]);
  await shown();
  fake.working(ORCHESTRATOR, false);
  fake.working(AGENT, false);
  assert.deepEqual(waitsFor(sessionId), { kind: 'question', questions: ['Red or blue?'] });
  question.withdraw();
  await until(() => cards[0]!.withdrawn.aborted, 'T3 to hear of it');
  await until(() => state().state === 'idle', 'the turn to end');
  assert.equal(waitsFor(sessionId), undefined);
  cards[0]!.answer({ action: 'accept', content: { q1: 'Red' } });
  await tick();
  assert.deepEqual(responses(), []);
  assert.equal(state().state, 'idle');
});

test('an approval answered in the Factory app closes its card, for the orchestrator and for agents', async (t) => {
  const { fake, approve, cards, shown, waitsFor } = await running(t);
  const approved = [approve(ORCHESTRATOR, approval('t1')), approve(AGENT, approval('t2'))];
  await shown(2);
  fake.send(AGENT, { type: 'permission_resolved', requestId: 'r', toolUseIds: ['t2'], selectedOption: 'proceed_once' });
  await approved[1];
  assert.deepEqual([cards[0]!.withdrawn.aborted, waitsFor(AGENT)], [false, undefined]);
  await until(() => cards[1]!.withdrawn.aborted);
  fake.send(ORCHESTRATOR, { type: 'permission_resolved', requestId: 'r', toolUseIds: ['t1'], selectedOption: 'cancel' });
  await approved[0];
  await until(() => cards[0]!.withdrawn.aborted);
});

test('losing the daemon closes every card, and the next connection can ask again', async (t) => {
  const { fake, sessionId, approve, ask, cards, shown, waitsFor, responses, loseDaemon } = await running(t);
  fake.ask(ORCHESTRATOR, [COLOR]);
  void ask(ORCHESTRATOR);
  void approve(AGENT);
  await shown(3);
  assert.notEqual(waitsFor(sessionId), undefined);
  loseDaemon();
  await until(() => cards.every((card) => card.withdrawn.aborted), 'T3 to hear of it');
  assert.deepEqual([waitsFor(sessionId), waitsFor(AGENT), responses()], [undefined, undefined, []]);
  const again = approve(AGENT);
  await shown(4);
  cards[3]!.answer(YES);
  assert.equal(await again, 'proceed_once');
});

test('an approval says who asks and for what, in the one field T3 shows', async (t) => {
  const { h, approve, cards, shown, waitsFor } = await running(t);
  const approved = approve(AGENT);
  await shown();
  cards[0]!.answer(YES);
  assert.equal(await approved, 'proceed_once');
  const { subject, sessionId } = h.asked[0];
  assert.equal(sessionId, AGENT);
  assert.deepEqual(subject.toolCall.rawInput, { command: 'Writer asks to run a command:\n\nrm -rf build' });
  assert.deepEqual([subject.toolCall.toolCallId, subject.toolCall.kind, subject.toolCall.locations, subject.toolCall.content], ['t1', 'execute', [], []]);
  assert.equal(waitsFor(AGENT), undefined);
});

test('T3 can accept an edit by itself, and nothing that does more', async (t) => {
  const { h, approve, cards, shown } = await running(t);
  const details = { type: 'edit', filePath: '/work/a.txt', oldContent: 'a', newContent: 'b' };
  const edit = { toolUse: { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: 'a.txt' } }, confirmationType: 'edit', details };
  void approve(AGENT, { ...approval(), toolUses: [edit] });
  void approve(AGENT, { ...approval(), toolUses: [edit, approval('t3').toolUses[0]] });
  await shown(2);
  assert.deepEqual(h.asked.map((a) => [a.subject.toolCall.kind, a.subject.toolCall.locations]), [['edit', [{ path: '/work/a.txt' }]], ['execute', []]]);
  for (const card of cards) card.answer(YES);
});

test('"Always allow this session" is never a choice that lasts longer or allows more', async (t) => {
  const { h, approve, cards, shown } = await running(t);
  const offered = async (values: string[]) => {
    const approved = approve(ORCHESTRATOR, approval('t1', values));
    await shown(h.asked.length === 0 ? 1 : h.asked.length + 1);
    cards.at(-1)!.answer({ outcome: { outcome: 'selected', optionId: 'proceed_always' } });
    assert.equal(await approved, 'cancel');
    return h.asked.at(-1).options.map((o: any) => [o.optionId, o.kind]);
  };
  const once = ['proceed_once', 'allow_once'];
  const no = ['cancel', 'reject_once'];
  assert.deepEqual(await offered(['proceed_once', 'proceed_always', 'proceed_always_file', 'proceed_auto_run_high', 'proceed_always_server', 'cancel']), [once, no]);
  assert.deepEqual(await offered(['proceed_once', 'proceed_for_session', 'cancel']), [once, ['proceed_for_session', 'allow_always'], no]);
});

test('a session with two open cards waits for the one that is left', async (t) => {
  const { approve, cards, shown, waitsFor } = await running(t);
  const first = approve(AGENT, approval('t1'));
  const second = approve(AGENT, approval('t2'));
  await shown(2);
  cards[0]!.answer(YES);
  await first;
  assert.deepEqual(waitsFor(AGENT), { kind: 'approval', toolCallId: 't2' });
  cards[1]!.answer(YES);
  await second;
  assert.equal(waitsFor(AGENT), undefined);
});

test('declining an approval is not an error', async (t) => {
  const { fake, state } = await running(t);
  fake.working(AGENT, false);
  fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'permission_rejected' });
  fake.working(ORCHESTRATOR, false);
  await until(() => state().state === 'idle');
  assert.equal(state().stopReason, 'end_turn');
});
