// Puts the options picked in T3 into effect in Droid, and shows T3 what was changed elsewhere.
import { JsonRpcRequestError, type DroidSession, type DroidSessionNotification } from '@factory/droid-sdk';
import { RequestError, type SessionConfigOption } from '@agentclientprotocol/sdk/experimental/v2';
import { rightsError } from './errors.ts';
import { agentEffortMismatch, agentEffortProblem, agentEffortRefused, agentSettings, allowed, configOptions, fit, isAbove, isPlanned, KEEP, levelMeaning, levelName, modelSettings, NO_CATALOG, readCatalog, reportedAgentEffort, usableModels, wantsPlan, withOption, withSettings, type Config } from './options.ts';
import { heldAgain, PLAN_LIMITS, type PlanMode } from './planmode.ts';
import type { Roster } from './roster.ts';
import type { KnownAutonomy } from './state.ts';
import type { Listener, Thread } from './thread.ts';

type Change = Parameters<DroidSession['updateSettings']>[0];

interface AgentRefusal {
  requested: string;
  reported: string;
}

/** The options for the agents that the orchestrator starts. */
const AGENTS = ['agent_model', 'agent_effort'];

const differ = (a: unknown, b: unknown): boolean => JSON.stringify(a) !== JSON.stringify(b);

export class Settings implements Listener {
  readonly #thread: Thread;
  readonly #roster: Roster;
  readonly #plan: PlanMode;
  readonly #warn: (title: string, description: string) => void;
  #orchestrator: DroidSession | undefined;
  /** What Droid reports meanwhile are the steps of our own change. */
  #changing = false;
  /** T3 was answered without what Droid has, such as the models to choose from. */
  #untold = false;
  /** Whose model or effort was picked without a connection, so that Droid has yet to hear of it. The config has the picks. */
  readonly #owed = new Set<'orchestrator' | 'agents'>();
  /** Plan takes a while to reach every agent, and one that ended meanwhile would leave some of them limited. */
  #last: Promise<unknown> = Promise.resolve();
  /** The explicit agent effort sent with the start whose immediate report has yet to be read. */
  #startRequest: string | undefined;

  constructor(thread: Thread, roster: Roster, plan: PlanMode, warn: (title: string, description: string) => void) {
    this.#thread = thread;
    this.#roster = roster;
    this.#plan = plan;
    this.#warn = warn;
  }

  get options(): SessionConfigOption[] {
    return configOptions(this.#thread.saved.config, this.#thread.catalog);
  }

  /** Rejects a message before Droid can spend anything on a stale explicit agent effort. */
  checkAgentEffort(): void {
    const mismatch = agentEffortMismatch(this.#thread.saved.config, this.#thread.catalog);
    if (mismatch !== undefined) throw new RequestError(-32603, agentEffortProblem(mismatch));
  }

  /** The settings a workstream starts with. */
  forStart() {
    this.checkAgentEffort();
    const { config } = this.#thread.saved;
    this.#startRequest = config.agentEffort;
    return {
      ...(modelSettings(config, this.#thread.catalog) as { modelId: string }),
      ...(config.agentModel === undefined ? {} : { agentModel: config.agentModel }),
      ...(config.agentEffort === undefined ? {} : { agentReasoningEffort: config.agentEffort as never }),
      autonomyLevel: config.autonomy as never,
      ...(wantsPlan(config) ? PLAN_LIMITS : {}),
    };
  }

  /** The orchestrator that was started or joined; one that runs already may have been changed elsewhere. */
  follow(orchestrator: DroidSession, justStarted = false): void {
    const { saved } = this.#thread;
    const asked = justStarted ? this.#startRequest : undefined;
    this.#startRequest = undefined;
    this.#orchestrator = orchestrator;
    // One that was just started has what was picked before that, and no agents yet.
    if (saved.orchestratorId === undefined && (wantsPlan(saved.config) ? this.#inEffect(orchestrator) : orchestrator.settings.autonomyLevel === saved.config.autonomy)) delete saved.config.unapplied;
    const before = this.options;
    if (asked !== undefined) {
      const reported = reportedAgentEffort(orchestrator.settings);
      if (reported !== undefined && reported !== asked) saved.config = agentEffortRefused(saved.config, this.#thread.catalog, asked, reported);
    }
    this.#read(orchestrator);
    if (this.#untold) this.#emit();
    else this.#report(before);
    this.#untold = false;
    // It may have been lifted while no bridge was there to see it.
    void this.#hold(orchestrator);
  }

  /** The connection to the orchestrator is gone. */
  letGo(): void {
    this.#orchestrator = undefined;
    this.#untold = true;
  }

  /** T3 gets the options before Droid was heard, unless it was after all. */
  answered(): void {
    this.#untold = this.#orchestrator === undefined;
  }

  handle(n: DroidSessionNotification): void {
    const orchestrator = this.#orchestrator;
    if (n.type !== 'settings_updated' || orchestrator === undefined || this.#changing) return;
    const before = this.options;
    this.#read(orchestrator);
    this.#report(before);
    void this.#hold(orchestrator);
  }

  /** For the next message, when T3 may not show what it goes out at, or Droid may do more than before. */
  get notice(): { title: string; description: string } | undefined {
    const { config, autonomy: known = {} } = this.#thread.saved;
    const { autonomy, picked, planPicked } = config;
    const isHidden = known.hidden === 'new';
    if (planPicked) return isHidden ? { title: 'Plan is still on', description: 'To end it, pick a level under Autonomy.' } : undefined;
    if (wantsPlan(config)) return undefined;
    const name = levelName(autonomy);
    const description = `In this thread Droid ${levelMeaning(autonomy)}. To change that, pick a level under Autonomy.`;
    if (picked === undefined ? known.level !== autonomy : autonomy === picked && isAbove(autonomy, known.level ?? autonomy)) return { title: `Autonomy is ${name}`, description };
    if (isHidden) return { title: `Autonomy is ${(known.level ?? autonomy) === autonomy ? 'still ' : ''}${name}`, description };
    if (picked === undefined || autonomy === picked || (known.level === autonomy && known.picked === picked)) return undefined;
    const wanted = levelName(picked);
    return { title: `Autonomy is ${name}, not ${wanted}`, description: `It was lowered outside T3. To raise it, use the Factory app, or send a message at another level and then pick ${wanted}.` };
  }

  /** A message went out, with the notice if there was one. */
  told(): void {
    const { config } = this.#thread.saved;
    const known = this.#known;
    delete known.switched;
    this.#thread.saveSoon();
    if (wantsPlan(config) && !config.planPicked) return;
    if (known.hidden !== undefined) known.hidden = 'told';
    if (wantsPlan(config)) return;
    known.level = config.autonomy;
    if (config.picked === undefined) delete known.picked;
    else known.picked = config.picked;
  }

  /** What holds in Droid now, and what was picked when Droid does not have that yet. */
  get inForce(): string {
    const { config, orchestratorId } = this.#thread.saved;
    const settings = this.#orchestrator?.settings;
    const held = wantsPlan(config) ? 'Plan' : levelName(allowed(config));
    if (settings === undefined && orchestratorId !== undefined && config.unapplied === true) return `${held} (not applied yet)`;
    const now = settings === undefined ? held : isPlanned(settings) ? 'Plan' : levelName(settings.autonomyLevel ?? config.autonomy);
    const wanted = config.pending === undefined ? held : levelName(config.pending);
    return now === wanted ? now : `${now} (${wanted} is not applied yet)`;
  }

  /** Whether the orchestrator has no more rights than the user picked, by what Droid last said. */
  #inEffect({ settings }: DroidSession): boolean {
    const { config } = this.#thread.saved;
    if (wantsPlan(config)) return this.#plan.on && isPlanned(settings) && settings.autonomyLevel === PLAN_LIMITS.autonomyLevel;
    return !this.#plan.on && !isAbove(settings.autonomyLevel, allowed(config));
  }

  /** Puts the limits of a Plan that is still wanted back after someone else took them off. */
  #hold(orchestrator: DroidSession): Promise<void> {
    return this.#inTurn(async () => {
      const { config } = this.#thread.saved;
      if (!wantsPlan(config) || this.#inEffect(orchestrator)) return;
      // The user knows already of one that Droid refused.
      const isNews = config.unapplied !== true;
      try {
        await this.#settle(orchestrator);
        this.#plan.warnOfOthers();
      } catch (error) {
        // The connection is gone, and whoever joins next tries again.
        if (this.#orchestrator !== orchestrator) return;
        console.error('could not keep Plan on:', error);
        if (isNews)
          this.#warn(
            'Plan was lifted elsewhere',
            `${isPlanned(orchestrator.settings) ? 'The orchestrator is read-only again, but its agents could not be listed, so they' : 'The orchestrator could not be made read-only again at once, so work that already runs'} may change files. No message goes out until Plan holds.`,
          );
      }
    });
  }

  #inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#last.then(work);
    this.#last = done.catch(() => {});
    return done;
  }

  #read(orchestrator: DroidSession): void {
    const { saved, catalog } = this.#thread;
    const { model, effort, agentModel, agentEffort } = saved.config;
    const now = withSettings(saved.config, catalog, orchestrator.settings);
    if (this.#owed.has('orchestrator')) Object.assign(now, { model, effort });
    if (this.#owed.has('agents')) Object.assign(now, { agentModel, agentEffort });
    saved.config = fit(now, catalog);
    this.#thread.saveSoon();
  }

  #report(before: SessionConfigOption[]): void {
    if (differ(before, this.options)) this.#emit();
  }

  #emit(): void {
    this.#thread.emit({ sessionUpdate: 'config_option_update', configOptions: this.options });
  }

  set(configId: string, value: unknown): Promise<SessionConfigOption[]> {
    return this.#inTurn(async () => {
      const { saved, catalog } = this.#thread;
      let next = withOption(saved.config, catalog, configId, value);
      if (next === undefined && (configId === 'model' || configId === 'agent_model') && typeof value === 'string' && catalog !== NO_CATALOG) {
        const models = await this.#thread.droid.models.list().catch(() => undefined);
        if (models !== undefined) {
          catalog.models = usableModels(models);
          next = withOption(saved.config, catalog, configId, value);
        }
      }
      const isPendingEffort = configId === 'agent_effort' && next?.agentEffortPending !== undefined;
      if (configId === 'autonomy') await this.#pick(value as string);
      else if (next === undefined) {
        // T3 sends only what it was offered, so its list is old.
        this.#report([]);
        const message = `${configId} has no choice ${String(value)}`;
        throw configId === 'collaboration_mode' ? RequestError.internalError(undefined, message) : RequestError.invalidParams(undefined, message);
      } else if (configId === 'collaboration_mode') await this.#allow(next);
      else {
        if (next.model !== saved.config.model) {
          if (saved.orchestratorId !== undefined) this.#known.switched = true;
          // A remembered raise belongs to the old model. An unavailable limit still blocks the next message.
          if (next.pending !== undefined && withOption(next, catalog, 'autonomy', next.pending) !== undefined) delete next.pending;
          this.#hide();
        }
        const orchestrator = this.#orchestrator;
        let refusal: AgentRefusal | undefined;
        if (orchestrator !== undefined && !isPendingEffort) {
          await this.#change(orchestrator, this.options, async () => {
            refusal = await this.#apply(orchestrator, saved.config, next);
          });
        } else if (saved.orchestratorId !== undefined && !isPendingEffort) this.#owed.add(AGENTS.includes(configId) ? 'agents' : 'orchestrator');
        saved.config = refusal === undefined ? next : agentEffortRefused(next, catalog, refusal.requested, refusal.reported);
      }
      // Not at once: T3 tries every model on a session that it then deletes.
      this.#thread.saveSoon();
      return this.options;
    });
  }

  get #known(): KnownAutonomy {
    return (this.#thread.saved.autonomy ??= {});
  }

  /**
   * T3 sent a model or its neutral choice, and may show the pick no more. That ends neither the pick nor a
   * Plan: T3 sends both also when the user changed nothing but the model.
   */
  #hide(): void {
    const { config } = this.#thread.saved;
    if (config.planPicked || config.picked !== undefined) this.#known.hidden ??= 'new';
  }

  /** The config, without a pick that was not on screen for the last message: the same level again is a new pick then. */
  get #shown(): Config {
    const { config } = this.#thread.saved;
    const { picked, ...unpicked } = config;
    return this.#known.hidden === 'told' ? { ...unpicked, autonomy: allowed(config) } : config;
  }

  /** Never rejects, because T3 keeps the reason to itself when an option fails. It shows why a message does. */
  async #pick(value: string): Promise<void> {
    const { config } = this.#thread.saved;
    if (value === config.pending) return;
    delete config.pending;
    if (value === KEEP.value) return this.#hide();
    const next = withOption(this.#shown, this.#thread.catalog, 'autonomy', value);
    if (next !== undefined && !this.#isRemembered(next)) return this.#take(next);
    config.pending = value;
    this.#thread.save();
    // T3 sends only what it was offered, so its list is old.
    if (next === undefined) this.#report([]);
  }

  /**
   * T3 remembers the options of each model, and sends them along when the user changes nothing but the model.
   * So a level that came like that and allows more waits until the user has read of it, and sends the message again.
   */
  #isRemembered(next: Config): boolean {
    const now = this.#shown;
    return this.#known.switched === true && !next.planPicked && next.picked !== now.picked && (now.planPicked === true || isAbove(next.autonomy, allowed(now)));
  }

  async #take(next: Config): Promise<void> {
    const { saved } = this.#thread;
    delete this.#known.hidden;
    if (saved.orchestratorId !== undefined && !wantsPlan(saved.config)) this.#known.level ??= allowed(saved.config);
    await this.#allow(next);
  }

  /** Before a message goes out. Rejects it once for a level to agree to, and always for one that is not offered. */
  async #takePending(isHeard: () => boolean): Promise<void> {
    const { config } = this.#thread.saved;
    const { pending } = config;
    if (pending === undefined) return;
    const next = withOption(this.#shown, this.#thread.catalog, 'autonomy', pending);
    const name = levelName(pending);
    const still = levelName(allowed(config));
    const holds = config.planPicked ? 'Plan is still on' : `Autonomy is still ${still}`;
    if (next === undefined) throw new RequestError(-32603, `Droid does not offer Autonomy ${name} here, so your message was not sent. ${holds}. Pick something else under Autonomy.`);
    if (this.#known.switched) {
      if (isHeard()) {
        delete this.#known.switched;
        this.#thread.save();
      }
      throw new RequestError(-32603, `T3 remembered Autonomy ${name} for this model, so your message was not sent. ${holds}. Send it again to use ${name}, or pick ${config.planPicked ? 'Plan' : still} again.`);
    }
    delete next.pending;
    await this.#take(next);
  }

  /** Takes over a config with another Plan or level. */
  async #allow(next: Config): Promise<void> {
    const { saved } = this.#thread;
    const before = saved.config;
    const shown = this.options;
    const orchestrator = this.#orchestrator;
    // Those who did not take the last pick have to hear of this one, also when the orchestrator has it already.
    const isForOthers = next.picked !== before.picked && (saved.behind ?? []).length > 0;
    const isNew = wantsPlan(next) ? !wantsPlan(before) : wantsPlan(before) || next.autonomy !== allowed(before) || isForOthers;
    this.#plan.choose(next);
    // What was changed outside T3 since then waits for the next message.
    if (!isNew && !before.unapplied) return;
    saved.config.unapplied = true;
    if (orchestrator === undefined) return;
    // Before Droid hears of it: it can refuse, and this bridge can end at any moment.
    this.#thread.save();
    // The next message tries again, and then fails with the reason.
    await this.#settle(orchestrator, shown).catch((error: unknown) => console.error('could not change what Droid may do:', error));
  }

  /**
   * Rejects as long as Droid does not have what was picked, unless it refuses a model or effort: then T3 is shown the old one.
   * `isHeard` is whether T3 still shows why: it can cancel a message that waits here.
   */
  beforePrompt(isHeard: () => boolean): Promise<void> {
    return this.#inTurn(async () => {
      this.checkAgentEffort();
      const orchestrator = this.#orchestrator;
      if (orchestrator === undefined) return;
      await this.#takePending(isHeard);
      await this.#enforce(orchestrator);
      await this.#catchUp(orchestrator);
      this.checkAgentEffort();
    });
  }

  /** An agent gets work from another one, so a limit that it did not take matters now. */
  woken(agentId: string): void {
    void this.#inTurn(async () => {
      if (this.#orchestrator !== undefined && this.#plan.isBehind(agentId)) await this.#enforce(this.#orchestrator);
    }).catch((error: unknown) => console.error(`could not change agent ${agentId}:`, error));
  }

  /**
   * T3 forgets that it asked for Plan when it restarts, so it cannot turn it off again. It does ask for
   * Plan before each prompt that needs it, so without that the limits are left over.
   *
   * Rejects as long as Droid may do more than the user picked. T3 sends a pick only once, also when Droid refused it.
   */
  async #enforce(orchestrator: DroidSession): Promise<void> {
    const { saved } = this.#thread;
    const before = this.options;
    const { settings } = orchestrator;
    const { unapplied } = saved.config;
    const isOtherPlan = wantsPlan(saved.config) ? !this.#inEffect(orchestrator) : this.#plan.on;
    // Those above a level that is still on its way were not raised by anyone.
    const strays = unapplied ? [] : this.#plan.strays(orchestrator);
    saved.config.autonomy = allowed(saved.config);
    if (unapplied || isOtherPlan) await this.#settle(orchestrator, before);
    else if (this.#plan.lagging || strays.length > 0) {
      await this.#change(orchestrator, before, () => this.#plan.again(orchestrator, strays)).catch((error: unknown) => {
        throw this.#refused(error);
      });
    } else return;
    const held = strays.filter((s) => !this.#plan.isBehind(s.id));
    if (held.length > 0) this.#warn(...heldAgain(saved.config, held));
    // Droid took the change without a report, so these are still the old ones.
    if (orchestrator.settings === settings) return;
    if (!this.#inEffect(orchestrator)) {
      saved.config.unapplied = true;
      throw this.#refused(new Error('it kept its old settings'));
    }
    this.#read(orchestrator);
    this.#report(before);
  }

  /** Tells Droid of the models and efforts that were picked while there was no connection. */
  async #catchUp(orchestrator: DroidSession): Promise<void> {
    const { saved, catalog } = this.#thread;
    const { model, effort, agentModel, agentEffort } = saved.config;
    const before = this.options;
    // The config has the picks already, so what changes shows only against what Droid says.
    let has = withSettings({ model: '', autonomy: saved.config.autonomy }, catalog, orchestrator.settings);
    for (const [who, picked] of [['orchestrator', { model, effort }], ['agents', { agentModel, agentEffort }]] as const) {
      if (!this.#owed.has(who)) continue;
      const next = { ...has, ...picked };
      let refusal: AgentRefusal | undefined;
      await this.#change(orchestrator, this.options, async () => {
        try {
          refusal = await this.#apply(orchestrator, has, next);
        } catch (error) {
          // Kept, one that Droid says no to would hold back every message.
          if (error instanceof JsonRpcRequestError) this.#owed.delete(who);
          throw error;
        }
      });
      this.#owed.delete(who);
      if (refusal !== undefined) {
        saved.config = agentEffortRefused(saved.config, catalog, refusal.requested, refusal.reported);
        this.#thread.saveSoon();
      }
      has = next;
    }
    this.#report(before);
  }

  /** Brings the orchestrator and all its agents to the Plan or level in the config. */
  async #settle(orchestrator: DroidSession, shown = this.options): Promise<void> {
    const { saved } = this.#thread;
    saved.config.unapplied = true;
    this.#thread.saveSoon();
    await this.#change(orchestrator, shown, () => this.#bring(orchestrator)).catch((error: unknown) => {
      throw this.#refused(error);
    });
    // From now on they may be changed elsewhere.
    delete saved.config.unapplied;
    this.#thread.saveSoon();
  }

  #bring(orchestrator: DroidSession): Promise<void> {
    const { config } = this.#thread.saved;
    if (wantsPlan(config)) return this.#plan.enter(orchestrator);
    // A Plan that failed can have reached some of them all the same.
    return this.#plan.begun ? this.#plan.leave(orchestrator, config.autonomy) : this.#plan.level(orchestrator, config.autonomy);
  }

  #refused(error: unknown): RequestError {
    const { config } = this.#thread.saved;
    const { id } = this.#thread;
    const retry = 'Send it again to retry';
    if (!wantsPlan(config) && this.#plan.on) return rightsError(error, id, 'end Plan', `${retry}.`);
    if (!wantsPlan(config)) return rightsError(error, id, `set Autonomy to ${levelName(allowed(config))}`, `${retry}, or pick another level.`);
    return rightsError(error, id, 'switch to Plan', config.planPicked ? `${retry}, or pick another level under Autonomy.` : `${retry}.`);
  }

  /** Makes a change in Droid. When it fails halfway, T3 is shown what is in effect, or still wanted. */
  async #change(orchestrator: DroidSession, before: SessionConfigOption[], change: () => Promise<void>): Promise<void> {
    this.#changing = true;
    try {
      await change();
    } catch (error) {
      // Another bridge or session may have taken over the thread by now.
      if (this.#thread.closed) throw error;
      // Droid said no, most likely because our list of models is old.
      if (error instanceof JsonRpcRequestError) await readCatalog(this.#thread.droid).then((now) => Object.assign(this.#thread.catalog, now), () => {});
      this.#read(orchestrator);
      this.#report(before);
      throw error;
    } finally {
      this.#changing = false;
    }
  }

  async #apply(orchestrator: DroidSession, before: Config, next: Config): Promise<AgentRefusal | undefined> {
    const { droid, catalog } = this.#thread;
    if (next.model !== before.model || next.effort !== before.effort) await orchestrator.updateSettings(modelSettings(next, catalog) as Change);
    let refusal: AgentRefusal | undefined;
    if (next.agentModel !== before.agentModel || next.agentEffort !== before.agentEffort) {
      const asked = next.agentEffort;
      await droid.unstable.workstreams.updateSettings(orchestrator, {
        agentModel: next.agentModel ?? null,
        agentReasoningEffort: (next.agentEffort ?? null) as never,
      });
      // SDK 0.12 replaces orchestrator.settings on success, from the notification or its optimistic tag patch.
      if (asked !== undefined) {
        const reported = reportedAgentEffort(orchestrator.settings);
        if (reported !== undefined && reported !== asked) refusal = { requested: asked, reported };
      }
    }
    const effective = refusal === undefined ? next : agentEffortRefused(next, catalog, refusal.requested, refusal.reported);
    await this.#tellAgents(before, effective);
    return refusal;
  }

  /** Droid passes on only a model or effort picked for agents, not what they share with the orchestrator. */
  async #tellAgents(before: Config, next: Config): Promise<void> {
    const { droid, catalog } = this.#thread;
    const shares = next.agentModel === undefined || next.agentEffort === undefined;
    const change = agentSettings(next, catalog) as Change;
    if (!shares || !differ(agentSettings(before, catalog), change) || this.#roster.all.length === 0) return;
    const open = new Set((await droid.sessions.listOpened()).map((s) => s.id));
    await Promise.all(
      this.#roster.all
        .filter((agent) => open.has(agent.id) && !this.#thread.saved.helpers?.includes(agent.id))
        .map((agent) =>
          droid.sessions.updateSettings(agent.id, change).catch((error: unknown) => {
            console.error(`could not change agent ${agent.id}:`, error);
            this.#warn(`${agent.title} keeps its old settings`, 'It could not be told about the new model or effort.');
          }),
        ),
    );
  }
}
