import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { mkdirSync, renameSync, rmSync, writeFileSync, type FSWatcher } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { readTasks, TaskFiles, type FoundTasks } from '../src/task-files.ts';
import { FakeDroid, harness, openThread, ORCHESTRATOR, temporaryDir, tick, until as untilSoon } from './fake.ts';

/** On a busy Mac changed files are reported seconds late, or only found by the next look at them all. */
const until = (condition: () => unknown, what: string) => untilSoon(condition, what, 25_000);

type Harness = ReturnType<typeof harness>;

const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const task = (id: string, status: string, second = 0, more: Record<string, unknown> = {}) => ({ id, title: `Do ${id}`, status, updated_at: at(second), ...more });

/** Writes a task as Droid does: read-only, and by replacing the file. */
function put(docs: string, value: { id: string }) {
  const folder = join(docs, 'tasks', value.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, '.new'), JSON.stringify(value), { mode: 0o444 });
  renameSync(join(folder, '.new'), join(folder, 'task.json'));
}

const remove = (docs: string, id: string) => rmSync(join(docs, 'tasks', id), { recursive: true });
const plans = (h: Harness, sessionId: string): string[][] => h.of(sessionId, 'plan_update').map((u) => u.plan.entries.map((e: any) => `${e.content}: ${e.status}`));
const shows = (h: Harness, sessionId: string, ...steps: string[]) => until(() => JSON.stringify(plans(h, sessionId).at(-1)) === JSON.stringify(steps), `the plan ${steps.join(', ') || 'without steps'}`);

/** A thread in its first turn, whose shared documents are in `docs`. */
async function working(docs = temporaryDir()) {
  const { fake, h, sessionId } = await openThread();
  await h.prompt(sessionId, 'Go');
  fake.takePrompt();
  fake.send(ORCHESTRATOR, { type: 'settings_updated', settings: { sharedFolderPath: docs } });
  return { fake, h, sessionId, docs };
}

test('the plan follows the task files, whoever changes them', async () => {
  const { h, sessionId, docs } = await working();
  put(docs, task('TASK-10', 'todo'));
  put(docs, task('TASK-9', 'in_review'));
  await shows(h, sessionId, 'TASK-9 Do TASK-9: in_progress', 'TASK-10 Do TASK-10: pending');
  put(docs, task('TASK-9', 'done', 1));
  await shows(h, sessionId, 'TASK-9 Do TASK-9: completed', 'TASK-10 Do TASK-10: pending');
  put(docs, task('TASK-10', 'canceled', 1));
  await shows(h, sessionId, 'TASK-9 Do TASK-9: completed');
  remove(docs, 'TASK-9');
  await shows(h, sessionId);
  await h.bridge.shutdown();
});

test('the documents may appear later than their address, and go away again', async () => {
  const docs = join(temporaryDir(), 'later');
  const { fake, h, sessionId } = await working(docs);
  await sleep(20);
  mkdirSync(docs);
  fake.working(ORCHESTRATOR, true);
  await sleep(1100);
  put(docs, task('TASK-1', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending');
  const before = plans(h, sessionId).length;
  rmSync(docs, { recursive: true });
  await sleep(300);
  assert.equal(plans(h, sessionId).length, before, 'documents that are gone say nothing about the tasks');
  await h.bridge.shutdown();
});

test('between turns T3 is told nothing, and the next turn starts with the newest plan', async () => {
  const { fake, h, sessionId, docs } = await working();
  put(docs, task('TASK-1', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending');
  fake.working(ORCHESTRATOR, false);
  await tick();
  const before = h.seen.length;
  put(docs, task('TASK-1', 'done', 1));
  await until(() => h.status(sessionId)?.tasks?.[0]?.status === 'done', 'the status file');
  assert.equal(h.seen.length, before);
  // The orchestrator wakes up by itself, for which T3 opens a turn.
  fake.working(ORCHESTRATOR, true);
  await shows(h, sessionId, 'TASK-1 Do TASK-1: completed');
  await h.bridge.shutdown();
});

test('changes made while T3 was closed show with the next prompt and not before', async () => {
  const { h, sessionId, docs } = await working();
  put(docs, task('TASK-1', 'todo'));
  put(docs, task('TASK-2', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending', 'TASK-2 Do TASK-2: pending');
  await h.bridge.shutdown();
  put(docs, task('TASK-1', 'done', 1));
  remove(docs, 'TASK-2');

  const again = harness(new FakeDroid(), h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await until(() => again.status(sessionId)?.tasks?.length === 1, 'the status file');
  await sleep(1100);
  assert.deepEqual(plans(again, sessionId), []);
  await again.prompt(sessionId, 'Go on');
  await shows(again, sessionId, 'TASK-1 Do TASK-1: completed');
  assert.equal(plans(again, sessionId).length, 1);
  await again.bridge.shutdown();
});

test('a list that emptied while T3 was closed is hidden', async () => {
  const { h, sessionId, docs } = await working();
  put(docs, task('TASK-1', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending');
  await h.bridge.shutdown();
  rmSync(join(docs, 'tasks'), { recursive: true });
  const again = harness(new FakeDroid(), h.stateDir);
  await again.initialize();
  await again.agent.request('session/resume', { sessionId, cwd: '/work' });
  await until(() => again.status(sessionId)?.tasks?.length === 0, 'the status file');
  await again.prompt(sessionId, 'Go on');
  await shows(again, sessionId);
  await again.bridge.shutdown();
});

test('a file that is older than a tool result changes nothing', async () => {
  const { fake, h, sessionId, docs } = await working();
  const call = (id: string, name: string, result: unknown) => fake.toolCall(ORCHESTRATOR, id, name, {}, JSON.stringify(result));
  put(docs, task('TASK-1', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending');
  call('a', 'UpdateTask', { task: task('TASK-1', 'done', 5) });
  call('b', 'CreateTask', { task: task('TASK-2', 'todo', 5) });
  await shows(h, sessionId, 'TASK-1 Do TASK-1: completed', 'TASK-2 Do TASK-2: pending');
  // Another change makes the bridge read all files, of which these two still lag behind.
  put(docs, task('TASK-3', 'todo', 5));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: completed', 'TASK-2 Do TASK-2: pending', 'TASK-3 Do TASK-3: pending');

  call('c', 'DeleteTask', { taskId: 'TASK-1', deletedPaths: ['tasks/TASK-1/task.json'] });
  await shows(h, sessionId, 'TASK-2 Do TASK-2: pending', 'TASK-3 Do TASK-3: pending');
  put(docs, task('TASK-3', 'done', 6));
  await shows(h, sessionId, 'TASK-2 Do TASK-2: pending', 'TASK-3 Do TASK-3: completed');
  await h.bridge.shutdown();
});

test('a damaged file keeps its task as it was', async () => {
  const { h, sessionId, docs } = await working();
  put(docs, task('TASK-1', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending');
  rmSync(join(docs, 'tasks', 'TASK-1', 'task.json'));
  writeFileSync(join(docs, 'tasks', 'TASK-1', 'task.json'), '{"id": "TASK-1", "ti');
  put(docs, task('TASK-2', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending', 'TASK-2 Do TASK-2: pending');
  await h.bridge.shutdown();
});

test('the same plan is not sent twice in a turn', async () => {
  const { h, sessionId, docs } = await working();
  put(docs, task('TASK-1', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending');
  put(docs, task('TASK-1', 'todo', 1, { stage: 'QA' }));
  await until(() => h.status(sessionId)?.tasks?.[0]?.stage === 'QA', 'the status file');
  assert.equal(plans(h, sessionId).length, 1);
  await h.bridge.shutdown();
});

test("a step stays at work in the next turn, which T3 believes only from that turn's own plan", async () => {
  const { fake, h, sessionId, docs } = await working();
  put(docs, task('TASK-1', 'in_progress'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: in_progress');
  fake.working(ORCHESTRATOR, false);
  await h.prompt(sessionId, 'And?');
  await until(() => plans(h, sessionId).length === 2, 'the plan of the second turn');
  await h.bridge.shutdown();
});

test('the status file has the tasks in the words of Droid', async () => {
  const { h, sessionId, docs } = await working();
  put(docs, task('TASK-2', 'canceled'));
  put(docs, task('TASK-1', 'in_review', 0, { stage: 'QA' }));
  await until(() => h.status(sessionId)?.tasks?.length === 2, 'the tasks');
  assert.deepEqual(h.status(sessionId).tasks, [{ id: 'TASK-1', title: 'Do TASK-1', status: 'in_review', stage: 'QA' }, { id: 'TASK-2', title: 'Do TASK-2', status: 'canceled' }]);
  await h.bridge.shutdown();
});

test('a thread keeps one watch, and none once it is closed', async (t) => {
  const open = new Set<FSWatcher>();
  const topLevel = new Set<FSWatcher>();
  const recursiveRoots = new Map<string, number>();
  const releaseRoot = (root: string) => {
    const left = (recursiveRoots.get(root) ?? 1) - 1;
    if (left <= 0) recursiveRoots.delete(root);
    else recursiveRoots.set(root, left);
  };
  const { watch } = fs;
  t.mock.method(fs, 'watch', (...args: Parameters<typeof watch>) => {
    const [target, maybeOptions] = args as [fs.PathLike, fs.WatchOptions | fs.WatchListener<string> | BufferEncoding | null | undefined];
    const path = resolve(String(target));
    const options = typeof maybeOptions === 'object' && maybeOptions !== null ? maybeOptions : undefined;
    const isRecursive = options?.recursive === true;
    // On Linux, Node's recursive fs.watch() opens internal non-recursive child watches for each directory.
    const isInternal =
      options?.recursive === undefined &&
      [...recursiveRoots.keys()].some((root) => path === root || path.startsWith(`${root}${sep}`));
    if (isRecursive) recursiveRoots.set(path, (recursiveRoots.get(path) ?? 0) + 1);
    let watcher: FSWatcher;
    try {
      watcher = watch(...args);
    } catch (error) {
      if (isRecursive) releaseRoot(path);
      throw error;
    }
    open.add(watcher);
    if (!isInternal) topLevel.add(watcher);
    return watcher.on('close', () => {
      open.delete(watcher);
      topLevel.delete(watcher);
      if (isRecursive) releaseRoot(path);
    });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const { h, sessionId, docs } = await working();
  await until(() => topLevel.size === 1, 'a watch for the folder of tasks to appear');
  put(docs, task('TASK-1', 'todo'));
  await shows(h, sessionId, 'TASK-1 Do TASK-1: pending');
  assert.equal(topLevel.size, 1);
  await h.bridge.shutdown();
  await until(() => open.size === 0, 'the watch to end');
});

for (const [what, watch] of [
  ['the system never reports', () => Object.assign(new EventEmitter(), { close() {} })],
  [
    'the system refuses to watch for',
    () => {
      throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    },
  ],
] as const)
  test(`a change that ${what} is found by looking again`, async (t) => {
    t.mock.method(fs, 'watch', watch as never);
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const logged = t.mock.method(console, 'error', () => {});
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const docs = temporaryDir();
    put(docs, task('TASK-1', 'todo'));
    let found: FoundTasks | undefined;
    const files = new TaskFiles((now) => (found = now));
    const seconds = async (count: number, expected?: string) => {
      for (let i = 0; i < count; i++) {
        t.mock.timers.tick(1000);
        // Real disk reads are not driven by the mocked clock; give them real time after each tick.
        const deadline = performance.now() + 50;
        while (performance.now() < deadline && (expected === undefined || found?.tasks[0]?.status !== expected)) {
          await new Promise((resolve) => setImmediate(resolve));
        }
        if (expected !== undefined && found?.tasks[0]?.status === expected) return;
      }
    };
    files.follow(docs);
    // The first phase must use up the startup look and all 30 mocked seconds, so only the periodic recheck can find the change.
    await seconds(30);
    assert.equal(found?.tasks[0]?.status, 'todo');
    put(docs, task('TASK-1', 'done', 1));
    await seconds(30, 'done');
    assert.equal(found?.tasks[0]?.status, 'done');
    files.close();
    assert.ok(logged.mock.callCount() <= 1, 'the log says it once');
  });

test('the files are only read', async () => {
  const docs = temporaryDir();
  put(docs, task('TASK-1', 'todo'));
  writeFileSync(join(docs, 'tasks', 'notes.md'), 'not a task');
  mkdirSync(join(docs, 'tasks', 'empty'));
  assert.deepEqual(await readTasks(docs), { tasks: [{ id: 'TASK-1', title: 'Do TASK-1', status: 'todo', updatedAt: at(0) }], unreadable: [] });
  assert.equal(await readTasks(join(docs, 'missing')), undefined);
});
