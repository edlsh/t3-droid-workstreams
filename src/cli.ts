#!/usr/bin/env node
// T3 runs this as a local ACP agent and talks to it over stdin and stdout.
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { format, parseArgs } from 'node:util';
import { ndJsonStream } from '@agentclientprotocol/sdk/experimental/v2';
import packageJson from '../package.json' with { type: 'json' };
import { createBridge } from './agent.ts';
import { connect, findDroid, type DaemonError } from './daemon.ts';
import { doctor } from './doctor.ts';
import { readModelMenu } from './model-menu.ts';
import { readPromptFile } from './prompts.ts';
import { redact, setRedactedKey } from './redact.ts';
import { Store } from './state.ts';
import { traced } from './trace.ts';

const HELP = `Runs Factory Droid Workstreams as a provider in T3 Code.

T3 Code starts this command itself. In Settings > Providers, add a provider that
runs a local command, and set FACTORY_API_KEY in its environment variables.

  --doctor       Check droid, its daemon, the key and the models. Starts the daemon if needed
  --debug        Log each protocol message to stderr, without its contents
  -v, --version  Print the version
  -h, --help     Print this

Environment variables:
  FACTORY_API_KEY     Your Factory API key, from https://app.factory.ai/settings/api-keys
  DROID_WS_MODEL      Orchestrator model for new threads
  DROID_WS_AUTONOMY   off, low, medium or high
  DROID_WS_AGENT_MCP  on or off: whether agents get your MCP servers too (on)
  DROID_WS_PORT       Port of the droid daemon (37643)
  DROID_WS_DROID      Full path of droid, when it is not found by itself
  XDG_CONFIG_HOME     Where to read optional config files (~/.config)
  XDG_STATE_HOME      Where to keep state and logs (~/.local/state)

Optional config in $XDG_CONFIG_HOME/t3-droid-workstreams (default ~/.config/t3-droid-workstreams):
  models.json         Model order and hidden models
  prompt.md           Extra instructions appended to the orchestrator's system prompt

Agent effort in T3's model menu follows the selected agent route. If a saved or
requested level is not supported there, or Droid refuses it, your next message,
/tell and /compact are blocked until you pick another supported level.
`;

const env = process.env;
const apiKey = env.FACTORY_API_KEY?.trim() ?? '';
setRedactedKey(apiKey);
// Only the connection needs the key. Nothing this process starts should inherit it.
delete env.FACTORY_API_KEY;

// Stdout carries the protocol, so a stray log line would corrupt it. T3 shows parts of stderr, so no key may get there.
console.log = console.info = console.debug = console.warn = console.error = (...args: unknown[]) => void process.stderr.write(`${redact(format(...args), apiKey)}\n`);

function quit(message: string): never {
  console.error(message);
  process.exit(1);
}

function readFlags() {
  try {
    const flag = { type: 'boolean' } as const;
    return parseArgs({ options: { help: { ...flag, short: 'h' }, version: { ...flag, short: 'v' }, doctor: flag, debug: flag } }).values;
  } catch (error) {
    return quit(`${(error as Error).message}\nRun it with --help to see what it accepts.`);
  }
}

const flags = readFlags();
if (flags.help || flags.version) {
  process.stdout.write(flags.help ? HELP : `${packageJson.version}\n`);
  process.exit(0);
}

const defaultModel = env.DROID_WS_MODEL?.trim() || undefined;
const autonomy = env.DROID_WS_AUTONOMY?.trim() || undefined;
if (autonomy !== undefined && !['off', 'low', 'medium', 'high'].includes(autonomy)) quit(`DROID_WS_AUTONOMY must be off, low, medium or high, not ${autonomy}.`);

const agentServers = env.DROID_WS_AGENT_MCP?.trim() || 'on';
if (!['on', 'off'].includes(agentServers)) quit(`DROID_WS_AGENT_MCP must be on or off, not ${agentServers}.`);

const port = Number(env.DROID_WS_PORT?.trim() || 37643);
if (!Number.isInteger(port) || port < 1 || port > 65535) quit(`DROID_WS_PORT must be a port number from 1 to 65535, not ${env.DROID_WS_PORT}.`);

// The XDG rules say to ignore a relative path. It would put the state into the user's project.
const stateHome = env.XDG_STATE_HOME?.trim() || undefined;
if (stateHome !== undefined && !isAbsolute(stateHome)) console.error(`ignoring XDG_STATE_HOME, which is not a full path: ${stateHome}`);
const stateDir = join(stateHome !== undefined && isAbsolute(stateHome) ? stateHome : join(homedir(), '.local', 'state'), 't3-droid-workstreams');
const configHome = env.XDG_CONFIG_HOME?.trim() || undefined;
if (configHome !== undefined && !isAbsolute(configHome)) console.error(`ignoring XDG_CONFIG_HOME, which is not a full path: ${configHome}`);
const configDir = join(configHome !== undefined && isAbsolute(configHome) ? configHome : join(homedir(), '.config'), 't3-droid-workstreams');

const daemon = { apiKey, port, droidPath: findDroid(env), logDir: stateDir };

if (flags.doctor) process.exit((await doctor(daemon, console.error, defaultModel, configDir)) ? 0 : 1);

const menu = readModelMenu(join(configDir, 'models.json'));
const extraPrompt = readPromptFile(join(configDir, 'prompt.md'));

const bridge = createBridge({
  version: packageJson.version,
  store: new Store(join(stateDir, 'sessions')),
  home: homedir(),
  stateDir,
  // T3 sets it for the agents it runs, but not while it only reads the history for an import.
  threadId: env.T3CODE_THREAD_ID,
  defaultModel,
  menu,
  extraPrompt,
  defaultAutonomy: autonomy,
  agentServers: agentServers === 'on',
  connect: (onLost?: (error: DaemonError) => void) => connect({ ...daemon, onLost }),
});

const stdio = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>);
const connection = bridge.connect(flags.debug ? traced(stdio, console.error) : stdio);

let stopping = false;
const stop = async (code = 0) => {
  if (stopping) return;
  stopping = true;
  // Detaching is a courtesy: the daemon keeps workstreams running either way.
  setTimeout(() => process.exit(code), 3000).unref();
  await bridge.shutdown().catch((error: unknown) => console.error('could not detach:', error));
  process.exit(code);
};
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => void stop());
process.on('unhandledRejection', (error) => console.error('unhandled rejection:', error));
process.on('uncaughtException', (error) => {
  // With T3 gone, the message below can fail too.
  if (stopping) return;
  console.error('stopping after an unexpected error:', error);
  void stop(1);
});
void connection.closed.then(() => stop(), () => stop());
