// Plan: while it is on, the orchestrator and every agent can read but not change anything.
import { JsonRpcRequestError, type DroidSession, type RequestPermissionRequestParams } from '@factory/droid-sdk';
import { RequestError } from '@agentclientprotocol/sdk/experimental/v2';
import { isGone, rightsError } from './errors.ts';
import { allowed, isAbove, isPlanned, levelName, PLAN_TOOLS, wantsPlan, type Config, type LiveSettings } from './options.ts';
import { redact } from './redact.ts';
import type { Agent, Roster } from './roster.ts';
import type { Thread } from './thread.ts';

const LIST = { restrictToolIds: PLAN_TOOLS };
/** An agent starts with the orchestrator's autonomy but not its tool list, so `off` holds it until it has the list too. */
export const PLAN_LIMITS = { ...LIST, autonomyLevel: 'off' as never };
/** Droid offers these beside any list, and they reach only the tools on it. */
const ALWAYS_THERE = ['Script', 'WaitForScript'];
const isAllowed = (tool: string): boolean => PLAN_TOOLS.includes(tool) || ALWAYS_THERE.includes(tool);
/** How many closed agents to open at a time; each one starts a process. */
const AT_ONCE = 4;

type Change = Parameters<DroidSession['updateSettings']>[0];
interface Member {
  id: string;
  title: string;
  open: boolean;
  archived: boolean;
  /** A subagent. Plan leaves it the level it started with. */
  helper?: true;
}

/** Someone who did not take a change. */
export interface Refusal {
  id: string;
  title: string;
  /** Not which level: by the time it is tried again, another one can be picked. */
  what: 'plan' | 'end of plan' | 'level';
  reason: string;
  /** Whether it may do more than the user picked, as far as anyone knows. */
  above: boolean;
  /** Whether Droid had it open. Only such a one can be stopped. */
  open: boolean;
  /** The level it had, if there was a connection to it. */
  had?: string | undefined;
  /** The helper may regain write tools only after its level has been verified. */
  unchecked?: true;
}

/** Someone who may do more than the user picked although it had taken that, so it was changed outside T3. */
export interface Stray {
  id: string;
  title: string;
  level: string | undefined;
}

/** Whether these are no more tools than Plan leaves anyone. An empty list may stand for all. */
const isWithinPlan = (tools: readonly string[] = []): boolean => tools.length > 0 && tools.every((t) => PLAN_TOOLS.includes(t));

/** Droid can refuse any change, also one to what a session has already. */
async function update(session: DroidSession, change: Change): Promise<void> {
  await session.updateSettings(change).catch((error: unknown) => {
    const { settings } = session;
    const hasIt = settings.autonomyLevel === change.autonomyLevel && isPlanned(settings) === Boolean(change.restrictToolIds);
    if (!(error instanceof JsonRpcRequestError) || !hasIt) throw error;
  });
}

const MAX_NAMED = 5;
const all = (names: readonly string[]): string =>
  new Intl.ListFormat('en').format(names.length > MAX_NAMED ? [...names.slice(0, MAX_NAMED), `${names.length - MAX_NAMED} more`] : names);

/** For a notice, once these are back at what was picked. */
export function heldAgain(config: Config, strays: readonly Stray[]): [title: string, description: string] {
  if (wantsPlan(config)) return [`Plan holds ${all(strays.map((s) => s.title))} again`, 'Someone had lifted the limits outside T3. To end Plan, pick a level under Autonomy.'];
  const raised = [...Map.groupBy(strays, (s) => s.level)].map(([level = '', who]) => `${all(who.map((s) => s.title))} ${who.length === 1 ? 'was' : 'were'} raised to ${levelName(level)}`);
  return [`Autonomy is ${levelName(config.picked!)} again`, `${all(raised)} outside T3. To allow more, pick a higher level under Autonomy.`];
}

export class PlanMode {
  readonly #thread: Thread;
  readonly #roster: Roster;
  readonly #warn: (title: string, description: string) => void;
  #on = false;
  /** Some may be limited, also when the orchestrator is not. */
  #begun = false;
  /** Plan was on when the orchestrator was joined, and agents may have started without its list before that. */
  #unseen = false;
  /** Plan began or ended since the orchestrator was last told. */
  #untold = false;
  #begins = false;
  #orchestrator: DroidSession | undefined;
  /** While the orchestrator is being opened, and after that failed: whether it could be. */
  #opening: Promise<boolean> | undefined;
  /** The last change to each agent, or the way to it. It never rejects. */
  readonly #changes = new Map<string, Promise<unknown>>();
  /** The agents that are known to have Plan's list. */
  readonly #listed = new Set<string>();
  /** Who did not take the last change. */
  #behind = new Map<string, Refusal>();
  /** Whom the user stopped by name since the last message, and what was picked then. */
  readonly #stopped = new Map<string, string>();
  /** The user hears that the orchestrator was raised, which says enough about the agents found after that. */
  #wasRaised = false;

  constructor(thread: Thread, roster: Roster, warn: (title: string, description: string) => void) {
    this.#thread = thread;
    this.#roster = roster;
    this.#warn = warn;
  }

  /** Whether the orchestrator is limited. After a restart of T3 that can be so before T3 asks for Plan again. */
  get on(): boolean {
    return this.#on;
  }

  /** Whether Plan began with the message that is about to go out, so that something older may still run. */
  get begins(): boolean {
    return this.#begins;
  }

  /** Whether there may be limits to take off. */
  get begun(): boolean {
    return this.#begun;
  }

  /** Whether agents are to be limited, which begins before the orchestrator is. */
  get #holds(): boolean {
    return this.#on || wantsPlan(this.#thread.saved.config);
  }

  /** Takes over what the user picked, or T3 asked for. */
  choose(config: Config): void {
    this.#thread.saved.config = config;
    this.#dropOthers();
    this.#publish();
  }

  /** What was said for another pick. Someone who comes back to that later picks it anew. */
  #dropOthers(): void {
    const { saved } = this.#thread;
    if (saved.named?.pick !== this.#picked) delete saved.named;
    for (const [id, { pick }] of Object.entries(saved.warned ?? {})) if (pick !== this.#picked) this.#takeBack(id);
  }

  #publish(): void {
    this.#thread.status.set('plan', this.#holds || undefined);
  }

  /** Whether someone did not take the last change, or may not have it. `again()` tries once more. */
  get lagging(): boolean {
    return this.#behind.size > 0 || this.#unseen;
  }

  #isHelper(id: string): boolean {
    return this.#thread.saved.helpers?.includes(id) === true;
  }

  isBehind(id: string): boolean {
    return this.#behind.has(id);
  }

  /** Not the level that Droid has: that changes also when nobody picked anything. */
  get #picked(): string {
    const { config } = this.#thread.saved;
    return wantsPlan(config) ? 'plan' : (config.picked ?? '');
  }

  /** The most an agent may do without Plan. */
  get #most(): string {
    const { config } = this.#thread.saved;
    return config.picked ?? config.autonomy;
  }

  /** Who may do more than the user picked. */
  get #above(): Refusal[] {
    return [...this.#behind.values()].filter((r) => r.above);
  }

  /** The user wants an agent at rest before the next message. */
  stopping(id: string): void {
    this.#stopped.set(id, this.#picked);
  }

  #canStop({ id, open }: Refusal): boolean {
    const agent = this.#roster.get(id);
    return open && agent !== undefined && (agent.busy || agent.unfollowed);
  }

  /** Before a message goes out. Rejects it once for each who may do more than the user picked for it, and the next one too unless `isHeard`. */
  check(isHeard: boolean): void {
    const { saved } = this.#thread;
    const pick = this.#picked;
    this.#dropOthers();
    const unchecked = [...this.#behind.values()].find((r) => r.unchecked);
    if (unchecked) throw rightsError(new Error(unchecked.reason), this.#thread.id, `check the limits of ${unchecked.title}`, 'Send it again to retry.');
    const { agents: named = [], above: agreed = [] } = saved.named ?? {};
    // One that was named while it was still limited is news once it may do more.
    const news = [...this.#behind.values()].filter((r) => !(r.above ? agreed : named).includes(r.id));
    const above = news.filter((r) => r.above && (this.#stopped.get(r.id) !== pick || this.#canStop(r)));
    if (isHeard) this.#stopped.clear();
    if (news.length === 0) return;
    // Saved: one that can never take the change would hold a message back again after each restart.
    if (isHeard) {
      const ids = (refusals: readonly Refusal[]) => refusals.map((r) => r.id);
      saved.named = { pick, agents: [...new Set([...named, ...ids(news)])], above: [...agreed, ...ids(news.filter((r) => r.above))] };
      this.#thread.saveSoon();
    }
    // The orchestrator has to hear of them too.
    if (this.#on && news.some((r) => r.above)) this.#untold = true;
    for (const refusal of news) if (!above.includes(refusal)) this.#tell(refusal);
    if (above.length === 0) return;
    const who = all(above.map((r) => r.title));
    const [what, more] = this.#holds
      ? [`make ${who} read-only`, 'can still change files and run commands']
      : [`set Autonomy to ${levelName(this.#most)} for ${who}`, 'may still do more than that'];
    const reasons = new Error(all([...new Set(above.map((r) => r.reason))]));
    const atWork = above.filter((r) => this.#canStop(r));
    const orStop = atWork.length === 0 ? '' : `, or stop ${all(atWork.map((r) => r.title))} first`;
    throw rightsError(reasons, this.#thread.id, what, `${who} ${more}. Send your message again to go on all the same${orStop}.`);
  }

  /** Why an agent gets no message from the user, if it may not have one. */
  whyNot(id: string): string | undefined {
    const refusal = this.#behind.get(id);
    if (!refusal?.above) return undefined;
    const { title, reason } = refusal;
    const what = refusal.what === 'plan'
      ? `Plan does not hold ${title} (${reason}), so it can still change files and run commands.`
      : `${title} did not take Autonomy ${levelName(this.#most)} (${reason}), so it may still do more than that.`;
    return `Your message was not sent. ${what}`;
  }

  /** Someone lifted Plan while work may be running, so the user hears at once whom it does not hold now. */
  warnOfOthers(): void {
    for (const refusal of this.#above) this.#tell(refusal);
  }

  /** Starts or joins the orchestrator, and takes over what it is under. */
  open(connect: () => Promise<DroidSession>): Promise<DroidSession> {
    // Not at once: an approval can come before `connect` returns, and has to find this promise.
    const opening = Promise.resolve().then(connect).then((orchestrator) => {
      const { behind = [], config, planned } = this.#thread.saved;
      this.#orchestrator = orchestrator;
      this.#opening = undefined;
      this.#on = isPlanned(orchestrator.settings);
      this.#begun = this.#on;
      this.#unseen = this.#on;
      this.#untold = this.#on || planned === true;
      // Nobody asks any more for a Plan of T3's own from before a restart.
      this.#behind = new Map(behind.filter((r) => r.what !== 'plan' || wantsPlan(config)).map((r) => [r.id, r]));
      this.#wasRaised = false;
      this.#publish();
      return orchestrator;
    });
    this.#opening = opening.then(() => true, () => false);
    return opening;
  }

  /** For the next prompt. An orchestrator goes by the tools it last had, and does not look for new ones. */
  get note(): string | undefined {
    if (!this.#untold) return undefined;
    if (!this.#on) {
      const agents = this.#roster.all.filter((a) => !a.archived && !this.#isHelper(a.id));
      // They go by the tools they last had too, and a message just for this would start a turn.
      const pass = agents.length === 0 ? '' : ' Your agents were not told. Tell each one that is at work or gets work from you next, but do not write to the others just for this.';
      return `(Plan mode is off: you and your agents have all your tools again, also those that were missing before.${pass})`;
    }
    const above = this.#above;
    const but = above.length === 0 ? '' : ` It could not be turned on for these, so give them no work: ${above.map((r) => `${r.title} (${r.id})`).join(', ')}.`;
    return `(Plan mode is on: until the user ends it, you and your ${but && 'other '}agents can read but not change files or run commands.${but})`;
  }

  /** The same for the user: T3 starts a new thread with the last pick, and shows it only in the opened picker. */
  get notice(): { title: string; description: string } | undefined {
    if (!this.#untold) return undefined;
    if (!this.#on) return { title: 'Plan is off', description: `Autonomy is ${levelName(this.#thread.saved.config.autonomy)}. The orchestrator and its agents can change files and run commands again.` };
    // T3 asks for its default mode with every message the user sends, and that ends a Plan nobody picked.
    const end = this.#thread.saved.config.planPicked ? 'To end it, pick a level under Autonomy.' : 'It ends with your next message, unless you pick Plan under Autonomy.';
    const above = this.#above;
    const but = above.length === 0 ? '' : ` Plan does not hold ${all(above.map((r) => r.title))}.`;
    const running = this.#begins && this.#roster.all.some((a) => a.busy) ? ' Commands that agents already started run to their end.' : '';
    return { title: 'Plan is on', description: `The orchestrator and its ${but && 'other '}agents can read but not change anything.${but}${running} ${end}` };
  }

  /** The orchestrator and the user were told. */
  told(): void {
    this.#untold = this.#begins = false;
    if (this.#on) this.#thread.saved.planned = true;
    else delete this.#thread.saved.planned;
    this.#thread.saveSoon();
  }

  /** Like `leave` and `level`, rejects when the orchestrator refuses or its agents are not known; notes each agent that refuses. */
  async enter(orchestrator: DroidSession): Promise<void> {
    // Later is too late: whoever the orchestrator starts in Plan is at `off` because of that.
    for (const { id, session } of this.#roster.all) this.#note(id, session?.settings);
    this.#begun = true;
    const wasPlanned = isPlanned(orchestrator.settings);
    await update(orchestrator, PLAN_LIMITS);
    this.#on = true;
    this.#begins ||= !wasPlanned;
    this.#untold = true;
    this.#publish();
    await this.#everyone(orchestrator.id, PLAN_LIMITS);
  }

  async leave(orchestrator: DroidSession, autonomy: string): Promise<void> {
    const lifted = { restrictToolIds: null, autonomyLevel: autonomy as never };
    const before = this.#on;
    this.#on = false;
    try {
      // The orchestrator last: its limits show also the next bridge that this is not done.
      await this.#everyone(orchestrator.id, lifted);
      await update(orchestrator, lifted);
    } catch (error) {
      this.#on = before;
      throw error;
    }
    this.#begun = this.#begins = false;
    this.#untold = before || this.#thread.saved.planned === true;
    this.#publish();
  }

  /** Without Plan. Agents that this bridge does not follow and that are closed get the level when they wake. */
  async level(orchestrator: DroidSession, autonomy: string): Promise<void> {
    const change = { autonomyLevel: autonomy as never };
    await update(orchestrator, change);
    await this.#everyone(orchestrator.id, change);
  }

  /** Who was changed outside T3 since it took what the user picked. Without a pick everyone keeps what they have. */
  strays(orchestrator: DroidSession): Stray[] {
    const { config } = this.#thread.saved;
    if (!wantsPlan(config) && config.picked === undefined) return [];
    const agents = this.#roster.all.flatMap(({ id, title, session }) => (session?.settings === undefined || this.#behind.has(id) ? [] : { id, title, settings: session.settings }));
    if (wantsPlan(config)) return agents.filter((a) => this.#changeFor(a.id, PLAN_LIMITS, a.settings) !== undefined && !isPlanned(a.settings)).map(({ id, title, settings }) => ({ id, title, level: settings.autonomyLevel }));
    return [{ id: orchestrator.id, title: 'The orchestrator', settings: orchestrator.settings }, ...agents].flatMap(({ id, title, settings: { autonomyLevel: level } }) =>
      isAbove(level, config.picked!) ? { id, title, level } : [],
    );
  }

  /** Tries those once more who did not take the last change, and takes the `strays` back to what was picked. */
  async again(orchestrator: DroidSession, strays: readonly Stray[]): Promise<void> {
    const { config } = this.#thread.saved;
    const limits: Change = wantsPlan(config) ? PLAN_LIMITS : { autonomyLevel: config.picked as never };
    const due = new Map<string, Change>();
    const recheck: Refusal[] = [];
    for (const refusal of [...this.#behind.values()]) {
      const { id } = refusal;
      const live = this.#roster.get(id)?.session?.settings;
      const change = live === undefined || refusal.unchecked ? this.#whenUnseen(refusal) : (this.#lacks(live) ?? this.#missed(id, live));
      if (change !== undefined) due.set(id, change);
      else if (live !== undefined) this.#took(id);
      else recheck.push(refusal);
    }
    for (const { id } of strays) if (id !== orchestrator.id) due.set(id, limits);
    if (strays.some((s) => s.id === orchestrator.id)) {
      this.#wasRaised = true;
      await orchestrator.updateSettings(limits);
    }
    if (due.size === 0 && recheck.length === 0 && !this.#unseen) return;
    const { members, open } = await this.#members(orchestrator.id);
    // A closed agent can wait until it wakes. A running one may have been raised since its refusal.
    for (const refusal of recheck) {
      if (open.has(refusal.id)) await this.#recheck(refusal);
      else if (!members.some((m) => m.id === refusal.id)) this.#took(refusal.id);
    }
    // The way to these can take longer than the next message may wait.
    if (this.#unseen) for (const m of members) if (m.open && !m.helper && this.#roster.get(m.id)?.session === undefined) due.set(m.id, limits);
    this.#unseen = false;
    const seen = new Set<string>();
    for (const [id, change] of due) {
      const member = members.find((m) => m.id === id) ?? open.get(id);
      if (member === undefined) this.#took(id);
      else await this.#reach(member, change, open, seen);
    }
  }

  /** Only lower it here. A missed raise can wait for the roster to join it. */
  async #recheck(refusal: Refusal): Promise<void> {
    const { id } = refusal;
    await this.#inTurn(id, async () => {
      // A concurrent join can already have settled this refusal or reported a new one.
      if (this.#behind.get(id) !== refusal) return;
      const change = { autonomyLevel: this.#most as never };
      try {
        await this.#withSession(id, async (session) => {
          if (isAbove(session.settings.autonomyLevel, this.#most)) await session.updateSettings(change);
          else if (!refusal.above || session.settings.autonomyLevel === undefined) return;
          this.#took(id);
        });
      } catch (error) {
        if (isGone(error)) this.#took(id);
        else this.#refused({ ...refusal, open: true }, change, error, false, this.#roster.get(id)?.session?.settings);
      }
    });
  }

  /** Opens a connection to an agent and brings it in line before anyone uses it. */
  join(agent: { id: string; title: string }, connect: () => Promise<DroidSession>): Promise<DroidSession> {
    // Return the queued promise directly: the roster takes the handle before the next change can resume it again.
    return this.#inTurn(agent.id, async () => {
      let session: DroidSession | undefined;
      let change: Change | undefined;
      try {
        session = await connect();
        const { autonomyLevel: had = '' } = session.settings;
        const limits = this.#lacks(session.settings);
        change = limits ?? this.#missed(agent.id, session.settings);
        const due = change && this.#changeFor(agent.id, change, session.settings);
        if (due !== undefined) await session.updateSettings(due);
        // It worked at that level while the thread was closed or cut off. One that wakes now has not begun yet.
        if (limits !== undefined && limits.restrictToolIds === undefined && this.#roster.catchingUp && !this.#wasRaised)
          this.#warn(`Autonomy is ${levelName(limits.autonomyLevel as string)} for ${agent.title}`, `It was at ${levelName(had)}. To allow more, pick a higher level under Autonomy.`);
        if (change?.restrictToolIds) this.#listed.add(agent.id);
        this.#took(agent.id);
      } catch (error) {
        // The agent is gone, nobody waits for this connection any more, or this says no more than what is known already.
        if (session === undefined && (isGone(error) || error instanceof RequestError || this.#behind.has(agent.id))) throw error;
        // Nobody can tell what one has that cannot be opened, so it may have the highest level.
        change ??= this.#lacks({ autonomyLevel: 'high' });
        if (change !== undefined) {
          this.#refused({ id: agent.id, title: agent.title, open: session !== undefined }, change, error, false, session?.settings);
          // It may be at work already.
          this.#tell(this.#behind.get(agent.id)!);
        }
        // Kept open: this way its approvals come here, and are refused in Plan.
        if (session === undefined) throw error;
      }
      return session!;
    });
  }

  /** One at a time for each agent: a connection cannot open the same session twice. */
  #inTurn<T>(id: string, work: (isListed: boolean) => Promise<T>): Promise<T> {
    const done = (this.#changes.get(id) ?? Promise.resolve()).then(() => work(this.#listed.delete(id)));
    this.#changes.set(id, done.then(() => {}, () => {}));
    return done;
  }

  /** What an agent with these settings has to be told, if anything. */
  #lacks(settings: LiveSettings): Change | undefined {
    const { config } = this.#thread.saved;
    const most = this.#most;
    if (this.#holds) return PLAN_LIMITS;
    if (isPlanned(settings)) return { restrictToolIds: null, autonomyLevel: allowed(config) as never };
    // It slept through a change to a lower level. One that is lower already was set that way on purpose.
    return isAbove(settings.autonomyLevel, most) ? { autonomyLevel: most as never } : undefined;
  }

  /** Before Plan reaches an agent: what it has less of than the others. */
  #note(id: string, settings: LiveSettings | undefined): void {
    if (settings === undefined || isPlanned(settings)) return;
    const { saved } = this.#thread;
    const { autonomyLevel: level, restrictToolIds } = settings;
    const tools = restrictToolIds ? [...restrictToolIds] : this.#isHelper(id) ? null : undefined;
    // Refusing a raise explains the lower level, not the agent's own tool list.
    const lower = level !== undefined && this.#behind.get(id)?.had !== level && isAbove(allowed(saved.config), level);
    const own = { ...(lower ? { level } : {}), ...(tools === undefined ? {} : { tools }) };
    const { [id]: _, ...others } = saved.own ?? {};
    saved.own = Object.keys(own).length === 0 ? others : { ...others, [id]: own };
  }

  /** What `change` comes to for one of them, if it needs any. The end of Plan gives nobody more than it had before. */
  #changeFor(id: string, change: Change, live: LiveSettings | undefined, isHelper = this.#isHelper(id)): Change | undefined {
    if (change.restrictToolIds === undefined) return change;
    if (change.restrictToolIds !== null) return !isHelper ? change : isWithinPlan(live?.restrictToolIds) ? undefined : LIST;
    const { level, tools } = this.#thread.saved.own?.[id] ?? {};
    const wanted = change.autonomyLevel as string;
    if (!isHelper) return { restrictToolIds: tools ?? null, autonomyLevel: (level !== undefined && isAbove(wanted, level) ? level : wanted) as never };
    // Of one that nobody noted it is not known whether it ever had all tools.
    if (tools !== undefined && live?.autonomyLevel === undefined) throw new Error('Droid did not report the autonomy level');
    const cap = isAbove(live?.autonomyLevel, wanted) ? wanted : undefined;
    const due = { ...(tools === undefined ? {} : { restrictToolIds: tools }), ...(cap === undefined ? {} : { autonomyLevel: cap as never }) };
    return Object.keys(due).length === 0 ? undefined : due;
  }

  /** `live` is what a connection to it says, if there is one. */
  #refused({ id, title, open, helper }: Pick<Member, 'id' | 'title' | 'open' | 'helper'>, change: Change, error: unknown, wasLimited: boolean, live: LiveSettings | undefined): void {
    console.error(`could not change agent ${title}:`, error);
    const what = change.restrictToolIds ? 'plan' : change.restrictToolIds === null ? 'end of plan' : 'level';
    const above = what === 'plan' ? live === undefined || !isPlanned(live) : isAbove(live?.autonomyLevel ?? (wasLimited ? 'off' : 'high'), this.#most);
    const unchecked = (helper ?? this.#isHelper(id)) && what === 'end of plan' && live?.autonomyLevel === undefined;
    this.#behind.set(id, { id, title, what, reason: redact(error instanceof Error ? error.message : String(error)), above, open, had: live?.autonomyLevel, ...(unchecked ? { unchecked: true } : {}) });
    this.#keep();
  }

  /** For an agent that still has the level at which it did not take a higher one. With another one it was changed elsewhere since. */
  #missed(id: string, { autonomyLevel: now }: LiveSettings): Change | undefined {
    const { config } = this.#thread.saved;
    const level = allowed(config);
    // One that is still on its way goes to the orchestrator first, and then to everyone.
    if (config.unapplied || !this.#behind.has(id) || this.#behind.get(id)!.had !== now) return undefined;
    return isAbove(level, now ?? '') ? { autonomyLevel: level as never } : undefined;
  }

  /** Even a refused reduction may now be a raise. Check the live level before retrying it. */
  #whenUnseen({ id, what, above, had }: Refusal): Change | undefined {
    if (this.#holds) return PLAN_LIMITS;
    if (what === 'end of plan') return { restrictToolIds: null, autonomyLevel: allowed(this.#thread.saved.config) as never };
    // A newly woken agent that nobody could join can only be reached through the daemon.
    if (above && had === undefined && this.#roster.get(id)?.unfollowed) return { autonomyLevel: this.#most as never };
    return undefined;
  }

  /** Saved: without this the next bridge would have to change everyone again, also those changed elsewhere since. */
  #keep(): void {
    this.#thread.saved.behind = [...this.#behind.values()];
    this.#thread.saveSoon();
  }

  #took(id: string): void {
    if (this.#behind.delete(id)) this.#keep();
    this.#takeBack(id);
    const { saved } = this.#thread;
    if (!saved.named?.agents.includes(id)) return;
    const { pick, agents, above = [] } = saved.named;
    saved.named = { pick, agents: agents.filter((a) => a !== id), above: above.filter((a) => a !== id) };
    this.#thread.saveSoon();
  }

  /** Once for each pick, and again when the agent may do more than it could then. */
  #tell(refusal: Refusal): void {
    const { id, title: who, above } = refusal;
    const last = this.#thread.saved.warned?.[id];
    if ((last && (last.above || !above)) || (refusal.what === 'plan' && !above)) return;
    this.#takeBack(id);
    const [title, what] = refusal.what === 'plan'
      ? [`Plan does not hold ${who}`, 'It could not be made read-only, so it can still change files and run commands.']
      : above
        ? [`${who} may do more than you picked`, `Autonomy ${levelName(this.#most)} could not be set for it.`]
        : refusal.what === 'end of plan'
          ? [`${who} may still be read-only`, 'Plan is off, but this agent could not be told.']
          : [`${who} keeps its old autonomy`, 'It could not be told about the new level.'];
    this.#thread.saved.warned = { ...this.#thread.saved.warned, [id]: { title, pick: this.#picked, above } };
    this.#thread.saveSoon();
    this.#warn(title, `${what} ${above && this.#canStop(refusal) ? 'Stop it if that matters. ' : ''}Your next message tries again.`);
  }

  /** A warning between turns waits for the next one, and may be wrong by then. */
  #takeBack(id: string): void {
    const { saved, t3 } = this.#thread;
    const { [id]: last, ...others } = saved.warned ?? {};
    if (last === undefined) return;
    saved.warned = others;
    this.#thread.saveSoon();
    // Another agent can have the same title.
    if (!Object.values(others).some((w) => w.title === last.title)) t3.withdraw(last.title);
  }

  /** Whether to say no without asking: T3's Full access says yes to everything. */
  async refuses(askerId: string, { toolUses }: RequestPermissionRequestParams): Promise<boolean> {
    const isOrchestrator = askerId === this.#thread.id;
    // Droid asks again for what is still open while a session is being opened, before it tells its settings.
    if (isOrchestrator && this.#opening !== undefined && !(await this.#opening)) return true;
    if (!this.#holds) return false;
    if (!isOrchestrator) await this.#changes.get(askerId);
    // A script asks once for all it does, and Droid cannot read every call in it, so the list has to be on before it may run.
    if (!(isOrchestrator ? isPlanned(this.#orchestrator!.settings) : this.#listed.has(askerId))) return true;
    return toolUses.some(({ toolUse, details }) => !isAllowed(toolUse.name) || (details?.type === 'script' && details.calls.some((c) => !isAllowed(c.toolName))));
  }

  /**
   * Changes every agent. Plan begins and ends also for those that are closed or archived: a message from
   * the orchestrator wakes them, and they would come back as they were.
   */
  async #everyone(orchestratorId: string, change: Change): Promise<void> {
    const { sessions } = this.#thread.droid;
    const seen = new Set([orchestratorId]);
    this.#unseen = false;
    this.#behind.clear();
    this.#keep();
    this.#dropOthers();
    // Until nobody new shows up: an agent can start one that is not listed yet.
    for (;;) {
      const { members, open } = await this.#members(orchestratorId);
      const helpers = change.restrictToolIds ? (await sessions.listSubagentIds(orchestratorId)).flatMap((id) => open.get(id) ?? []) : [];
      // One that this bridge follows wakes without being joined again, so it needs the level now.
      const isDue = (m: Member) => m.open || change.restrictToolIds !== undefined || this.#roster.get(m.id)?.session !== undefined;
      const fresh = [...helpers, ...members].filter((m) => !seen.has(m.id) && isDue(m));
      if (fresh.length === 0) break;
      const next = async (): Promise<void> => {
        for (let member = fresh.pop(); member !== undefined; member = fresh.pop()) await this.#reach(member, change, open, seen);
      };
      await Promise.all(Array.from({ length: AT_ONCE }, next));
    }
  }

  /** Changes one agent, and never rejects. The subagents it has at work get the tool list of Plan too. */
  async #reach(member: Member, change: Change, open: Map<string, Member>, seen: Set<string>): Promise<void> {
    const { id } = member;
    if (seen.has(id)) return;
    seen.add(id);
    let wasLimited = false;
    try {
      await this.#inTurn(id, async (isListed) => {
        // A failed try to end Plan leaves it limited.
        wasLimited = isListed || this.#behind.get(id)?.above === false;
        await this.#change(member, change);
        if (change.restrictToolIds) this.#listed.add(id);
      });
      this.#took(id);
      if (!change.restrictToolIds) return;
      for (const helper of await this.#thread.droid.sessions.listSubagentIds(id)) {
        const at = open.get(helper);
        if (at !== undefined) await this.#reach(at, change, open, seen);
      }
    } catch (error) {
      if (isGone(error)) this.#took(id);
      else this.#refused(member, change, error, wasLimited, this.#roster.get(id)?.session?.settings);
    }
  }

  /** The agents, and all sessions that are open, as the subagents they may be. */
  async #members(orchestratorId: string): Promise<{ members: Member[]; open: Map<string, Member> }> {
    const { sessions, unstable } = this.#thread.droid;
    const [listed, opened] = await Promise.all([unstable.workstreams.list({ includeArchived: true }), sessions.listOpened()]);
    const open = new Map(opened.map((s) => [s.id, { id: s.id, title: this.#roster.get(s.id)?.title ?? s.title ?? 'a subagent', open: true, archived: false, helper: true } as const]));
    const members = new Map<string, Member>();
    const add = (id: string, title = 'Agent', archived = false) =>
      members.has(id) || id === orchestratorId ? undefined : members.set(id, { id, title: this.#roster.get(id)?.title ?? title, open: open.has(id), archived });
    for (const a of listed.find((w) => w.id === orchestratorId)?.agents ?? []) add(a.id, a.title, a.archivedTime !== undefined);
    // Droid lists an agent only once it has said something.
    for (const s of opened) if (s.tags?.some((t) => t.metadata?.missionId === orchestratorId)) add(s.id, s.title);
    const unlisted = this.#roster.all.filter((a) => !members.has(a.id));
    await this.#findHelpers(unlisted.filter((a) => !this.#isHelper(a.id)), orchestratorId);
    for (const { id, title } of unlisted) {
      if (!this.#isHelper(id)) add(id, title);
      // One that is done is told when it is resumed, since it is joined again then.
      else if (open.has(id)) members.set(id, open.get(id)!);
    }
    return { members: [...members.values()], open };
  }

  /** One that this bridge found at work, and did not see start, looks like an agent. */
  async #findHelpers(agents: readonly Agent[], orchestratorId: string): Promise<void> {
    const { droid, saved } = this.#thread;
    for (const starter of new Set(agents.map((a) => a.parent?.id ?? orchestratorId))) {
      const found = await droid.sessions.listSubagentIds(starter).catch((error: unknown) => {
        if (!isGone(error)) throw error;
        return [] as string[];
      });
      const helpers = agents.map((a) => a.id).filter((id) => found.includes(id) && !this.#isHelper(id));
      if (helpers.length > 0) saved.helpers = [...(saved.helpers ?? []), ...helpers];
    }
  }

  /** An open session can be waiting for the roster to join it. Only its handle has the current settings. */
  async #withSession(id: string, work: (session: DroidSession) => Promise<void>): Promise<void> {
    const held = this.#roster.get(id)?.session;
    if (held !== undefined) return work(held);
    const session = await this.#thread.droid.sessions.resume(id);
    try {
      await work(session);
    } finally {
      await session.detach();
    }
  }

  async #change({ id, open, archived, helper }: Member, change: Change): Promise<void> {
    const { sessions } = this.#thread.droid;
    // A level remembered for a model is a ceiling, not permission to raise agents set lower elsewhere.
    if (change.restrictToolIds === undefined && this.#thread.saved.autonomy?.switched) {
      return this.#withSession(id, async (session) => {
        if (isAbove(session.settings.autonomyLevel, change.autonomyLevel as string)) await session.updateSettings(change);
      });
    }
    // Before the first prompt after a restart the roster may not have joined anyone yet.
    // Read their own limits before replacing them, and cap a helper before restoring write tools.
    const live = this.#roster.get(id)?.session?.settings;
    const needsSettings = helper ? change.restrictToolIds !== undefined : this.#begins && change.restrictToolIds;
    if (open && live === undefined && needsSettings) {
      return this.#withSession(id, async (session) => {
        if (change.restrictToolIds) this.#note(id, session.settings);
        const due = this.#changeFor(id, change, session.settings, helper === true);
        if (due !== undefined) await sessions.updateSettings(id, due);
      });
    }
    const due = this.#changeFor(id, change, live, helper === true);
    if (due === undefined) return;
    if (helper) {
      return void (await sessions.updateSettings(id, due).catch(async (error: unknown) => {
        // One that is done meanwhile needs no limits.
        if ((await sessions.listOpened()).some((s) => s.id === id)) throw error;
      }));
    }
    // It can close at any moment, and then has to be opened like the rest.
    if (open && (await sessions.updateSettings(id, due).then(() => true, () => false))) return;
    if (archived) await sessions.unarchive(id);
    try {
      // One connection cannot open a session twice, and ours to an agent outlives its archiving.
      const held = this.#roster.get(id)?.session;
      if (held !== undefined) return void (await held.updateSettings(due));
      const session = await sessions.resume(id);
      try {
        this.#note(id, session.settings);
        await session.updateSettings(this.#changeFor(id, change, undefined, false)!);
      } finally {
        // A message may have woken it meanwhile, and closing it would end that work.
        const state = (await sessions.listOpened()).find((s) => s.id === id)?.workingState ?? 'idle';
        await (state === 'idle' ? session.close() : session.detach());
      }
    } finally {
      if (archived) await sessions.archive(id, { force: true });
    }
  }
}
