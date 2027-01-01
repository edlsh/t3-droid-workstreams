import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Translator } from '../src/translate.ts';

const image = (bytes: number, fill = 1, mediaType = 'image/png') => ({ type: 'image', source: { type: 'base64', data: Buffer.alloc(bytes, fill).toString('base64'), mediaType } });
const shown = ({ source }: ReturnType<typeof image>) => ({ type: 'image', mimeType: source.mediaType, data: source.data });
const note = (path: string, size: string, type = 'image/png') => `Read ${path}: ${type} (${size}); the file holds the bytes`;

/** What T3 gets for one session: `script` runs reads the way Droid does, with the pictures in its own result. */
function session(worker: boolean) {
  const seen: any[] = [];
  const translator = new Translator({ emit: (update) => void seen.push(update), worker });
  const use = (id: string, name: string, input: unknown, outer?: string) =>
    translator.handle({ type: 'tool_call', toolUse: { type: 'tool_use', id, name, input, ...(outer === undefined ? {} : { scriptExecution: { outerToolUseId: outer } }) } } as never);
  const result = (toolUseId: string, content: unknown, isError = false) => translator.handle({ type: 'tool_result', toolUseId, content, isError } as never);
  return {
    seen,
    use,
    result,
    script(reads: Record<string, string>, content: unknown[], isError = false) {
      use('s', 'Script', { script: 'await tools.Read()' });
      for (const [id, text] of Object.entries(reads)) {
        use(id, 'Read', { file_path: `/w/${id}.png` }, 's');
        result(id, text);
      }
      result('s', content, isError);
    },
    /** The pictures each row ends up with. */
    pictures: () => Object.fromEntries(seen.flatMap((u) => (u.rawOutput?.content ? [[u.toolCallId, u.rawOutput.content.filter((b: any) => b.type === 'image')]] : []))),
    row: (id: string) => Object.assign({}, ...seen.filter((u) => u.toolCallId === id)),
  };
}

test('a picture an agent read in a script goes into the row of that read', () => {
  const [small, large] = [image(222), image(1537, 2)];
  const agent = session(true);
  agent.script({ a: note('/w/a.png', '222 B'), b: note('/w/b.png', '1.6 KiB') }, [large, small, { type: 'text', text: 'done' }]);
  assert.deepEqual(agent.pictures(), { a: [shown(small)], b: [shown(large)] });
  assert.equal(agent.row('a').status, 'completed');

  const thread = session(false);
  thread.script({ a: note('/w/a.png', '222 B') }, [small]);
  assert.deepEqual(thread.pictures(), {}, 'T3 shows the pictures the thread itself read');
});

test('a picture never goes under the name of a file it may not be', () => {
  const [one, two] = [image(222, 1), image(222, 2)];
  const reads = { a: note('/w/a.png', '222 B'), b: note('/w/b.png', '222 B') };
  for (const pictures of [[one, two], [one]]) {
    const agent = session(true);
    agent.script(reads, pictures);
    assert.deepEqual(agent.pictures(), { 's:images': pictures.map(shown) });
  }
  const other = session(true);
  other.script({ a: note('/w/a.png', '222 B', 'image/jpeg'), b: note('/w/b.png', '223 B') }, [one]);
  assert.deepEqual(other.pictures(), { 's:images': [shown(one)] });
});

test('pictures a script got from elsewhere have a row of their own', () => {
  for (const worker of [true, false]) {
    const { script, row } = session(worker);
    script({ a: 'const a = 1;' }, [image(10, 1), image(10, 2), image(10, 1)]);
    const { title, status, rawOutput } = row('s:images');
    assert.deepEqual([title, status, rawOutput.content], ['Viewed 2 images', 'completed', [shown(image(10, 1)), shown(image(10, 2))]]);
  }
});

test('a script that failed has its pictures in its own row, once', () => {
  const agent = session(true);
  agent.script({ a: note('/w/a.png', '222 B') }, [image(222), { type: 'text', text: 'Boom' }], true);
  assert.deepEqual(agent.pictures(), { s: [shown(image(222))] });
});

test('a picture an agent read without a script shows in its row', () => {
  for (const [worker, expected] of [[true, { r: [shown(image(5))] }], [false, {}]] as const) {
    const { use, result, pictures } = session(worker);
    use('r', 'Read', { file_path: '/w/a.png' });
    result('r', [image(5)]);
    assert.deepEqual(pictures(), expected);
  }
});

test('pictures too big for the database of T3 are left out, and the row says so', () => {
  const agent = session(true);
  agent.use('shot', 'browse__screenshot', { tab: 1 });
  agent.result('shot', [image(1_600_000), image(1_400_000, 2), image(1_400_000, 3), image(1_400_000, 4), image(9, 5)]);
  const [text, ...images] = agent.row('shot').rawOutput.content;
  assert.deepEqual(images, [2, 3].map((fill) => shown(image(1_400_000, fill))).concat(shown(image(9, 5))));
  assert.equal(text.text, '(2 pictures left out: too much for one row)');

  const script = session(true);
  script.script({}, []);
  script.use('t', 'Script', { script: 'await tools.shot()' });
  script.use('i', 'browse__screenshot', { tab: 1 }, 't');
  script.result('i', 'Took it');
  script.result('t', [image(1_600_000)]);
  assert.deepEqual(script.row('t:images').rawOutput.content, [{ type: 'text', text: '(1 picture left out: too much for one row)' }]);
});

test('a picture Droid no longer keeps leaves no empty frame', () => {
  const agent = session(true);
  agent.script({ a: note('/w/a.png', '222 B') }, [{ type: 'image', source: { type: 'base64', data: '', mediaType: 'image/png' } }, image(9)]);
  assert.deepEqual([agent.pictures(), agent.row('s:images').title], [{ 's:images': [shown(image(9))] }, 'Viewed an image']);
});

test('a PDF shows its text', () => {
  const pdf = { type: 'document', source: { type: 'base64', data: 'JVBERi0=', mediaType: 'application/pdf', name: 'report.pdf', parsedData: 'Quarterly report' } };
  const { use, result, row } = session(true);
  use('r', 'Read', { file_path: '/w/report.pdf' });
  result('r', [pdf]);
  assert.equal(row('r').rawOutput.text, 'Quarterly report');
});

test('history gives the same rows as the live session did', () => {
  const live = session(true);
  live.script({ a: note('/w/a.png', '222 B') }, [image(222), image(7, 2)]);
  const seen: any[] = [];
  const again = new Translator({ emit: (update) => void seen.push(update), worker: true });
  const message = (role: string, ...content: unknown[]) => again.message({ id: `m${seen.length}${role}`, role, content } as never);
  message('assistant', { type: 'tool_use', id: 's', name: 'Script', input: { script: 'await tools.Read()' } });
  message('assistant', { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/w/a.png' }, scriptExecution: { outerToolUseId: 's' } });
  message('tool', { type: 'tool_result', toolUseId: 'a', content: note('/w/a.png', '222 B') });
  message('tool', { type: 'tool_result', toolUseId: 's', content: [image(222), image(7, 2)] });
  const final = (updates: any[]) => ['a', 's:images'].map((id) => updates.findLast((u) => u.toolCallId === id));
  assert.deepEqual(final(seen), final(live.seen));
  assert.deepEqual(final(seen).map((u) => u.rawOutput.content), [[shown(image(222))], [shown(image(7, 2))]]);
});

test('no shape a tool returns breaks the thread, and the pictures and texts in it still show', () => {
  const odd: any[] = JSON.parse('[null, 0, true, "x", [], [null], {}, {"toString": 1}]');
  const inside = odd.flatMap((value) => [
    value,
    { type: value },
    { type: 'text', text: value },
    ...['image', 'document'].flatMap((type) => [{ type, source: value }, { type, source: { type: 'text', data: value, mediaType: value, parsedData: value, name: value } }]),
    { type: 'image', source: { type: 'base64', data: 'AAAA', mediaType: value } },
  ]);
  for (const worker of [true, false]) {
    for (const name of ['Read', 'Script', 'Execute', 'browse__screenshot']) {
      const { use, result, row } = session(worker);
      use('odd', name, { command: 'ls', file_path: '/w/a' });
      result('odd', inside);
      const { rawOutput, status } = { ...row('odd'), ...row('odd:images') };
      assert.equal(status, 'completed', name);
      assert.doesNotMatch(JSON.stringify(rawOutput), /undefined|\[object/, name);
    }
    const { use, result, row } = session(worker);
    use('shot', 'browse__screenshot', {});
    result('shot', [null, { type: 'text', text: 'Took it' }, { type: 'image', source: null }, image(5)]);
    assert.deepEqual(row('shot').rawOutput.content, [{ type: 'text', text: 'Took it' }, shown(image(5))]);
  }
});

test('a message with an odd block shows the rest of it', () => {
  const seen: any[] = [];
  const translator = new Translator({ emit: (update) => void seen.push(update), showUserMessages: true });
  const odd = [null, 7, 'x', { type: 'document' }, { type: 'text', text: null }];
  translator.message({ id: 'u', role: 'user', content: [...odd, { type: 'text', text: 'Hello' }] } as never);
  translator.message({ id: 'a', role: 'assistant', content: [...odd, { type: 'thinking' }, { type: 'text', text: 'Hi' }] } as never);
  assert.deepEqual(seen.map((u) => u.content[0].text), ['[File]\nHello', 'Hi']);
});
