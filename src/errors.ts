// Which JSON-RPC error a failure becomes. T3 acts on the code: it offers sign-in, waits for a quota, or keeps the session.
import { RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { AuthenticationError, ComputeLimitExceededError, JsonRpcErrorCode, JsonRpcRequestError } from '@factory/droid-sdk';
import { DaemonError } from './daemon.ts';
import { redact } from './redact.ts';

/** Newer than the ACP SDK in use, but T3 knows it. */
export const QUOTA_EXCEEDED = -32003;
const INVALID_PARAMS = -32602;
const INTERNAL = -32603;

/** An error and what caused it, outermost first. */
function chain(error: unknown): Error[] {
  const errors: Error[] = [];
  for (let e = error; e instanceof Error && !errors.includes(e); e = e.cause) errors.push(e);
  return errors;
}

/** Does `work`, and logs it when that throws, without the message: that can quote what a session said. */
export function attempt(what: string, work: () => void): boolean {
  try {
    work();
    return true;
  } catch (error) {
    const { name, stack } = error instanceof Error ? error : new Error();
    console.error(`could not ${what}: ${name}`, stack?.split('\n').find((line) => /^ +at /.test(line))?.trim() ?? '');
    return false;
  }
}

const daemonCode = (error: unknown): number | undefined => (error instanceof JsonRpcRequestError ? error.error.code : undefined);

/** The daemon does not have the session, or has it archived. */
export const isGone = (error: unknown): boolean =>
  chain(error).some((e) => (e instanceof JsonRpcRequestError && e.isSessionNotFound) || (e as { code?: unknown }).code === 'SESSION_NOT_FOUND');

/** The pauses in ms before a failed call to the daemon is made again. */
const PAUSES = [100, 400, 1500];

/** Does `work`, and does it again when it fails in a way that can pass. A `DaemonError` comes after many tries to connect. */
export async function retry<T>(what: string, work: () => Promise<T>): Promise<T> {
  for (const pause of PAUSES) {
    try {
      return await work();
    } catch (error) {
      if (error instanceof DaemonError || error instanceof RequestError || isGone(error)) throw error;
      console.error(`could not ${what}, trying again:`, error);
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
  return work();
}

/** The daemon has the session, but nothing of it runs. */
export const isNotRunning = (error: unknown): boolean => error instanceof JsonRpcRequestError && error.isSessionNotRunning;

/** The daemon will not archive a session that still works. */
export const isBusy = (error: unknown): boolean => daemonCode(error) === JsonRpcErrorCode.CONFLICT;

/** Which reasons a turn ends for are the account's limit and not a fault. */
export const turnErrorCode = (reason: string): number => (reason === 'model_usage_exhausted' ? QUOTA_EXCEEDED : INTERNAL);

/**
 * For a message that is not sent because Plan or a level did not reach Droid; `what` it could not do and how
 * to `goOn`. Not "invalid params", which Droid says of the level and not of the message.
 */
export function rightsError(error: unknown, sessionId: string, what: string, goOn: string): RequestError {
  const mapped = requestError(error, sessionId);
  if (mapped.code !== INTERNAL && mapped.code !== INVALID_PARAMS) return mapped;
  return new RequestError(INTERNAL, `Droid could not ${what} (${mapped.message}), so your message was not sent. ${goOn}`);
}

/** For another setting the daemon said no to. T3 only logs it and sends the message, so it must not leave Droid with more rights. */
export function settingError(error: unknown, sessionId: string): RequestError {
  const mapped = requestError(error, sessionId);
  return error instanceof JsonRpcRequestError && mapped.code === INTERNAL ? new RequestError(INVALID_PARAMS, mapped.message) : mapped;
}

/** Only the connection's own sign-in instructions are safe to repeat. SDK errors can quote credentials. */
export function authError(error: unknown): RequestError | undefined {
  for (const e of chain(error)) {
    if (e instanceof DaemonError && e.reason !== 'unavailable') return RequestError.authRequired(undefined, e.message);
    if (e instanceof AuthenticationError || daemonCode(e) === JsonRpcErrorCode.AUTHENTICATION_ERROR) {
      return RequestError.authRequired(undefined, 'Droid could not authenticate. Check FACTORY_API_KEY and sign in to droid again.');
    }
  }
  return undefined;
}

/** `sessionId` is the session the request named, if any. */
export function requestError(error: unknown, sessionId?: string): RequestError {
  if (error instanceof RequestError) return error;
  const auth = authError(error);
  if (auth) return auth;
  const message = redact(error instanceof Error ? error.message : String(error));
  const errors = chain(error);
  if (errors.some((e) => e instanceof ComputeLimitExceededError || (e as { reason?: unknown }).reason === 'compute_limit_exceeded')) return new RequestError(QUOTA_EXCEEDED, message);
  if (sessionId !== undefined && isGone(error)) return RequestError.sessionNotFound(sessionId);
  return new RequestError(errors.some((e) => daemonCode(e) === JsonRpcErrorCode.INVALID_PARAMS) ? INVALID_PARAMS : INTERNAL, message);
}
