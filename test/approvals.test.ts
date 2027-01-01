import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeApproval, lineDiff } from '../src/approvals.ts';

const use = (name: string, input: Record<string, unknown>, details: Record<string, unknown> = {}) =>
  ({ toolUse: { type: 'tool_use', id: 't1', name, input }, confirmationType: details.type, details }) as any;
const call = (toolName: string, toolInput: Record<string, unknown>, confirmation: Record<string, unknown>) => ({ toolName, toolInput, confirmation });
const script = (code: string, ...calls: unknown[]) => use('Script', { script: code }, { type: 'script', calls });
const say = (...uses: any[]) => describeApproval(uses, 'Writer', '/work');

const EXECUTE = call('Execute', { command: 'npm test && rm -rf build', summary: 'Tidy up' }, { type: 'exec', command: 'npm, rm' });
const EDIT = call('Edit', { file_path: 'a.txt' }, { type: 'edit', filePath: '/work/a.txt', oldContent: 'one\ntwo\n', newContent: 'one\n2\n' });

test('a command of the orchestrator is shown as it is, one of an agent with its name', () => {
  const command = use('Execute', { command: 'npm test\nrm -rf build', summary: 'Tests' }, { type: 'exec', command: 'npm, rm' });
  assert.deepEqual(describeApproval([command], undefined, '/work'), { title: 'The orchestrator asks to run a command', text: 'npm test\nrm -rf build', files: undefined });
  assert.equal(say(command).text, 'Writer asks to run a command:\n\nnpm test\nrm -rf build');
});

test('a command that keeps running in the background says so, and not that a time limit ends it', () => {
  const start = use('Execute', { command: 'npm start', fireAndForget: true, timeout: 7200 }, { type: 'exec', command: 'npm' });
  const { title, text } = describeApproval([start], undefined, '/work');
  assert.equal(title, 'The orchestrator asks to run a command in the background');
  assert.equal(text, `${title}:\n\nIt keeps running until it ends or is stopped.\n\nnpm start`);
  const both = say(script('', call('Execute', start.toolUse.input, start.details), EXECUTE)).text;
  assert.match(both, /^1\. Run a command in the background:\nIt keeps running until it ends or is stopped\.\n\nnpm start$/m);
  assert.match(both, /^2\. Run a command:\nnpm test/m);
});

test('a command comes with its time limit and what Droid says about the risk, when there are any', () => {
  const text = (input: object, details: object = {}) => describeApproval([use('Execute', { command: 'make', ...input }, { type: 'exec', command: 'make', ...details })], undefined, '/work').text;
  assert.equal(text({ timeout: 300 }, { riskLevelReason: 'Writes to\n the build folder.' }), 'The orchestrator asks to run a command:\n\nDroid stops it after 5 minutes.\nRisk, according to Droid: Writes to the build folder.\n\nmake');
  assert.match(text({ riskLevelReason: 'Deletes files.' }), /:\n\nRisk, according to Droid: Deletes files\.\n\nmake$/);
  const limits = [1, 90, 60, 3600, 5400, 7200].map((timeout) => /after (.+)\./.exec(text({ timeout }))![1]);
  assert.deepEqual(limits, ['1 second', '90 seconds', '1 minute', '1 hour', '90 minutes', '2 hours']);
  assert.equal(text({ timeout: 0 }, { riskLevelReason: ' ' }), 'make');
});

test('everything a script or a batch will do is on the card', () => {
  const expected = `Writer asks to do 2 things:

1. Run a command:
npm test && rm -rf build

2. Edit /work/a.txt:
 one
-two
+2`;
  assert.equal(say(script('await tools.Execute({}); await tools.Edit({});', EXECUTE, EDIT)).text, expected);
  assert.equal(say(use('Execute', EXECUTE.toolInput, EXECUTE.confirmation), use('Edit', EDIT.toolInput, EDIT.confirmation)).text, expected);
});

test('a script that can repeat a call says so, and one that only talks about it does not', () => {
  const title = (code: string) => say(script(code, EXECUTE)).title;
  const maybe = 'Writer asks to run a command, maybe more than once';
  assert.equal(title('for (const x of [1, 2]) await tools.Execute({});'), maybe);
  assert.equal(title('[1, 2].map((x) => tools.Execute({}));'), maybe);
  assert.equal(title('const o = { run(x) { return tools.Execute({}); } };'), maybe);
  assert.equal(title('const run = tools.Execute;\nfor (const x of [1, 2]) await run({});'), maybe);
  assert.equal(title('const { Execute } = tools;\n[1, 2].map((x) => Execute({}));'), maybe);
  assert.equal(title('const r = await tools.Execute({});\nr.forEach((x) => output(x));'), 'Writer asks to run a command', 'only its results are looped over');
  assert.equal(say(use('Script', {}, { type: 'script', calls: [EXECUTE] })).title, maybe, 'without its code nobody knows');
  assert.equal(title('// wait for it\nif (a) await tools.Execute({ summary: "do it for me => now" });'), 'Writer asks to run a command');
});

test('files are named only when nothing but files changes, since T3 may accept those by itself', () => {
  const edit = use('Edit', EDIT.toolInput, EDIT.confirmation);
  assert.deepEqual(say(edit, use('Create', {}, { type: 'create', filePath: 'b.txt', content: 'x' })).files, ['/work/a.txt', '/work/b.txt']);
  assert.equal(say(edit, use('Execute', EXECUTE.toolInput, EXECUTE.confirmation)).files, undefined);
  assert.equal(say(script('await tools.Edit({});', EDIT)).files, undefined, 'a script may hold calls that Droid could not read');
  assert.equal(say(edit, script('await tools.Edit({});', EDIT)).files, undefined);
  const patch = use('ApplyPatch', {}, { type: 'apply_patch', filePath: 'a', patchContent: '*** Begin Patch', files: [{ filePath: 'a', operation: 'update', moveTo: '../b' }] });
  assert.deepEqual([say(patch).text, say(patch).files], ['Writer asks to change files:\n\n*** Begin Patch', ['/work/a', '/b']]);
});

test('a patch without a list of files is filed under all it names, or under none', () => {
  const files = (lines: string[], details: object = {}) => {
    const patchContent = ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');
    return say(use('ApplyPatch', { input: patchContent }, { type: 'apply_patch', filePath: 'a.txt', fileName: 'a.txt', patchContent, ...details })).files;
  };
  const a = ['*** Update File: a.txt', '@@', ' one', '-two', '+2', '', '*** End of File'];
  assert.deepEqual(files(a), ['/work/a.txt']);
  assert.deepEqual(files([...a, '*** Update File: /etc/hosts', '@@', '-x', '+y']), ['/work/a.txt', '/etc/hosts']);
  assert.deepEqual(files(['*** Update File: a.txt', '*** Move to: ../b.txt', '@@', '-x', '+*** Delete File: c']), ['/work/a.txt', '/b.txt']);
  assert.deepEqual(files(a, { files: [] }), ['/work/a.txt']);
  for (const unclear of ['*** Rename File: /etc/hosts', '*** Update File: /etc/hosts\r', '*** Update File: ~/.zshrc', ' *** Update File: /etc/hosts', '> /etc/hosts']) {
    assert.equal(files([...a, unclear]), undefined, unclear);
  }
  assert.equal(files(a, { filePath: '/elsewhere/a.txt' }), undefined, 'its paths start from another folder');
  assert.equal(files([]), undefined);
});

test('a change in the home folder never passes for one in the workspace', () => {
  const files = (type: string, details: object) => say(use('Tool', {}, { type, filePath: 'a.txt', ...details })).files;
  const patch = (path: string) => `*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n*** Delete File: ${path}\n*** End Patch`;
  for (const filePath of ['~/.zshrc', ' ~/.zshrc', '\t~/.zshrc', '~root/.profile', '~']) {
    assert.equal(files('create', { filePath, content: 'x' }), undefined, filePath);
    assert.equal(files('edit', { filePath, oldContent: 'a', newContent: 'b' }), undefined, filePath);
    assert.equal(files('apply_patch', { patchContent: patch(filePath) }), undefined, filePath);
    assert.equal(files('apply_patch', { patchContent: '', files: [{ filePath: 'a.txt', moveTo: filePath }] }), undefined, filePath);
  }
  assert.deepEqual(files('apply_patch', { patchContent: patch('b~/c~') }), ['/work/a.txt', '/work/b~/c~']);
});

test('a new file, an MCP tool, a web page and a kind of approval nobody knows show all they have', () => {
  assert.equal(say(use('Create', {}, { type: 'create', filePath: 'n.txt', content: 'a\nb\n' })).text, 'Writer asks to create n.txt:\n\n+a\n+b');
  assert.equal(say(use('github__close', { id: 7, force: true }, { type: 'mcp_tool', serverName: 'github', actualToolName: 'close' })).text, 'Writer asks to use close from github:\n\nid: 7\nforce: true');
  assert.equal(say(use('FetchUrl', { url: 'https://example.com' }, { type: 'exec', command: 'Fetch URL' })).text, 'Writer asks to use FetchUrl:\n\nurl: https://example.com');
  assert.equal(say(use('Execute', { command: 'curl x' }, { type: 'sandbox_violation', target: 'x.com' })).text, 'Writer asks to use Execute:\n\ntarget: x.com\ncommand: curl x');
  assert.equal(say(use('Edit', { file_path: 'a', old_str: 'b' }, { type: 'edit', filePath: 'a' })).files, undefined, 'an edit without its text shows its input instead');
});

test('a card that leaves something out says so before anything else', () => {
  const { text } = say(use('Execute', { command: `start ${'x'.repeat(150_000)} end` }, { type: 'exec' }));
  assert.ok(text.length <= 100_000, 'T3 would cut it once more');
  const [, left] = /^Too long to show in full: (\d+) characters are left out below\./.exec(text)!;
  assert.ok(text.includes(`[${left} characters left out]`) && text.endsWith(' end'));
  assert.equal(Number(left), 'Writer asks to run a command:\n\n'.length + 150_010 - (text.match(/x/g)!.length + 'Writer asks to run a command:\n\n'.length + 'start  end'.length));
});

test('a diff shows each change with the lines around it', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const after = lines.with(1, 'second').with(19, 'twentieth').toSpliced(25, 1);
  assert.equal(
    lineDiff(lines.join('\n'), after.join('\n')),
    ` line 1
-line 2
+second
 line 3
 line 4
 line 5
@@ line 17 @@
 line 17
 line 18
 line 19
-line 20
+twentieth
 line 21
 line 22
 line 23
 line 24
 line 25
-line 26
 line 27
 line 28
 line 29`,
  );
  assert.equal(lineDiff('a\n', 'a'), '(Removes the line break at the end of the file.)');
  assert.equal(lineDiff('a', 'a'), 'No changes.');
});

test('a rewrite of a big file is compared quickly', () => {
  const file = (word: string) => Array.from({ length: 20_000 }, (_, i) => `${word} ${i}`).join('\n');
  const started = performance.now();
  assert.equal(lineDiff(file('old'), file('new')).split('\n').length, 40_000);
  assert.ok(performance.now() - started < 1000);
});
