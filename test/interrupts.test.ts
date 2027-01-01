import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withInterrupts } from '../src/interrupts.ts';

test('T3 gets the standard cancel and the one it obeys', async () => {
  const sent: any[] = [];
  const stream = withInterrupts({ readable: new ReadableStream(), writable: new WritableStream({ write: (message) => void sent.push(message) }) });
  const writer = stream.writable.getWriter();
  await writer.write({ jsonrpc: '2.0', id: 1, method: 'elicitation/create', params: {} });
  await writer.write({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 1 } });
  assert.deepEqual(sent.map((m) => [m.method, m.params.requestId]), [['elicitation/create', undefined], ['$/cancel_request', 1], ['@effect/rpc/Interrupt', 1]]);
});
