// Makes T3 obey when the bridge takes a request back.
import type { AnyMessage, Stream } from '@agentclientprotocol/sdk/experimental/v2';

/**
 * T3 0.1.18 ignores `$/cancel_request`, and its turn cannot end while one of our requests is open. The RPC
 * library under its ACP client does end a request on a notification of its own, so that one goes along.
 */
export function withInterrupts(stream: Stream): Stream {
  const out = stream.writable.getWriter();
  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      await out.write(message);
      if (!('method' in message) || message.method !== '$/cancel_request') return;
      await out.write({ jsonrpc: '2.0', method: '@effect/rpc/Interrupt', params: message.params } as AnyMessage);
    },
    close: () => out.close(),
    abort: (reason) => out.abort(reason),
  });
  return { readable: stream.readable, writable };
}
