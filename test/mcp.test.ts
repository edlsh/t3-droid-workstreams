import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BridgeOptions } from '../src/agent.ts';
import { McpServers } from '../src/mcp.ts';
import { PLAN_TOOLS } from '../src/options.ts';
import { inspectPromptFile, readPromptFile, T3_NOTE } from '../src/prompts.ts';
import { AGENT, FakeDroid, harness, openThread, ORCHESTRATOR, tick, until } from './fake.ts';

/** The servers as T3 0.1.18 sends them: its own through a stdio bridge, then the user's. */
const servers = (token = 'token-1') => [
  {
    type: 'stdio' as const,
    name: 't3-code',
    command: '/Applications/T3',
    args: ['acp-mcp-bridge'],
    env: [
      { name: 'T3_ACP_MCP_ENDPOINT', value: 'http://127.0.0.1:1/mcp' },
      { name: 'T3_ACP_MCP_AUTHORIZATION', value: `Bearer ${token}` },
      { name: 'T3_ACP_MCP_TOOL_EXPOSURE', value: 'deferred-proxy' },
    ],
  },
  { type: 'stdio' as const, name: 'notes', command: '/bin/notes', env: [{ name: 'NOTES_KEY', value: `notes-${token}` }] },
  { type: 'http' as const, name: 'web', url: 'https://mcp.example.com', headers: [{ name: 'Authorization', value: `Bearer web-${token}` }] },
];

const NOTES = (token = 'token-1') => ({ name: 'notes', command: '/bin/notes', args: [], env: { NOTES_KEY: `notes-${token}` } });
const WEB = (token = 'token-1') => ({ type: 'http', name: 'web', url: 'https://mcp.example.com', headers: [{ name: 'Authorization', value: `Bearer web-${token}` }] });
const T3 = (token = 'token-1') => ({
  name: 't3-code',
  command: '/Applications/T3',
  args: ['acp-mcp-bridge'],
  env: { T3_ACP_MCP_ENDPOINT: 'http://127.0.0.1:1/mcp', T3_ACP_MCP_AUTHORIZATION: `Bearer ${token}` },
});

async function started(options: Partial<BridgeOptions> = {}) {
  const fake = new FakeDroid();
  const h = harness(fake, undefined, options);
  await h.initialize();
  const { sessionId } = await h.agent.request('session/new', { cwd: '/work', mcpServers: servers() });
  await h.prompt(sessionId, 'Go');
  return { fake, h, sessionId, start: fake.calls.find((c) => c.name === 'start')!.args[0] as any };
}

test('T3 is told to send stdio and HTTP servers, and not the ACP kind it speaks differently', async () => {
  const { capabilities } = (await harness(new FakeDroid()).initialize()) as any;
  assert.deepEqual(capabilities.session.mcp, { stdio: {}, http: {} });
});

test("a new orchestrator gets T3's server and the user's, with every T3 tool under its own name", async () => {
  const { start } = await started();
  assert.deepEqual(start.mcpServers, [T3(), NOTES(), WEB()]);
  assert.equal(start.systemPrompt.type, 'preset', "a plain text would replace the orchestrator's own instructions");
});

test("the orchestrator is told how T3 shows files, and also how to use T3's tools", async () => {
  const { start } = await started();
  assert.ok(start.systemPrompt.append.startsWith(T3_NOTE));
  assert.match(start.systemPrompt.append, /html_render/);
});

test('the default orchestrator prompt keeps generic T3 visual guidance without a hardcoded auto-charting rule', async () => {
  const { start } = await started();
  assert.match(start.systemPrompt.append, /<json-render>[^\n]*html_preview[^\n]*html_render/);
  assert.doesNotMatch(start.systemPrompt.append, /agent's report has figures to compare or a trend/);
});

test('extraPrompt is appended to the orchestrator system prompt with or without T3 MCP', async () => {
  const extra = 'Prefer short bullet summaries for reports.';
  const { start: withT3 } = await started({ extraPrompt: extra });
  assert.ok(withT3.systemPrompt.append.startsWith(`${T3_NOTE}\n\n`));
  assert.match(withT3.systemPrompt.append, /html_render/);
  assert.ok(withT3.systemPrompt.append.endsWith(`\n\n${extra}`));

  const fake = new FakeDroid();
  const h = harness(fake, undefined, { extraPrompt: extra });
  await h.initialize();
  const { sessionId } = await h.agent.request('session/new', { cwd: '/work', mcpServers: [] });
  await h.prompt(sessionId, 'Go');
  const withoutT3 = fake.calls.find((c) => c.name === 'start')!.args[0] as any;
  assert.equal(withoutT3.systemPrompt.append, `${T3_NOTE}\n\n${extra}`);
});

test('readPromptFile handles present, empty, missing, oversized, and unreadable files without echoing contents', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 't3ws-prompt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = t.mock.method(console, 'error', () => {});

  const missing = join(dir, 'missing.md');
  assert.deepEqual(inspectPromptFile(missing), { status: 'missing' });
  assert.equal(readPromptFile(missing), undefined);
  assert.equal(log.mock.callCount(), 0);

  const empty = join(dir, 'empty.md');
  writeFileSync(empty, '  \n\t\n ');
  assert.deepEqual(inspectPromptFile(empty), { status: 'empty', bytes: 6 });
  assert.equal(readPromptFile(empty), undefined);
  assert.equal(log.mock.callCount(), 0);

  const present = join(dir, 'prompt.md');
  writeFileSync(present, '\nLine one\nLine two\n\n');
  assert.deepEqual(inspectPromptFile(present), { status: 'ok', text: 'Line one\nLine two', bytes: 20, lines: 2 });
  assert.equal(readPromptFile(present), 'Line one\nLine two');
  assert.equal(log.mock.callCount(), 0);

  const folder = join(dir, 'folder.md');
  mkdirSync(folder);
  const folderResult = inspectPromptFile(folder);
  assert.equal(folderResult.status, 'invalid');
  assert.match(folderResult.reason, /not a regular file/);
  assert.equal(readPromptFile(folder), undefined);
  assert.equal(log.mock.callCount(), 1);

  const secret = 'private-overlay-marker';
  const oversized = join(dir, 'big.md');
  writeFileSync(oversized, `${secret}${'x'.repeat(33 * 1024)}`);
  const bigResult = inspectPromptFile(oversized);
  assert.equal(bigResult.status, 'invalid');
  assert.match(bigResult.reason, /exceeds 32 KiB limit/);
  assert.ok(!bigResult.reason.includes(secret));
  assert.equal(readPromptFile(oversized), undefined);
  assert.ok(!String(log.mock.calls.at(-1)!.arguments[0]).includes(secret));

  if (process.getuid?.() !== 0) {
    const locked = join(dir, 'locked.md');
    writeFileSync(locked, secret);
    chmodSync(locked, 0o000);
    try {
      const lockedResult = inspectPromptFile(locked);
      assert.equal(lockedResult.status, 'invalid');
      assert.match(lockedResult.reason, /could not read file/);
      assert.ok(!lockedResult.reason.includes(secret));
      assert.equal(readPromptFile(locked), undefined);
      assert.ok(!String(log.mock.calls.at(-1)!.arguments[0]).includes(secret));
    } finally {
      chmodSync(locked, 0o600);
    }
  }
});

test("a new orchestrator cannot use T3's own delegation, by name or through its proxy", async () => {
  const { start } = await started();
  for (const tool of ['delegate_task', 'create_threads', 't3_thread_launch', 't3_thread_handoff', 'tool_call']) assert.ok(start.disabledToolIds.includes(`t3-code__${tool}`), tool);
  for (const tool of ['html_render', 'link_pull_request', 'preview_open', 'request_secret']) assert.ok(!start.disabledToolIds.includes(`t3-code__${tool}`), tool);
});

test('a resume replaces the servers and adds the blocked tools to those blocked elsewhere', async () => {
  const { fake, h, sessionId, start } = await started();
  await h.agent.request('session/close', { sessionId });
  fake.configure(ORCHESTRATOR, { disabledToolIds: ['WebSearch'] });
  await h.agent.request('session/resume', { sessionId, cwd: '/work', mcpServers: servers('token-2') });
  const joined = fake.handlers.get(ORCHESTRATOR);
  assert.deepEqual(joined.mcpServers, [T3('token-2'), NOTES('token-2'), WEB('token-2')]);
  assert.equal(joined.disabledToolIds, undefined, 'naming them here would allow WebSearch again');
  const updates = () => fake.calls.filter((c) => c.name === `updateSettings ${ORCHESTRATOR}`).map((c) => c.args[0]);
  assert.deepEqual(updates(), [{ disabledToolIds: ['WebSearch', ...start.disabledToolIds] }]);

  await h.agent.request('session/close', { sessionId });
  await h.agent.request('session/resume', { sessionId, cwd: '/work', mcpServers: servers('token-3') });
  assert.equal(updates().length, 1, 'they are blocked already');
});

test("while T3's delegation cannot be blocked, the orchestrator is let go and gets no message", async () => {
  const { fake, h, sessionId, start } = await started();
  await h.agent.request('session/close', { sessionId });
  let isBusy = true;
  fake.on('updateSettings', () => {
    if (isBusy) throw new Error('daemon is busy');
  });
  const count = (name: string) => fake.calls.filter((c) => c.name === `${name} ${ORCHESTRATOR}`).length;
  const [detached, resumed, sent] = [count('detach'), count('resume'), count('queueMessage')];
  await h.agent.request('session/resume', { sessionId, cwd: '/work', mcpServers: servers() });
  await assert.rejects(h.prompt(sessionId, 'And?'), /daemon is busy/);
  assert.ok(count('resume') > resumed);
  assert.equal(count('detach') - detached, count('resume') - resumed, 'none of them stays open');
  assert.equal(count('queueMessage'), sent);

  isBusy = false;
  await h.prompt(sessionId, 'And now?');
  const names = fake.calls.map((c) => c.name);
  assert.equal(count('queueMessage'), sent + 1);
  assert.ok(names.lastIndexOf(`updateSettings ${ORCHESTRATOR}`) < names.lastIndexOf(`queueMessage ${ORCHESTRATOR}`));
  const blocked = fake.calls.findLast((c) => c.name === `updateSettings ${ORCHESTRATOR}`)!.args[0] as any;
  assert.deepEqual(blocked.disabledToolIds, start.disabledToolIds);
});

test("an agent gets the user's servers and none of T3's", async () => {
  const { fake } = await started();
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.handlers.has(AGENT), 'the agent');
  assert.deepEqual(fake.handlers.get(AGENT).mcpServers, [NOTES(), WEB()]);
});

test("with agents' servers turned off, an agent gets none and the orchestrator keeps all", async () => {
  const { fake, start } = await started({ agentServers: false });
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.handlers.has(AGENT), 'the agent');
  assert.equal(fake.handlers.get(AGENT).mcpServers, undefined);
  assert.deepEqual(start.mcpServers, [T3(), NOTES(), WEB()]);
});

test("another part's note for the orchestrator arrives together with the text about T3's tools", () => {
  const note = 'Embed images with an absolute path.';
  const [t3, notes] = servers();
  const both = new McpServers([t3!, notes!]).forStart(note).systemPrompt!;
  assert.deepEqual([both.type, both.preset], ['preset', 'droid']);
  assert.ok(both.append.startsWith(`${note}\n\n`));
  assert.match(both.append, /html_render/);
  assert.equal(new McpServers([notes!]).forStart(note).systemPrompt!.append, note, "without T3's server its tools are not mentioned");
  assert.equal(new McpServers([notes!]).forStart(note, '  Extra rule  ').systemPrompt!.append, `${note}\n\nExtra rule`);
  assert.equal(new McpServers([notes!]).forStart(note, '   ').systemPrompt!.append, note);
});

test('T3 tools that are neither allowed nor blocked are logged by name, once Droid has them', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const { fake } = await started();
  const asked = () => fake.calls.filter((c) => c.name === `listTools ${ORCHESTRATOR}`).length;
  const idle = async (tools: string[]) => {
    const before = asked();
    fake.on('listTools', () => tools.map((id) => ({ id })));
    fake.working(ORCHESTRATOR, true);
    fake.working(ORCHESTRATOR, false);
    await tick();
    return asked() - before;
  };
  assert.equal(await idle(['Read', 'notes__delegate']), 1);
  assert.equal(log.mock.callCount(), 0, "T3's server is still starting");

  assert.equal(await idle(['Read', 'notes__delegate', 't3-code__html_render', 't3-code__delegate_task', 't3-code__t3_swarm_start']), 1);
  assert.equal(log.mock.callCount(), 1);
  const warning = String(log.mock.calls[0]!.arguments[0]);
  assert.deepEqual(warning.match(/[\w-]+__\w+/g), ['t3-code__t3_swarm_start']);
  assert.doesNotMatch(warning, /src\/mcp\.ts/);
  assert.match(warning, /Update t3-droid-workstreams|report an issue/);
  assert.equal(await idle(['t3-code__t3_swarm_start']), 0, 'once is enough');
});

test('a failed T3 tool check is tried again on the next idle event, one check at a time', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const { fake } = await started();
  const pending: { resolve: (tools: any[]) => void; reject: (error: Error) => void }[] = [];
  fake.on('listTools', () => new Promise<any[]>((resolve, reject) => pending.push({ resolve, reject })));
  const idle = async () => {
    fake.working(ORCHESTRATOR, true);
    fake.working(ORCHESTRATOR, false);
    await tick();
  };
  await idle();
  await idle();
  assert.equal(pending.length, 1, 'two idle events close together start one check');
  pending[0]!.reject(new Error('not ready'));
  await tick();
  assert.match(String(log.mock.calls[0]?.arguments[0]), /could not check T3's tools/);
  await idle();
  assert.equal(pending.length, 2, 'a failed check is tried again');
  pending[1]!.resolve([{ id: 't3-code__t3_swarm_start' }]);
  await tick();
  assert.match(String(log.mock.calls[1]?.arguments[0]), /t3-code__t3_swarm_start/);
  await idle();
  assert.equal(pending.length, 2, 'once it has the tools, there is no check again');
});

test('no server is started for a session without a prompt, or for a title', async () => {
  const fake = new FakeDroid();
  fake.on('sessions.create', () => ({
    id: AGENT,
    stream: async function* () {
      yield { type: 'result', success: true, text: 'A title' };
    },
    close: async () => {},
  }));
  const h = harness(fake);
  await h.initialize();
  await h.agent.request('session/new', { cwd: '/work', mcpServers: servers() });
  assert.equal(fake.calls.length, 0, 'T3 opens these to read the options');

  const { sessionId } = await h.agent.request('session/new', { cwd: '/tmp/t3-acp-text-Ab12Cd', mcpServers: servers() });
  await h.prompt(sessionId, 'Name this thread');
  const create = fake.calls.find((c) => c.name === 'sessions.create')!.args[0] as any;
  assert.equal(create.mcpServers, undefined);
});

test('without servers from T3 nothing changes for Droid', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  const start = fake.calls.find((c) => c.name === 'start')!.args[0] as any;
  assert.deepEqual([start.mcpServers, start.disabledToolIds, start.systemPrompt.append], [undefined, undefined, T3_NOTE]);
});

test('no token is saved or shown', async () => {
  const { fake, h } = await started();
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.handlers.has(AGENT), 'the agent');
  await h.bridge.shutdown();
  const files = readdirSync(h.stateDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
  assert.ok(files.length > 0);
  for (const file of files) assert.doesNotMatch(readFileSync(join(file.parentPath, file.name), 'utf8'), /token-1/, file.name);
  assert.doesNotMatch(JSON.stringify(h.seen), /token-1/);
});

test('a server T3 should not have sent is refused by name, without its token', async () => {
  const h = harness(new FakeDroid());
  await h.initialize();
  const [t3, notes] = servers() as any[];
  for (const [bad, name] of [[[t3, notes, notes], 'notes'], [[{ ...t3, type: 'acp', serverId: 't3-code' }], 't3-code']] as const) {
    await assert.rejects(h.agent.request('session/new', { cwd: '/work', mcpServers: [...bad] }), (error: any) => {
      assert.equal(error.code, -32602);
      assert.match(error.message, new RegExp(name));
      assert.doesNotMatch(JSON.stringify([error.message, error.data]), /token-1/);
      return true;
    });
  }
});

test('Plan holds with MCP servers connected, through a resume and for a new agent, and they are back after it', async () => {
  const { fake, h, sessionId } = await started();
  const limits = (id: string) => [fake.settings.get(id)?.restrictToolIds, fake.settings.get(id)?.autonomyLevel];
  const plan = (on: typeof h, value: string) => on.agent.request('session/set_config_option', { sessionId, configId: 'collaboration_mode', type: 'id', value });
  await plan(h, 'plan');
  await h.bridge.shutdown();

  const again = harness(fake, h.stateDir);
  again.onAsk(async (request) => ({ outcome: { outcome: 'selected', optionId: request.options[0].optionId } }));
  await again.initialize();
  fake.configure(ORCHESTRATOR, { disabledToolIds: [] });
  await again.agent.request('session/resume', { sessionId, cwd: '/work', mcpServers: servers('token-2') });
  assert.deepEqual(limits(ORCHESTRATOR), [PLAN_TOOLS, 'off'], "blocking T3's delegation leaves Plan's limits alone");
  await plan(again, 'plan');
  await again.prompt(sessionId, 'Look around');
  fake.configure(AGENT, { autonomyLevel: 'off' });
  fake.spawn(AGENT, 'Reader');
  await until(() => limits(AGENT)[0] === PLAN_TOOLS, 'the limits');

  const ask = (id: string, name: string) =>
    fake.handlers.get(id).permissionHandler({ toolUses: [{ toolUse: { id: 't', name, input: {} } }], options: [{ label: 'Yes', value: 'proceed_once' }] });
  for (const id of [ORCHESTRATOR, AGENT]) for (const tool of ['notes__add', 'web__search', 't3-code__html_render', 'Create', 'Execute']) assert.equal(await ask(id, tool), 'cancel', `${id} ${tool}`);
  assert.equal(again.asked.length, 0, "T3's Full access would say yes");
  assert.ok(!PLAN_TOOLS.some((tool) => tool.includes('__')));

  await plan(again, 'default');
  assert.deepEqual([limits(ORCHESTRATOR)[0], limits(AGENT)[0]], [undefined, undefined]);
  assert.deepEqual(fake.handlers.get(ORCHESTRATOR).mcpServers, [T3('token-2'), NOTES('token-2'), WEB('token-2')]);
  assert.deepEqual(fake.handlers.get(AGENT).mcpServers, [NOTES('token-2'), WEB('token-2')]);
  assert.ok(fake.settings.get(ORCHESTRATOR).disabledToolIds.includes('t3-code__delegate_task'), 'still blocked after Plan');
  assert.equal(await ask(AGENT, 'notes__add'), 'proceed_once');
});
