import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Translator } from '../src/translate.ts';

function session() {
  const seen: any[] = [];
  const translator = new Translator({ emit: (update) => void seen.push(update) });
  const handle = (n: object) => translator.handle(n as never);
  return {
    seen,
    write: (messageId: string, textDelta: string, type = 'assistant_text_delta') => handle({ type, messageId, blockIndex: 0, textDelta }),
    message: (id: string, ...content: object[]) => handle({ type: 'create_message', message: { id, role: 'assistant', content } }),
    call: (id: string, name: string, input: object, more = {}) => handle({ type: 'tool_call', toolUse: { type: 'tool_use', id, name, input, ...more } }),
    result: (toolUseId: string) => handle({ type: 'tool_result', toolUseId, content: 'Done', isError: false }),
    retract: (messageId: string) => handle({ type: 'assistant_message_retracted', messageId }),
    /** What each row or text ends up as. */
    last: () => Object.fromEntries(seen.map((u) => [u.toolCallId ?? u.messageId, u.status ?? [u.content].flat().map((c: any) => c.text).join('')])),
  };
}

test('a message that Droid takes back disappears, complete or not, and can be written again', () => {
  const { write, message, retract, last } = session();
  write('half', 'Wro');
  write('thought', 'Hmm', 'thinking_text_delta');
  message('whole', { type: 'text', text: 'Wrong' });
  message('kept', { type: 'text', text: 'Right' });
  for (const id of ['half', 'thought', 'whole']) retract(id);
  assert.deepEqual(last(), { 'half:0': '', 'thought:0': '', 'whole:0': '', 'kept:0': 'Right' });
  message('whole', { type: 'text', text: 'Better' });
  assert.equal(last()['whole:0'], 'Better');
});

test('the calls of a message that Droid takes back end as failed, and no others do', () => {
  const { seen, message, call, result, retract, last } = session();
  const use = (id: string) => ({ type: 'tool_use', id, name: 'Execute', input: { command: 'ls' } });
  message('before', use('running'));
  message('taken', use('stored'), use('finished'));
  result('finished');
  retract('taken');
  assert.deepEqual(last(), { running: 'in_progress', stored: 'failed', finished: 'completed' });

  // Droid tells of a call while it still writes the message.
  call('new', 'Execute', { command: 'ls' });
  call('script', 'Script', { script: 'await tools.Read()' });
  call('inner', 'Execute', { command: 'ls' }, { scriptExecution: { outerToolUseId: 'background' } });
  retract('unfinished');
  result('new');
  assert.deepEqual(last(), { running: 'in_progress', stored: 'failed', finished: 'completed', new: 'failed', inner: 'in_progress' }, 'a call without a row gets none');
  assert.match(seen.findLast((u) => u.toolCallId === 'new').rawOutput.text, /took this call back/);
});
