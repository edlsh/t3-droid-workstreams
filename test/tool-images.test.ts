import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolCalls, type ToolHooks } from '../src/tools.ts';

const PICTURE = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgo=' };

/** The last update of one finished call. */
function finished(name: string, input: Record<string, unknown>, result: unknown, hooks: Partial<ToolHooks> = {}): any {
  const seen: any[] = [];
  const calls = new ToolCalls({ emit: (update) => void seen.push(update), ...hooks }, () => undefined, () => {});
  calls.use({ type: 'tool_use', id: 'c1', name, input } as never, true);
  calls.result('c1', result, false);
  return seen.at(-1);
}

test('pictures a client finds for a call go into its row, once per finished call', () => {
  const asked: unknown[] = [];
  const images: ToolHooks['images'] = (call, content) => (asked.push([call, content]), [PICTURE]);
  const shot = finished('browse__screenshot', { tab: 1 }, 'Took a picture', { images });
  assert.deepEqual(shot.rawOutput, {
    content: [{ type: 'text', text: 'Took a picture' }, PICTURE],
    _meta: { droid: { v: 1, tool: 'browse__screenshot' } },
  });
  assert.deepEqual(asked, [[{ id: 'c1', name: 'browse__screenshot', input: { tab: 1 } }, 'Took a picture']]);
});

test('a picture an agent read shows without text, under a path T3 can preview', () => {
  const note = 'Read /w/shot.png: image/png (222 B); the file holds the bytes';
  const read = finished('Read', { file_path: '/w/shot.png' }, note, { images: () => [PICTURE] });
  assert.deepEqual(read.rawOutput, { content: [PICTURE], _meta: { droid: { v: 1, tool: 'Read' } } });
  assert.deepEqual([read.kind, read.locations], ['read', [{ path: '/w/shot.png' }]]);
});

test('without pictures a row is what it was', () => {
  const plain = finished('FetchUrl', { url: 'https://example.com/a' }, 'A page');
  assert.deepEqual(finished('FetchUrl', { url: 'https://example.com/a' }, 'A page', { images: () => [] }), plain);
  assert.deepEqual(plain.rawOutput, { type: 'text', text: 'A page', _meta: { droid: { v: 1, tool: 'FetchUrl' } } });
  const note = 'Read /w/a.ts: lines 1-2 (2 lines, 14 B); the file holds the bytes';
  assert.equal(finished('Read', { file_path: '/w/a.ts' }, note).rawOutput, undefined, 'the note is no line of the file');
});
