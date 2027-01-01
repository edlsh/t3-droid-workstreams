// A `droid` for tests: a real executable that speaks just enough of the daemon's protocol for the real SDK.
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const KEY = 'fk-test-0123456789abcdef';

export interface StubOptions {
  /** One line per started daemon: its process id. The PATH of the last one is in the same place, with `.path` added. */
  starts: string;
  /** How long it takes to listen, in ms. */
  slow?: number;
  /** What it prints before exiting instead of listening. */
  broken?: string;
  /** Behaves as on a machine where nobody signed in to droid: it refuses a valid key too, without a reason. */
  signedOut?: boolean;
  /** Behaves as without an internet connection. */
  offline?: boolean;
  modelAuthFailure?: string;
}

const MODELS = [
  { id: 'big', modelId: 'big', displayName: 'Big', shortDisplayName: 'Big', modelProvider: 'factory', supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low', isCustom: false },
  { id: 'gone', modelId: 'gone', displayName: 'Gone', shortDisplayName: 'Gone', modelProvider: 'factory', supportedReasoningEfforts: ['none'], defaultReasoningEffort: 'none', isCustom: false, disabled: true, disabledReason: 'Turned off by your organization' },
];

/** What every session of the stub waits for. */
export const REVIEW = { requestId: 'call_1', path: 'plan.md', heading: { slug: 'top', text: 'Top' }, note: 'Please check', requestedAt: 1 };

/** What the stub executable runs. */
export function run(options: StubOptions): void {
  const args = process.argv.slice(2);
  if (args[0] === '--version') return void process.stdout.write('9.9.9\n');
  appendFileSync(options.starts, `${process.pid}\n`);
  writeFileSync(`${options.starts}.path`, process.env.PATH ?? '');
  if (options.broken !== undefined) {
    process.stderr.write(`${options.broken}\n`);
    process.exit(3);
  }
  const port = Number(args[args.indexOf('--port') + 1]);
  // The SDK's own WebSocket library, wherever the package manager put it.
  const { WebSocketServer } = createRequire(import.meta.resolve('@factory/droid-sdk/node'))('ws');
  setTimeout(() => {
    const server = new WebSocketServer({ host: '127.0.0.1', port });
    server.on('error', (error: Error) => {
      process.stderr.write(`${error.message}\n`);
      process.exit(4);
    });
    server.on('connection', (socket: any) =>
      socket.on('message', (data: unknown) => {
        const { id, method, params } = JSON.parse(String(data));
        const reply = (body: object) => socket.send(JSON.stringify({ jsonrpc: '2.0', factoryApiVersion: '1.0.0', factoryProtocolVersion: '1.417.0', type: 'response', id, ...body }));
        const results: Record<string, unknown> = {
          'daemon.authenticate': { userId: 'user', orgId: 'org' },
          'daemon.list_models': { models: MODELS },
          'daemon.get_default_settings': { modelId: 'big' },
          'daemon.load_session': { session: { id: params?.sessionId, messages: [] }, settings: { modelId: 'big', reasoningEffort: 'low' }, pendingAttentionRequests: [REVIEW] },
        };
        if (method === 'daemon.authenticate' && options.offline) {
          reply({ error: { code: -32001, message: 'Authentication service is temporarily unavailable. Please try again.', data: { reason: 'verification_unavailable' } } });
        } else if (method === 'daemon.authenticate' && params.apiKey !== KEY) {
          const message = `Invalid API key ${params.apiKey}, other credential: private-marker`;
          reply({ error: { code: -32001, message, data: { reason: params.apiKey === 'fk-someone-else' ? 'user_mismatch' : 'api_key_rejected' } } });
        } else if (method === 'daemon.authenticate' && options.signedOut) {
          reply({ error: { code: -32001, message: 'Internal error', data: {} } });
        } else if (method === 'daemon.list_models' && options.modelAuthFailure !== undefined) {
          reply({ error: { code: -32001, message: options.modelAuthFailure } });
        } else if (method in results) reply({ result: results[method] });
        else reply({ error: { code: -32601, message: `the stub has no ${method}` } });
      }),
    );
  }, options.slow ?? 0);
}

export const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

const alive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Writes a stub `droid` into a folder of its own, which also serves as the state folder. */
export async function stub(options: Omit<StubOptions, 'starts'> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 't3-droid-ws-daemon-'));
  const starts = join(dir, 'starts');
  const droidPath = join(dir, 'droid');
  writeFileSync(droidPath, `#!${process.execPath}\nimport(${JSON.stringify(import.meta.url)}).then((stub) => stub.run(${JSON.stringify({ ...options, starts })}));\n`);
  chmodSync(droidPath, 0o755);
  const started = () => (existsSync(starts) ? readFileSync(starts, 'utf8').trim().split('\n').map(Number) : []);
  const kill = () => started().filter(alive).forEach((pid) => process.kill(pid, 'SIGKILL'));
  return {
    dir,
    droidPath,
    port: await freePort(),
    /** Every daemon started so far, and those still running. */
    started,
    running: () => started().filter(alive),
    /** The PATH the last daemon got, which its agents' shells get too. */
    path: () => readFileSync(`${starts}.path`, 'utf8'),
    kill,
    /** Ends the daemons and deletes the folder. */
    remove: () => {
      kill();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
