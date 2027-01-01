// T3's requests for a short text: a thread title, a branch name, a commit message. Never a workstream.
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { RequestError, type AgentContext, type ContentBlock, type PromptResponse, type SessionConfigOption, type SessionUpdate } from '@agentclientprotocol/sdk/experimental/v2';
import { SESSION_TAG_LOCAL_ONLY, type DroidSession } from '@factory/droid-sdk';
import type { Droid } from './daemon.ts';
import { requestError } from './errors.ts';
import { configOptions, withOption, type Catalog, type Config } from './options.ts';

/** T3 has no other sign for these: it opens them in a temporary folder with this name. */
export const wantsText = (cwd: string): boolean => basename(cwd).startsWith('t3-acp-text-');

const INSTRUCTIONS = 'You write short texts for a coding app, such as titles, branch names and commit messages. Answer with exactly what is asked for, in the format asked for, and nothing else.';

export interface TextDeps {
  readonly droid: Droid;
  readonly catalog: Catalog;
  readonly client: AgentContext;
}

export class TextSession {
  readonly id = randomUUID();
  readonly #deps: TextDeps;
  readonly #cwd: string;
  #config: Config;
  #turn = new AbortController();
  /** The answer being written, and the Droid session being put away after it. */
  #writing: Promise<unknown> | undefined;
  #leaving: Promise<void> | undefined;

  constructor(deps: TextDeps, cwd: string, config: Config) {
    this.#deps = deps;
    this.#cwd = cwd;
    this.#config = config;
  }

  get options(): SessionConfigOption[] {
    return configOptions(this.#config, this.#deps.catalog);
  }

  has(sessionId: string): boolean {
    return sessionId === this.id;
  }

  async setOption(configId: string, value: unknown): Promise<SessionConfigOption[]> {
    const next = withOption(this.#config, this.#deps.catalog, configId, value);
    if (next === undefined) throw RequestError.invalidParams(undefined, `${configId} has no choice ${String(value)}`);
    this.#config = next;
    return this.options;
  }

  async prompt(blocks: readonly ContentBlock[], ready?: Promise<unknown>): Promise<PromptResponse> {
    const messageId = randomUUID();
    const turn = (this.#turn = new AbortController());
    await ready;
    if (turn.signal.aborted) throw RequestError.requestCancelled();
    this.#emit({ sessionUpdate: 'user_message', messageId, content: [...blocks] });
    this.#emit({ sessionUpdate: 'state_update', state: 'running' });
    try {
      const writing = this.#write(blocks, turn.signal);
      this.#writing = writing;
      const text = await writing;
      if (text !== '') this.#emit({ sessionUpdate: 'agent_message_chunk', messageId: randomUUID(), content: { type: 'text', text } });
      this.#emit({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' });
    } catch (error) {
      if (turn.signal.aborted) this.#emit({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'cancelled' });
      else {
        const { code, message } = requestError(error);
        this.#emit({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: { code, message } });
        throw error;
      }
    }
    return { messageId };
  }

  async #write(blocks: readonly ContentBlock[], signal: AbortSignal): Promise<string> {
    const prompt = blocks.flatMap((block) => (block.type === 'text' ? [(block as { text: string }).text] : [])).join('\n\n');
    const session = await this.#open(signal);
    try {
      for await (const message of session.stream(prompt, { abortSignal: signal })) {
        if (message.type !== 'result') continue;
        if (message.success) return message.text;
        throw new Error(message.error?.message ?? 'Droid stopped before it answered.');
      }
      throw new Error('Droid ended without an answer.');
    } finally {
      // T3 has its answer by now and need not wait for this; `detach` does.
      this.#leaving = this.#discard(session);
    }
  }

  #open(signal: AbortSignal): Promise<DroidSession> {
    const { model, effort } = this.#config;
    const { supportedReasoningEfforts, disabledReasoningEfforts } = this.#deps.catalog.models.find((m) => m.id === model) ?? {};
    // As T3 does for its own providers: someone waits for a title.
    const low = supportedReasoningEfforts?.includes('low' as never) && !disabledReasoningEfforts?.includes('low' as never) ? 'low' : undefined;
    const reasoningEffort = effort ?? low;
    return this.#deps.droid.sessions.create({
      cwd: this.#cwd,
      title: 'Text for T3 Code',
      modelId: model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as never }),
      systemPrompt: INSTRUCTIONS,
      // The prompt holds diffs and messages nobody vetted. The list cannot be empty, and this tool touches nothing.
      restrictToolIds: ['TodoWrite'],
      autonomyLevel: 'off' as never,
      autoRejectPermissionRequests: true,
      disableBuiltinSkills: true,
      tags: [{ name: SESSION_TAG_LOCAL_ONLY }],
      abortSignal: signal,
    });
  }

  /** Archived as well, or every title would add a line to the user's list of sessions. */
  async #discard(session: DroidSession): Promise<void> {
    try {
      await session.close();
      await this.#deps.droid.sessions.archive(session.id, { force: true });
    } catch (error) {
      console.error(`could not put away text session ${session.id}:`, error);
    }
  }

  async cancel(): Promise<void> {
    this.#turn.abort();
  }

  /** Returns once Droid's session is gone, since the connection may close right after. */
  async detach(): Promise<void> {
    this.#turn.abort();
    await this.#writing?.catch(() => {});
    await this.#leaving;
  }

  /** Nothing to do: whoever waits for the text gets the error from the stream. */
  connectionLost(): void {}

  #emit(update: SessionUpdate): void {
    void this.#deps.client.notify('session/update', { sessionId: this.id, update }).catch(() => {});
  }
}
