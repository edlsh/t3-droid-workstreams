import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Translator } from '../src/translate.ts';

/** One session on a clock the test moves, with the updates T3 gets after the row of a command. */
function running(t: TestContext, worker = false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const seen: any[] = [];
  const translator = new Translator({ emit: (update) => void seen.push(update), worker });
  const tool = (id: string, name: string, input: unknown) => translator.handle({ type: 'tool_call', toolUse: { type: 'tool_use', id, name, input } } as never);
  tool('run', 'Execute', { command: 'bun test' });
  seen.length = 0;
  return {
    seen,
    tool,
    print: (fullOutput?: string, toolUseId = 'run') => translator.handle({ type: 'tool_progress_update', toolUseId, toolName: 'Execute', update: { type: 'status', text: '', fullOutput } } as never),
    finish: (printed = 'one\ntwo', toolUseId = 'run', code = 0) =>
      translator.handle({ type: 'tool_result', toolUseId, isError: code !== 0, content: `${printed}\n\n\n[Process exited with code ${code}]` } as never),
    pass: (ms: number) => t.mock.timers.tick(ms),
  };
}

const output = (text: string) => ({ sessionUpdate: 'tool_call_update', toolCallId: 'run', content: [{ type: 'content', content: { type: 'text', text } }] });

test('a command shows what it prints while it runs, at most once a second', (t) => {
  const { seen, print, pass } = running(t);
  print();
  print('one\n');
  pass(500);
  print('one\ntwo\n');
  pass(499);
  assert.deepEqual(seen, []);
  pass(1);
  assert.deepEqual(seen, [output('one\ntwo\n')]);
  print('one\ntwo\n');
  pass(5000);
  assert.equal(seen.length, 1, 'nothing new was printed');
  print('one\ntwo\nthree\n');
  pass(1000);
  assert.deepEqual(seen.slice(1), [output('one\ntwo\nthree\n')]);
});

test('nothing follows the result of a command', (t) => {
  const { seen, print, finish, tool, pass } = running(t);
  print('one\n');
  pass(1000);
  print('one\ntwo\n');
  finish();
  print('one\ntwo\n');
  tool('run', 'Execute', { command: 'bun test' });
  print('one\ntwo\n');
  pass(60_000);
  assert.deepEqual(seen[0], output('one\n'));
  assert.deepEqual(seen.slice(1).map((u) => [u.status, u.rawOutput.text]), [['completed', 'one\ntwo']]);
});

test('a command that prints for an hour stays small in the database of T3', (t) => {
  const { seen, print, pass } = running(t);
  for (let second = 0; second < 3600; second++) {
    print(`${'x'.repeat(20_000)}${second}`);
    pass(1000);
  }
  assert.ok(seen.length > 360 && seen.length < 450, `${seen.length} updates`);
  assert.equal(Math.max(...seen.map((u) => u.content[0].content.text.length)), 8192);
  assert.match(seen.at(-1).content[0].content.text, /x35\d\d$/, 'the end is what matters');
});

test('the output of an agent comes without colors and overwritten lines, which T3 would show as they are', (t) => {
  const printed = '\u001b[31mred\u001b[0m\r\n10%\r55%\r100%\nend';
  const agent = running(t, true);
  agent.print(printed);
  agent.pass(1999);
  assert.deepEqual(agent.seen, []);
  agent.pass(1);
  assert.deepEqual(agent.seen, [output('red\n100%\nend')]);
  agent.finish(printed);
  agent.tool('failed', 'Execute', { command: 'bun test' });
  agent.finish(`Error: Command failed (exit code: 1)\n${printed}`, 'failed', 1);
  const results = (agent.seen as any[]).filter((u) => u.rawOutput !== undefined);
  assert.deepEqual(results.map((u) => [u.status, u.rawOutput.text]), [['completed', 'red\n100%\nend'], ['failed', 'red\n100%\nend']]);
});

test('output of a call without a row makes none', (t) => {
  const { seen, print, tool, pass } = running(t);
  tool('early', 'Execute', {});
  print('one\n', 'early');
  print('one\n', 'unknown');
  pass(10_000);
  assert.equal(seen.length, 0);
  tool('early', 'Execute', { command: 'bun test' });
  print('one\n', 'early');
  pass(1000);
  assert.deepEqual(seen.map((u) => [u.toolCallId, u.title === undefined]), [['early', false], ['early', true]], 'the row comes first');
});

test('progress that is no text is passed over', (t) => {
  const { seen, print, pass } = running(t);
  for (const odd of JSON.parse('[null, 0, 7, true, [], [null], {}, {"toString": 1}]')) {
    print(odd);
    pass(1000);
  }
  assert.deepEqual(seen, []);
  print('one\n');
  pass(1000);
  assert.deepEqual(seen, [output('one\n')]);
});
