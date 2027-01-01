// T3 sends `session/close` both when the user presses Stop and when it quits. This tells the two apart.
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentContext } from '@agentclientprotocol/sdk/experimental/v2';

/** How long the reply to T3 waits for an answer. T3 took up to 8 ms when measured, and holds up its own exit meanwhile. */
const ANSWER_MS = 500;
/** How long after the reply T3 may take to end the connection. It took 5 ms at most when measured. */
const QUIT_MS = 2000;

/**
 * Resolves once T3 shows that it stays, and never otherwise. T3 declines a form it cannot show without
 * telling the user, but answers nothing once it quits. A T3 that could show this one would show the text
 * and an empty list, until `over` takes it back.
 */
function answered(client: AgentContext, sessionId: string, over: AbortSignal): Promise<true> {
  return new Promise((resolve) => {
    client
      .request(
        'elicitation/create',
        {
          mode: 'form',
          sessionId,
          message: 'Droid Workstreams is stopping this workstream. There is nothing to answer.',
          requestedSchema: { type: 'object', properties: { nothing: { type: 'array', title: 'Stopping', items: { type: 'string', enum: ['Nothing to choose'] }, maxItems: 0 } } },
        },
        { cancellationSignal: over, stopWaitingOnCancel: true },
      )
      // A cancel is also what T3 gives everything that is open when it quits.
      .then(({ action }) => void (action !== 'cancel' && resolve(true)), () => {});
  });
}

export interface Closing {
  /** True when this is Stop for certain. Otherwise T3 has to get its reply before it shows which it is. */
  stop: Promise<boolean>;
  /** After the reply: whether it was Stop after all. When in doubt it was. */
  stopAfterAll(): Promise<boolean>;
}

/** `gone` aborts when the connection to T3 ends or this process is told to. */
export function whyClosed(client: AgentContext, sessionId: string, canAsk: boolean, gone: AbortSignal): Closing {
  const over = new AbortController();
  const stays: Promise<boolean> = canAsk ? answered(client, sessionId, AbortSignal.any([over.signal, gone])) : new Promise(() => {});
  const within = async (ms: number, otherwise: () => boolean): Promise<boolean> => {
    const timer = new AbortController();
    const signal = AbortSignal.any([timer.signal, gone]);
    try {
      return await Promise.race([stays, sleep(ms, undefined, { signal }).then(otherwise, () => false)]);
    } finally {
      timer.abort();
    }
  };
  return {
    stop: within(ANSWER_MS, () => false),
    stopAfterAll: () => within(QUIT_MS, () => true).finally(() => over.abort()),
  };
}
