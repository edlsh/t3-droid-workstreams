import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENT, openThread, ORCHESTRATOR, until } from './fake.ts';

/** A thread with one agent. `main` and `agent` run a tool there and give the finished row T3 gets. */
async function rows() {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.spawn(AGENT, 'Writer');
  await until(() => fake.listeners.has(AGENT), 'the agent');
  let count = 0;
  const run = (daemonId: string, clientId: string) => async (name: string, input: Record<string, unknown>, result: unknown, isError = false) => {
    const id = `call_${++count}`;
    const row = () => h.of(clientId, 'tool_call_update').findLast((u) => u.toolCallId === id && ['completed', 'failed'].includes(u.status));
    fake.toolCall(daemonId, id, name, input, result, isError);
    await until(row, `the ${name} row`);
    return row() as any;
  };
  const failures = (clientId: string): any[] => h.of(clientId, 'tool_call_update').filter((u) => u.status === 'failed');
  return { main: run(ORCHESTRATOR, sessionId), agent: run(AGENT, AGENT), mainFailures: () => failures(sessionId), agentFailures: () => failures(AGENT) };
}

const HUNK = '@@ -1,2 +1,2 @@\n-a\n+b\n c\n';
const edited = (path: string, more = {}) => JSON.stringify({ success: true, file_path: path, unifiedDiff: HUNK, ...more });

test('an edit carries a patch T3 can draw, and never the text in its input', async () => {
  const { main, agent } = await rows();
  const input = { file_path: '/work/src/x.ts', old_str: 'a', new_str: 'b' };
  const patch = `diff --git a//work/src/x.ts b//work/src/x.ts\n--- a//work/src/x.ts\n+++ b//work/src/x.ts\n${HUNK}`;
  const changes = [{ operation: 'modify', path: '/work/src/x.ts' }];
  const onMain = await main('Edit', input, edited('/work/src/x.ts'));
  const onAgent = await agent('Edit', input, edited('/work/src/x.ts'));
  for (const row of [onMain, onAgent]) {
    assert.deepEqual(row.content, [{ type: 'diff', changes, patch: { format: 'git_patch', text: patch } }]);
    assert.deepEqual(row.rawOutput, { type: 'text', text: patch, _meta: { droid: { v: 1, tool: 'Edit', changes } } });
    assert.deepEqual(row.rawInput, { file_path: '/work/src/x.ts', operation: 'modify' });
    assert.equal(row.title, 'Edited x.ts');
  }
  assert.deepEqual([onMain.kind, onAgent.kind], ['edit', 'other'], 'T3 replaces the title of an agent call of a kind it knows');

  const spaced = await main('Edit', { ...input, file_path: '/work/my dir/x.ts' }, edited('/work/my dir/x.ts'));
  assert.match(spaced.rawOutput.text, /^diff --git "a\/\/work\/my dir\/x\.ts" "b\/\/work\/my dir\/x\.ts"\n--- "a\/\/work\/my dir\/x\.ts"\n/);
});

test('a new file is drawn from its content, and an overwritten one from its diff', async () => {
  const { main } = await rows();
  const receipt = JSON.stringify({ success: true, file_path: '/work/n.ts' });
  const added = await main('Create', { file_path: '/work/n.ts', content: 'one\ntwo' }, receipt);
  assert.equal(
    added.rawOutput.text,
    'diff --git a//work/n.ts b//work/n.ts\nnew file mode 100644\n--- /dev/null\n+++ b//work/n.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file\n',
  );
  assert.deepEqual([added.title, added.content[0].changes[0].operation], ['Created n.ts', 'add']);
  const over = await main('Create', { file_path: '/work/n.ts', content: 'b\nc\n' }, edited('/work/n.ts'));
  assert.deepEqual([over.title, over.content[0].changes[0].operation], ['Edited n.ts', 'modify']);
  const same = await main('Create', { file_path: '/work/n.ts', content: 'b\nc\n' }, JSON.stringify({ success: true, file_path: '/work/n.ts', diffLines: [], linesAdded: 0, linesRemoved: 0 }));
  assert.deepEqual([same.title, same.content[0].changes[0].operation, same.rawOutput.text], ['Edited n.ts', 'modify', ''], 'the same text again');

  const huge = await main('Create', { file_path: '/work/n.ts', content: 'é line\n'.repeat(20_000) }, receipt);
  assert.ok(Buffer.byteLength(huge.rawOutput.text) <= 64 * 1024);
  assert.match(huge.rawOutput.text, /\n\+é line\n… output truncated for transport$/, 'only the end goes, or it no longer parses');
});

test('one ApplyPatch shows every file it touched', async () => {
  const { main } = await rows();
  const input = [
    '*** Begin Patch', '*** Update File: src/a.ts', '@@', '-a', '+b', '*** Add File: /work/n.ts', '+one\u2028two', '*** Delete File: /work/old.ts',
    '*** Update File: /work/from.ts', '*** Move to: /work/to.ts', '@@', '-a', '+b', '*** End Patch',
  ].join('\n');
  const files = [{ file_path: '/work/src/a.ts', unifiedDiff: HUNK }, { file_path: '/work/n.ts' }, { file_path: '/work/old.ts', unifiedDiff: '@@ -1 +0,0 @@\n-x\n' }, { file_path: '/work/from.ts', unifiedDiff: HUNK }];
  const row = await main('ApplyPatch', { input }, JSON.stringify({ success: true, files }));
  assert.deepEqual(row.content[0].changes, [
    { operation: 'modify', path: '/work/src/a.ts' },
    { operation: 'add', path: '/work/n.ts' },
    { operation: 'delete', path: '/work/old.ts' },
    { operation: 'move', path: '/work/to.ts', oldPath: '/work/from.ts' },
  ]);
  assert.deepEqual(row.rawOutput.text.match(/^(?:---|\+\+\+) .*$/gm), [
    '--- a//work/src/a.ts', '+++ b//work/src/a.ts', '--- /dev/null', '+++ b//work/n.ts', '--- a//work/old.ts', '+++ /dev/null', '--- a//work/from.ts', '+++ b//work/to.ts',
  ]);
  assert.match(row.rawOutput.text, /\n@@ -0,0 \+1,1 @@\n\+one\u2028two\n/, 'only a line break ends a line');
  assert.match(row.rawOutput.text, /from\.ts b\/\/work\/to\.ts\nsimilarity index \d\d%\n--- /, 'T3 draws a move only with this line');
  assert.equal(row.title, 'Edited 4 files');

  const moved = await main('ApplyPatch', { input: '*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n*** End Patch' }, JSON.stringify({ success: true, files: [{ file_path: '/work/a.ts', moved_to: '/work/b.ts', diff: '<file contents unchanged>' }] }));
  assert.equal(moved.rawOutput.text, 'diff --git a//work/a.ts b//work/b.ts\nsimilarity index 100%\n');
});

test('two sections of an ApplyPatch for one file show both of its changes, as one file', async () => {
  const { main } = await rows();
  const input = '*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** Update File: a.ts\n@@\n-y\n+z\n*** End Patch';
  const files = [HUNK, '@@ -9 +9 @@\n-y\n+z\n'].map((unifiedDiff) => ({ file_path: '/work/a.ts', display_operation: 'update', unifiedDiff }));
  const row = await main('ApplyPatch', { input }, JSON.stringify({ success: true, files }));
  assert.deepEqual(row.rawOutput.text.match(/^[+-]\w$/gm), ['-a', '+b', '-y', '+z']);
  assert.deepEqual([row.title, row.content[0].changes], ['Edited a.ts', [{ operation: 'modify', path: '/work/a.ts' }]]);
});

test('a file an ApplyPatch could not write gets a failed row with the reason, and is not in the diff', async () => {
  const { main, agent, mainFailures, agentFailures } = await rows();
  const input = '*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** Add File: n.ts\n+one\n*** Update File: ro.ts\n@@\n-x\n+y\n*** End Patch';
  const denied = (file_path: string, display_operation: string) => ({ file_path, display_operation, error: `Error writing file: EACCES: permission denied, open '/work/.${display_operation}.tmp'` });
  const files = [{ file_path: '/work/a.ts', display_operation: 'update', unifiedDiff: HUNK }, denied('/work/n.ts', 'create'), denied('/work/ro.ts', 'update')];
  for (const [run, failures] of [[main, mainFailures], [agent, agentFailures]] as const) {
    const row = await run('ApplyPatch', { input }, JSON.stringify({ success: true, files }));
    assert.deepEqual([row.status, row.title, row.content[0].changes], ['completed', 'Edited a.ts', [{ operation: 'modify', path: '/work/a.ts' }]]);
    assert.equal(row.rawOutput.text.match(/^diff --git /gm).length, 1);
    await until(() => failures().length === 2, 'the failed rows');
    assert.deepEqual(failures().map(({ title, rawInput, content }) => [title, rawInput.file_path, content]), [['Editing n.ts', '/work/n.ts', undefined], ['Editing ro.ts', '/work/ro.ts', undefined]]);
    assert.deepEqual(failures().map(({ rawOutput }) => rawOutput.text), [files[1], files[2]].map((file) => (file as { error: string }).error));
    assert.equal(new Set([row, ...failures()].map(({ toolCallId }) => toolCallId)).size, 3);
  }
});

test('a failed edit shows the error and no diff', async () => {
  const { main } = await rows();
  const row = await main('Edit', { file_path: '/work/x.ts', old_str: 'a', new_str: 'b' }, 'Error: no such text', true);
  assert.deepEqual([row.status, row.content, row.rawOutput.text], ['failed', undefined, 'Error: no such text']);
});

test('a command says how it ended, in its exit code and not in its output', async () => {
  const { main, agent } = await rows();
  const input = { command: 'bun test\necho done', summary: 'Run the tests', riskLevel: 'low' };
  const good = await main('Execute', input, 'not found: fine\n\n\n[Process exited with code 0]');
  assert.deepEqual([good.rawOutput.text, good.rawOutput.exitCode], ['not found: fine', 0]);
  assert.deepEqual([good.kind, good.rawInput], ['execute', { command: input.command, description: 'Run the tests' }]);
  const bad = await agent('Execute', input, 'Error: Command failed (exit code: 2)\nboom\n\n\n[Process exited with code 2]', true);
  assert.deepEqual([bad.status, bad.title, bad.rawOutput.text, bad.rawOutput.exitCode], ['failed', 'Run the tests', 'boom', 2]);
  const background = await agent('Execute', { command: input.command }, 'Background process started (PID: 5)');
  assert.deepEqual([background.title, 'exitCode' in background.rawOutput], ['bun test', false]);
});

test('a long output keeps its start and its end', async () => {
  const { main } = await rows();
  const { text } = (await main('Execute', { command: 'x' }, `first\n${'é long line\n'.repeat(20_000)}last\n\n\n[Process exited with code 1]`)).rawOutput;
  assert.ok(Buffer.byteLength(text) <= 64 * 1024);
  assert.match(text, /^first\n/);
  assert.match(text, /é long line\n\(\d+ bytes left out\)\né long line\n/);
  assert.match(text, /\nlast$/);
});

test('a read opens as the file, from the line it starts at', async () => {
  const { agent } = await rows();
  const read = async (result: string, more = {}) => (await agent('Read', { file_path: '/work/a.ts', ...more }, result)).rawOutput;
  assert.deepEqual((await read('5→const a = 1;\n6→\n7→const b = 2;')).file, { filePath: '/work/a.ts', content: 'const a = 1;\n\nconst b = 2;', startLine: 5, numLines: 3 });
  assert.deepEqual((await read('const a = 1;\n', { offset: '5' })).file, { filePath: '/work/a.ts', content: 'const a = 1;', startLine: 5, numLines: 1 });

  const outline = await read('5→class A {\n19→class B {');
  assert.deepEqual([outline.text, outline.file], ['5→class A {\n19→class B {', undefined], 'T3 would number line 19 as 6');

  const cut = await read('one\ntwo\nthr\n\n[... 900 bytes cut from the middle of 1000; whole output: Read /work/a.ts with offset/limit]\n\nlast\n');
  assert.deepEqual([cut.file.content, cut.file.numLines], ['one\ntwo', 2]);
  assert.ok(cut.file.totalLines > 2, 'T3 is told that there is more');
  const inNumber = await read('9→one\n10→two\n1\n\n[... 900 bytes cut from the middle of 1000; whole output: Read /work/a.ts with offset/limit]\n\n99→last');
  assert.deepEqual([inNumber.file?.content, inNumber.file?.startLine], ['one\ntwo', 9], 'cut inside the number of a line');
});

test('searches give T3 the keys it knows and one result per line', async () => {
  const { main, agent } = await rows();
  const matches = [
    { path: '/work/a.ts', line: 3, text: 'foo()', kind: 'match' },
    { path: '/work/a.ts', line: 4, text: 'next', kind: 'context' },
    { path: '/work/b.ts', line: 9, text: 'foo', kind: 'match' },
  ];
  const grep = await main('Grep', { pattern: 'foo', path: '/work/src', output_mode: 'content' }, JSON.stringify(matches));
  assert.equal(grep.rawOutput.text, '/work/a.ts:3:foo()\n/work/b.ts:9:foo');
  assert.deepEqual([grep.title, grep.kind, grep.rawInput], ['Grep', 'search', { pattern: 'foo', path: '/work/src' }]);
  const glob = await main('Glob', { patterns: ['*.ts', '*.js'] }, JSON.stringify(['/work/a.ts', '/work/b.js']));
  assert.deepEqual([glob.rawOutput.text, glob.rawInput], ['/work/a.ts\n/work/b.js', { glob: '*.ts, *.js', path: '/work' }]);
  assert.deepEqual(glob.locations, [{ path: '/work' }], 'T3 drops the results of a search without a path');
  const ls = await agent('LS', { directory_path: '/work' }, JSON.stringify([{ name: 'src', type: 'directory' }, { name: 'a.md', type: 'file' }]));
  assert.deepEqual([ls.title, ls.kind, ls.rawInput, ls.rawOutput.text], ['LS', 'other', { path: '/work' }, 'src/\na.md']);
  assert.equal((await agent('Grep', { pattern: 'x' }, '[]')).rawOutput.text, 'No matches found');
});

test('a search that finds a line which is itself a list shows that line', async () => {
  const { main, agent } = await rows();
  const match = '{"path":"/work/a.ts","line":3,"text":"foo()","kind":"match"}';
  const cut = '\n\n[... 512 bytes cut from the middle of 900; whole output: ## r1 in /tmp/log]\n\n';
  const content = { pattern: 'x', output_mode: 'content' };
  const cases: [string, Record<string, unknown>, string[]][] = [
    ['Grep', content, ['[null, 1]', '["a", "b"]', '[["a"]]', '[{}]', '[{"path":"/work/a.ts"}]', `[${match},null]`, `[null,${match}]`, `[${match},{"a":1},{"b"${cut}:1},${match}]`]],
    ['Grep', { pattern: 'x' }, ['[null, 1]', '["/work/a.ts", 2]']],
    ['Glob', { patterns: ['*'] }, ['[null, 1]', '["/work/a.ts", 2]', '[["/work/a.ts"]]', '[{}]']],
    ['LS', { directory_path: '/work' }, ['[null, 1]', '[{"name":"src","type":"directory"},{"type":"file"}]', '[[]]', '[{"name":7}]']],
  ];
  for (const [name, input, results] of cases) {
    for (const result of results) for (const run of [main, agent]) assert.equal((await run(name, input, result)).rawOutput.text, result);
  }
  const files = await main('Grep', { pattern: 'x', output_mode: 'file_paths' }, '["/work/a.ts","/work/b.ts"]');
  assert.equal(files.rawOutput.text, '/work/a.ts\n/work/b.ts', 'a search for files lists their names');
});

test('a list Droid cut in the middle still shows what is left of it', async () => {
  const { main } = await rows();
  const entry = (line: number) => JSON.stringify({ path: '/work/a.ts', line, text: 'x "}, {" y', kind: 'match' });
  const result = `[${entry(1)},${entry(2)},{"path":"/wor\n\n[... 512 bytes cut from the middle of 900; whole output: ## r1 in /tmp/log]\n\nt","kind":"match"},${entry(8)}]`;
  const { text } = (await main('Grep', { pattern: 'x' }, result)).rawOutput;
  assert.equal(text, '/work/a.ts:1:x "}, {" y\n/work/a.ts:2:x "}, {" y\n(512 bytes left out)\n/work/a.ts:8:x "}, {" y');
});

test('a web search names its query and links only to whole addresses', async () => {
  const { main, agent } = await rows();
  const result = 'Results\n   URL: https://example.com/a\n   URL: https://example.com/very/long/pa...\n';
  const onMain = await main('WebSearch', { query: 'acp v2' }, result);
  assert.deepEqual([onMain.title, onMain.kind], ['Web search', 'search'], 'T3 knows a web search by this title, and adds the query');
  assert.deepEqual(onMain.rawOutput.text.match(/https?:\/\/\S+/g), ['https://example.com/a']);
  assert.equal((await agent('WebSearch', { query: 'acp v2' }, result)).title, 'Web search: acp v2');
});

test('what agents do in the workstream reads as a sentence', async () => {
  const { main, agent } = await rows();
  const task = (status: string) => JSON.stringify({ task: { id: 'TASK-7', title: 'Fix it', status } });
  const receipt = JSON.stringify({ sessionId: AGENT, message: 'Message queued' });
  const todos = '1. [completed] One\n2. [in_progress] Two\n3. [pending] Three';
  const cases: [typeof main, string, Record<string, unknown>, string, string][] = [
    [agent, 'TodoWrite', { todos }, 'TODO List Updated', 'Tasks 1/3 · Two'],
    [main, 'SendMessage', { sessionId: AGENT, message: 'Hi' }, receipt, 'Message to Writer'],
    [agent, 'CreateTask', { title: 'Fix it' }, task('todo'), 'Added TASK-7: Fix it'],
    [agent, 'UpdateTask', { taskId: 'TASK-7', status: 'done' }, task('done'), 'Finished TASK-7: Fix it'],
    [main, 'RenameAgent', { sessionId: AGENT, title: 'Editor' }, receipt, 'Renamed Writer to Editor'],
    [main, 'ArchiveAgent', { sessionId: AGENT }, receipt, 'Archived Editor'],
    [main, 'RequestAttention', { note: 'Pick a plan', target: 'document://specs/checkout.md#prices' }, '{"path":"specs/checkout.md","heading":null}', 'Asked you to review checkout.md'],
  ];
  for (const [run, name, input, result, title] of cases) {
    const row = await run(name, input, result);
    assert.deepEqual([row.title, row.kind, row.rawOutput], [title, 'other', undefined], name);
  }
  assert.equal((await main('Skill', { skill: 'capture' }, 'Loaded')).title, 'Skill');
  assert.equal((await agent('FetchUrl', { url: 'https://example.com/a' }, 'A page')).title, 'Fetched example.com');
});

test('a withdrawn question and a session that was read are named by their result', async () => {
  const { main, agent } = await rows();
  const withdrawn = (id: string) => `Withdrew AskUser call ${id}; no answer to it will arrive.`;
  const none = 'No queued questions are waiting for the user.';
  const cases: [string, Record<string, unknown>, string, string][] = [
    ['WithdrawAskUser', { toolCallIds: ['a'] }, `${withdrawn('a')}\n${none}`, 'Withdrew a question'],
    ['WithdrawAskUser', { toolCallIds: ['a', 'b'] }, `${withdrawn('a')}\n${withdrawn('b')}\n${none}`, 'Withdrew 2 questions'],
    ['WithdrawAskUser', { toolCallIds: ['a'] }, `AskUser call a is not waiting for the user; nothing was withdrawn.\n${none}`, 'Could not withdraw a question'],
    ['WithdrawAskUser', {}, none, 'Checked for open questions'],
    ['ReadSession', { session: AGENT }, `Session ${AGENT}: "Fix the login"\nidle · 9 messages\n\nHello`, 'Read the session "Fix the login"'],
    ['ReadSession', { session: AGENT }, `Session ${AGENT}: untitled\nidle\n\nHello`, 'Read a session'],
  ];
  for (const [name, input, result, title] of cases) {
    for (const run of [main, agent]) {
      const row = await run(name, input, result);
      assert.deepEqual([row.title, row.kind, row.rawOutput.text], [title, 'other', result]);
    }
  }
});

test('a script without calls of its own shows its code and what it printed', async () => {
  const { main } = await rows();
  const script = '// Add numbers\noutput(1 + 1)';
  const row = await main('Script', { script }, [{ type: 'text', text: '2' }, { type: 'text', text: '[Script completed · 0.1 s elapsed · 0 calls · log: /tmp/x.log]' }]);
  assert.deepEqual([row.title, row.rawInput, row.rawOutput.text], ['js', { title: 'Add numbers', code: script }, '2']);
});

test('a script that Droid moves to the background before its first call gets no row of its own', async () => {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  const script = '// Look around\nawait tools.LS({ directory_path: "/work" })';
  const running = (id: string) => [
    { type: 'text', text: '[Script running · 0.0 s elapsed · last event 0.0 s ago · 0 pending calls]' },
    { type: 'text', text: JSON.stringify({ toolCallId: id, status: 'running' }) },
  ];
  fake.toolCall(ORCHESTRATOR, 'call_1', 'Script', { script }, running('call_1'));
  fake.send(ORCHESTRATOR, {
    type: 'create_message',
    message: { id: 'm-inner', role: 'assistant', content: [{ type: 'tool_use', id: 'call_1_1', name: 'LS', input: { directory_path: '/work' }, scriptExecution: { runId: 'call_1', outerToolUseId: 'call_1', seen: 0 } }] },
  });
  fake.send(ORCHESTRATOR, { type: 'tool_result', toolUseId: 'call_1_1', content: '[]', isError: false });
  // What a script prints may look like the notice, about another call.
  fake.toolCall(ORCHESTRATOR, 'call_2', 'Script', { script: 'output(status)' }, [{ type: 'text', text: JSON.stringify({ toolCallId: 'call_1', status: 'running' }) }]);
  const finished = () => h.of(sessionId, 'tool_call_update').filter((u) => u.status === 'completed').map((u) => u.toolCallId);
  await until(() => finished().includes('call_2'), 'the last row');
  assert.deepEqual(finished(), ['call_1_1', 'call_2']);
});

test('a script is named by its first comment, and not by what Droid reads before it', async () => {
  const { main } = await rows();
  const block = "// @input: body <<'EOF'\n// Not this\nEOF\n";
  const cases: [string, string | undefined][] = [
    [`${block}// Write word.txt\noutput(1)`, 'Write word.txt'],
    [`// @script id=x timeout=5\n${block}${block.replaceAll('EOF', 'END')}\n  // Write both\noutput(1)`, 'Write both'],
    [`${block}output(1)`, undefined],
    [block, undefined],
    ["// @input: body <<'EOF'\n// Not this", undefined],
    ['//\noutput(1) // Not this', undefined],
  ];
  for (const [script, title] of cases) assert.equal((await main('Script', { script }, 'Error', true)).rawInput.title, title, script);
});

test('long runs of blank lines do not hold up the bridge', async () => {
  const { main } = await rows();
  const start = performance.now();
  const row = await main('TodoWrite', { todos: `1. [completed] One\n2. [pending] Two${'\n'.repeat(2000)}` }, 'TODO List Updated');
  assert.equal(row.title, 'Tasks 1/2 · Two');
  assert.ok(performance.now() - start < 500, `${Math.round(performance.now() - start)} ms`);
});

test('a search for tools by name reads as their names', async () => {
  const { main, agent } = await rows();
  const cases = [
    ['select:tools.mcp.t3_code.html_preview,tools.mcp.t3_code.link_pull_request', 'Tool search: html preview, link pull request'],
    ['select:jira__get_issue, FetchUrl,tools.ConnectApp', 'Tool search: get issue, FetchUrl, ConnectApp'],
    ['pull request', 'Tool search: pull request'],
    ['select:', 'Tool search: select:'],
  ];
  for (const [query, title] of cases) {
    for (const run of [main, agent]) {
      const row = await run('ToolSearch', { query }, 'Loaded 2 Script tool(s)');
      assert.deepEqual([row.title, row.rawInput], [title, { query }]);
    }
  }
});

test('an MCP call names its server, by which T3 finds the icon', async () => {
  const { main, agent } = await rows();
  for (const run of [main, agent]) {
    const row = await run('linear__list_issues', { team: 'x' }, '{"issues":[]}');
    assert.deepEqual([row.title, row.kind, row._meta, row.rawInput], ['Linear: list issues', 'other', { serverId: 'linear', toolName: 'list_issues' }, { team: 'x' }]);
    assert.equal(row.rawOutput.text, '{"issues":[]}');
    assert.deepEqual((await run('my_notes__find__all', {}, 'x'))._meta, { serverId: 'my_notes', toolName: 'find__all' });
  }
});
