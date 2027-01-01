import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Translator } from '../src/translate.ts';

/** One session, and what T3 is told about its compactions. */
function session(worker = false) {
  const seen: any[] = [];
  const translator = new Translator({ emit: (update) => void seen.push(update), worker, showUserMessages: true });
  return {
    seen,
    state: (newState: string) => translator.handle({ type: 'droid_working_state_changed', newState } as never),
    /** Droid stores a notice, and then says that it is done. */
    done: (summaryId: string) => {
      translator.handle({ type: 'create_message', message: notice(summaryId) } as never);
      translator.handle({ type: 'session_compacted', summaryId, visibleBoundaryMessageId: 'm' } as never);
    },
    fail: (message: string) => translator.handle({ type: 'error', message } as never),
    history: (...messages: any[]) => messages.forEach((m) => translator.message(m)),
    statuses: () => seen.map((u) => u.status),
  };
}

const notice = (summaryId: string) => ({
  id: `__internal__system-notice__compaction::${summaryId}`,
  role: 'user',
  visibility: 'both',
  content: [{ type: 'text', text: '<system-notification>The conversation was compacted.</system-notification>' }],
});

test('a compaction shows once, from its start to its end', () => {
  const { seen, state, done } = session();
  state('thinking');
  state('compacting_conversation');
  state('compacting_conversation');
  done('sum-1');
  state('thinking');
  state('idle');
  const compactionId = seen[0]?.compactionId;
  assert.deepEqual(seen, ['in_progress', 'completed'].map((status) => ({ sessionUpdate: 'compaction_update', compactionId, status })));

  state('compacting_conversation');
  done('sum-2');
  assert.equal(seen.length, 4);
  assert.notEqual(seen[2]?.compactionId, compactionId, 'the next one is another');
});

test('a compaction that fails says why, and one that is stopped does not stay open', () => {
  const { seen, state, fail, statuses } = session();
  fail('Something else went wrong');
  state('compacting_conversation');
  fail('Nothing to compact');
  state('idle');
  assert.deepEqual([statuses(), seen[1].error], [['in_progress', 'failed'], 'Nothing to compact']);
  state('compacting_conversation');
  state('idle');
  assert.deepEqual(statuses().slice(2), ['in_progress', 'cancelled']);
});

test('a compaction of an agent is a row, because T3 shows no other', () => {
  const { seen, state, done } = session(true);
  state('compacting_conversation');
  done('sum-1');
  assert.deepEqual(seen.map((u) => [u.sessionUpdate, u.title, u.status]), [
    ['tool_call_update', 'Compacting context', 'in_progress'],
    ['tool_call_update', 'Context compacted', 'completed'],
  ]);
  assert.equal(seen[0].toolCallId, seen[1].toolCallId);
});

test('history shows a compaction where it happened, and not its notice', () => {
  const { seen, history, done } = session();
  history({ id: 'q', role: 'user', content: [{ type: 'text', text: 'Before' }] }, notice('sum-1'), { id: 'r', role: 'user', content: [{ type: 'text', text: 'After' }] });
  assert.deepEqual(seen.map((u) => u.status ?? u.content[0].text), ['Before', 'completed', 'After']);
  done('sum-1');
  assert.equal(seen.length, 3, 'a late copy adds nothing');
});
