import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Translator } from '../src/translate.ts';

/** Any JSON can be in the arguments a model wrote and in what a tool returns. The one with `toString` is no text at all. */
const ODD: unknown[] = JSON.parse(
  '[null, 0, -1.5, true, "", "x", [], [null, 1], [[["x"]]], {}, {"toString": 1, "valueOf": 1}, [{"toString": 1, "valueOf": 1}]]',
);

/** Every tool with a card of its own, one of an MCP server and one nobody knows, each with usual arguments. */
const TOOLS: Record<string, Record<string, unknown>> = {
  Execute: { command: 'ls', summary: 'List' },
  Read: { file_path: '/w/a.ts', offset: 1, limit: 2 },
  Create: { file_path: '/w/a.ts', content: 'x' },
  Edit: { file_path: '/w/a.ts' },
  MultiEdit: { file_path: '/w/a.ts' },
  ApplyPatch: { input: '*** Add File: a.ts\n+x\n*** Update File: b.ts\n*** Move to: c.ts' },
  Grep: { pattern: 'x', path: '/w', output_mode: 'content' },
  Glob: { patterns: ['*'], folder: '/w' },
  LS: { directory_path: '/w' },
  WebSearch: { query: 'x' },
  FetchUrl: { url: 'https://example.com' },
  Skill: { skill: 'capture' },
  TodoWrite: { todos: '1. [pending] One' },
  Script: { script: '// Add\noutput(1)' },
  AskUser: { questions: [] },
  SpawnAgent: { title: 'Writer', prompt: 'Go' },
  SendMessage: { sessionId: 'agent-1', message: 'Hi' },
  RenameAgent: { sessionId: 'agent-1', title: 'Editor' },
  ArchiveAgent: { sessionId: 'agent-1' },
  InterruptAgent: { sessionId: 'agent-1' },
  MessageUser: { text: 'Done' },
  ListAgents: {},
  ListTasks: { statuses: ['todo'] },
  ReadTask: { taskId: 'TASK-1' },
  DeleteTask: { taskId: 'TASK-1' },
  CreateTask: { title: 'Fix it', status: 'todo' },
  UpdateTask: { taskId: 'TASK-1', status: 'done', title: 'Fix it' },
  WaitFor: { id: 'x', action: 'wait' },
  RequestAttention: { target: 'document://a.md', note: 'Look' },
  WithdrawAskUser: { toolCallIds: ['a'] },
  ReadSession: { session: 'agent-1' },
  ToolSearch: { query: 'x' },
  Task: { description: 'Look', prompt: 'Go' },
  linear__list_issues: { team: 'x' },
  Unheard: { path: '/w' },
};

/** What the bridge reads out of a result, inside a result that is right otherwise. */
const RESULTS: ((odd: unknown) => unknown)[] = [
  (odd) => odd,
  (odd) => [odd],
  (task) => ({ task }),
  (id) => ({ task: { id, title: 'Fix it', status: 'todo' } }),
  (title) => ({ task: { id: 'TASK-1', title, status: 'todo' } }),
  (status) => ({ task: { id: 'TASK-1', title: 'Fix it', status } }),
  (files) => ({ files }),
  (file) => ({ files: [file] }),
  (file_path) => ({ file_path, unifiedDiff: '@@ -1 +1 @@\n-a\n+b\n' }),
  (unifiedDiff) => ({ file_path: '/w/a.ts', unifiedDiff, diff: unifiedDiff }),
  (sessionId) => ({ sessionId }),
  (text) => ({ text }),
  (path) => ({ path, heading: path }),
  (error) => ({ toolCallId: 'x', status: 'failed', error }),
];

/** Runs one call to its end and checks that its row, or what took the place of a row, is whole. */
function check(name: string, input: unknown, result: unknown): void {
  for (const worker of [false, true]) {
    for (const isError of [false, true]) {
      const what = `${name} ${JSON.stringify(input)} → ${JSON.stringify(result)}${isError ? ', failed' : ''}`;
      const [updates, told]: [any[], object[]] = [[], []];
      const tell = (event: object) => void told.push(event);
      const translator = new Translator(
        { emit: (update) => void updates.push(update), worker, cwd: '/w', onSpawn: tell, onSend: tell, onRename: tell, onTask: tell },
        () => 'Writer',
      );
      const toolUse = { type: 'tool_use', id: 'c1', name, input };
      assert.doesNotThrow(() => {
        translator.handle({ type: 'tool_call', toolUse } as never);
        translator.message({ id: 'm1', role: 'assistant', content: [toolUse] } as never);
        translator.handle({ type: 'tool_result', toolUseId: 'c1', content: result, isError } as never);
      }, what);

      for (const event of told) for (const value of Object.values(event)) assert.equal(typeof value, 'string', what);
      const row = updates.at(-1);
      if (name === 'AskUser' && !isError) assert.equal(row, undefined);
      else if (row?.toolCallId !== 'c1') assert.ok(!isError && (told.length > 0 || row !== undefined), `${what} left no trace`);
      else {
        assert.equal(row.status, isError ? 'failed' : 'completed', what);
        assert.doesNotMatch(row.title, /undefined|\[object|^$/, what);
        if (isError && typeof result === 'string' && name !== 'Script') assert.equal(row.rawOutput.text, result, what);
      }
    }
  }
}

test('no argument a model can write breaks a row', () => {
  for (const [name, usual] of Object.entries(TOOLS)) {
    for (const odd of ODD) {
      check(name, odd, 'Done');
      for (const key of Object.keys(usual)) check(name, { ...usual, [key]: odd }, '{}');
    }
    check(name, {}, '{}');
  }
});

test('no result a tool can return breaks a row', () => {
  for (const [name, usual] of Object.entries(TOOLS)) {
    for (const odd of ODD) {
      for (const make of RESULTS) check(name, usual, JSON.stringify(make(odd)));
      for (const content of [odd, [odd], [{ type: 'text', text: odd }], [{ type: 'text', text: 'x' }, { type: odd }]]) check(name, usual, content);
    }
  }
});
