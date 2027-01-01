import type { Stream } from '@agentclientprotocol/sdk/experimental/v2';

/** Names each message without its contents, which hold the user's prompts and files. */
function describe(message: any): string {
  const { id, method, params, result, error } = message;
  const about = [params?.sessionId, params?.update?.sessionUpdate, params?.configId, result?.sessionId].filter((part) => typeof part === 'string');
  const outcome = error !== undefined ? [`error ${error.code}`] : method === undefined ? ['ok'] : [];
  return [id === undefined ? undefined : `#${id}`, method, ...about, ...outcome].filter((part) => part !== undefined).join(' ');
}

/** Passes a stream through and reports every message on it. */
export function traced(stream: Stream, log: (line: string) => void): Stream {
  const tap = (direction: string) =>
    new TransformStream({
      transform(message, controller) {
        log(`${new Date().toISOString()} ${direction} ${describe(message)}`);
        controller.enqueue(message);
      },
    });
  const outgoing = tap('to T3  ');
  void outgoing.readable.pipeTo(stream.writable).catch(() => {});
  return { readable: stream.readable.pipeThrough(tap('from T3')), writable: outgoing.writable };
}
