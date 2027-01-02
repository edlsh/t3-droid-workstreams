// Connects to the local `droid daemon`, starting it when nothing listens.
import { execFile, spawn } from 'node:child_process';
import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect as dial } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { AuthenticationError, connectToDaemon } from '@factory/droid-sdk/node';
import { redact } from './redact.ts';

export type Droid = Awaited<ReturnType<typeof connectToDaemon>>;

/**
 * Only the user can fix the first three: `no-key` and `key-refused` in T3's provider settings, and `signed-out`,
 * where the key may be fine, in droid itself. `unavailable` is everything else.
 */
export type DaemonFailure = 'no-key' | 'key-refused' | 'signed-out' | 'unavailable';

/** Why there is no connection. The message is written for the user and complete on its own. */
export class DaemonError extends Error {
  override readonly name = 'DaemonError';
  readonly reason: DaemonFailure;

  constructor(reason: DaemonFailure, message: string, cause?: unknown) {
    super(message, { cause });
    this.reason = reason;
  }
}

export interface DaemonOptions {
  apiKey: string;
  port: number;
  /** Needed only when the daemon has to be started. */
  droidPath: string | undefined;
  logDir: string;
  /** How long to keep trying, in ms. */
  patience?: number;
  /**
   * Called once if the connection ends without `disconnect()`. Every session handle is detached by then
   * and the `Droid` stays dead, so call `connect` again and resume the sessions. Without this, the SDK
   * reconnects a few times by itself, but the sessions stay detached.
   */
  onLost?: ((error: DaemonError) => void) | undefined;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** The `droid` to run: the one the user names, else the usual install, else the first on PATH. */
export function findDroid(env: NodeJS.ProcessEnv): string | undefined {
  const named = env.DROID_WS_DROID?.trim() ?? '';
  if (named.includes('/')) return named;
  const usual = named === '' ? [join(homedir(), '.local', 'bin')] : [];
  // An empty or relative PATH entry means the current folder, and T3 starts this in the user's project.
  const dirs = [...usual, ...(env.PATH ?? '').split(delimiter)].filter(isAbsolute);
  return dirs.map((dir) => join(dir, named || 'droid')).find(isExecutable);
}

export function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return isAbsolute(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A dial to this machine that gets no answer means a listener too busy to take it, so that counts as listening. */
export const listening = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = dial({ host: '127.0.0.1', port });
    const done = (up: boolean) => {
      socket.destroy();
      resolve(up);
    };
    socket.once('connect', () => done(true)).once('error', () => done(false)).setTimeout(2000, () => done(true));
  });

/**
 * The daemon passes its environment on to every agent's shell, so it gets what a login session has
 * and none of the keys that T3 or the launcher may hold. Droid tells agents to run `droid space`, so PATH
 * must have the folder of `droid`. It goes last, to override nothing the user put there.
 */
export function daemonEnv(env: NodeJS.ProcessEnv, droidPath: string): NodeJS.ProcessEnv {
  const shared =
    /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_\w+|TZ|SSH_AUTH_SOCK|XDG_\w+|__CF_USER_TEXT_ENCODING|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|http_proxy|https_proxy|no_proxy|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|DBUS_SESSION_BUS_ADDRESS)$/;
  const passed = Object.fromEntries(Object.entries(env).filter(([name]) => shared.test(name)));
  const dir = dirname(droidPath);
  if (passed.PATH && !passed.PATH.split(delimiter).includes(dir)) passed.PATH += delimiter + dir;
  return passed;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * T3 runs one bridge per thread, and several may find no daemon at once. Whoever creates this file starts it.
 * It names the bridge, then the daemon, so that the daemon is not started twice if T3 ends the bridge meanwhile.
 */
function claim(lock: string): boolean {
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  try {
    const pid = Number(readFileSync(lock, 'utf8'));
    const abandoned = Date.now() - statSync(lock).mtimeMs > 60_000 || (pid !== 0 && !isAlive(pid));
    if (abandoned) rmSync(lock, { force: true });
  } catch {
    // Its owner just removed it.
  }
  return false;
}

/** Whether the claim still names `pid`: after a minute another bridge may have taken it over, as when the machine slept. */
function isClaimedBy(lock: string, pid: number): boolean {
  try {
    return readFileSync(lock, 'utf8') === String(pid);
  } catch {
    return false;
  }
}

/** On Linux, T3 ends everything in a bridge's systemd scope along with the bridge, so the daemon gets a scope of its own. */
async function ownScope(env: NodeJS.ProcessEnv): Promise<string[]> {
  if (process.platform !== 'linux') return [];
  const scope = ['systemd-run', '--user', '--scope', '--quiet', '--collect', '--no-ask-password', '--'];
  const works = await new Promise((resolve) => execFile(scope[0]!, [...scope.slice(1), 'true'], { env, timeout: 5000 }, (error) => resolve(error === null)));
  return works ? scope : [];
}

/** Starts the daemon in the background and returns its process id. */
async function launch(droidPath: string, port: number, log: string): Promise<number> {
  const env = daemonEnv(process.env, droidPath);
  const command = [...(await ownScope(env)), droidPath, 'daemon', '--port', String(port)];
  // The shell exits at once, so the daemon belongs to launchd or init and outlives T3 and this bridge.
  const shell = spawn('/bin/sh', ['-c', 'nohup "$@" >>"$0" 2>&1 </dev/null & echo $!', log, ...command], {
    cwd: homedir(),
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env,
  });
  const failed = new Promise<never>((_, reject) => shell.once('error', reject));
  return Number(await Promise.race([text(shell.stdout), failed]));
}

const UNWRITABLE = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOTDIR']);

/** A state folder that cannot be written needs to say how to move it, without changing other start errors. */
function stateStep<T>(logDir: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof DaemonError || !UNWRITABLE.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
    throw new DaemonError('unavailable', `Cannot write to ${logDir}. Check its permissions, or set XDG_STATE_HOME to a folder you can write to.`, error);
  }
}

/** Starts the daemon and waits until it listens, unless another bridge is already doing that. */
async function startDaemon({ apiKey, port, droidPath, logDir }: DaemonOptions, deadline: number): Promise<void> {
  stateStep(logDir, () => mkdirSync(logDir, { recursive: true, mode: 0o700 }));
  const lock = join(logDir, `daemon-${port}.lock`);
  if (!stateStep(logDir, () => claim(lock))) return;
  let owner = process.pid;
  try {
    // Another bridge may have finished starting it just before the claim.
    if (await listening(port)) return;
    if (droidPath === undefined) {
      throw new DaemonError('unavailable', 'The droid command was not found. Install it (https://docs.factory.com/droid-cli/quickstart), or set DROID_WS_DROID to its full path.');
    }
    if (!isExecutable(droidPath)) throw new DaemonError('unavailable', `${droidPath} is not a program that can be run. Set DROID_WS_DROID to the full path of droid.`);

    const log = join(logDir, 'daemon.log');
    const before = stateStep(logDir, () => {
      if ((statSync(log, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) renameSync(log, `${log}.1`);
      closeSync(openSync(log, 'a', 0o600));
      return statSync(log).size;
    });

    console.error(`starting droid daemon on port ${port}`);
    const pid = await launch(droidPath, port, log);
    if (isClaimedBy(lock, owner)) {
      writeFileSync(lock, String(pid));
      owner = pid;
    }
    while (!(await listening(port))) {
      if (!isAlive(pid)) {
        // A launcher may leave the daemon running and exit.
        await sleep(500);
        if (await listening(port)) return;
        // Hidden before the cut: what is left of a key cut in half no longer looks like one.
        const said = redact(readFileSync(log).subarray(before).toString(), apiKey).trim().slice(-300);
        throw new DaemonError('unavailable', `The droid daemon stopped while starting${said === '' ? '' : `: ${said}`}\nIts log is ${log}`);
      }
      if (Date.now() > deadline) throw new DaemonError('unavailable', `The droid daemon did not start in time. Its log is ${log}`);
      await sleep(200);
    }
  } finally {
    if (isClaimedBy(lock, owner)) rmSync(lock, { force: true });
  }
}

const SIGN_IN = 'Run droid in a terminal and sign in with the account the key belongs to. If it does not ask you to, type /login there.';

/** The daemon gives a reason when the key itself is wrong, and none when it has no login of its own to compare the key with. */
const isSignedOut = (error: unknown): boolean =>
  error instanceof AuthenticationError && (error.metadata as { data?: { reason?: string } } | undefined)?.data?.reason === undefined;

function daemonError(error: unknown, { apiKey, port }: DaemonOptions): DaemonError {
  const message = redact(error instanceof Error ? error.message : String(error), apiKey);
  if (error instanceof DaemonError) return new DaemonError(error.reason, message, error.cause);
  const needed = (error as { metadata?: { minimumDroidVersion?: string } }).metadata?.minimumDroidVersion;
  if (needed !== undefined) {
    return new DaemonError('unavailable', `The droid daemon on port ${port} is too old: this needs droid ${needed} or newer. Update droid, then stop that daemon. A new one starts by itself.`, error);
  }
  if (isSignedOut(error)) {
    return new DaemonError('signed-out', `Droid is not signed in on this machine, and without that it refuses every FACTORY_API_KEY. ${SIGN_IN}`);
  }
  // A key of another user or organization than the daemon's is refused too, but not as an AuthenticationError.
  const reason = (error as { reason?: string }).reason;
  // T3 shows sign-in errors verbatim. The daemon can quote credentials in both the message and the cause.
  if (reason === 'identity_mismatch') return new DaemonError('key-refused', 'Droid refused FACTORY_API_KEY. Check that the key and droid use the same account and organization.');
  if (error instanceof AuthenticationError || reason === 'no_token' || reason === 'auth_rejected') {
    return new DaemonError('key-refused', 'Droid refused FACTORY_API_KEY (Authentication failed).');
  }
  return new DaemonError('unavailable', message, error);
}

async function attach({ apiKey, port, onLost }: DaemonOptions): Promise<Droid> {
  const droid = await connectToDaemon({ url: `ws://127.0.0.1:${port}`, auth: { apiKey } });
  if (onLost === undefined) return droid;
  // The SDK has no public event for this. Its version is pinned, and a test covers it.
  const { controller } = droid as unknown as { controller: { once(event: 'disconnected', listener: () => void): void } };
  controller.once('disconnected', () => {
    // Left alone, the SDK would reconnect, but to a connection with no sessions on it. It is still handling the close here.
    queueMicrotask(() => {
      droid.disconnect();
      onLost(new DaemonError('unavailable', 'The connection to the droid daemon was lost.'));
    });
  });
  return droid;
}

/** Whether something took the connection and then turned down the WebSocket, which a droid daemon never does. */
const isForeign = (error: unknown): boolean => {
  const { reason, cause } = error as { reason?: string; cause?: { timeoutMs?: number } };
  return reason === 'daemon_unreachable' && cause !== undefined && cause.timeoutMs === undefined;
};

async function establish(options: DaemonOptions): Promise<Droid> {
  const { port } = options;
  const deadline = Date.now() + (options.patience ?? 40_000);
  let starting = false;
  let foreign = 0;
  for (;;) {
    if (!(await listening(port))) {
      if (Date.now() > deadline) throw new DaemonError('unavailable', `The droid daemon did not start in time. Its log is ${join(options.logDir, 'daemon.log')}`);
      starting = true;
      await startDaemon(options, deadline);
      await sleep(200);
      continue;
    }
    try {
      return await attach(options);
    } catch (error) {
      if (isForeign(error) && !starting && ++foreign === 3) {
        throw new DaemonError('unavailable', `Port ${port} is used by something that is not a droid daemon. Set DROID_WS_PORT to a free port.`, error);
      }
      // A busy daemon can miss the SDK's 5 s connection limit, which it reports as retryable.
      if ((error as { retryable?: boolean }).retryable !== true) throw error;
      if (Date.now() > deadline && (error as { reason?: string }).reason === 'relay_gateway_error') {
        throw new DaemonError('unavailable', `Droid could not check FACTORY_API_KEY with Factory. Check the internet connection and try again. If that does not help, sign in to droid again. ${SIGN_IN}`, error);
      }
      if (Date.now() > deadline) throw new DaemonError('unavailable', `What listens on port ${port} does not answer. If it is a droid daemon, stop it and a new one starts by itself.`, error);
      await sleep(500);
    }
  }
}

/** Rejects with a `DaemonError`, whatever went wrong. */
export async function connect(options: DaemonOptions): Promise<Droid> {
  if (options.apiKey === '') throw new DaemonError('no-key', "FACTORY_API_KEY is not set. Add it to this provider's environment variables in T3 Code's settings.");
  try {
    return await establish(options);
  } catch (error) {
    throw daemonError(error, options);
  }
}
