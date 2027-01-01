// A stand-in for the daemon that plays back a recorded run, and a client that records what T3 would get.
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'node:test';
import { ConnectionError } from '@factory/droid-sdk';
import { client, type SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import { createBridge, type Bridge, type BridgeOptions } from '../src/agent.ts';
import type { Droid } from '../src/daemon.ts';
import { Store } from '../src/state.ts';

interface Line {
  who: string;
  n: any;
}

export const recording: Line[] = readFileSync(new URL('./fixtures/run.jsonl', import.meta.url), 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line) as Line);

export const ORCHESTRATOR = '00000000-0000-4000-8000-000000000001';
export const AGENT = '00000000-0000-4000-8000-000000000002';
const PROMPT_REQUEST = recording.find((l) => l.who === 'orch' && l.n.requestId !== undefined && l.n.message?.sender === undefined)!.n.requestId as string;

export const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** Waits for something to become true, for as long as it takes and no longer. */
export async function until(condition: () => unknown, what = 'the condition', patience = 2000): Promise<void> {
  const deadline = Date.now() + patience;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`waited ${patience} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

const bridges = new Set<Bridge>();
// Node's fake clock drops a timer of its own when a bridge from an earlier test clears one there.
afterEach(async () => {
  const left = [...bridges];
  bridges.clear();
  await Promise.all(left.map((bridge) => bridge.shutdown()));
});

const temporary: string[] = [];
process.on('exit', () => {
  for (const dir of temporary) rmSync(dir, { recursive: true, force: true });
});

/** A new folder that is deleted when the test file ends. */
export function temporaryDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 't3-droid-ws-'));
  temporary.push(dir);
  return dir;
}

/** Messages the daemon would have stored, from the recorded notifications. */
export function stored(who: 'orch' | 'agent', upTo = recording.length): any[] {
  const results = new Map<string, any>();
  const messages: any[] = [];
  for (const { who: from, n } of recording.slice(0, upTo)) {
    if (from !== who) continue;
    if (n.type === 'create_message') messages.push(n.message);
    if (n.type === 'tool_result' && !results.has(n.toolUseId)) {
      results.set(n.toolUseId, n);
      messages.push({ id: `result-${n.toolUseId}`, role: 'tool', seq: (messages.at(-1)?.seq ?? 0) + 0.5, content: [{ type: 'tool_result', toolUseId: n.toolUseId, content: n.content, isError: n.isError }] });
    }
  }
  return messages;
}

type Reply = (...args: any[]) => unknown;

export class FakeDroid {
  /** What the bridge asked of the daemon, except plain lookups. */
  calls: { name: string; args: unknown[] }[] = [];
  listeners = new Map<string, (n: any) => void>();
  /** What the bridge opened each session with: its handlers and other options. */
  handlers = new Map<string, any>();
  history = new Map<string, any[]>();
  opened: { id: string; workingState: string; activity?: string }[] = [];
  listed: any[] = [];
  models: any[] = [
    { id: 'auto', displayName: 'Auto' },
    { id: 'big', displayName: 'Big', supportedReasoningEfforts: ['low', 'high'] },
    { id: 'small', displayName: 'Small', supportedReasoningEfforts: ['none'] },
  ];
  defaults: any = { missionOrchestratorModel: 'big' };
  /** The settings of each session, as its handle shows them. */
  settings = new Map<string, any>();
  /** The review requests each session has open when it is resumed. */
  reviews = new Map<string, any[]>();
  /** What `skills.list` answers for every session. */
  skills: any[] = [];

  /** Holds the start of a workstream until it resolves. */
  beforeStart: () => Promise<void> = async () => {};

  readonly #replies = new Map<string, Reply>();
  /** Aborts when the connection drops. */
  #link = new AbortController();
  #final = false;

  /**
   * Answers a daemon call from the test, also one this class knows nothing about. Methods of a session
   * go by name, for all sessions or for one: `interrupt`, `interrupt <id>`. The rest go by their path:
   * `sessions.archive`, `skills.list`, `unstable.workstreams.start`. Throw to make the call fail; return
   * a promise to hold it.
   */
  on(name: string, reply: Reply): this {
    this.#replies.set(name, reply);
    return this;
  }

  /** Back to the usual answer. */
  off(name: string): this {
    this.#replies.delete(name);
    return this;
  }

  send(id: string, n: any) {
    this.listeners.get(id)?.(n);
  }

  /** The orchestrator starts an agent, as its notifications tell it. */
  spawn(id: string, title: string, prompt = `Do ${title}`) {
    this.toolCall(ORCHESTRATOR, `spawn-${id}`, 'SpawnAgent', { title, prompt }, JSON.stringify({ sessionId: id }));
  }

  /** One whole tool call; leave out `result` for one that is still running. */
  toolCall(session: string, id: string, name: string, input: Record<string, unknown>, result?: unknown, isError = false) {
    this.send(session, { type: 'create_message', message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    if (result !== undefined) this.send(session, { type: 'tool_result', toolUseId: id, content: result, isError });
  }

  /** The orchestrator took in the prompt, so that its next `idle` counts. */
  takePrompt(requestId = PROMPT_REQUEST) {
    this.send(ORCHESTRATOR, { type: 'create_message', requestId, message: { id: requestId, role: 'user', content: [] } });
  }

  working(id: string, working: boolean, more: Record<string, unknown> = {}) {
    this.send(id, { type: 'droid_working_state_changed', newState: working ? 'thinking' : 'idle', ...more });
  }

  /** A queued question, which is over once it is answered. `withdraw` takes it back, as when someone answers it in the Factory app. */
  ask(id: string, questions: any[], toolCallId = 'question') {
    const withdrawn = new AbortController();
    const request = {
      sessionId: id,
      toolCallId,
      questions,
      signal: AbortSignal.any([withdrawn.signal, this.#link.signal]),
      respond: async (answer: unknown) => {
        await this.#call('respond', [answer], () => undefined);
        withdrawn.abort(new Error('recorded'));
      },
    };
    this.handlers.get(id).nonBlockingAskUserHandler(request);
    return { withdraw: () => withdrawn.abort(new Error('answered elsewhere')) };
  }

  /** The connection to the daemon drops: every session handle is detached, and `final` ends the client too. */
  drop({ final = false } = {}) {
    this.#link.abort(new ConnectionError('The connection to the daemon was lost.'));
    this.#link = new AbortController();
    this.#final = final;
    this.listeners.clear();
  }

  async #call(name: string, args: unknown[], usual: Reply, scripted: string[] = [name], noted = args): Promise<any> {
    this.calls.push({ name, args: noted });
    const key = scripted.find((k) => this.#replies.has(k));
    return (key === undefined ? usual : this.#replies.get(key)!)(...args);
  }

  /** Adds the methods only a test knows about to an object the bridge gets. */
  #open<T extends object>(known: T, path: string, wrap: (name: string, reply: Reply) => Reply): T {
    return new Proxy(known, {
      get: (target, key) => {
        if (typeof key === 'symbol' || key === 'then' || key in target) return Reflect.get(target, key);
        const name = `${path}${key}`;
        if (this.#replies.has(name)) return wrap(name, (...args) => this.#replies.get(name)!(...args));
        const deeper = [...this.#replies.keys()].some((k) => k.startsWith(`${name}.`));
        return deeper ? this.#open({}, `${name}.`, wrap) : undefined;
      },
    });
  }

  /** Changes a session's settings without a word to the bridge. */
  configure(id: string, change: Record<string, unknown>) {
    const next = { ...this.settings.get(id), ...change };
    this.settings.set(id, Object.fromEntries(Object.entries(next).filter(([, value]) => value !== null && value !== undefined)));
  }

  #handle(id: string, handlers: any) {
    this.handlers.set(id, handlers);
    const settingsOf = () => this.settings.get(id) ?? {};
    this.listeners.delete(id);
    const link = this.#link.signal;
    const method = (name: string, usual: Reply = () => undefined): Reply => async (...args) => {
      if (link.aborted && name !== 'detach') throw new ConnectionError('Session handle is detached.');
      return this.#call(`${name} ${id}`, args, usual, [`${name} ${id}`, name]);
    };
    const handle = {
      id,
      get settings() {
        return settingsOf();
      },
      onNotification: (listener: (n: any) => void) => {
        const others = this.listeners.get(id);
        this.listeners.set(id, others === undefined ? listener : (n) => (others(n), listener(n)));
        return () => {};
      },
      queueMessage: method('queueMessage', () => ({ requestId: PROMPT_REQUEST })),
      interrupt: method('interrupt'),
      detach: method('detach'),
      close: method('close', () => void (this.opened = this.opened.filter((s) => s.id !== id))),
      updateSettings: method('updateSettings', (change) => this.configure(id, change)),
    };
    return this.#open(handle, '', (name, reply) => method(name, reply));
  }

  /** `calls` gets the call under the name `as` with the arguments `noted`, or not at all for a `lookup`. */
  #resource(
    path: string,
    usual: Reply,
    { as = () => path, noted = (...args) => args, lookup = false }: { as?: (...args: any[]) => string; noted?: (...args: any[]) => unknown[]; lookup?: boolean } = {},
  ): Reply {
    return async (...args) => {
      if (this.#final) throw new Error('Droid connection is disconnected');
      if (lookup) return (this.#replies.get(path) ?? usual)(...args);
      return this.#call(as(...args), args, usual, [as(...args), path], noted(...args));
    };
  }

  readonly droid = this.#open(
    {
      disconnect: () => {},
      controller: { getSessionStateManager: () => ({ getPendingAttentionRequestsForSession: (id: string) => this.reviews.get(id) ?? [] }) },
      settings: this.#open({ getDefaults: this.#resource('settings.getDefaults', () => this.defaults, { lookup: true }) }, 'settings.', (name, reply) => this.#resource(name, reply)),
      models: { list: this.#resource('models.list', () => this.models, { lookup: true }) },
      skills: { list: this.#resource('skills.list', () => ({ skills: this.skills }), { lookup: true }) },
      unstable: {
        workstreams: this.#open(
          {
            list: this.#resource('unstable.workstreams.list', () => this.listed, { lookup: true }),
            start: this.#resource('unstable.workstreams.start', async (options) => {
              await this.beforeStart();
              const { modelId, reasoningEffort, autonomyLevel, restrictToolIds } = options;
              this.configure(ORCHESTRATOR, { modelId, reasoningEffort, autonomyLevel, restrictToolIds });
              return this.#handle(ORCHESTRATOR, options);
            }, { as: () => 'start' }),
            updateSettings: this.#resource('unstable.workstreams.updateSettings', () => undefined, { as: () => 'agentSettings', noted: (_orchestrator, settings) => [settings] }),
          },
          'unstable.workstreams.',
          (name, reply) => this.#resource(name, reply),
        ),
      },
      sessions: this.#open(
        {
          resume: async (id: string, handlers: any) => {
            await this.#resource('sessions.resume', () => undefined, { as: () => `resume ${id}`, noted: () => [] })(id, handlers);
            return this.#handle(id, handlers);
          },
          updateSettings: this.#resource('sessions.updateSettings', (id, change) => this.configure(id, change), { as: (id) => `set ${id}`, noted: (_id, change) => [change] }),
          listSubagentIds: this.#resource('sessions.listSubagentIds', () => [], { lookup: true }),
          unarchive: this.#resource('sessions.unarchive', () => undefined, { as: (id) => `unarchive ${id}`, noted: () => [] }),
          interrupt: this.#resource('sessions.interrupt', (id) => {
            for (const s of this.opened) if (s.id === id) s.workingState = 'idle';
          }),
          listOpened: this.#resource('sessions.listOpened', () => this.opened, { lookup: true }),
          archive: this.#resource('sessions.archive', () => undefined, { as: (id) => `archive ${id}`, noted: (_id, ...options) => options }),
          getMessages: this.#resource(
            'sessions.getMessages',
            (id: string, { limit, cursor }: { limit: number; cursor?: string }) => {
              const newestFirst = [...(this.history.get(id) ?? [])].reverse();
              const from = cursor === undefined ? 0 : newestFirst.findIndex((m) => m.id === cursor) + 1;
              return newestFirst.slice(from, from + limit);
            },
            { lookup: true },
          ),
        },
        'sessions.',
        (name, reply) => this.#resource(name, reply),
      ),
    },
    '',
    (name, reply) => this.#resource(name, reply),
  ) as unknown as Droid;

  /** Plays the recorded notifications of one stretch, as the daemon sent them. */
  async play(from: number, to: number) {
    for (const { who, n } of recording.slice(from, to)) {
      if (who === 'orch') this.send(ORCHESTRATOR, n);
      if (who === 'agent') this.send(AGENT, n);
      if (who === 'nbask') this.ask(ORCHESTRATOR, n.questions, n.toolCallId);
      // The agent's handle attaches a few steps after it is spawned.
      if (n.type === 'tool_result') await tick();
    }
    await tick();
  }
}

export interface Seen {
  sessionId: string;
  update: SessionUpdate & Record<string, any>;
}

/** Where the bridge writes the status file of a thread. */
export const statusFile = (home: string, sessionId: string) => join(home, '.local', 'state', 't3-droid-workstreams', 'status', `${sessionId}.json`);

type Answer = (request: any, signal: AbortSignal) => Promise<any>;

export function harness(fake: FakeDroid, stateDir = temporaryDir(), options: Partial<BridgeOptions> = {}) {
  const seen: Seen[] = [];
  const wire: any[] = [];
  const asked: any[] = [];
  let answer: Answer = async () => ({ action: 'cancel' });
  // Inside the state folder, so a second harness on the same one finds the same home.
  const home = options.home ?? join(stateDir, 'home');
  const bridge = createBridge({ version: 'test', store: new Store(stateDir), defaultAutonomy: 'high', connect: async () => fake.droid, ...options, home });
  bridges.add(bridge);
  const toAgent = new TransformStream<any, any>();
  const toClient = new TransformStream<any, any>();
  // What the bridge reads ends when `disconnect` says so, as its stdin does when T3 quits.
  let disconnect!: () => void;
  const incoming = new ReadableStream<any>({
    start(controller) {
      disconnect = () => controller.close();
      void toAgent.readable.pipeTo(new WritableStream({ write: (message) => controller.enqueue(message) })).catch(() => {});
    },
  });
  bridge.connect({ readable: incoming, writable: toClient.writable });
  const app = client({ name: 'test' })
    .onNotification('session/update', ({ params }) => void seen.push(params as Seen))
    .onRequest('elicitation/create', ({ params, signal }) => (asked.push(params), answer(params, signal)))
    .onRequest('session/request_permission', ({ params, signal }) => (asked.push(params), answer(params, signal)));
  const noted = new TransformStream<any, any>({
    transform(message, controller) {
      wire.push(message);
      controller.enqueue(message);
    },
  });
  const connection = app.connect({ readable: toClient.readable.pipeThrough(noted), writable: toAgent.writable });
  const agent = connection.agent;
  return {
    seen,
    /** What the bridge sent, with the fields that T3 reads and this client drops. */
    wire,
    asked,
    agent,
    bridge,
    stateDir,
    home,
    /** The status file of a thread, or undefined when there is none. */
    status: (sessionId: string): any => {
      const path = statusFile(home, sessionId);
      return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined;
    },
    disconnect: () => disconnect(),
    /** `signal` aborts when the bridge withdraws the request. */
    onAsk: (next: Answer) => void (answer = next),
    initialize: (capabilities: Record<string, unknown> = { elicitation: { form: {} } }) =>
      agent.request('initialize', { protocolVersion: 2, info: { name: 'test', version: '0' }, capabilities }),
    prompt: (sessionId: string, text: string) => agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
    of: (sessionId: string, kind?: string) => seen.filter((s) => s.sessionId === sessionId && (kind === undefined || s.update.sessionUpdate === kind)).map((s) => s.update),
    /** The notices of a thread, but not the one that names the level where none was picked. */
    news: (sessionId: string) => seen.filter((s) => s.sessionId === sessionId && s.update.sessionUpdate === 'notice' && s.update.title !== 'Autonomy is High').map((s) => s.update),
    /** Text by message id, as a client that follows the protocol would end up showing it. */
    texts(sessionId: string): string[] {
      const texts = new Map<string, string>();
      for (const { update: u } of seen.filter((s) => s.sessionId === sessionId)) {
        if (u.sessionUpdate === 'agent_message_chunk') texts.set(u.messageId, (texts.get(u.messageId) ?? '') + u.content.text);
        if (u.sessionUpdate === 'agent_message') texts.set(u.messageId, u.content.map((c: any) => c.text).join(''));
      }
      return [...texts.values()].filter((t) => t !== '');
    },
  };
}

/** A new thread, ready for its first prompt. */
export async function openThread(fake = new FakeDroid(), options: Partial<BridgeOptions> = {}) {
  const h = harness(fake, undefined, options);
  await h.initialize();
  const { sessionId } = await h.agent.request('session/new', { cwd: '/work' });
  return { fake, h, sessionId };
}
