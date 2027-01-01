import { readFileSync } from 'node:fs';
import type { ModelInfo } from '@factory/droid-sdk';

/** Preferences for presentation only. Droid still owns the IDs, capabilities and defaults. */
export interface ModelMenu {
  order: string[];
  hide: string[];
  nativeAfter?: string;
  nativeWorkers?: string[];
}

export type ModelMenuResult =
  | { status: 'missing' }
  | { status: 'ok'; menu: ModelMenu }
  | { status: 'invalid'; reason: string };

const ALLOWED_KEYS = new Set(['order', 'hide', 'nativeAfter', 'nativeWorkers']);

class MenuValidationError extends Error {
  override readonly name = 'MenuValidationError';
}

function validateStringList(field: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new MenuValidationError(`${field} must be an array of strings`);
  if (value.some((entry) => typeof entry !== 'string')) throw new MenuValidationError(`${field} must contain only strings`);
  if (value.some((entry) => entry.length === 0)) throw new MenuValidationError(`${field} contains an empty entry`);
  if (value.some((entry) => entry !== entry.trim())) throw new MenuValidationError(`${field} contains an entry with leading or trailing whitespace`);
  if (new Set(value).size !== value.length) throw new MenuValidationError(`${field} contains duplicate entries`);
  return value;
}

function parseModelMenu(data: unknown): ModelMenu {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new MenuValidationError('expected a JSON object');
  const record = data as Record<string, unknown>;
  if (Object.keys(record).some((key) => !ALLOWED_KEYS.has(key))) {
    throw new MenuValidationError('unknown key (allowed: order, hide, nativeAfter, nativeWorkers)');
  }
  const order = validateStringList('order', record.order);
  const hide = validateStringList('hide', record.hide);
  let nativeAfter: string | undefined;
  if ('nativeAfter' in record) {
    if (typeof record.nativeAfter !== 'string') throw new MenuValidationError('nativeAfter must be a string');
    if (record.nativeAfter.length === 0 || record.nativeAfter !== record.nativeAfter.trim()) {
      throw new MenuValidationError('nativeAfter must be a non-empty string without surrounding whitespace');
    }
    if (!order.includes(record.nativeAfter)) throw new MenuValidationError('nativeAfter must match an entry in order');
    nativeAfter = record.nativeAfter;
  }
  let nativeWorkers: string[] | undefined;
  if ('nativeWorkers' in record) {
    if (nativeAfter === undefined) throw new MenuValidationError('nativeWorkers requires nativeAfter');
    if (record.nativeWorkers === undefined) throw new MenuValidationError('nativeWorkers must be an array of strings');
    nativeWorkers = validateStringList('nativeWorkers', record.nativeWorkers);
  }
  return { order, hide, nativeAfter, ...(nativeWorkers === undefined ? {} : { nativeWorkers }) };
}

/** Reads and validates a model menu file without ever echoing its contents in errors. */
export function inspectModelMenu(file: string): ModelMenuResult {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', reason: code ? `could not read file (${code})` : 'could not read file' };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { status: 'invalid', reason: 'invalid JSON' };
  }
  try {
    return { status: 'ok', menu: parseModelMenu(data) };
  } catch (error) {
    if (error instanceof MenuValidationError) return { status: 'invalid', reason: error.message };
    return { status: 'invalid', reason: 'invalid model menu' };
  }
}

export function readModelMenu(file: string): ModelMenu | undefined {
  const result = inspectModelMenu(file);
  if (result.status === 'ok') return result.menu;
  // A bad edit should not prevent reopening a workstream. Never echo a config file's contents.
  if (result.status === 'invalid') console.error(`Ignoring ${file}: ${result.reason}. Check the model menu preferences in the README.`);
  return undefined;
}

/** A `hide` entry ending with `-` matches a whole prefix; otherwise it matches that exact model ID. */
const matchesHide = (id: string, rule: string): boolean => (rule.endsWith('-') ? id.startsWith(rule) : id === rule);

/** Longest prefix wins, so a more specific account can follow its parent. Keep Droid's order within a group. */
export function arrangeModels(models: readonly ModelInfo[], menu: ModelMenu) {
  const groups = new Map(menu.order.map((prefix) => [prefix, [] as ModelInfo[]]));
  const prefixes = [...menu.order].sort((a, b) => b.length - a.length);
  const rest: ModelInfo[] = [];
  for (const model of models) {
    if (menu.hide.some((rule) => matchesHide(model.id, rule))) continue;
    const match = prefixes.find((prefix) => model.id.startsWith(prefix));
    (match === undefined ? rest : groups.get(match)!).push(model);
  }

  // Match the actual native IDs. A proxy may use a different spelling or offer multiple speeds.
  const source = menu.nativeAfter === undefined ? [] : groups.get(menu.nativeAfter) ?? [];
  const peers = new Set(source.map((m) => m.behavesLikeModelId));
  const workers = menu.nativeWorkers ? new Set(menu.nativeWorkers) : peers;
  const main: ModelInfo[] = [];
  const agents: ModelInfo[] = [];
  for (const [prefix, group] of groups) {
    main.push(...group);
    agents.push(...group);
    if (prefix === menu.nativeAfter) {
      const native = rest.filter((m) => !m.isCustom);
      const preferred = native.filter((m) => peers.has(m.id));
      // The orchestrator list is uncapped. Save the limited agent slots for the remaining preferred groups.
      main.push(...preferred, ...native.filter((m) => !peers.has(m.id)));
      agents.push(...native.filter((m) => workers.has(m.id)));
    }
  }
  main.push(...rest.filter((m) => !menu.nativeAfter || m.isCustom));
  return { main, agents, remaining: rest.filter((m) => m.isCustom || !workers.has(m.id)) };
}
