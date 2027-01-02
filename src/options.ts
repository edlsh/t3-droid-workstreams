// The model, effort, autonomy and Plan controls T3 shows for a workstream.
import type { ModelInfo } from '@factory/droid-sdk';
import type { SessionConfigOption } from '@agentclientprotocol/sdk/experimental/v2';
import type { Droid } from './daemon.ts';
import { arrangeModels, type ModelMenu } from './model-menu.ts';

export interface Config {
  model: string;
  /** Unset means the model's own default. */
  effort?: string;
  /** Unset means agents use the orchestrator's model, and its effort. */
  agentModel?: string;
  agentEffort?: string;
  /** An explicit agent effort that is not in effect on the selected route. Blocks a prompt until changed. */
  agentEffortPending?: string;
  /** The route on which Droid reported a different level right after an explicit request. */
  agentEffortRejectedOn?: string;
  /** While Plan is on, the level to go back to. */
  autonomy: string;
  /** The level the user picked in T3, which goes on showing it. The level above can be another one since. Unset while Plan is picked. */
  picked?: string;
  /** The user picked Plan in the Autonomy picker. */
  planPicked?: true;
  /** T3 asks for Plan through `collaboration_mode`. Its web app never does, but its tools for agents can. */
  plan?: true;
  /** Plan or the level above has not reached the orchestrator and its agents yet. */
  unapplied?: true;
  /** A level that T3 sent and that does not count yet: the user has to agree to it, or Droid no longer offers it. */
  pending?: string;
}

export const wantsPlan = (config: Config): boolean => config.planPicked === true || config.plan === true;

/** The most that Droid may do without Plan: what it is set to, but no more than the user picked. */
export const allowed = ({ autonomy, picked }: Config): string => (picked !== undefined && isAbove(autonomy, picked) ? picked : autonomy);

type Defaults = Awaited<ReturnType<Droid['settings']['getDefaults']>>;

/** What this account may choose from, and what it starts with. */
export interface Catalog {
  models: readonly ModelInfo[];
  menu?: ModelMenu;
  /** The autonomy levels the organization allows. */
  autonomyLevels: readonly string[];
  defaults: Partial<Defaults>;
  /** The autonomy a new thread starts on, once known. */
  startLevel?: string | undefined;
}

/** The part of a Droid session's settings that the pickers show. */
export interface LiveSettings {
  modelId?: string | undefined;
  reasoningEffort?: string | undefined;
  autonomyLevel?: string | undefined;
  restrictToolIds?: readonly string[] | undefined;
  tags?: readonly { name: string; metadata?: Record<string, string> | undefined }[] | undefined;
}

const UNSET = 'default';
const EFFORTS = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const AUTONOMY = [
  { value: 'off', name: 'Off', description: 'Asks before every edit and command' },
  { value: 'low', name: 'Low', description: 'Edits files and runs read-only commands, asks before the rest' },
  { value: 'medium', name: 'Medium', description: 'Edits files and runs commands that can be undone, asks before the rest' },
  { value: 'high', name: 'High', description: 'Runs everything without asking' },
];
const AUTONOMY_LEVELS = AUTONOMY.map((a) => a.value);
const PLAN = { value: 'plan', name: 'Plan', description: 'Reads and plans. Neither the orchestrator nor its agents can change files or run commands' };
/**
 * T3 shows the value that any thread reported last in every thread without a pick of its own, and saves it
 * there when another option is changed. So no thread reports its level, and this is right in all of them.
 */
export const KEEP = { value: 'keep', name: 'As set in Droid', description: 'Keeps the level this thread has in Droid. A notice names it.' };
/**
 * Reported while something is picked, and not among the choices. T3 sends no value that is the current one,
 * and has to send `keep` here, since that tells that it may show the pick no more. What is not offered it
 * leaves out, and goes on showing the pick of the thread itself.
 */
const PICKED = 'picked';

/** Names no tool. It tells our list from one that someone else put on a session. */
const PLAN_MARK = 't3-plan';
/**
 * All that a session can call while Plan is on. An allow-list, because Droid files tools that write,
 * such as `jira__delete_issue`, under "read".
 */
export const PLAN_TOOLS = [
  ...['Read', 'Grep', 'Glob', 'LS', 'FetchUrl', 'WebSearch', 'Skill', 'ToolSearch', 'AskUser', 'WaitFor', 'Task', 'TodoWrite'],
  ...['SpawnAgent', 'SendMessage', 'InterruptAgent', 'ListAgents', 'ArchiveAgent', 'RenameAgent'],
  ...['CreateTask', 'UpdateTask', 'DeleteTask', 'ReadTask', 'ListTasks', 'RequestAttention'],
  PLAN_MARK,
];

/** Whether Plan's limits are on a session. */
export const isPlanned = (settings: LiveSettings): boolean => settings.restrictToolIds?.includes(PLAN_MARK) === true;

// Droid refuses to run a workstream on a router such as Auto Model.
export const usableModels = (models: readonly ModelInfo[]): ModelInfo[] => models.filter((m) => m.disabled !== true && (m.kind as string | undefined) !== 'router');

export async function readCatalog(droid: Droid): Promise<Catalog> {
  const [models, defaults] = await Promise.all([droid.models.list(), droid.settings.getDefaults()]);
  return { models: usableModels(models), autonomyLevels: defaults.availableAutonomyLevels?.length ? defaults.availableAutonomyLevels : AUTONOMY_LEVELS, defaults };
}

/** Until there was a connection. The pickers then offer what is picked, and nothing else of the account's. */
export const NO_CATALOG: Catalog = { models: [], autonomyLevels: AUTONOMY_LEVELS, defaults: {} };

const modelOf = (models: readonly ModelInfo[], id: string | undefined) => models.find((m) => m.id === id);

/** The levels a known model can be set to: [] for none, undefined when the catalog does not say. */
function effortsOf(model: ModelInfo | undefined): string[] | undefined {
  if (model === undefined || !Array.isArray(model.supportedReasoningEfforts)) return undefined;
  const off = new Set<string>(model.disabledReasoningEfforts ?? []);
  const efforts = model.supportedReasoningEfforts.filter((e) => !off.has(e));
  return efforts.every((e) => e === 'none') ? [] : efforts;
}

const agentRoute = (config: Config): string => config.agentModel ?? config.model;

const agentEffortsOf = (config: Config, models: readonly ModelInfo[]): string[] | undefined => effortsOf(modelOf(models, agentRoute(config)));

const savedEffort = (value: string | undefined): string | undefined => (value !== undefined && value.length > 0 ? value : undefined);

const permitsEffort = (allowed: readonly string[], effort: string): boolean =>
  allowed.includes(effort) || (allowed.length === 0 && effort === 'none');

/** `wanted`, or the closest allowed choice below it, or else the lowest one. */
function closest(wanted: string, allowed: readonly string[], scale: readonly string[]): string | undefined {
  if (allowed.includes(wanted)) return wanted;
  const sorted = scale.filter((s) => allowed.includes(s));
  return sorted.findLast((s) => scale.indexOf(s) < scale.indexOf(wanted)) ?? sorted[0] ?? allowed[0];
}

/** Whether one autonomy level asks less often than another. */
export const isAbove = (level: string | undefined, other: string): boolean => AUTONOMY_LEVELS.indexOf(level ?? '') > AUTONOMY_LEVELS.indexOf(other);

const defaultEffort = (model: ModelInfo | undefined) => closest(model?.defaultReasoningEffort ?? 'medium', effortsOf(model) ?? [], EFFORTS);

export const levelName = (level: string): string => AUTONOMY.find((a) => a.value === level)?.name ?? level;

/** What Droid does at a level, to follow "Droid". */
export const levelMeaning = (level: string): string => (AUTONOMY.find((a) => a.value === level)?.description ?? `has the level ${level}`).replace(/^./, (c) => c.toLowerCase());

const effortName = (e: string): string => (e === 'xhigh' ? 'Extra high' : e.length === 0 ? 'Default' : e[0]!.toUpperCase() + e.slice(1));

/** The config with every value moved to one that its model and the organization allow. */
export function fit(config: Config, catalog: Catalog): Config {
  const { models, autonomyLevels } = catalog;
  // A level that waits for Droid stays as it was picked: the closest one can allow more.
  const next: Config = { ...config, autonomy: config.unapplied === true ? config.autonomy : (closest(config.autonomy, autonomyLevels, AUTONOMY_LEVELS) ?? config.autonomy) };
  // Nothing is known about a model that has left the catalog, so its effort stays.
  const fitted = (effort: string | undefined, model: ModelInfo | undefined) => {
    if (effort === undefined) return effort;
    const allowed = effortsOf(model);
    return allowed === undefined ? effort : closest(effort, allowed, EFFORTS);
  };
  const effort = fitted(config.effort, modelOf(models, config.model));
  if (effort === undefined) delete next.effort;
  else next.effort = effort;
  // A stale explicit agent effort is kept for the next prompt to explain, never silently lowered.
  const allowed = agentEffortsOf(config, models);
  if (allowed !== undefined) {
    const rejected = config.agentEffortRejectedOn === agentRoute(config);
    if (config.agentEffortPending !== undefined) {
      if (!rejected && permitsEffort(allowed, config.agentEffortPending)) {
        if (config.agentEffortPending === 'none' && allowed.length === 0) delete next.agentEffort;
        else next.agentEffort = config.agentEffortPending;
        delete next.agentEffortPending;
        delete next.agentEffortRejectedOn;
      } else {
        next.agentEffortPending = config.agentEffortPending;
        if (rejected) next.agentEffortRejectedOn = config.agentEffortRejectedOn;
        else delete next.agentEffortRejectedOn;
        if (next.agentEffort !== undefined && !permitsEffort(allowed, next.agentEffort)) delete next.agentEffort;
      }
    } else if (config.agentEffort !== undefined) {
      delete next.agentEffortRejectedOn;
      if (permitsEffort(allowed, config.agentEffort)) {
        if (config.agentEffort === 'none' && allowed.length === 0) delete next.agentEffort;
        else next.agentEffort = config.agentEffort;
      } else {
        next.agentEffortPending = config.agentEffort;
        delete next.agentEffort;
      }
    } else delete next.agentEffortRejectedOn;
    if (next.agentEffortPending !== undefined && next.agentEffort === next.agentEffortPending) {
      delete next.agentEffortPending;
      delete next.agentEffortRejectedOn;
    }
  }
  return next;
}

/** What a new thread starts with: the caller's wishes, then the user's Droid settings. */
export function startingConfig(catalog: Catalog, wishes: { model?: string | undefined; autonomy?: string | undefined }): Config | undefined {
  const { models, defaults: d } = catalog;
  const saved = [
    { model: d.missionOrchestratorModel, effort: d.missionOrchestratorReasoningEffort },
    { model: d.newSessionModelId, effort: d.newSessionReasoningEffort },
    // A fallback that Droid filled in is not the user's choice.
    { model: d.isPlanDefaultModel ? undefined : d.modelId, effort: d.reasoningEffort },
    // The default can be a router, which cannot run a workstream. This is the model Droid gives its workers.
    { model: d.missionSettings?.workerModel, effort: undefined },
  ];
  const model = [wishes.model, ...saved.map((s) => s.model)].map((id) => modelOf(models, id)).find((m) => m !== undefined) ?? models[0];
  if (model === undefined) return undefined;
  // An effort was chosen for the model it was saved with, so any other model starts on its own default.
  const effort = saved.find((s) => s.model === model.id)?.effort;
  return fit({ model: model.id, ...(effort === undefined ? {} : { effort }), autonomy: wishes.autonomy ?? d.autonomyLevel ?? 'high' }, catalog);
}

const orchestratorMetadata = (settings: LiveSettings) => settings.tags?.find((t) => t.name === 'mission-v2' && t.metadata?.kind === 'orchestrator')?.metadata;

/** The agent effort Droid reports for the orchestrator, when its workstream tag says. */
export function reportedAgentEffort(settings: LiveSettings): string | undefined {
  return orchestratorMetadata(settings)?.agentReasoningEffort || undefined;
}

/** The config after Droid reported settings, which may have been changed in the Factory app. */
export function withSettings(config: Config, catalog: Catalog, settings: LiveSettings): Config {
  const next: Config = { ...config };
  const orchestrator = orchestratorMetadata(settings);
  // A listed workstream has its model on the tag only, and just when it was changed after the start.
  const model = settings.modelId ?? orchestrator?.orchestratorModel;
  const effort = settings.reasoningEffort ?? (settings.modelId === undefined ? orchestrator?.orchestratorReasoningEffort : undefined);
  if (model !== undefined && model !== config.model) {
    next.model = model;
    delete next.effort;
  }
  if (effort !== undefined) next.effort = effort;
  // Plan holds the session at `off`; the user's own level comes back afterwards.
  if (settings.autonomyLevel !== undefined && config.unapplied !== true && !wantsPlan(config) && !isPlanned(settings)) next.autonomy = settings.autonomyLevel;
  if (orchestrator !== undefined) {
    if (orchestrator.agentModel) next.agentModel = orchestrator.agentModel;
    else delete next.agentModel;
    const allowed = agentEffortsOf(next, catalog.models);
    const staleRequest = config.agentEffortPending === undefined && config.agentEffort !== undefined && allowed !== undefined && !permitsEffort(allowed, config.agentEffort);
    if (staleRequest) {
      next.agentEffortPending = config.agentEffort;
      delete next.agentEffortRejectedOn;
    }
    const pending = next.agentEffortPending;
    const reported = orchestrator.agentReasoningEffort || undefined;
    if (pending !== undefined && reported === pending) {
      delete next.agentEffortPending;
      delete next.agentEffortRejectedOn;
      next.agentEffort = reported;
    } else if (pending !== undefined) {
      // Do not let Droid's reported level erase a stale or rejected explicit request.
      if (reported !== undefined && (allowed === undefined || permitsEffort(allowed, reported))) next.agentEffort = reported;
      else delete next.agentEffort;
    } else if (reported !== undefined) next.agentEffort = reported;
    else delete next.agentEffort;
  }
  if (next.agentEffortPending === undefined) delete next.agentEffortRejectedOn;
  return fit(next, catalog);
}

/** Droid reported a level other than the one an explicit request asked for. */
export function agentEffortRefused(config: Config, catalog: Catalog, requested: string, reported: string | undefined): Config {
  const next: Config = { ...config, agentEffortPending: requested, agentEffortRejectedOn: agentRoute(config) };
  if (reported === undefined) delete next.agentEffort;
  else next.agentEffort = reported;
  return fit(next, catalog);
}

/** The model and effort to run the orchestrator with. Droid keeps the old effort unless told, and does not check it. */
export function modelSettings(config: Config, { models }: Catalog): { modelId: string; reasoningEffort?: string } {
  const model = modelOf(models, config.model);
  const effort = config.effort ?? (model === undefined ? undefined : (defaultEffort(model) ?? 'none'));
  return { modelId: config.model, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
}

/** The model and effort that an agent runs with. */
export function agentSettings(config: Config, catalog: Catalog): { modelId: string; reasoningEffort?: string } {
  const modelId = config.agentModel ?? config.model;
  const model = modelOf(catalog.models, modelId);
  const allowed = agentEffortsOf(config, catalog.models);
  // Do not silently replace a stale requested level with another one.
  if (config.agentEffortPending !== undefined && config.agentEffort === undefined) return { modelId };
  let effort = config.agentEffort ?? modelSettings(config, catalog).reasoningEffort;
  if (effort !== undefined && allowed !== undefined && !permitsEffort(allowed, effort)) {
    if (config.agentEffortPending !== undefined || config.agentEffort !== undefined) return { modelId };
    effort = closest(effort, allowed, EFFORTS);
  }
  const resolved = effort ?? (model === undefined ? undefined : (defaultEffort(model) ?? 'none'));
  return { modelId, ...(resolved === undefined ? {} : { reasoningEffort: resolved }) };
}

interface AgentEffortMismatch {
  requested: string;
  effective?: string;
  modelName: string;
  supported: string[];
  known: boolean;
  rejected: boolean;
}

/** An explicit agent effort request that is not in effect on the selected route, if any. */
export function agentEffortMismatch(config: Config, catalog: Catalog): AgentEffortMismatch | undefined {
  const model = modelOf(catalog.models, agentRoute(config));
  const supported = agentEffortsOf(config, catalog.models);
  const pending = config.agentEffortPending;
  const stale = pending === undefined && config.agentEffort !== undefined && supported !== undefined && !permitsEffort(supported, config.agentEffort) ? config.agentEffort : undefined;
  const requested = pending ?? stale;
  if (requested === undefined) return undefined;
  if (pending !== undefined && config.agentEffort === pending && supported !== undefined && permitsEffort(supported, pending)) return undefined;
  if (pending === undefined && supported !== undefined && permitsEffort(supported, requested)) return undefined;
  return {
    requested,
    ...(config.agentEffort !== undefined && config.agentEffort !== requested ? { effective: config.agentEffort } : {}),
    modelName: model?.displayName ?? config.agentModel ?? config.model,
    supported: supported ?? [],
    known: supported !== undefined,
    rejected: pending !== undefined && config.agentEffortRejectedOn === agentRoute(config),
  };
}

const supportDetail = ({ known, supported }: AgentEffortMismatch): string =>
  !known ? 'it is not in the current model catalog' : supported.length === 0 ? 'it supports no reasoning effort levels' : `it supports ${supported.map(effortName).join(', ')}`;

const effectiveDetail = (mismatch: AgentEffortMismatch): string =>
  mismatch.effective === undefined ? '' : ` (the effective level is ${effortName(mismatch.effective)})`;

/** Why a stale explicit agent effort cannot run, for the option picker and a refused prompt. */
export function agentEffortProblem(mismatch: AgentEffortMismatch): string {
  const effective = effectiveDetail(mismatch);
  if (mismatch.rejected) return `Agent effort ${effortName(mismatch.requested)} was not accepted by ${mismatch.modelName}${effective}, so your message was not sent. Pick another level under Agent effort.`;
  const reason = mismatch.known ? `is not supported by ${mismatch.modelName}` : `cannot be checked because ${mismatch.modelName} is not in the current model catalog`;
  const detail = mismatch.known ? ` ${supportDetail(mismatch).replace(/^./, (c) => c.toUpperCase())}.` : '';
  return `Agent effort ${effortName(mismatch.requested)} ${reason}${effective}, so your message was not sent.${detail} Pick a supported level under Agent effort.`;
}

const agentEffortDescription = (mismatch: AgentEffortMismatch): string =>
  mismatch.rejected
    ? `Requested ${effortName(mismatch.requested)} was not accepted by ${mismatch.modelName}${effectiveDetail(mismatch)}.`
    : `Requested ${effortName(mismatch.requested)} ${mismatch.known ? `is not supported by ${mismatch.modelName}; ${supportDetail(mismatch)}` : `cannot be checked because ${mismatch.modelName} is not in the current model catalog`}.`;

/** What T3 shows of any option but the orchestrator's model; it drops the rest without a word. */
const SHOWN_BY_T3 = 64;
/** Rows of the agent model list kept for Factory's current models, however many the user added. */
const FACTORY_ROWS = 5;

/**
 * The user's own models first, then the newest of each Factory line, starting with those the user has
 * no model of their own for. Only when the user's models would fill all that T3 shows do the oldest of
 * them make room for a few of Factory's.
 */
function bestFirst(models: readonly ModelInfo[]): ModelInfo[] {
  const major = (m: ModelInfo) => Number(/\d+/.exec(m.displayName)?.[0] ?? Infinity);
  const brand = (m: ModelInfo) => /^[a-z]+/i.exec(m.displayName)?.[0];
  const own = models.filter((m) => m.isCustom);
  const factory = models.filter((m) => !m.isCustom);
  const seen = new Map<string, number>();
  const ranks = new Map<string, number>();
  for (const m of factory) {
    // "Model 2.1 Fast" and "Model 2.0 Fast" are one line, and Droid lists its newest first.
    const line = m.displayName.replace(/[\d.]+/g, '');
    const newer = seen.get(line) ?? 0;
    seen.set(line, newer + 1);
    const outdated = factory.some((o) => brand(o) === brand(m) && major(o) !== Infinity && major(o) > major(m));
    ranks.set(m.id, m.displayName.includes('[Deprecated]') ? Infinity : newer * 2 + (outdated ? 1 : 0));
  }
  const by = (rank: (m: ModelInfo) => number) => (a: ModelInfo, b: ModelInfo) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b));
  const covered = new Set(own.map((m) => m.behavesLikeModelId));
  factory.sort(by((m) => ranks.get(m.id)! + (covered.has(m.id) ? 0.5 : 0)));

  const room = SHOWN_BY_T3 - 1 - Math.min(FACTORY_ROWS, factory.length);
  const kept = new Set([...own].sort(by((m) => ranks.get(m.behavesLikeModelId ?? '') ?? 0)).slice(0, room));
  return [...own.filter((m) => kept.has(m)), ...factory.slice(0, FACTORY_ROWS), ...own.filter((m) => !kept.has(m)), ...factory.slice(FACTORY_ROWS)];
}

const priceOf = (m: ModelInfo) => (m.isCustom ? 'Your own model' : [m.tokenMultiplier === undefined ? 'Factory' : `Factory · ${m.tokenMultiplier}× usage`, m.promoLabel].filter(Boolean).join(' · '));

/**
 * T3 keeps `thought_level` and `model_config` options per orchestrator model, and learns them by trying
 * every model. Only the orchestrator's effort depends on its model, so the others use categories of our
 * own, which T3 shows on every model at once.
 *
 * Autonomy is not a `mode`: T3 puts those back to their old value when Plan ends, which would undo a
 * lower level picked meanwhile.
 */
export function configOptions(config: Config, catalog: Catalog): SessionConfigOption[] {
  const { models, autonomyLevels, startLevel } = catalog;
  const menu = catalog.menu && arrangeModels(models, catalog.menu);
  const workers = menu ? [...menu.agents, ...bestFirst(menu.remaining)] : bestFirst(models);
  // A model the account can no longer use still has to show as the current one.
  const choice = (m: ModelInfo) => ({ value: m.id, name: m.displayName, description: priceOf(m) });
  const choices = (from: readonly ModelInfo[], current: string | undefined) => {
    const rows = from.map(choice);
    if (current === undefined || from.some((m) => m.id === current)) return rows;
    // T3 keeps the active choice beyond its limit. Leave every regular slot in place.
    const hidden = modelOf(models, current);
    if (hidden) return [...rows, choice(hidden)];
    return [{ value: current, name: current }, ...rows];
  };
  const model = modelOf(models, config.model);
  const efforts = effortsOf(model) ?? [];
  const agentEfforts = agentEffortsOf(config, models);
  const agentView = fit(config, catalog);
  const mismatch = agentEffortMismatch(config, catalog);
  const saved = savedEffort((mismatch === undefined ? agentView : config).agentEffort);
  const hasPending = agentView.agentEffortPending !== undefined || mismatch !== undefined;
  const agentChoices = [{ value: UNSET, name: 'Same as orchestrator' }];
  if (agentEfforts === undefined) {
    if (saved !== undefined) agentChoices.push({ value: saved, name: effortName(saved) });
  } else for (const e of agentEfforts) agentChoices.push({ value: e, name: effortName(e) });
  const showAgentEffort = agentEfforts === undefined ? saved !== undefined || hasPending : agentEfforts.length > 0 || hasPending;
  return [
    { configId: 'model', name: 'Orchestrator model', category: 'model', type: 'select', currentValue: config.model, options: choices(menu?.main ?? models, config.model) },
    ...(efforts.length === 0
      ? []
      : [
          {
            configId: 'effort',
            name: 'Orchestrator effort',
            category: 'thought_level',
            type: 'select' as const,
            currentValue: config.effort ?? defaultEffort(model)!,
            options: efforts.map((e) => ({ value: e, name: effortName(e), ...(e === defaultEffort(model) ? { description: 'Model default' } : {}) })),
          },
        ]),
    {
      configId: 'agent_model',
      name: 'Agent model',
      description: 'The model for the agents that the orchestrator starts',
      category: '_droid/agents',
      type: 'select',
      currentValue: config.agentModel ?? UNSET,
      options: [{ value: UNSET, name: 'Same as orchestrator' }, ...choices(workers, config.agentModel)],
    },
    ...(showAgentEffort
      ? [
          {
            configId: 'agent_effort',
            name: 'Agent effort',
            ...(mismatch === undefined ? {} : { description: agentEffortDescription(mismatch) }),
            category: '_droid/agents',
            type: 'select' as const,
            currentValue: saved ?? UNSET,
            options: agentChoices,
          },
        ]
      : []),
    {
      configId: 'autonomy',
      name: 'Autonomy',
      description: `When Droid asks first. T3's Full access answers yes for you. Until a level is picked, a new thread starts on your default${startLevel === undefined ? '' : ` (${levelName(startLevel)})`}, and an existing one keeps the level it has.`,
      category: '_droid/autonomy',
      type: 'select',
      currentValue: config.picked === undefined && !config.planPicked && config.pending === undefined ? KEEP.value : PICKED,
      // T3 0.1.18 shows only the descriptions of the choices.
      options: [
        KEEP,
        PLAN,
        ...AUTONOMY.filter((a) => autonomyLevels.includes(a.value) || a.value === config.autonomy).map((a) =>
          a.value === startLevel ? { ...a, description: `New threads start here. ${a.description}` } : a,
        ),
      ],
    },
    // T3 does not show this one. It notes the value before it asks for Plan and puts that back afterwards,
    // so a Plan from the picker must not show here.
    {
      configId: 'collaboration_mode',
      name: 'Interaction mode',
      category: 'collaboration_mode',
      type: 'select',
      currentValue: config.plan ? 'plan' : UNSET,
      options: [
        { value: UNSET, name: 'Default' },
        PLAN,
      ],
    },
  ];
}

/** Accept an offered choice or a still-available model saved before it was hidden. `keep` changes nothing here. */
export function withOption(config: Config, catalog: Catalog, configId: string, value: unknown): Config | undefined {
  if (typeof value !== 'string') return undefined;
  if (configId === 'agent_effort') {
    if (value.length === 0) return undefined;
    const next: Config = { ...config };
    if (value === UNSET) {
      delete next.agentEffort;
      delete next.agentEffortPending;
      delete next.agentEffortRejectedOn;
      return fit(next, catalog);
    }
    const allowed = agentEffortsOf(config, catalog.models);
    if (allowed === undefined) {
      // Without catalog metadata, keep an existing saved choice but accept no new level as supported.
      if (value !== config.agentEffort) return undefined;
      delete next.agentEffortPending;
      delete next.agentEffortRejectedOn;
    } else if (permitsEffort(allowed, value)) {
      if (allowed.length === 0 && value === 'none') delete next.agentEffort;
      else next.agentEffort = value;
      delete next.agentEffortPending;
      delete next.agentEffortRejectedOn;
    } else if (EFFORTS.includes(value)) {
      // Keep an unsupported saved or stale choice visible rather than lowering it.
      next.agentEffortPending = value;
      delete next.agentEffortRejectedOn;
    } else return undefined;
    return fit(next, catalog);
  }
  const option = configOptions(config, catalog).find((o) => o.configId === configId) as { options: { value: string }[] } | undefined;
  const knownModel = (configId === 'model' || configId === 'agent_model') && modelOf(catalog.models, value);
  if (!knownModel && !option?.options.some((o) => o.value === value)) return undefined;
  const next: Config = { ...config };
  // Someone may have raised it since the pick.
  if (configId === 'autonomy' || configId === 'collaboration_mode') next.autonomy = allowed(config);
  const set = (key: 'agentModel' | 'agentEffort') => {
    if (value === UNSET) delete next[key];
    else next[key] = value;
  };
  if (configId === 'model') {
    next.model = value;
    // T3 shows a newly picked model at its own default, and sends an effort only when one was picked.
    if (value !== config.model) delete next.effort;
  } else if (configId === 'effort') next.effort = value;
  else if (configId === 'agent_model') set('agentModel');
  else if (configId === 'autonomy' && value === PLAN.value) {
    next.planPicked = true;
    delete next.picked;
  } else if (configId === 'autonomy' && value !== KEEP.value) {
    // T3 sends the level it has saved along with any other change and whenever it opens the thread. So this does
    // not end a Plan that T3 asked for, and the same level again does not undo that someone lowered it.
    if (value !== config.picked) next.autonomy = next.picked = value;
    delete next.planPicked;
  } else if (configId === 'collaboration_mode') {
    if (value === PLAN.value) next.plan = true;
    else delete next.plan;
  }
  return fit(next, catalog);
}
