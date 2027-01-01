// The ACP v2 agent T3 talks to.
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { agent, RequestError, type AgentConnection, type AgentContext, type AuthMethod, type Stream } from '@agentclientprotocol/sdk/experimental/v2';
import { archiveWorkstream, stopWorkstream } from './archive.ts';
import { whyClosed } from './closing.ts';
import { DaemonError, type Droid } from './daemon.ts';
import { authError, isGone, requestError, retry, settingError } from './errors.ts';
import { withInterrupts } from './interrupts.ts';
import { listPage } from './listing.ts';
import { McpServers } from './mcp.ts';
import { NO_CATALOG, readCatalog, startingConfig, withOption, withSettings, type Catalog, type Config } from './options.ts';
import { WorkstreamSession } from './session.ts';
import { openIn, type SavedSession, type Store } from './state.ts';
import { removeStatus } from './status.ts';
import { TextSession, wantsText } from './text.ts';

export interface BridgeOptions {
  version: string;
  store: Store;
  /** The user's home folder. */
  home: string;
  /** Where bridge state files live; defaults to `~/.local/state/t3-droid-workstreams`. */
  stateDir?: string | undefined;
  /** The T3 thread this process works for, if T3 told. */
  threadId?: string | undefined;
  /** `onLost` is called once if the connection ends by itself; the `Droid` is dead from then on. */
  connect(onLost?: (error: DaemonError) => void): Promise<Droid>;
  /** The orchestrator model for new threads; Droid's own default when unset or gone. */
  defaultModel?: string | undefined;
  menu?: Catalog['menu'];
  /** Extra instructions appended to the orchestrator's system prompt. */
  extraPrompt?: string | undefined;
  /** The autonomy for new threads; the user's Droid setting when unset. */
  defaultAutonomy?: string | undefined;
  /** Whether agents get the user's MCP servers, as the orchestrator does; they do when unset. */
  agentServers?: boolean | undefined;
}

export interface Bridge {
  connect(stream: Stream): AgentConnection;
  /** Detaches from every workstream and leaves them running. */
  shutdown(): Promise<void>;
}

interface Link {
  droid: Droid;
  catalog: Catalog;
}

/** T3 shows how to set the variable, and looks for this method again once it is set. */
const SIGN_IN = {
  type: 'env_var',
  methodId: 'factory-api-key',
  name: 'Factory API key',
  description: "Set FACTORY_API_KEY in this provider's environment variables.",
  vars: [{ name: 'FACTORY_API_KEY', label: 'Factory API key' }],
  link: 'https://app.factory.ai/settings/api-keys',
};

/** T3 waits 90 s for a thread to open. After that, or any error, it goes on in a new workstream and never comes back to this one. */
const OPENING_MS = 60_000;

const checkFolder = (cwd: string): void => {
  if (!isAbsolute(cwd)) throw RequestError.invalidParams(undefined, 'cwd must be an absolute path');
};

/** Gives whatever a handler throws the error code T3 expects. */
const answer =
  <C extends { params: unknown }, R>(handler: (context: C) => R | Promise<R>) =>
  async (context: C): Promise<R> => {
    try {
      return await handler(context);
    } catch (error) {
      throw requestError(error, (context.params as { sessionId?: string } | undefined)?.sessionId);
    }
  };

export function createBridge(options: BridgeOptions): Bridge {
  const sessions = new Map<string, WorkstreamSession | TextSession>();
  let canAsk = false;
  let warnedAboutModel = false;
  let clientGone: AbortSignal = new AbortController().signal;
  let connection: Promise<Link> | undefined;
  /** The newest connection. Sessions outlive it, so they ask for it each time. */
  let link: Link | undefined;

  /** Aborts when this process is told to end, which T3 does when it quits. */
  const ending = new AbortController();
  /** What still goes on for closed sessions. */
  const stops = new Set<Promise<void>>();
  const closing = new Map<string, Promise<void>>();
  const pending = new Map<string, number>();

  // An interrupt already sent to the daemon can affect the next turn even after Stop times out.
  const stop = (session: WorkstreamSession) =>
    session.stop(connected, (call) => {
      const { id } = session;
      pending.set(id, (pending.get(id) ?? 0) + 1);
      const done = () => {
        const left = pending.get(id)! - 1;
        if (left === 0) pending.delete(id);
        else pending.set(id, left);
      };
      call.then(done, done);
    });

  const closingOnce = (id: string, work: () => Promise<void>): Promise<void> => {
    const current = closing.get(id);
    if (current !== undefined) return current;
    const result = track(work()).finally(() => closing.delete(id));
    closing.set(id, result);
    return result;
  };

  /** Stop ends all work of the workstream before T3 hears back; quitting T3 ends nothing. */
  const close = async (client: AgentContext, session: WorkstreamSession): Promise<void> => {
    const { id } = session;
    const why = whyClosed(client, id, canAsk, AbortSignal.any([clientGone, ending.signal]));
    const stopped = await session.quietly(async () => {
      if (!(await why.stop)) return false;
      void why.stopAfterAll();
      await stop(session);
      return true;
    });
    if (sessions.get(id) !== session) return;
    if (stopped) return release(id);
    const later = async () => {
      if (!(await why.stopAfterAll())) return;
      // Opened again meanwhile, so what runs now is no longer what was closed.
      if (sessions.has(id)) session.takeBack();
      else await closingOnce(id, () => stop(session));
    };
    session.hold(track(later()).catch((error: unknown) => console.error('could not stop the workstream:', error)));
    // Not awaited: this lets a message that is held go out first, if T3 quits.
    track(release(id)).catch((error: unknown) => console.error('could not close the thread:', error));
  };

  /** Lets `shutdown` wait for it. */
  const track = (work: Promise<void>): Promise<void> => {
    stops.add(work);
    const done = () => void stops.delete(work);
    work.then(done, done);
    return work;
  };

  const catalogOf = async (droid: Droid): Promise<Catalog> => {
    const catalog = await readCatalog(droid).catch((error: unknown) => {
      throw authError(error) ?? error;
    });
    return { ...catalog, menu: options.menu, startLevel: startingConfig(catalog, { autonomy: options.defaultAutonomy })?.autonomy };
  };

  const connect = async (forget: () => void): Promise<Link> => {
    const droid = await options.connect((error) => {
      forget();
      console.error(error.message);
      for (const session of sessions.values()) session.connectionLost(error);
    });
    try {
      return (link = { droid, catalog: await catalogOf(droid) });
    } catch (error) {
      droid.disconnect();
      throw error;
    }
  };

  const connected = (): Promise<Link> => {
    if (connection !== undefined) return connection;
    const forget = () => {
      if (connection === attempt) connection = undefined;
    };
    const attempt = connect(forget);
    attempt.catch(forget);
    return (connection = attempt);
  };

  /** For opening a thread: models and defaults can change while the bridge runs. */
  const refreshed = async (): Promise<Link> => {
    const known = connection;
    const to = await connected();
    if (known !== undefined) {
      const old = (error: unknown) => console.error('could not ask for the models again:', error);
      await catalogOf(to.droid).then((now) => Object.assign(to.catalog, now), old);
    }
    return to;
  };

  const defaults = (catalog: Catalog): Config => {
    const config = startingConfig(catalog, { model: options.defaultModel, autonomy: options.defaultAutonomy });
    if (config === undefined) throw new Error('This Factory account has no usable models.');
    return config;
  };

  const deps = (client: AgentContext) => ({
    get droid() {
      return link!.droid;
    },
    get catalog() {
      return link?.catalog ?? NO_CATALOG;
    },
    client,
    store: options.store,
    home: options.home,
    stateDir: options.stateDir,
    extraPrompt: options.extraPrompt,
    canAsk,
    clientGone,
  });

  const release = async (id: string): Promise<void> => {
    const session = sessions.get(id);
    sessions.delete(id);
    await session?.detach();
    if (session instanceof WorkstreamSession) void track(session.settled());
  };

  /** The open session with this id. An agent has a session id too, but T3 may only cancel it. */
  const find = (sessionId: string): WorkstreamSession | TextSession | undefined => {
    const session = sessions.get(sessionId);
    if (session === undefined && [...sessions.values()].some((s) => s.has(sessionId))) refuseChild(sessionId);
    return session;
  };

  const refuseChild = (sessionId: string): never => {
    throw RequestError.invalidParams({ sessionId }, 'This is an agent of a workstream. Only the workstream itself takes this request.');
  };

  const active = (sessionId: string): WorkstreamSession | TextSession => {
    const session = find(sessionId);
    if (session === undefined) throw RequestError.sessionNotFound(sessionId);
    return session;
  };

  const applyInitial = (config: Config, catalog: Catalog, initial: readonly { configId: string; value?: unknown }[] | undefined): Config => {
    let next = config;
    for (const { configId, value } of initial ?? []) next = withOption(next, catalog, configId, value) ?? next;
    return next;
  };

  /** Connects a thread to its workstream within the time T3 gives it. */
  const joinInTime = async (session: WorkstreamSession): Promise<void> => {
    const joining = retry('open a workstream', async () => {
      await refreshed();
      await session.join();
    });
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => late.reject(new DaemonError('unavailable', 'Droid did not answer in time.')), OPENING_MS);
    await Promise.race([joining, late.promise]).finally(() => clearTimeout(timer));
  };

  /** What T3 gets for an opened workstream. It ignores commands in the response, and drops an update that comes before it. */
  const opened = (session: WorkstreamSession) => {
    setImmediate(() => session.announceCommands());
    return { configOptions: session.options, availableCommands: session.commands };
  };

  /** A workstream started in the Factory app, listed under its own id. */
  const adopt = async (id: string, cwd: string, { droid, catalog }: Link): Promise<SavedSession> => {
    const workstreams = await droid.unstable.workstreams.list();
    const found = workstreams.find((w) => w.id === id);
    if (found === undefined && workstreams.some((w) => w.agents.some((a) => a.id === id))) refuseChild(id);
    if (found === undefined) throw RequestError.sessionNotFound(id);
    return { id, orchestratorId: id, cwd: found.cwd ?? cwd, config: withSettings(defaults(catalog), catalog, { tags: found.tags }), lastSeq: -1, agents: [], tasks: [] };
  };

  const app = agent({ name: 't3-droid-workstreams' })
    .onRequest('initialize', ({ params }) => {
      canAsk = params.capabilities?.elicitation?.form != null;
      return {
        protocolVersion: 2,
        info: { name: 't3-droid-workstreams', title: 'Droid Workstreams', version: options.version },
        capabilities: { session: { prompt: { image: {}, embeddedContext: {} }, mcp: { stdio: {}, http: {} }, delete: {} } },
        authMethods: [SIGN_IN as unknown as AuthMethod],
      };
    })
    .onRequest(
      'auth/login',
      answer(async ({ params }) => {
        if (params.methodId !== SIGN_IN.methodId) throw RequestError.invalidParams(undefined, `There is no sign-in method ${params.methodId}`);
        await connected();
        return {};
      }),
    )
    // T3 offers to sign out of anything that has a sign-in method.
    .onRequest('auth/logout', () => {
      throw new RequestError(-32603, "To sign out, remove FACTORY_API_KEY from this provider's environment variables.");
    })
    .onRequest(
      'session/new',
      answer(async ({ params, client }) => {
        checkFolder(params.cwd);
        const to = await refreshed();
        const initial = defaults(to.catalog);
        if (!warnedAboutModel && options.defaultModel !== undefined && initial.model !== options.defaultModel) {
          warnedAboutModel = true;
          console.warn('DROID_WS_MODEL is unavailable. New threads default to another model. Check the model picker or run t3-droid-workstreams --doctor.');
        }
        const config = applyInitial(initial, to.catalog, params.configOptions);
        if (wantsText(params.cwd)) {
          const session = new TextSession(deps(client), params.cwd, config);
          sessions.set(session.id, session);
          return { sessionId: session.id, configOptions: session.options };
        }
        // T3 opens sessions just to read the options, so the workstream starts with the first prompt.
        const session = new WorkstreamSession(deps(client), openIn(options.threadId, { id: randomUUID(), cwd: params.cwd, config, lastSeq: -1, agents: [], tasks: [] }), new McpServers(params.mcpServers, options.agentServers));
        sessions.set(session.id, session);
        return { sessionId: session.id, ...opened(session) };
      }),
    )
    .onRequest(
      'session/resume',
      answer(async ({ params, client }) => {
        const { sessionId: id, cwd, replayFrom } = params;
        const mcp = new McpServers(params.mcpServers, options.agentServers);
        checkFolder(cwd);
        if (replayFrom != null && replayFrom.type !== 'start') throw RequestError.invalidParams(undefined, `Cannot replay from ${replayFrom.type}`);
        find(id);
        const previous = closing.get(id);
        if (previous !== undefined) await previous.catch(() => {});
        // Letting go saves how far T3 has seen it, so that comes before reading it back.
        await release(id);
        const saved = options.store.load(id);
        const found = saved ?? (await retry('find a workstream', async () => adopt(id, cwd, await refreshed())));
        const session = new WorkstreamSession(deps(client), openIn(options.threadId, found), mcp);
        sessions.set(id, session);
        session.resume(replayFrom != null);
        try {
          await joinInTime(session);
        } catch (error) {
          if (saved === undefined || isGone(error)) {
            if (sessions.get(id) === session) sessions.delete(id);
            await session.detach({ save: false });
            throw error;
          }
          console.error(`could not join the workstream of ${id}, so the next prompt has to:`, error);
          session.openAsSaved();
        }
        return opened(session);
      }),
    )
    .onRequest(
      'session/list',
      answer(async ({ params }) => {
        if (params.cwd != null) checkFolder(params.cwd);
        const { droid } = await connected();
        return listPage(await droid.unstable.workstreams.list(), options.store.byOrchestrator(), params);
      }),
    )
    .onRequest(
      'session/prompt',
      answer(({ params }) => {
        if (closing.has(params.sessionId) || pending.has(params.sessionId)) throw new Error('The workstream is stopping. Try again once it has stopped.');
        const session = active(params.sessionId);
        const ready = retry('get back to a workstream', async () => {
          await connected();
          if (session instanceof WorkstreamSession) await session.join();
        });
        return session.prompt(params.prompt, ready);
      }),
    )
    .onRequest(
      'session/set_config_option',
      answer(async ({ params }) => {
        const session = active(params.sessionId);
        try {
          return { configOptions: await session.setOption(params.configId, (params as { value?: unknown }).value) };
        } catch (error) {
          throw settingError(error, params.sessionId);
        }
      }),
    )
    .onRequest(
      'session/close',
      answer(async ({ params, client }) => {
        const session = find(params.sessionId);
        // Without a workstream there is nothing to stop.
        if (session instanceof WorkstreamSession && session.begun) await closingOnce(session.id, () => close(client, session));
        else await release(params.sessionId);
        return {};
      }),
    )
    .onRequest(
      'session/delete',
      answer(async ({ params }) => {
        const { sessionId: id } = params;
        const session = find(id);
        // A message may still be on its way, and would start a workstream nobody sees, or reach one that is archived.
        if (session instanceof WorkstreamSession) await stop(session);
        const saved = options.store.load(id);
        let orchestratorId = saved?.orchestratorId ?? (session instanceof WorkstreamSession ? session.orchestratorId : undefined);
        if (session === undefined && saved === undefined) {
          const { droid } = await connected();
          const workstreams = await droid.unstable.workstreams.list();
          if (workstreams.some((w) => w.agents.some((a) => a.id === id))) refuseChild(id);
          // Deleting what is not there succeeds.
          if (workstreams.some((w) => w.id === id)) orchestratorId = id;
          else if (options.store.has(id)) {
            throw new Error('The saved file of this thread cannot be read, so its workstream is not known and was not stopped. Refresh the list of sessions and delete the workstream there.');
          }
        }
        // Only once it is archived does anything here change, so a failed delete can be tried again.
        if (orchestratorId !== undefined) {
          const { droid } = await connected();
          await stopWorkstream(droid, orchestratorId);
          await archiveWorkstream(droid, orchestratorId);
        }
        await release(id);
        options.store.remove(id);
        removeStatus(options.home, id);
        return {};
      }),
    )
    .onNotification('session/cancel', async ({ params }) => {
      const session = [...sessions.values()].find((s) => s.has(params.sessionId));
      // It may just have been closed.
      await session?.cancel(params.sessionId, connected).catch((error: unknown) => console.error('could not cancel:', error));
    });

  return {
    connect(stream) {
      const connection = app.connect(withInterrupts(stream));
      clientGone = connection.signal;
      return connection;
    },
    async shutdown() {
      ending.abort();
      await Promise.allSettled([...stops]);
      await Promise.allSettled([...sessions.keys()].map(release));
      // Letting go of a thread can leave more to wait for.
      while (stops.size > 0) await Promise.allSettled([...stops]);
      // Not awaited: a daemon that does not answer must not hold up the exit.
      void connection?.then(({ droid }) => droid.disconnect()).catch(() => {});
    },
  };
}
