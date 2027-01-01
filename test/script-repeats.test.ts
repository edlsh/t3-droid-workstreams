import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mayRepeat } from '../src/script-repeats.ts';

const all = (expected: boolean, scripts: string[]) => {
  for (const script of scripts) assert.equal(mayRepeat(script), expected, script);
};

test('a tool call in a loop or a function may repeat', () => {
  all(true, [
    'for (const x of [1, 2]) await tools.Execute({});',
    'let i = 0;\nwhile (i++ < 3) { await tools.Execute({}); }',
    'do { await tools.Execute({}); } while (more());',
    '[1, 2].map((x) => tools.Execute({}));',
    'const o = { run(x) { return tools.Execute({}); } };',
    'const o = { get run() { return tools.Execute({}); } };',
    'const run = (r = tools.Execute({})) => r;\nrun();\nrun();',
    'const o = { run(r = tools.Execute({})) { return r; } };',
    'class Runs { it = tools.Execute({}); }',
    ...['catch', 'if', 'switch'].map((name) => `const job = { ${name}(x) { return tools.Execute({}); } };\nfor (const i of [1, 2]) await job.${name}(i);`),
    'run();\nrun();\nfunction run() { return tools.Execute({}); }',
    'const all = `${[1, 2].map((x) => tools.Execute({}))}`;',
  ]);
});

test('a tool that is handed on, or has another name, may repeat', () => {
  all(true, [
    'items.forEach(tools.Execute);',
    'await Promise.all(items.map(tools.Execute));',
    'await Array.fromAsync(items, tools.Execute);',
    'const { Execute } = tools; await Promise.all(items.map(Execute));',
    'const run = tools.Execute;\nfor (const x of [1, 2]) await run({});',
    "items.map(tools['Execute']);",
    'items.map(tools.Execute.bind(tools));',
    'const run = tools.Execute.valueOf();\nfor (const x of [1, 2]) await run({});',
    'const all = tools.valueOf();\nfor (const x of [1, 2]) await all.Execute({});',
    'for (const x of [1, 2]) await arguments[0].Execute({});',
    'for (const x of [1, 2]) await globalThis["tools"].Execute({});',
    'for (const x of [1, 2]) await eval("tools.Execute({})");',
  ]);
});

test('a function that comes from elsewhere may be a tool', () => {
  all(true, [
    "import { post } from '@factory/sdk/app/slack';\nfor (const channel of ['a', 'b']) await post({ channel, text: 'hi' });",
    "import * as slack from '@factory/sdk/app/slack';\n['a', 'b'].map((channel) => slack.post({ channel }));",
    '// @script: {"state": "s1"}\nfor (const name of [\'a\', \'b\']) await publish(name);',
    '// @script: {"st\\u0061te": "s1"}\nfor (const name of [\'a\', \'b\']) await publish(name);',
    '// @script: {"startInBackground": false, "state": "s1"}\nfor (const name of [\'a\', \'b\']) await publish(name);',
  ]);
});

test('text that may be code, or hide some, counts as a repeat', () => {
  all(true, [
    "const names = text.replace(/`/g, '').split(' ');\nfor (const name of names) await tools.Execute({ command: `npm publish` });",
    `const names = text.split(/"/);\nfor (const name of names) await tools.Execute({ command: "npm publish" });`,
    "const names = text.split(/'/);\nfor (const name of names) await tools.Execute({ command: 'npm publish' });",
    'for (const x of [1, 2]) await \\u0074ools.Execute({});',
    "// @input: note <<'other-tag'\na ` b\nother-tag\nfor (const x of [1, 2]) await tools.Execute({ command: 'a ` b' });",
    'await tools.Execute({ command: `npm test });',
    '<!-- `\nfor (const x of [1, 2]) await tools.Execute({});\n<!-- `',
    'a();\n--> `\nfor (const x of [1, 2]) await tools.Execute({});\n--> `',
  ]);
});

test('calls that stand by themselves do not repeat', () => {
  all(false, [
    'await tools.Execute({ command: "npm test" });',
    'const [a, b] = await Promise.all([tools.Read({ file_path: "a" }), tools.Read({ file_path: "b" })]);\noutput(a, b);',
    'const r = await tools.Execute({});\nr.forEach((x) => output(x));\nfor (const x of r) { output(`${x.name}: ${x.text}`); }',
    'if (a) await tools.Execute({});\nelse await tools.Read({});',
    'try { await tools.Execute({}); } catch (error) { output(error); }',
    'await tools.Execute({ command: await tools.Read({}) });',
    'await tools.app.slack.post({ text: "hi" });',
    '// for each of them, do it => now\nawait tools.Execute({ command: `for f in *; do echo ${name}; done`, summary: "do it => now" });',
    "// @script: {\"startInBackground\": true}\n// @input: note <<'EOF'\nIt's a ` and for (x) { tools.Execute }\nEOF\nawait tools.SendMessage({ message: inputs.note });",
  ]);
});

test('a big script is read quickly', () => {
  const started = performance.now();
  mayRepeat(`${'('.repeat(2_000)}${')'.repeat(2_000)};${'output("a", `b ${c}`);\n'.repeat(5_000)}await tools.Execute({});`);
  mayRepeat("// @input: a <<'EOF'\n".repeat(5_000));
  assert.ok(performance.now() - started < 1000);
});
