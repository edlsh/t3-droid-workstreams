import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { forT3 } from '../src/markdown.ts';
import { Translator } from '../src/translate.ts';
import { AGENT, openThread, ORCHESTRATOR, recording, temporaryDir, until } from './fake.ts';

const folder = () => '/Users/x y/docs (1)';
const DOCS = '/Users/x%20y/docs%20%281%29';

test('links and pictures of the shared folder point to the files on this machine', () => {
  for (const [written, shown] of [
    ['[plan](document://plan/a.md#how)', `[plan](${DOCS}/plan/a.md#how)`],
    ['![Pic](document:///pics/b%20c.png)', `![Pic](${DOCS}/pics/b%20c.png)`],
    ['[s](<document://my dir/a.md>)', `[s](<${DOCS}/my dir/a.md>)`],
    ['[r][1]\n\n[1]: document://ref.md', `[r][1]\n\n[1]: ${DOCS}/ref.md`],
    ['<img src="document://p.png" alt="P">', `<img src="${DOCS}/p.png" alt="P">`],
    ['The scheme is document://path', 'The scheme is document://path'],
  ] as const) assert.equal(forT3(written, folder), shown);
});

test('a video becomes an image, which T3 plays when the file is a video', () => {
  for (const [written, shown] of [
    ['<video src="/e/flow.mp4" session="1" label="The flow"></video>', '<img src="/e/flow.mp4" alt="The flow">'],
    ['a <video src=\'/e/f.webm\' label=\'Says "hi"\'/> b', 'a <img src="/e/f.webm" alt="Says &quot;hi&quot;"> b'],
    ['<video controls\n  src="document://e/f.mp4">\n</video>', `<img src="${DOCS}/e/f.mp4" alt="Video">`],
    ['<video>\n<source src="/e/f.mp4" type="video/mp4">\n<source src="/e/f.webm">\n</video>', '<img src="/e/f.mp4" alt="Video">'],
    ['The <video> tag', 'The <video> tag'],
  ] as const) assert.equal(forT3(written, folder), shown);
});

test('text after a video stays, also when its end is missing or is only mentioned', () => {
  for (const [written, shown] of [
    ['<video src="/a.mp4">\n\nIMPORTANT RESULT\n\nClose it with `</video>`. End.', '<img src="/a.mp4" alt="Video">\n\nIMPORTANT RESULT\n\nClose it with `</video>`. End.'],
    ['<video src="/a.mp4"> one <video src="/b.mp4"></video> two', '<img src="/a.mp4" alt="Video"> one <img src="/b.mp4" alt="Video"> two'],
    ['<video src="/a.mp4">No player</video> done', '<img src="/a.mp4" alt="Video">No player</video> done'],
  ] as const) assert.equal(forT3(written, folder), shown);
});

test('quoted greater-than signs stay in the video label, including on a source-based video', () => {
  assert.equal(forT3('See <video label="A > B"><source src="/a.mp4"></video> now', folder), 'See <img src="/a.mp4" alt="A > B"> now');
});

test('only an actual src attribute supplies the video file', () => {
  assert.equal(forT3(`<video data-src="/wrong.mp4" title='src="/also-wrong.mp4"' src="/right.mp4"></video>`, folder), '<img src="/right.mp4" alt="src=&quot;/also-wrong.mp4&quot;">');
});

test('code stays as it was written', () => {
  for (const code of [
    '`[a](document://a.md)`',
    '``<video src="/a.mp4"> ` </video>``',
    '```md\n[a](document://a.md)\n```',
    '~~~\n<video src="/a.mp4"></video>\n```\n[a](document://a.md)\n~~~',
    '- item\n  ```\n  [a](document://a.md)\n  ```',
    '```\n[a](document://a.md)',
  ]) assert.equal(forT3(`${code}`, folder), code);
  assert.equal(forT3('`x` [a](document://a.md) ```\n', folder), `\`x\` [a](${DOCS}/a.md) \`\`\`\n`);
});

test('without the folder a link stays as it is, and a video still plays', () => {
  assert.equal(forT3('[a](document://a.md) <video src="/f.mp4"></video>', () => undefined), '[a](document://a.md) <img src="/f.mp4" alt="Video">');
});

test('a line with a fence and more text does not end a code example', () => {
  const code = '~~~md\n~~~js\n[a](document://a.md)\n~~~~  ';
  assert.equal(forT3(`${code}\n[b](document://b.md)`, folder), `${code}\n[b](${DOCS}/b.md)`);
});

test('a reply that streams in shows each link once it is whole, and ends up the same', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  const docs = temporaryDir();
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { sharedFolderPath: docs } });
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');

  const written = 'See [plan](document://plan/a.md) and 1 < 2:\n\n<video src="/e/f.mp4" label="F"></video>\n\n<video>\n  <source src="/e/g.mp4" type="video/mp4">\n</video>\n\n`document://x` ends <b>here</b> [x](';
  const shown = `See [plan](${docs}/plan/a.md) and 1 < 2:\n\n<img src="/e/f.mp4" alt="F">\n\n<img src="/e/g.mp4" alt="Video">\n\n\`document://x\` ends <b>here</b> [x](`;
  const sessions = [[ORCHESTRATOR, sessionId], [AGENT, AGENT]] as const;
  for (const [from, to] of sessions) {
    for (const size of [1, 7, written.length]) {
      const messageId = `${to}-${size}`;
      for (let at = 0; at < written.length; at += size) fake.send(from, { type: 'assistant_text_delta', messageId, blockIndex: 0, textDelta: written.slice(at, at + size) });
      fake.send(from, { type: 'assistant_text_complete', messageId, blockIndex: 0 });
      const text = () => h.of(to, 'agent_message_chunk').filter((u) => u.messageId === `${messageId}:0`).map((u: any) => u.content.text).join('');
      await until(() => text() === shown, `the text in pieces of ${size}, not ${JSON.stringify(text())}`);
      fake.send(from, { type: 'create_message', message: { id: messageId, role: 'assistant', content: [{ type: 'text', text: written }] } });
    }
  }
  fake.send(ORCHESTRATOR, { type: 'create_message', message: { id: 'last', role: 'assistant', content: [{ type: 'text', text: 'End' }] } });
  await until(() => h.texts(sessionId).includes('End'), 'the last message');
  assert.deepEqual(h.seen.filter((s) => s.update.sessionUpdate === 'agent_message').map((s) => s.update.messageId), ['last:0'], 'no text is sent a second time');
});

/** One reply, and what T3 shows of it. */
function reply(docs: () => string | undefined = () => '/docs') {
  const seen: any[] = [];
  const translator = new Translator({ emit: (update) => void seen.push(update), docs });
  const handle = (n: object) => translator.handle(n as never);
  return {
    seen,
    write: (text: string) => text.match(/[^]{1,5}/g)!.forEach((textDelta) => handle({ type: 'assistant_text_delta', messageId: 'm', blockIndex: 0, textDelta })),
    complete: () => handle({ type: 'assistant_text_complete', messageId: 'm', blockIndex: 0 }),
    whole: (text: string) => handle({ type: 'create_message', message: { id: 'm', role: 'assistant', content: [{ type: 'text', text }] } }),
    shown: () => seen.reduce((all, u) => (u.sessionUpdate === 'agent_message_chunk' ? all + u.content.text : u.content.map((c: any) => c.text).join('\n')), ''),
  };
}

test('a reply streams on after a link that turns out to be code', () => {
  for (const text of [
    'Look <video src="/a.mp4">No player</video> done. THE ANSWER IS 42.',
    'See `[a](document://a.md)` here. THE ANSWER IS 42.',
    'The key ` is odd. See [a](document://a.md) and `x`. THE ANSWER IS 42.',
  ]) {
    const { write, complete, whole, shown, seen } = reply();
    write(text);
    assert.match(shown(), /THE ANSWER IS 42\.$/);
    complete();
    assert.equal(shown(), forT3(text, () => '/docs'));
    const before = seen.length;
    whole(text);
    assert.equal(seen.length, before, 'the complete message adds nothing');
  }
});

test('a reply keeps its first lines when a later one changes', () => {
  for (const text of [
    'First line.\n\nThe key ` is odd. See [a](document://a.md) and `x`. End.',
    'First line.\nIn code: `[a](document://a.md)\nand on`. End.',
    'First line.\n```\n[a](document://a.md)\n\n[b](document://b.md)\n```\nEnd.',
  ]) {
    const { write, complete, shown } = reply();
    write(text);
    const streamed = shown();
    complete();
    assert.deepEqual([streamed, shown()], [forT3(text, () => '/docs'), forT3(text, () => '/docs')]);
  }
});

test('a long reply does not get slower with every line', () => {
  const { write, shown } = reply();
  const text = `See [a](document://a.md).\n${'One more line of a long answer.\n'.repeat(6000)}`;
  const start = performance.now();
  write(text);
  const took = performance.now() - start;
  assert.equal(shown(), forT3(text, () => '/docs'));
  // Milliseconds, or more than ten seconds when each piece goes through all of the text.
  assert.ok(took < 2000, `${Math.round(took)} ms`);
});

test('a folder that Droid makes while it writes gives every link its target', () => {
  let docs: string | undefined;
  const { write, complete, shown } = reply(() => docs);
  write('See [a](document://a.md). ');
  docs = '/docs';
  write('And [b](document://b.md). End.');
  complete();
  assert.equal(shown(), 'See [a](/docs/a.md). And [b](/docs/b.md). End.');
});

test('a reply that Stop cuts short keeps its last words, before the turn ends', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  await fake.play(0, recording.findIndex((l) => l.who === 'orch' && l.n.requestId !== undefined) + 1);
  fake.working(ORCHESTRATOR, true);
  fake.send(ORCHESTRATOR, { type: 'assistant_text_delta', messageId: 'm', blockIndex: 0, textDelta: 'Done: [the plan](https://example.com/pl' });
  fake.send(ORCHESTRATOR, { type: 'agent_turn_completed', reason: 'cancelled', turnId: 't' });
  fake.working(ORCHESTRATOR, false);
  await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', 'the end of the turn');
  assert.deepEqual(h.texts(sessionId), ['Done: [the plan](https://example.com/pl']);
  assert.equal(h.of(sessionId).at(-1)?.sessionUpdate, 'state_update');
});

test('a cancelled reply does not take the next review when the shared folder appears', async () => {
  const { fake, h, sessionId } = await openThread();
  const send = (n: object) => fake.send(ORCHESTRATOR, n);
  const finish = async (reason: string, turnId: string) => {
    send({ type: 'agent_turn_completed', reason, turnId });
    fake.working(ORCHESTRATOR, false);
    await until(() => h.of(sessionId, 'state_update').at(-1)?.state === 'idle', `end of ${turnId}`);
  };
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();
  fake.working(ORCHESTRATOR, true);
  const old = 'See [old](document://old.md)';
  send({ type: 'assistant_text_delta', messageId: 'old', blockIndex: 0, textDelta: old });
  await finish('cancelled', 'first');
  await h.prompt(sessionId, 'Continue');
  fake.takePrompt();
  fake.working(ORCHESTRATOR, true);
  send({ type: 'settings_updated', settings: { sharedFolderPath: temporaryDir() } });
  send({ type: 'attention_requests_changed', requests: [{ requestId: 'r', path: 'new.md', note: 'Check this', heading: null, requestedAt: 0 }] });
  send({ type: 'create_message', message: { id: 'new', role: 'assistant', content: [{ type: 'text', text: 'Ready.' }] } });
  await finish('completed', 'second');
  assert.equal(h.texts(sessionId)[0], old);
  assert.match(h.texts(sessionId)[1]!, /^Ready\.\n\n\*\*To review:\*\* \[new\.md\]/);
  send({ type: 'create_message', message: { id: 'old', role: 'assistant', content: [{ type: 'text', text: 'Corrected.' }] } });
  await until(() => h.texts(sessionId)[0] === 'Corrected.', 'the late stored message');
});

test('a long text arrives in pieces that T3 does not cut, and without a break between them', () => {
  // T3 keeps 65,536 characters of each piece, and counts an emoji as two.
  for (const text of ['x'.repeat(70_000), `a${'🎬'.repeat(70_000)}`]) {
    const { whole, shown, seen } = reply();
    whole(text);
    assert.equal(shown(), text);
    const pieces = seen.flatMap((u) => (Array.isArray(u.content) ? u.content : [u.content]).map((c: any) => c.text));
    for (const piece of pieces) assert.ok(piece.length <= 65_536 && piece.isWellFormed(), `a piece of ${piece.length}`);
  }
});

test('links are left alone until Droid has made the folder', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { sharedFolderPath: join(temporaryDir(), 'missing') } });
  fake.send(ORCHESTRATOR, { type: 'create_message', message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: '[a](document://a.md)' }] } });
  await until(() => h.texts(sessionId).length === 1, 'the message');
  assert.deepEqual(h.texts(sessionId), ['[a](document://a.md)']);
});
