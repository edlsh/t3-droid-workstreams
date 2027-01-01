import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { DaemonError } from '../src/daemon.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

const DRINK = { index: 1, topic: 'Drink', question: 'Tea or coffee?', options: ['Tea', 'Coffee'] };
const CAKE = { index: 2, topic: 'Cake', question: 'Cake as well?', options: ['Yes', 'No'] };
const TEA = { answers: [{ index: 1, question: 'Tea or coffee?', answer: 'Tea' }] };
const CANCELLED = { cancelled: true, answers: [] };
const YES = { outcome: { outcome: 'selected', optionId: 'proceed_once' } };
/** How long T3 has after an error before it is asked again. */
const AGAIN_MS = 1000;
/** Longer than the bridge waits for the message that T3 cancelled for. */
const NO_MESSAGE_MS = 2300;

const APPROVAL = {
  toolUses: [{ toolUse: { type: 'tool_use', id: 't1', name: 'Execute', input: { command: 'touch ok' } }, confirmationType: 'exec', details: { type: 'exec', command: 'touch ok', fullCommand: 'touch ok' } }],
  options: ['proceed_once', 'cancel'].map((value) => ({ value, label: value })),
};

interface Card {
  request: any;
  answer: (value: unknown) => void;
  withdrawn: AbortSignal;
}

interface Kept {
  id: string;
  asker: string;
  questions: any[];
}

/**
 * T3 was quit and opened again, with `kept` still open in Droid, which asks it once more while the session that asked is opened:
 * the orchestrator's with the thread, an agent's with the first prompt. As the real one, T3 answers any request with an error
 * until that prompt.
 */
async function reopened(t: TestContext, kept: Kept[] = [], { approval }: { approval?: string } = {}) {
  const errors = t.mock.method(console, 'error', () => {});
  const fake = new FakeDroid();
  const before = await openThread(fake);
  const { sessionId } = before;
  before.h.onAsk(() => new Promise(() => {}));
  await before.h.prompt(sessionId, 'Go');
  await fake.play(0, 3);
  fake.working(ORCHESTRATOR, true);
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  for (const { id, asker, questions } of kept) fake.ask(asker, questions, id);
  await tick();
  before.h.disconnect();
  await before.h.bridge.shutdown();
  fake.drop();

  fake.calls = [];
  fake.opened = [ORCHESTRATOR, AGENT].map((id) => ({ id, workingState: id === approval ? 'waiting_for_tool_confirmation' : 'idle' }));
  let approved: Promise<unknown> | undefined;
  for (const session of [ORCHESTRATOR, AGENT]) {
    fake.on(`resume ${session}`, (id: string, handlers: any) => {
      fake.handlers.set(id, handlers);
      for (const { id: call, asker, questions } of kept) if (asker === id) fake.ask(id, questions, call);
      if (approval === id) approved = handlers.permissionHandler(APPROVAL);
    });
  }
  let lost!: (error: DaemonError) => void;
  const h = harness(fake, before.h.stateDir, { connect: async (onLost) => ((lost = onLost!), fake.droid) });
  // A card that is asked for again and again would keep a failed test from ending.
  t.after(() => h.disconnect());
  const cards: Card[] = [];
  let early = 0;
  let opening = true;
  const refuses = async () => {
    early++;
    throw RequestError.internalError(undefined, 'requested input without an active turn');
  };
  const shows = (request: any, withdrawn: AbortSignal) => new Promise((answer) => cards.push({ request, answer, withdrawn }));
  h.onAsk((request, withdrawn) => (opening ? refuses() : shows(request, withdrawn)));
  await h.initialize();
  await h.agent.request('session/resume', { sessionId, cwd: '/work' });
  await tick();
  const blocks = (text: string, more: any[] = []) => {
    opening = false;
    return h.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }, ...more] });
  };
  return {
    fake,
    h,
    sessionId,
    cards,
    errors,
    early: () => early,
    approved: () => approved!,
    prompt: blocks,
    shown: (count = 1) => until(() => cards.length === count, `card ${count}`),
    /** T3 has no turn any more that can show a card. */
    failing: (on: boolean) => void (opening = on),
    loseDaemon: () => {
      fake.drop();
      lost(new DaemonError('unavailable', 'The connection to the daemon was lost.'));
    },
    responses: () => fake.calls.filter((c) => c.name === 'respond').map((c) => c.args[0]),
    sent: () => fake.calls.filter((c) => c.name === `queueMessage ${ORCHESTRATOR}`).map((c) => c.args[0]),
    state: () => h.of(sessionId, 'state_update').at(-1)!,
  };
}

const settled = async (promise: Promise<unknown>) => (await Promise.race([promise.then(() => true), tick().then(() => false)])) as boolean;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ASKED: Kept[] = [{ id: 'drink', asker: AGENT, questions: [DRINK] }];
const OWN: Kept[] = [{ id: 'drink', asker: ORCHESTRATOR, questions: [DRINK] }];

// --- a card goes to T3 once it can show it ---------------------------------

test('an approval of the orchestrator that was open as T3 quit comes back with the next message', async (t) => {
  const { approved, early, prompt, shown, cards } = await reopened(t, [], { approval: ORCHESTRATOR });
  assert.equal(await settled(approved()), false, 'nobody said no');
  assert.equal(early(), 0, 'T3 cannot show it yet');
  await prompt('And?');
  await shown();
  assert.equal(cards[0]!.request.subject.toolCall.toolCallId, 't1');
  cards[0]!.answer(YES);
  assert.equal(await approved(), 'proceed_once');
});

test('a question that was open as T3 quit is not dismissed, and comes back with the next message', async (t) => {
  const { responses, early, prompt, shown, cards } = await reopened(t, OWN);
  assert.deepEqual([responses(), early()], [[], 0]);
  await prompt('And?');
  await shown();
  cards[0]!.answer({ action: 'accept', content: { q1: 'Tea' } });
  await until(() => responses().length > 0, 'the answer');
  assert.deepEqual(responses(), [TEA]);
});

test('Droid waits no longer for an approval once the connection it came over is lost', async (t) => {
  const { approved, prompt, loseDaemon, cards } = await reopened(t, [], { approval: ORCHESTRATOR });
  loseDaemon();
  await prompt('And?');
  // Droid asked for it again over the new connection.
  await until(() => cards.length > 0);
  await tick();
  assert.equal(cards.length, 1, 'one card for one call');
  cards[0]!.answer(YES);
  assert.equal(await approved(), 'proceed_once');
});

// --- an error of T3 is nobody's answer -------------------------------------

test('when T3 cannot show an approval, it is asked again and Droid hears no "no"', async (t) => {
  const { fake, failing, prompt, early, errors, shown, cards } = await reopened(t);
  await prompt('Go on');
  failing(true);
  const approved: Promise<unknown> = fake.handlers.get(ORCHESTRATOR).permissionHandler(APPROVAL);
  await until(() => early() === 2, 'a second try', 2 * AGAIN_MS);
  assert.equal(await settled(approved), false);
  assert.equal(errors.mock.calls.filter((c) => /could not ask/.test(String(c.arguments[0]))).length, 1, 'said once');
  failing(false);
  await until(() => cards.length === 1, 'the card', 2 * AGAIN_MS);
  await shown();
  cards[0]!.answer(YES);
  assert.equal(await approved, 'proceed_once');
});

test('when T3 cannot show a question, it is asked again and not dismissed', async (t) => {
  const { fake, failing, prompt, early, responses, cards } = await reopened(t);
  await prompt('Go on');
  failing(true);
  fake.ask(ORCHESTRATOR, [DRINK]);
  await until(() => early() === 2, 'a second try', 2 * AGAIN_MS);
  assert.deepEqual(responses(), []);
  failing(false);
  await until(() => cards.length === 1, 'the card', 2 * AGAIN_MS);
  cards[0]!.answer({ action: 'accept', content: { q1: 'Tea' } });
  await until(() => responses().length > 0, 'the answer');
  assert.deepEqual(responses(), [TEA]);
});

test('a card that T3 cannot show is not tried again once Droid needs no answer, or the user stops the turn', async (t) => {
  const { fake, h, sessionId, failing, prompt, early, state } = await reopened(t);
  await prompt('Go on');
  failing(true);
  const question = fake.ask(ORCHESTRATOR, [DRINK]);
  const approved: Promise<unknown> = fake.handlers.get(ORCHESTRATOR).permissionHandler(APPROVAL);
  await until(() => early() === 2, 'both');
  question.withdraw();
  await h.agent.notify('session/cancel', { sessionId });
  assert.equal(await approved, 'cancel');
  await until(() => state().state === 'idle', 'the end of the turn');
  await pause(1.5 * AGAIN_MS);
  assert.equal(early(), 2);
});

test('Stop also dismisses a question that T3 never got to show', async (t) => {
  const { fake, h, sessionId, responses, early } = await reopened(t, OWN);
  h.onAsk(async () => ({ action: 'decline' }));
  fake.on('sessions.interrupt', () => void (fake.opened = []));
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'thinking' }];
  await h.agent.request('session/close', { sessionId });
  assert.deepEqual([responses(), early()], [[CANCELLED], 0]);
});

// --- an answer that T3 sends as a message ----------------------------------

test("T3's message with the answer to an agent's question goes to that question, and to nobody else", async (t) => {
  const { responses, prompt, cards, sent, state } = await reopened(t, ASKED);
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[TEA], []]);
  await until(() => state().state === 'idle', 'the end of the turn');
  await pause(20);
  assert.equal(cards.length, 0, 'it was answered');
});

test("T3's message with the answer to the orchestrator's question sets it going with that", async (t) => {
  const { fake, responses, prompt, cards, sent, state } = await reopened(t, OWN);
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[TEA], []]);
  await pause(20);
  assert.equal(cards.length, 0);
  assert.equal(state().state, 'running', 'it goes on with the answer');
  fake.working(ORCHESTRATOR, true);
  fake.working(ORCHESTRATOR, false);
  await until(() => state().state === 'idle', 'the end of the turn');
});

test('the answer is found below the note that T3 puts above it after a restart', async (t) => {
  const { responses, prompt, sent } = await reopened(t, ASKED);
  const note = 'Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n- subagent: Writer (id call-1)';
  await prompt(`${note}\n\nUser message:\nTea or coffee?\nTea`);
  assert.deepEqual([responses(), sent()], [[TEA], []]);
});

test('an answer reaches an agent that Droid has closed since', async (t) => {
  const { fake, responses, prompt, sent } = await reopened(t, ASKED);
  fake.opened = [{ id: ORCHESTRATOR, workingState: 'idle' }];
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[TEA], []]);
});

/** `kept` is what is open in Droid. Each text could be meant for the orchestrator. */
const ORDINARY: { what: string; text: string; kept?: Kept[]; more?: any[]; cards?: number }[] = [
  { what: 'a message about something else', text: 'And?' },
  { what: 'a quote of the question with more around it', text: 'Alpha asked:\n\nTea or coffee?\nTea' },
  { what: 'only the question', text: 'Tea or coffee?' },
  { what: 'an answer without the question', text: 'Tea' },
  { what: 'an answer with a file', text: 'Tea or coffee?\nTea', more: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] },
  { what: 'an answer with folders that T3 added for Droid', text: 'Tea or coffee?\nTea\n\n<workspace_folders>\n- api: /work/api\n</workspace_folders>' },
  { what: 'an answer that fits two open questions', text: 'Tea or coffee?\nTea', kept: [...ASKED, { id: 'other', asker: ORCHESTRATOR, questions: [DRINK] }], cards: 2 },
];
for (const { what, text, kept = ASKED, more, cards: count = 1 } of ORDINARY) {
  test(`${what} goes to the orchestrator, and the question stays open`, async (t) => {
    const { responses, prompt, sent, shown } = await reopened(t, kept);
    await prompt(text, more);
    await shown(count);
    assert.deepEqual([responses(), sent()], [[], [text]]);
  });
}

test('an answer to a question that was answered elsewhere meanwhile goes to the orchestrator', async (t) => {
  const { fake, responses, prompt, sent, cards } = await reopened(t, ASKED);
  fake.off(`resume ${AGENT}`);
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[], ['Tea or coffee?\nTea']]);
  assert.equal(cards.length, 0);
});

test('an answer that Droid does not take goes to the orchestrator, and the card comes back', async (t) => {
  const { fake, responses, prompt, sent, shown } = await reopened(t, ASKED);
  fake.on('respond', () => Promise.reject(new Error('could not be recorded')));
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[TEA], ['Tea or coffee?\nTea']]);
  await shown();
});

test('the same message a second time is an ordinary one', async (t) => {
  const { responses, prompt, sent } = await reopened(t, ASKED);
  await prompt('Tea or coffee?\nTea');
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[TEA], ['Tea or coffee?\nTea']]);
});

test('a question that is over no longer stands in the way of the same one from someone else', async (t) => {
  const { fake, responses, prompt, sent, shown } = await reopened(t, ASKED);
  await prompt('And?');
  await shown();
  const other = fake.ask(ORCHESTRATOR, [DRINK], 'other');
  await shown(2);
  other.withdraw();
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[TEA], ['And?']]);
});

test('an answer is still known for one after the connection to Droid was lost', async (t) => {
  const { responses, prompt, sent, shown, loseDaemon } = await reopened(t, ASKED);
  await prompt('And?');
  await shown();
  loseDaemon();
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[TEA], ['And?']]);
});

test('after Stop no message is taken for an answer', async (t) => {
  const { fake, h, sessionId, responses, prompt, sent } = await reopened(t, ASKED);
  h.onAsk(async () => ({ action: 'decline' }));
  fake.on('sessions.interrupt', () => void (fake.opened = []));
  await h.agent.request('session/close', { sessionId });
  await h.agent.request('session/resume', { sessionId, cwd: '/work' });
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual([responses(), sent()], [[], ['Tea or coffee?\nTea']]);
});

test('an answer sets nobody going while Droid may do more than the user picked', async (t) => {
  const { fake, h, sessionId, responses, prompt, sent } = await reopened(t, ASKED);
  fake.on('updateSettings', () => Promise.reject(new Error('not now')));
  await h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value: 'off' }).catch(() => {});
  await assert.rejects(prompt('Tea or coffee?\nTea'));
  assert.deepEqual([responses(), sent()], [[], []]);
});

test('an answer waits while it is unclear whether T3 stops the turn, and is not given when it does', async (t) => {
  const { fake, h, sessionId, responses, prompt, sent } = await reopened(t, OWN);
  // A pick Droid has not taken yet, so checking it before an answer can be held.
  fake.on('updateSettings', () => Promise.reject(new Error('not now')));
  await h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value: 'off' }).catch(() => {});
  fake.off('updateSettings');
  fake.calls = [];
  const opened = Promise.withResolvers<void>();
  fake.on('updateSettings', () => opened.promise);
  const prompted = prompt('Tea or coffee?\nTea').catch(() => 'taken back');
  await until(() => fake.calls.some((c) => c.name.startsWith('updateSettings')), 'the pick to be checked');
  await h.agent.notify('session/cancel', { sessionId });
  assert.equal(await prompted, 'taken back');
  opened.resolve();
  await pause(NO_MESSAGE_MS);
  assert.deepEqual([responses(), sent()], [[], []]);
});

test('a card that T3 could not show is not tried again while T3 has no turn, but in the next one', async (t) => {
  const { fake, h, sessionId, failing, prompt, early, cards, shown } = await reopened(t);
  await prompt('Go on');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  failing(true);
  const approved: Promise<unknown> = fake.handlers.get(AGENT).permissionHandler(APPROVAL);
  await until(() => early() === 1, 'the first try');
  await h.agent.notify('session/cancel', { sessionId });
  await pause(1.5 * AGAIN_MS);
  assert.equal(early(), 1);
  await prompt('Go on');
  await shown();
  cards[0]!.answer(YES);
  assert.equal(await approved, 'proceed_once');
});

test('two questions of one card are answered together, and one that was skipped says so', async (t) => {
  const kept = [{ id: 'both', asker: AGENT, questions: [DRINK, CAKE] }];
  const both = await reopened(t, kept);
  await both.prompt('Tea or coffee?\nTea, but weak\n\nCake as well?\nNo');
  assert.deepEqual(both.responses(), [{ answers: [{ index: 1, question: 'Tea or coffee?', answer: 'Tea, but weak' }, { index: 2, question: 'Cake as well?', answer: 'No' }] }]);
  const one = await reopened(t, kept);
  await one.prompt('Cake as well?\nNo');
  assert.deepEqual(one.responses(), [{ answers: [{ index: 1, question: 'Tea or coffee?', answer: 'No answer given' }, { index: 2, question: 'Cake as well?', answer: 'No' }] }]);
});

test('with a message that starts Plan, an answer goes to the orchestrator like any other', async (t) => {
  const { h, sessionId, responses, prompt, sent } = await reopened(t, OWN);
  await h.agent.request('session/set_config_option', { sessionId, configId: 'autonomy', type: 'id', value: 'plan' });
  await prompt('Tea or coffee?\nTea');
  assert.deepEqual(responses(), []);
  assert.match(String(sent()[0]), /^Tea or coffee\?\nTea/);
});

test('Stop while an answer is on its way to an agent keeps it from getting there', async (t) => {
  const { fake, h, sessionId, responses, prompt, sent } = await reopened(t, ASKED);
  h.onAsk(async () => ({ action: 'decline' }));
  const opened = Promise.withResolvers<void>();
  fake.on(`resume ${AGENT}`, () => opened.promise);
  fake.on('sessions.interrupt', () => void (fake.opened = []));
  const prompted = prompt('Tea or coffee?\nTea').catch(() => 'taken back');
  await until(() => fake.calls.some((c) => c.name === `resume ${AGENT}`), 'the agent to be opened');
  const stopped = h.agent.request('session/close', { sessionId });
  assert.equal(await prompted, 'taken back');
  opened.resolve();
  await stopped;
  assert.deepEqual([responses(), sent()], [[], []]);
});
