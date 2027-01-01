import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store, type SavedSession } from '../src/state.ts';
import { openThread, temporaryDir } from './fake.ts';

const ID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const WORKSTREAM = '33333333-3333-4333-8333-333333333333';

const session = (more: Partial<SavedSession> = {}): SavedSession => ({
  id: ID,
  cwd: '/work',
  config: { model: 'big', autonomy: 'high' },
  orchestratorId: WORKSTREAM,
  lastSeq: 3,
  agents: [{ id: 'a', title: 'First', lastSeq: 5 }],
  tasks: [{ id: 'T1', title: 'One', status: 'todo' }] as SavedSession['tasks'],
  savedAt: 1,
  ...more,
});

test('two bridges on one thread keep what the other saved', () => {
  const dir = temporaryDir();
  const [old, replacement] = [new Store(dir), new Store(dir)];
  const mine = session();
  old.save(mine);
  const theirs = replacement.load(ID)!;
  theirs.config = { model: 'small', autonomy: 'low' };
  theirs.lastSeq = 20;
  theirs.agents = [{ id: 'a', title: 'Renamed', lastSeq: 9 }, { id: 'b', title: 'Second', lastSeq: 1 }];
  theirs.tasks = [{ ...theirs.tasks[0]!, status: 'done' }] as SavedSession['tasks'];
  replacement.save(theirs);

  mine.lastSeq = 7;
  mine.mode = 'plan';
  mine.agents.push({ id: 'c', title: 'Third', lastSeq: 2 });
  old.save(mine);

  const saved = new Store(dir).load(ID)!;
  assert.deepEqual(saved.config, { model: 'small', autonomy: 'low' });
  assert.deepEqual([saved.lastSeq, saved.mode, saved.tasks[0]!.status], [20, 'plan', 'done']);
  assert.deepEqual(saved.agents, [{ id: 'a', title: 'Renamed', lastSeq: 9 }, { id: 'b', title: 'Second', lastSeq: 1 }, { id: 'c', title: 'Third', lastSeq: 2 }]);
});

test('a stale task list preserves deletions by another bridge and additions by either one', () => {
  const dir = temporaryDir();
  const a = new Store(dir);
  const b = new Store(dir);
  const first = session();
  a.save(first);
  const second = b.load(ID)!;
  second.tasks = [{ ...second.tasks[0]!, id: 'T2' }];
  b.save(second);
  first.tasks.push({ ...first.tasks[0]!, id: 'T3' });
  a.save(first);
  assert.deepEqual(b.load(ID)!.tasks.map((task) => task.id).sort(), ['T2', 'T3']);
});

for (const action of ['delete', 'save', 'crash']) {
  test(`a second bridge can ${action === 'crash' ? 'save after a crash' : action} while the first is about to publish`, async (t) => {
    const dir = temporaryDir();
    const store = new Store(dir);
    const mine = session();
    store.save(mine);
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { Store } from ${JSON.stringify(new URL('../src/state.ts', import.meta.url).href)};
      const store = new Store(process.argv[1]);
      const saved = store.load(process.argv[2]);
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to.endsWith('.json')) {
          fs.writeSync(1, 'ready');
          if (process.argv[3] === 'crash') process.exit(42);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
        }
        rename(from, to);
      };
      syncBuiltinESMExports();
      store.save({ ...saved, lastSeq: 11 });
    `, dir, ID, action]);
    t.after(() => { child.kill(); });
    const exit = once(child, 'exit');
    const ready = await Promise.race([once(child.stdout, 'data'), exit]);
    assert.equal(String(ready[0]), 'ready');
    if (action === 'crash') assert.equal((await exit)[0], 42);
    if (action === 'delete') store.remove(ID);
    else store.save({ ...mine, config: { model: 'small', autonomy: 'low' } });
    if (action !== 'crash') assert.equal((await exit)[0], 0);
    const saved = new Store(dir).load(ID);
    if (action === 'delete') assert.equal(saved, undefined);
    else {
      assert.deepEqual(saved?.config, { model: 'small', autonomy: 'low' });
      assert.equal(saved?.lastSeq, action === 'crash' ? 3 : 11);
    }
  });
}

test('what the bridge of a deleted thread saves late does not count as seen in the thread that took its place', () => {
  const dir = temporaryDir();
  const [old, replacement] = [new Store(dir), new Store(dir)];
  const mine = session({ threadId: 'first' });
  old.save(mine);
  const theirs = { ...replacement.load(ID)!, threadId: 'second', agents: [{ id: 'a', title: 'First', lastSeq: -1 }] };
  const sees = (lastSeq: number) => old.save(Object.assign(mine, { lastSeq, agents: [{ id: 'a', title: 'First', lastSeq }] }));
  sees(8);
  replacement.save(theirs);
  sees(9);

  const saved = new Store(dir).load(ID)!;
  assert.deepEqual([saved.threadId, saved.lastSeq, saved.agents[0]!.lastSeq], ['second', 3, -1]);
});

test('a thread deleted by one bridge is not brought back by another', () => {
  const dir = temporaryDir();
  const store = new Store(dir);
  store.save(session());
  new Store(dir).remove(ID);
  store.save(session({ lastSeq: 9 }));
  assert.equal(new Store(dir).load(ID), undefined);
});

test('a damaged file is set aside, and the bridge that still has the thread writes it again', (t) => {
  t.mock.method(console, 'error', () => {});
  const dir = temporaryDir();
  const store = new Store(dir);
  store.save(session());
  const path = join(dir, `${ID}.json`);
  for (const text of ['{"id":"1111', 'null', '{}', '']) {
    writeFileSync(path, text);
    assert.equal(new Store(dir).load(ID), undefined, text);
    assert.equal(readFileSync(`${path}.damaged`, 'utf8'), text);
    assert.deepEqual([...new Store(dir).byOrchestrator()], []);
  }
  store.save(session({ lastSeq: 9 }));
  assert.equal(new Store(dir).load(ID)?.lastSeq, 9);
  store.remove(ID);
  assert.deepEqual(readdirSync(dir), []);
});

test('a file from version 0.1.1 loads as it is', () => {
  const dir = temporaryDir();
  const file = `{"id":"${ID}","cwd":"/work","config":{"model":"big","autonomy":"high","effort":"low"},"lastSeq":12,"agents":[{"id":"a","title":"First","lastSeq":5}],"tasks":[{"id":"T1","title":"One","status":"todo"}],"savedAt":1767100000000,"orchestratorId":"${WORKSTREAM}"}`;
  writeFileSync(join(dir, `${ID}.json`), file);
  const store = new Store(dir);
  assert.deepEqual(store.load(ID), JSON.parse(file));
  assert.deepEqual([...store.byOrchestrator()], [[WORKSTREAM, ID]]);
});

test('temporary files of bridges that died are removed, and those in use are not', () => {
  const dir = temporaryDir();
  const [dead, used] = [join(dir, `${ID}.json.1.tmp`), join(dir, `${OTHER}.json.2.tmp`)];
  writeFileSync(dead, '{');
  writeFileSync(used, '{');
  utimesSync(dead, new Date(0), new Date(0));
  new Store(dir);
  assert.deepEqual([existsSync(dead), existsSync(used)], [false, true]);
});

test('a save that fails does not end the turn', (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const notAFolder = join(temporaryDir(), 'file');
  writeFileSync(notAFolder, '');
  new Store(notAFolder).save(session());
  assert.equal(errors.mock.callCount(), 1);
});

test('a workstream that two threads know belongs to the one saved last', () => {
  const store = new Store(temporaryDir());
  store.save(session({ savedAt: 5 }));
  store.save(session({ id: OTHER, savedAt: 9 }));
  assert.deepEqual([...store.byOrchestrator()], [[WORKSTREAM, OTHER]]);
});

test('a thread is saved once its workstream starts, not when T3 only reads its options', async () => {
  const { h, sessionId } = await openThread();
  const files = () => readdirSync(h.stateDir).filter((name) => name.includes('.json'));
  await h.agent.request('session/set_config_option', { sessionId, configId: 'model', type: 'id', value: 'small' });
  assert.deepEqual(files(), []);
  await h.prompt(sessionId, 'Go');
  assert.deepEqual(files(), [`${sessionId}.json`]);
  assert.equal(new Store(h.stateDir).load(sessionId)?.config.model, 'small');
});
