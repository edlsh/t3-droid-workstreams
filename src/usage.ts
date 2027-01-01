// How full each session's context is, what a turn used, and what the workstream cost.
import type { DroidSessionNotification, SessionMessage } from '@factory/droid-sdk';
import { summaryOf } from './compaction.ts';
import type { Droid } from './daemon.ts';
import type { Listener, Thread } from './thread.ts';

type Breakdown = Awaited<ReturnType<Droid['sessions']['getContextBreakdown']>>;
type TurnCompleted = Extract<DroidSessionNotification, { type: 'agent_turn_completed' }>;

/** T3 writes every update to its database. */
const GAP_MS = 3000;

/** The part of a breakdown that only the next call to the model changes. */
const lastCall = (b: Breakdown): string => `${b.lastCallCompactionTokens} ${b.contextUsageRatio}`;

/**
 * Tokens in the context. Droid's own estimate can be far off, so what the last call reported wins. On
 * most plans that is only a share, rounded to whole percents: the estimate then stays within those, or
 * the meter would go down while the context grows.
 */
function tokensUsed(b: Breakdown, outdated: boolean): number {
  if (outdated) return b.usedTokens;
  if (b.lastCallCompactionTokens) return b.lastCallCompactionTokens;
  if (!b.contextUsageRatio) return b.usedTokens;
  const [least, most] = [-0.005, 0.005].map((half) => Math.round((b.contextUsageRatio! + half) * b.contextBudget));
  return Math.min(most!, Math.max(least!, b.usedTokens));
}

/** The context of one session, the orchestrator's or an agent's. */
class Meter {
  readonly #thread: Thread;
  readonly #droidId: () => string | undefined;
  readonly #cost: () => number;
  /** As T3 knows the session. */
  readonly #id: string;
  #sent = '';
  #model: string | undefined;
  #compactions = 0;
  #timer: NodeJS.Timeout | undefined;
  #last = 0;

  constructor(thread: Thread, id: string, droidId: () => string | undefined, cost: () => number) {
    this.#thread = thread;
    this.#id = id;
    this.#droidId = droidId;
    this.#cost = cost;
  }

  handle(n: DroidSessionNotification): void {
    if (n.type === 'session_token_usage_changed') this.changed();
    else if (n.type === 'session_compacted') this.compacted(false);
    else if (n.type === 'settings_updated' && n.settings.modelId !== undefined && n.settings.modelId !== this.#model) {
      this.#model = n.settings.modelId;
      this.changed();
    }
  }

  changed(): void {
    this.#timer ??= setTimeout(() => void this.measure(), Math.max(0, this.#last + GAP_MS - Date.now())).unref();
  }

  /** `called` says whether the model was called since. */
  compacted(called: boolean): void {
    this.#compactions++;
    // T3 empties its meter after a compaction, so even the same numbers have to go out again.
    this.#sent = '';
    void this.measure(!called);
  }

  /** Whether the last call was before a compaction. Droid repeats what it reported until the next one. */
  #outdated(id: string, call: string, compacted: boolean): boolean {
    const { saved } = this.#thread;
    const known = saved.outdated?.[id];
    if (compacted) (saved.outdated ??= {})[id] = call;
    else if (known !== undefined && known !== call) delete saved.outdated![id];
    if (saved.outdated?.[id] !== known) this.#thread.saveSoon();
    return saved.outdated?.[id] === call;
  }

  async measure(compacted = false): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#last = Date.now();
    const id = this.#droidId();
    if (id === undefined || this.#thread.closed) return;
    const compactions = this.#compactions;
    let found: Breakdown;
    try {
      found = await this.#thread.droid.sessions.getContextBreakdown(id);
    } catch {
      // A closed session has no context to measure, and T3 keeps showing the last one.
      return;
    }
    // A compaction overtook the answer.
    if (compactions !== this.#compactions) return;
    const outdated = this.#outdated(id, lastCall(found), compacted);
    if (!(found.contextBudget > 0)) return;
    const amount = this.#cost();
    const usage = { used: tokensUsed(found, outdated), size: found.contextBudget, ...(amount > 0 ? { cost: { amount, currency: 'credits' } } : {}) };
    const key = JSON.stringify(usage);
    if (key === this.#sent) return;
    this.#sent = key;
    this.#thread.emit({ sessionUpdate: 'usage_update', ...usage }, this.#id);
  }
}

export class Usage implements Listener {
  readonly #thread: Thread;
  readonly #own: Meter;
  readonly #agents = new Map<string, Meter>();

  constructor(thread: Thread) {
    this.#thread = thread;
    this.#own = new Meter(thread, thread.id, () => thread.saved.orchestratorId, () => this.#total());
  }

  #total(): number {
    const { credits = {}, helpers = [] } = this.#thread.saved;
    return Object.entries(credits).reduce((sum, [id, amount]) => (helpers.includes(id) ? sum : sum + amount), 0);
  }

  handle(n: DroidSessionNotification): void {
    this.#spent(this.#thread.saved.orchestratorId, n);
    this.#own.handle(n);
  }

  /** The bridge joined a workstream that exists: Droid says nothing about usage until its next turn. */
  resumed(): void {
    void this.#own.measure();
  }

  /** Messages of the orchestrator that T3 gets only now. */
  missed(messages: readonly SessionMessage[]): void {
    const at = messages.findLastIndex((m) => summaryOf(m.id) !== undefined);
    if (at >= 0) this.#own.compacted(messages.slice(at).some((m) => m.role === 'assistant'));
  }

  agent(id: string, n: DroidSessionNotification): void {
    let meter = this.#agents.get(id);
    if (meter === undefined) this.#agents.set(id, (meter = new Meter(this.#thread, id, () => id, () => this.#thread.saved.credits?.[id] ?? 0)));
    // Droid bills an agent apart from the orchestrator, and the thread shows what they cost together.
    if (this.#spent(id, n)) this.#own.changed();
    meter.handle(n);
  }

  /** Remembers what a session cost and which ones are helpers, because Droid only tells while the session is open. */
  #spent(id: string | undefined, n: DroidSessionNotification): boolean {
    const { saved } = this.#thread;
    if ((n.type === 'child_session_available' || n.type === 'child_session_settled') && !saved.helpers?.includes(n.childSessionId)) {
      (saved.helpers ??= []).push(n.childSessionId);
      this.#thread.saveSoon();
    }
    if (id === undefined || n.type !== 'session_token_usage_changed') return false;
    const credits = (n.inclusiveTokenUsage ?? n.tokenUsage)?.factoryCredits ?? 0;
    const known = (saved.credits ??= {});
    if (credits <= (known[id] ?? 0)) return false;
    known[id] = credits;
    this.#thread.saveSoon();
    return true;
  }
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
}

/**
 * What a turn used, as ACP counts it: input includes the cache. `earlier` is that of a turn T3 has not
 * heard of yet. Undefined when Droid may not tell.
 */
export function turnUsage({ tokenUsage: all, childTokenUsage: child }: TurnCompleted, earlier?: TurnUsage): TurnUsage | undefined {
  // A missing count must not keep the turn from ending.
  const own = (kind: 'inputTokens' | 'outputTokens' | 'cacheCreationTokens' | 'cacheReadTokens' | 'thinkingTokens') => Math.max(0, (all?.[kind] ?? 0) - (child?.[kind] ?? 0));
  const [cachedReadTokens, cachedWriteTokens, outputTokens] = [own('cacheReadTokens'), own('cacheCreationTokens'), own('outputTokens')];
  const inputTokens = own('inputTokens') + cachedReadTokens + cachedWriteTokens;
  if (inputTokens + outputTokens === 0) return earlier;
  const used = { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens: own('thinkingTokens'), totalTokens: inputTokens + outputTokens };
  if (earlier !== undefined) for (const [kind, count] of Object.entries(earlier)) used[kind as keyof TurnUsage] += count;
  return used;
}
