import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KEY, stub, type StubOptions } from './stub-daemon.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const COMMAND = join(ROOT, 'bin', 't3-droid-workstreams.js');
const INITIALIZE = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2, info: { name: 'test', version: '0' }, capabilities: {} } };
const NEW_SESSION = { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/', mcpServers: [] } };

async function setUp(t: TestContext, options?: Omit<StubOptions, 'starts'>) {
  const droid = await stub(options);
  t.after(() => droid.remove());
  // Nothing from the real environment, so that no test can reach the user's own daemon or state.
  const env = { PATH: process.env.PATH, HOME: droid.dir, XDG_STATE_HOME: droid.dir, DROID_WS_PORT: String(droid.port), DROID_WS_DROID: droid.droidPath };
  /** Runs the command as T3 does, sends the messages one after the other's answer, and then hangs up. */
  const run = async (args: string[], more: NodeJS.ProcessEnv = {}, messages: { id: number }[] = [], command = COMMAND) => {
    const child = spawn(command, args, { cwd: droid.dir, env: { ...env, ...more } });
    const errors = text(child.stderr);
    const exit = new Promise<number | null>((resolve) => child.once('close', resolve));
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
    const answers: any[] = [];
    for (const message of messages) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      let answer: any;
      while (answer === undefined && child.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        answer = output.split('\n').slice(0, -1).map((line) => JSON.parse(line)).find((m) => m.id === message.id && m.method === undefined);
      }
      answers.push(answer);
    }
    child.stdin.end();
    return { code: await exit, output, errors: await errors, answers };
  };
  return { droid, run };
}

test('--help and --version print and exit, and an unknown flag is refused', async (t) => {
  const { run } = await setUp(t);
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  for (const name of ['--doctor', '--debug', '-h, --help', '-v, --version', 'FACTORY_API_KEY', 'DROID_WS_PORT', 'XDG_CONFIG_HOME', 'hidden models', 'prompt.md', 'Agent effort']) {
    assert.ok(help.output.includes(name), name);
  }
  assert.match(help.output, /not supported there.*your next message,\s*\/tell and \/compact are blocked until you pick another supported level/);
  assert.ok(!help.output.includes('hidden prefixes'));
  assert.equal((await run(['-h'])).output, help.output);
  assert.match((await run(['--version'])).output, /^\d+\.\d+\.\d+\n$/);
  assert.match((await run(['-v'])).output, /^\d+\.\d+\.\d+\n$/);
  const unknown = await run(['--nope']);
  assert.deepEqual([unknown.code, unknown.output], [1, '']);
  assert.match(unknown.errors, /--nope.*\n.*--help/);
});

test('a user can hide a model from new agent choices without losing the orchestrator default', async (t) => {
  const { droid, run } = await setUp(t);
  const folder = join(droid.dir, '.config', 't3-droid-workstreams');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'models.json'), JSON.stringify({ hide: ['big'] }));
  const { answers } = await run([], { FACTORY_API_KEY: KEY }, [INITIALIZE, NEW_SESSION]);
  const options = answers[1].result.configOptions;
  assert.equal(options.find((o: any) => o.configId === 'model').currentValue, 'big');
  assert.deepEqual(options.find((o: any) => o.configId === 'agent_model').options.map((o: any) => o.value), ['default']);
});

test('without a key the handshake still works, and a session says what is missing', async (t) => {
  const { droid, run } = await setUp(t);
  const { code, answers } = await run([], {}, [INITIALIZE, NEW_SESSION]);
  assert.equal(code, 0);
  assert.equal(answers[0].result.protocolVersion, 2);
  assert.match(answers[1].error.message, /FACTORY_API_KEY is not set/);
  assert.deepEqual(droid.started(), []);
});

test('settings that cannot work are refused, and blank ones ignored', async (t) => {
  const { droid, run } = await setUp(t);
  for (const DROID_WS_PORT of ['abc', '0', '70000', '80.5']) {
    const { code, errors } = await run([], { DROID_WS_PORT });
    assert.equal(code, 1);
    assert.match(errors, /DROID_WS_PORT must be/);
  }
  assert.match((await run([], { DROID_WS_AUTONOMY: 'max' })).errors, /DROID_WS_AUTONOMY must be/);
  for (const DROID_WS_AUTONOMY of ['off', ' high ', '   ']) assert.equal((await run([], { DROID_WS_AUTONOMY })).code, 0);
  assert.match((await run([], { DROID_WS_AGENT_MCP: 'no' })).errors, /DROID_WS_AGENT_MCP must be on or off/);
  for (const DROID_WS_AGENT_MCP of ['off', ' ']) assert.equal((await run([], { DROID_WS_AGENT_MCP })).code, 0);

  for (const XDG_STATE_HOME of ['', 'state']) await run([], { XDG_STATE_HOME, FACTORY_API_KEY: KEY }, [INITIALIZE, NEW_SESSION]);
  assert.ok(existsSync(join(droid.dir, '.local', 'state', 't3-droid-workstreams')));
  // The current folder is the user's project.
  assert.deepEqual(readdirSync(droid.dir).filter((name) => ['state', 't3-droid-workstreams'].includes(name)), []);
});

test('a workstream that comes back in another T3 thread forgets what the last one was shown', async (t) => {
  const { droid, run } = await setUp(t);
  const id = '11111111-1111-4111-8111-111111111111';
  const folder = join(droid.dir, 't3-droid-workstreams', 'sessions');
  const path = join(folder, `${id}.json`);
  mkdirSync(folder, { recursive: true });
  const notices = [{ sessionUpdate: 'notice', severity: 'warning', title: 'Sign in to docs', description: 'Run a command.' }];
  writeFileSync(path, JSON.stringify({ id, threadId: 'first', cwd: '/', config: { model: 'big', autonomy: 'high' }, lastSeq: 9, agents: [{ id: 'a', title: 'Writer', lastSeq: 5 }], tasks: [], notices }));
  const resume = { jsonrpc: '2.0', id: 2, method: 'session/resume', params: { sessionId: id, cwd: '/', mcpServers: [] } };
  const seen = async (T3CODE_THREAD_ID?: string) => {
    const { answers } = await run([], { FACTORY_API_KEY: KEY, T3CODE_THREAD_ID }, [INITIALIZE, resume]);
    assert.ok(answers[1].result, JSON.stringify(answers[1]));
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    return [saved.agents[0].lastSeq, saved.notices?.length ?? 0];
  };
  assert.deepEqual([await seen(), await seen('first'), await seen('second')], [[5, 1], [5, 1], [-1, 0]]);
});

test('--doctor passes on a working setup', async (t) => {
  const { run } = await setUp(t);
  const { code, output, errors } = await run(['--doctor'], { FACTORY_API_KEY: KEY });
  assert.deepEqual([code, output], [0, '']);
  for (const line of [/ok +droid 9\.9\.9/, /ok +agents can run droid/, /ok +the droid daemon answers/, /ok +Factory accepts the key/, /ok +1 model\b/, /skipped +prompt\.md \(not present\)/]) {
    assert.match(errors, line);
  }
});

test('--doctor validates models.json and prompt.md with counts only and honors XDG_CONFIG_HOME', async (t) => {
  const { droid, run } = await setUp(t);
  const xdg = join(droid.dir, 'custom-config');
  const folder = join(xdg, 't3-droid-workstreams');
  mkdirSync(folder, { recursive: true });
  const secretPrefix = 'custom:private-prefix-';
  const secretPrompt = 'private-prompt-instruction';
  writeFileSync(join(folder, 'models.json'), JSON.stringify({ order: [secretPrefix], hide: ['legacy-1', 'legacy-2'] }));
  writeFileSync(join(folder, 'prompt.md'), `${secretPrompt}\nSecond line\n`);

  const okRun = await run(['--doctor'], { FACTORY_API_KEY: KEY, XDG_CONFIG_HOME: ` ${xdg} ` });
  assert.equal(okRun.code, 0, okRun.errors);
  assert.match(okRun.errors, /ok +models\.json \(1 order group, 2 hidden\)/);
  assert.match(okRun.errors, /ok +prompt\.md \(2 lines, \d+ bytes\)/);
  assert.ok(!okRun.errors.includes(secretPrefix));
  assert.ok(!okRun.errors.includes(secretPrompt));

  writeFileSync(join(folder, 'models.json'), JSON.stringify({ [secretPrefix]: ['x'] }));
  writeFileSync(join(folder, 'prompt.md'), '   \n ');
  const badMenu = await run(['--doctor'], { FACTORY_API_KEY: KEY, XDG_CONFIG_HOME: xdg });
  assert.equal(badMenu.code, 1);
  assert.match(badMenu.errors, /FAILED +models\.json is invalid: unknown key/);
  assert.match(badMenu.errors, /ok +prompt\.md \(empty, \d+ bytes, ignored\)/);
  assert.match(badMenu.errors, /ok +1 model\b/, 'config error still checks daemon and models');
  assert.ok(!badMenu.errors.includes(secretPrefix));

  writeFileSync(join(folder, 'models.json'), JSON.stringify({ order: [] }));
  writeFileSync(join(folder, 'prompt.md'), `${secretPrompt}${'x'.repeat(33 * 1024)}`);
  const badPrompt = await run(['--doctor'], { FACTORY_API_KEY: KEY, XDG_CONFIG_HOME: xdg });
  assert.equal(badPrompt.code, 1);
  assert.match(badPrompt.errors, /FAILED +prompt\.md is invalid: exceeds 32 KiB limit/);
  assert.ok(!badPrompt.errors.includes(secretPrompt));

  const relative = await run(['--doctor'], { FACTORY_API_KEY: KEY, XDG_CONFIG_HOME: 'relative-config' });
  assert.equal(relative.code, 0);
  assert.match(relative.errors, /ignoring XDG_CONFIG_HOME/);
});

test('an unavailable explicit model warns once on stderr and new threads still open', async (t) => {
  const { run } = await setUp(t);
  const start = (DROID_WS_MODEL?: string) => run([], { FACTORY_API_KEY: KEY, DROID_WS_MODEL }, [INITIALIZE, NEW_SESSION, { ...NEW_SESSION, id: 3 }]);
  const unavailable = 'private-model-marker';
  const { code, answers, output, errors } = await start(unavailable);
  assert.equal(code, 0);
  for (const answer of answers.slice(1)) assert.equal(answer.result.configOptions.find((o: any) => o.configId === 'model').currentValue, 'big');
  assert.equal(errors.match(/DROID_WS_MODEL/g)?.length, 1);
  assert.match(errors, /unavailable.*default/i);
  assert.ok(!errors.includes(unavailable) && !output.includes(unavailable));
  assert.doesNotMatch(output, /DROID_WS_MODEL/);
  for (const id of [undefined, ' ', ' big ']) assert.doesNotMatch((await start(id)).errors, /DROID_WS_MODEL/);
});

test('--doctor checks the trimmed model override against usable models', async (t) => {
  const { run } = await setUp(t);
  const check = (DROID_WS_MODEL: string) => run(['--doctor'], { FACTORY_API_KEY: KEY, DROID_WS_MODEL });
  for (const id of ['gone', 'unknown']) {
    const { code, errors } = await check(id);
    assert.equal(code, 1);
    assert.match(errors, /FAILED +DROID_WS_MODEL/);
  }
  assert.equal((await check(' big ')).code, 0);
  assert.equal((await check(' ')).code, 0);
});

test('--doctor says what to do about each thing that fails, and never prints the key', async (t) => {
  const { droid, run } = await setUp(t);
  const noKey = await run(['--doctor']);
  assert.equal(noKey.code, 1);
  assert.match(noKey.errors, /FAILED +FACTORY_API_KEY is not set/);

  const refused = await run(['--doctor'], { FACTORY_API_KEY: 'fk-wrong-0123456789' });
  assert.equal(refused.code, 1);
  assert.match(refused.errors, /ok +the droid daemon answers[^]*FAILED +Droid refused FACTORY_API_KEY[^]*Create a key/);
  assert.ok(!refused.errors.includes('fk-wrong'));

  droid.kill();
  const missing = await run(['--doctor'], { FACTORY_API_KEY: KEY, DROID_WS_DROID: '/nowhere/droid' });
  assert.equal(missing.code, 1);
  assert.match(missing.errors, /FAILED +\/nowhere\/droid is not a program/);

  // A PATH with node and no droid, and a droid that agents would not find by its name.
  const other = join(droid.dir, 'other');
  mkdirSync(other);
  symlinkSync(process.execPath, join(other, 'node'));
  copyFileSync(droid.droidPath, join(other, 'droid-next'));
  const renamed = await run(['--doctor'], { FACTORY_API_KEY: KEY, PATH: `${other}:/usr/bin:/bin`, DROID_WS_DROID: join(other, 'droid-next') });
  assert.equal(renamed.code, 1);
  assert.match(renamed.errors, /FAILED +agents cannot run droid[^]*ok +the droid daemon answers[^]*ok +1 model\b/);

  const { run: runSignedOut } = await setUp(t, { signedOut: true });
  const signedOut = await runSignedOut(['--doctor'], { FACTORY_API_KEY: KEY });
  assert.equal(signedOut.code, 1);
  assert.match(signedOut.errors, /ok +the droid daemon answers[^]*FAILED +Droid is not signed in on this machine/);
  assert.ok(!signedOut.errors.includes('Create a key'));

  const { run: runBroken } = await setUp(t, { broken: `no luck with ${KEY}` });
  const broken = await runBroken(['--doctor'], { FACTORY_API_KEY: KEY });
  assert.equal(broken.code, 1);
  assert.match(broken.errors, /FAILED +The droid daemon stopped while starting: no luck with \[key\]/);
});

test('--debug names each message on stderr without its contents, and leaves the protocol alone', async (t) => {
  const { run } = await setUp(t);
  const { answers, errors } = await run(['--debug'], { FACTORY_API_KEY: KEY }, [INITIALIZE, NEW_SESSION]);
  assert.equal(typeof answers[1].result.sessionId, 'string');
  assert.match(errors, /from T3 #1 initialize\n/);
  assert.match(errors, /from T3 #2 session\/new\n/);
  assert.match(errors, new RegExp(`to T3   #2 ${answers[1].result.sessionId} ok\n`));
  assert.ok(!errors.includes('configOptions') && !errors.includes(KEY));
});

test('it runs from inside node_modules, where a global install puts it', async (t) => {
  const { droid, run } = await setUp(t);
  const modules = join(droid.dir, 'node_modules');
  const installed = join(modules, 't3-droid-workstreams');
  mkdirSync(installed, { recursive: true });
  for (const part of ['bin', 'src', 'package.json']) cpSync(join(ROOT, part), join(installed, part), { recursive: true });
  for (const scope of readdirSync(join(ROOT, 'node_modules')).filter((name) => !name.startsWith('.'))) symlinkSync(realpathSync(join(ROOT, 'node_modules', scope)), join(modules, scope));
  const link = join(droid.dir, 'command');
  symlinkSync(join(installed, 'bin', 't3-droid-workstreams.js'), link);

  const { code, answers, errors } = await run([], { FACTORY_API_KEY: KEY }, [INITIALIZE, NEW_SESSION], link);
  assert.equal(code, 0);
  assert.equal(typeof answers[1].result?.sessionId, 'string', JSON.stringify(answers[1]) + errors);
  assert.ok(!errors.includes('Warning'), errors);
});
