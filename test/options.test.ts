import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ModelInfo } from '@factory/droid-sdk';
import { inspectModelMenu, readModelMenu } from '../src/model-menu.ts';
import { configOptions, modelSettings, NO_CATALOG, PLAN_TOOLS, startingConfig, usableModels, withOption, withSettings, type Catalog, type Config } from '../src/options.ts';

/** What T3 shows of an option's choices; it drops the rest without a word. */
const SHOWN_BY_T3 = 64;

const model = (displayName: string, more: Record<string, unknown> = {}) =>
  ({ id: displayName, displayName, isCustom: false, supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high', ...more }) as unknown as ModelInfo;
const mine = (displayName: string, behavesLikeModelId?: string) => model(displayName, { id: `custom:${displayName}`, isCustom: true, behavesLikeModelId });

const catalog = (models: ModelInfo[], more: Partial<Catalog> = {}): Catalog => ({ models, autonomyLevels: ['off', 'low', 'medium', 'high'], defaults: {}, ...more });

const ALL = ['off', 'low', 'medium', 'high', 'xhigh', 'max'];
const opus = model('Opus', { supportedReasoningEfforts: ALL, defaultReasoningEffort: 'medium' });
const flash = model('Flash', { supportedReasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high' });
const plain = model('Plain', { supportedReasoningEfforts: ['none'], defaultReasoningEffort: 'none' });
const MODELS = catalog([opus, flash, plain]);

const option = (config: Config, from: Catalog, id: string) =>
  configOptions(config, from).find((o) => o.configId === id) as unknown as { category: string; currentValue: string; options: { value: string; name: string; description?: string }[] } | undefined;
const values = (config: Config, from: Catalog, id: string) => option(config, from, id)?.options.map((o) => o.value);

test('T3 shows every custom agent model and the newest of each Factory line', () => {
  // Droid lists Factory's models first, newest first within a line, and custom ones at the end.
  const older = Array.from({ length: 60 }, (_, i) => `Opus 4.${60 - i}`);
  const factory = ['Opus 5.6', ...older, 'GPT-6.3 Astra', 'GPT-6.2 Astra', 'GPT-5.4 Mini', 'Gemini 3 Flash [Deprecated]', 'Grok 4.7', 'Grok 4.6'];
  const custom = Array.from({ length: 28 }, (_, i) => `Mine ${i}`);
  const models = [...factory.map((name) => model(name)), ...custom.map((name) => mine(name))];

  const names = option({ model: 'Opus 5.6', autonomy: 'high' }, catalog(models), 'agent_model')!.options.map((o) => o.name);
  assert.deepEqual(names.slice(0, 1 + custom.length), ['Same as orchestrator', ...custom]);
  assert.deepEqual(names.slice(29, 33), ['Opus 5.6', 'GPT-6.3 Astra', 'Grok 4.7', 'GPT-5.4 Mini']);
  assert.ok(names.indexOf('Gemini 3 Flash [Deprecated]') >= SHOWN_BY_T3);
  assert.equal(names.length, 1 + models.length, 'the rest can still be set');
});

test('custom models are hidden only when they would leave no room for Factory ones', () => {
  const factory = ['Opus 5.6', 'Opus 4.8', 'Grok 4.7', ...Array.from({ length: 11 }, (_, i) => `Line${String.fromCharCode(65 + i)} 1`)];
  const shownWith = (current: number, old: number) => {
    const custom = [...Array.from({ length: old }, (_, i) => mine(`Old ${i}`, 'Opus 4.8')), ...Array.from({ length: current }, (_, i) => mine(`New ${i}`, 'Opus 5.6'))];
    const all = option({ model: 'Opus 5.6', autonomy: 'high' }, catalog([...factory.map((n) => model(n)), ...custom]), 'agent_model')!.options.map((o) => o.name);
    assert.equal(all.length, 1 + factory.length + custom.length, 'the rest can still be set');
    const shown = all.slice(0, SHOWN_BY_T3);
    const count = (name: RegExp) => shown.filter((n) => name.test(n)).length;
    return { new: count(/^New/), old: count(/^Old/), uncovered: count(/^(Grok|Line)/) };
  };
  assert.deepEqual(shownWith(50, 8), { new: 50, old: 8, uncovered: 5 });
  assert.deepEqual(shownWith(50, 20), { new: 50, old: 8, uncovered: 5 }, 'the oldest go first');
});

test('the menu groups both pickers and gives native counterparts room before the T3 cutoff', () => {
  const rest = Array.from({ length: 70 }, (_, i) => model(`Other ${i}`));
  const models = [flash, ...rest, opus, mine('backup-a'), mine('org-alt-a'), mine('org-old-a'), mine('org-a', 'Opus'), mine('org-fast', 'Opus')];
  const from = catalog(models, { menu: { order: ['custom:org-', 'custom:org-alt-', 'custom:backup-'], nativeAfter: 'custom:org-', hide: ['custom:org-old-'] } });
  const config = { model: 'Flash', autonomy: 'high' };
  const main = values(config, from, 'model')!;
  assert.deepEqual(main.slice(0, 3), ['custom:org-a', 'custom:org-fast', 'Opus']);
  assert.equal(main.at(-1), 'custom:backup-a');
  assert.equal(main.length, models.length - 1);
  const workers = values(config, from, 'agent_model')!;
  assert.deepEqual(workers.slice(0, 6), ['default', 'custom:org-a', 'custom:org-fast', 'Opus', 'custom:org-alt-a', 'custom:backup-a']);
  assert.deepEqual(new Set(workers), new Set(['default', ...main]));
  assert.equal(workers.length, main.length + 1);
  assert.ok(!main.includes('custom:org-old-a'));
  assert.equal(startingConfig(from, {})?.model, 'Flash', 'ordering does not pick a different default');

  // A saved agent can be sent explicitly when restoring a thread. It stays selected
  // without displacing a visible model in other workstreams.
  const resumed = withOption(config, from, 'agent_model', 'custom:org-old-a')!;
  assert.equal(resumed.agentModel, 'custom:org-old-a');
  const shown = values(resumed, from, 'agent_model')!;
  assert.deepEqual(shown.slice(0, SHOWN_BY_T3), workers.slice(0, SHOWN_BY_T3));
  assert.ok(shown.includes('custom:org-old-a'));
  assert.equal(withOption(config, from, 'model', 'custom:org-old-gone'), undefined);
});

test('hide matches exact model IDs unless the rule ends with a hyphen', () => {
  const older = model('Acme Pro 2', { id: 'acme-pro-2' });
  const newer = model('Acme Pro 2.5', { id: 'acme-pro-2-5' });
  const oldPrefix = mine('org-old-a');
  const keepPrefix = mine('org-a');
  const from = catalog([older, newer, oldPrefix, keepPrefix], {
    menu: { order: ['custom:org-'], hide: ['acme-pro-2', 'custom:org-old-'] },
  });
  const config = { model: 'acme-pro-2-5', autonomy: 'high' };
  assert.deepEqual(values(config, from, 'model'), ['custom:org-a', 'acme-pro-2-5']);
  assert.deepEqual(values(config, from, 'agent_model'), ['default', 'custom:org-a', 'acme-pro-2-5']);
});

test('readModelMenu reports specific validation reasons without ever printing file contents', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 't3ws-menu-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secret = 'secret-custom-prefix-999';
  const log = t.mock.method(console, 'error', () => {});

  assert.deepEqual(inspectModelMenu(join(dir, 'missing.json')), { status: 'missing' });
  assert.equal(readModelMenu(join(dir, 'missing.json')), undefined);
  assert.equal(log.mock.callCount(), 0);

  const validFile = join(dir, 'valid.json');
  writeFileSync(validFile, JSON.stringify({ order: ['custom:org-'], hide: ['acme-pro-2'], nativeAfter: 'custom:org-', nativeWorkers: ['acme-pro-2-5'] }));
  assert.deepEqual(readModelMenu(validFile), {
    order: ['custom:org-'],
    hide: ['acme-pro-2'],
    nativeAfter: 'custom:org-',
    nativeWorkers: ['acme-pro-2-5'],
  });

  const cases: [string, string, RegExp][] = [
    ['bad-json.json', `{ "${secret}": `, /invalid JSON/],
    ['array.json', JSON.stringify([secret]), /expected a JSON object/],
    ['unknown-key.json', JSON.stringify({ [secret]: [secret] }), /unknown key/],
    ['bad-order-type.json', JSON.stringify({ order: secret }), /order must be an array/],
    ['empty-entry.json', JSON.stringify({ hide: [''] }), /hide contains an empty entry/],
    ['whitespace-entry.json', JSON.stringify({ order: [` ${secret} `] }), /leading or trailing whitespace/],
    ['duplicate-entry.json', JSON.stringify({ hide: [secret, secret] }), /hide contains duplicate entries/],
    ['bad-native-after-type.json', JSON.stringify({ nativeAfter: 42 }), /nativeAfter must be a string/],
    ['bad-native-after-ref.json', JSON.stringify({ order: ['custom:org-'], nativeAfter: secret }), /nativeAfter must match an entry in order/],
    ['workers-without-after.json', JSON.stringify({ nativeWorkers: [secret] }), /nativeWorkers requires nativeAfter/],
  ];

  for (const [name, content, pattern] of cases) {
    const file = join(dir, name);
    writeFileSync(file, content);
    const inspected = inspectModelMenu(file);
    assert.equal(inspected.status, 'invalid', name);
    assert.match(inspected.reason, pattern, name);
    assert.ok(!inspected.reason.includes(secret), `reason leaked content for ${name}`);

    const before = log.mock.callCount();
    assert.equal(readModelMenu(file), undefined, name);
    assert.equal(log.mock.callCount(), before + 1, name);
    const logged = String(log.mock.calls.at(-1)!.arguments[0]);
    assert.match(logged, pattern, name);
    assert.ok(!logged.includes(secret), `stderr leaked content for ${name}`);
  }
});

test('a smaller native worker selection leaves the full orchestrator menu and every custom slot intact', () => {
  const others = Array.from({ length: 60 }, (_, i) => mine(`other-${i}`));
  const models = [flash, opus, mine('org-1', 'Flash'), mine('org-2', 'Opus'), ...others];
  const menu = { order: ['custom:org-', 'custom:other-'], nativeAfter: 'custom:org-', hide: [] };
  const from = catalog(models, { menu: { ...menu, nativeWorkers: ['Opus', 'unavailable'] } });
  const config = { model: 'Flash', autonomy: 'high' };
  const list = values(config, from, 'agent_model')!;
  assert.deepEqual(list.slice(0, SHOWN_BY_T3), ['default', 'custom:org-1', 'custom:org-2', 'Opus', ...others.map((m) => m.id)]);
  assert.deepEqual(list.slice(SHOWN_BY_T3), ['Flash']);
  assert.deepEqual(values(config, from, 'model'), values(config, catalog(models, { menu }), 'model'));
  assert.equal(withOption(config, from, 'agent_model', 'Flash')?.agentModel, 'Flash');
});

test('only the orchestrator effort is filed under its model, and nothing is a mode that T3 would restore', () => {
  const byId = Object.fromEntries(configOptions({ model: 'Opus', autonomy: 'high' }, MODELS).map((o) => [o.configId, o.category]));
  assert.deepEqual(Object.keys(byId), ['model', 'effort', 'agent_model', 'agent_effort', 'autonomy', 'collaboration_mode']);
  // T3's probe keeps these two per orchestrator model, and hides them until it has tried each one.
  assert.deepEqual(Object.keys(byId).filter((id) => ['thought_level', 'model_config'].includes(byId[id]!)), ['effort']);
  assert.ok(!Object.values(byId).includes('mode'));
});

test('the effort picker shows real levels, without those the organization turned off', () => {
  const limited = catalog([model('Opus', { supportedReasoningEfforts: ALL, defaultReasoningEffort: 'xhigh', disabledReasoningEfforts: ['xhigh', 'max'] })]);
  const config = { model: 'Opus', autonomy: 'high' };
  assert.deepEqual(values(config, limited, 'effort'), ['off', 'low', 'medium', 'high']);
  assert.equal(option(config, limited, 'effort')!.currentValue, 'high', 'the closest allowed level below the default');
  assert.deepEqual(modelSettings(config, limited), { modelId: 'Opus', reasoningEffort: 'high' });
  assert.equal(withOption(config, limited, 'effort', 'max'), undefined);
});

test('a new model starts on its own default effort, and Droid is told so', () => {
  const high = withOption({ model: 'Opus', autonomy: 'high' }, MODELS, 'effort', 'max')!;
  assert.equal(modelSettings(high, MODELS).reasoningEffort, 'max');
  const back = withOption(withOption(high, MODELS, 'model', 'Flash')!, MODELS, 'model', 'Opus')!;
  assert.deepEqual(modelSettings(back, MODELS), { modelId: 'Opus', reasoningEffort: 'medium' });
  assert.deepEqual(modelSettings(withOption(high, MODELS, 'model', 'Plain')!, MODELS), { modelId: 'Plain', reasoningEffort: 'none' });
  assert.equal(withOption(high, MODELS, 'model', 'Opus')!.effort, 'max', 'picking the same model again changes nothing');
});

test('an agent effort is always offered and moves to what the agent model has', () => {
  const plainOrchestrator = { model: 'Plain', autonomy: 'high' };
  assert.ok(values(plainOrchestrator, MODELS, 'agent_effort')!.includes('high'), 'T3 has this list before it sends the agent model');
  const picked = withOption(withOption(plainOrchestrator, MODELS, 'agent_model', 'Flash')!, MODELS, 'agent_effort', 'xhigh')!;
  assert.equal(picked.agentEffort, 'high');
  assert.equal(option(picked, MODELS, 'agent_effort')!.options.find((o) => o.value === 'xhigh')!.description, 'Runs as High on Flash');
  assert.equal(option(withOption(picked, MODELS, 'agent_model', 'Plain')!, MODELS, 'agent_effort'), undefined);
});

test('autonomy offers what the organization allows', () => {
  const limited = catalog([opus], { autonomyLevels: ['off', 'low'] });
  const config = startingConfig(limited, { autonomy: 'high' })!;
  assert.equal(config.autonomy, 'low');
  assert.deepEqual(values(config, limited, 'autonomy'), ['keep', 'plan', 'off', 'low']);
  for (const from of [MODELS, NO_CATALOG]) assert.deepEqual(values({ model: 'Opus', autonomy: 'high' }, from, 'autonomy'), ['keep', 'plan', 'off', 'low', 'medium', 'high']);
});

test('Plan in the Autonomy picker is kept apart from a Plan that T3 asks for', () => {
  const start: Config = { model: 'Opus', autonomy: 'high' };
  const set = (config: Config, id: string, value: string) => withOption(config, MODELS, id, value)!;
  const shown = (config: Config) => [option(config, MODELS, 'autonomy')!.currentValue, option(config, MODELS, 'collaboration_mode')!.currentValue];

  const picked = set(start, 'autonomy', 'plan');
  // T3 would put a `plan` that it finds in its own mode back after a Plan it asked for.
  assert.deepEqual(shown(picked), ['picked', 'default']);
  assert.deepEqual(set(picked, 'collaboration_mode', 'default'), picked, 'which T3 asks for with every message');
  assert.deepEqual(set(picked, 'autonomy', 'low'), { model: 'Opus', autonomy: 'low', picked: 'low' });

  const asked = set(start, 'collaboration_mode', 'plan');
  assert.deepEqual(shown(asked), ['keep', 'plan']);
  assert.deepEqual(set(asked, 'collaboration_mode', 'default'), start);
  assert.deepEqual(set(set(asked, 'autonomy', 'plan'), 'collaboration_mode', 'default'), picked);
  assert.equal(set(asked, 'autonomy', 'high').plan, true, 'T3 sends its saved level along with any change');
});

test('Autonomy reports no level, so that T3 shows and saves none in another thread, and a pick can follow any other', () => {
  const start: Config = { model: 'Opus', autonomy: 'high' };
  const of = (config: Config) => option(config, MODELS, 'autonomy')!;
  assert.equal(of(start).currentValue, 'keep');
  for (const value of ['plan', 'off', 'low', 'medium', 'high']) {
    const { currentValue, options } = of(withOption(start, MODELS, 'autonomy', value)!);
    assert.ok(!options.some((o) => o.value === currentValue), `T3 sends no value that is the current one, after ${value}`);
  }
});

test('the choice that new threads start on says so', () => {
  const { options } = option({ model: 'Opus', autonomy: 'low' }, { ...MODELS, startLevel: 'medium' }, 'autonomy')!;
  assert.deepEqual(options.filter((o) => /new threads start here/i.test(o.description!)).map((o) => o.value), ['medium']);
});

test('a new thread follows the Droid settings, with an effort only on the model it was saved for', () => {
  const defaults = { missionOrchestratorModel: 'Opus', missionOrchestratorReasoningEffort: 'xhigh', modelId: 'Flash', reasoningEffort: 'low', autonomyLevel: 'medium' } as Catalog['defaults'];
  const from = { ...MODELS, defaults };
  assert.deepEqual(startingConfig(from, {}), { model: 'Opus', effort: 'xhigh', autonomy: 'medium' });
  assert.deepEqual(startingConfig(from, { model: 'Flash', autonomy: 'high' }), { model: 'Flash', effort: 'low', autonomy: 'high' });
  assert.deepEqual(startingConfig(from, { model: 'Plain' }), { model: 'Plain', autonomy: 'medium' });
  assert.equal(startingConfig(catalog([opus, flash], { defaults: { modelId: 'Flash', isPlanDefaultModel: true } }), {})!.model, 'Opus');
  assert.equal(startingConfig(catalog([]), {}), undefined);
});

test('a workstream cannot run on a router, so none is offered', () => {
  assert.deepEqual(usableModels([model('Auto', { kind: 'router' }), opus, model('Gone', { disabled: true })]).map((m) => m.id), ['Opus']);
});

test('settings that Droid reports replace ours', () => {
  const config: Config = { model: 'Opus', effort: 'max', agentModel: 'Flash', agentEffort: 'low', autonomy: 'high' };
  const tags = (metadata: Record<string, string>) => [{ name: 'mission-v2', metadata: { kind: 'orchestrator', ...metadata } }];
  assert.deepEqual(withSettings(config, MODELS, { reasoningEffort: 'low' }), { ...config, effort: 'low' }, 'a partial report keeps the rest');
  assert.deepEqual(withSettings(config, MODELS, { modelId: 'Flash', reasoningEffort: 'high', autonomyLevel: 'off', tags: tags({ agentModel: 'Opus' }) }), {
    model: 'Flash',
    effort: 'high',
    agentModel: 'Opus',
    autonomy: 'off',
  });
  assert.deepEqual(withSettings(config, MODELS, { tags: tags({ orchestratorModel: 'Flash', orchestratorReasoningEffort: 'low' }) }), { model: 'Flash', effort: 'low', autonomy: 'high' }, 'all that a listed workstream says');
  assert.equal(withSettings({ ...config, plan: true }, MODELS, { autonomyLevel: 'off' }).autonomy, 'high', 'Plan does not lose the level to come back to');
  assert.equal(withSettings(config, MODELS, { autonomyLevel: 'off', restrictToolIds: PLAN_TOOLS }).autonomy, 'high', 'nor does a Plan left over from before a restart');
  assert.equal(withSettings(config, MODELS, { modelId: 'left the catalog', reasoningEffort: 'max' }).effort, 'max');
});
