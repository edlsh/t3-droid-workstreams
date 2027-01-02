// The MCP servers T3 sends with a thread: its own and the user's, and who in the workstream gets them.
// Their entries carry tokens, so they stay in memory and out of every message and log line.
import { RequestError, type McpServer } from '@agentclientprotocol/sdk/experimental/v2';
import type { DroidSession, DroidSessionNotification, McpServerConfig } from '@factory/droid-sdk';
import type { Droid } from './daemon.ts';

/** T3's own server. Whoever calls its tools acts as the thread. */
const T3 = 't3-code';

/** The T3 tools a workstream must not have, by Droid's name for them. */
const WITHHELD = [
  // Workstreams starts agents itself, and T3 would show these as work of its own.
  'orchestrator_capabilities',
  'delegate_task',
  'task_status',
  'task_cancel',
  'create_threads',
  't3_thread_launch',
  't3_thread_import',
  't3_thread_transfer',
  // Moves the thread to another folder, while the workstream would go on in the old one.
  't3_worktree_handoff',
  // Moves the thread to another machine, while the workstream would stay on this one.
  't3_thread_handoff',
  // Runs any T3 tool by name, the ones above too.
  'tool_call',
].map((tool) => `${T3}__${tool}`);

/**
 * The other tools T3 0.1.18 gives a thread, which a workstream may use. One that is on neither list gets logged,
 * as `t3_workflow` and `t3_thread_force_stop` would be: T3 has them, but hides them from threads.
 */
const ALLOWED = new Set(
  `ci_logs ci_rerun comment_on_issue create_issue delete_scheduled_task device_close device_list device_open
  device_screenshot html_preview html_render link_issue link_pull_request link_pull_requests list_issues
  list_scheduled_tasks list_thread_issues list_thread_pull_requests preview_act preview_dialog preview_evaluate
  preview_navigate preview_open preview_recording_start preview_recording_stop preview_resize preview_set_appearance
  preview_snapshot preview_status preview_wait_for pull_request_create pull_request_list pull_request_merge
  pull_request_read pull_request_respond pull_request_review pull_request_update read_issue read_pull_request_guide
  request_secret run_scheduled_task_now schedule_task send_to_user set_issue_state t3_attachment_discard
  t3_attachment_prepare_upload t3_background_wait t3_environment_link t3_environment_links
  t3_environment_preferences_update t3_environment_read t3_environment_unlink t3_feedback t3_mcp_server_update
  t3_mcp_servers_read t3_pending_request t3_preview_close t3_preview_list t3_project_clone t3_project_create
  t3_project_delete t3_project_list t3_project_read t3_project_update t3_queue t3_submit_output t3_theme_read
  t3_theme_set t3_thread_configure t3_thread_group t3_thread_interrupt t3_thread_list t3_thread_organize
  t3_thread_read t3_thread_search t3_thread_send t3_thread_send_attachments t3_thread_update t3_thread_wait
  t3_widget_delete t3_widget_list t3_widget_set t3_workflow_stop t3_worktree_list t3_worktree_status tool_search
  unlink_issue unlink_pull_request unlink_pull_requests unwatch_pull_request watch_pull_request
  write_pull_request_guides`
    .split(/\s+/)
    .map((tool) => `${T3}__${tool}`),
);

/** Droid shows the model only the names of MCP tools, not what their server says about using them. */
const GUIDE = `The user follows this workstream in T3 Code. Its tools are on the MCP server ${T3}:
- T3 Code does not draw <json-render>. For a chart or any other visual, call html_preview and then html_render instead.
- Link every pull request that you or an agent opens or pushes to with link_pull_request, as soon as you know its URL.
- To follow a pull request, call watch_pull_request and end your turn. T3 Code wakes you when its checks finish or someone comments.
- For a password, token or code that only the user has, call request_secret. Never ask for it in chat.
- The preview_* tools drive a browser the user watches. Use them when the user asks for browser work.
- The device_* tools open an iOS simulator or Android emulator the user watches. device_open returns the command that drives it.
- Call t3_feedback only when the user asks you to. It sends a report to the makers of T3 Code.
Your agents do not have these tools, so do these steps yourself when they report.`;

type ResumeOptions = NonNullable<Parameters<Droid['sessions']['resume']>[1]>;

function toDroid(server: McpServer): McpServerConfig {
  const { name, type } = server as { name: string; type: string };
  if (type === 'http') {
    const { url, headers } = server as Extract<McpServer, { type: 'http' }>;
    return { type: 'http' as never, name, url, headers: headers ?? [] };
  }
  if (type !== 'stdio') throw RequestError.invalidParams(undefined, `The MCP server ${name} uses ${type}, which this agent does not support.`);
  const { command, args, env: variables } = server as Extract<McpServer, { type: 'stdio' }>;
  const env = Object.fromEntries((variables ?? []).map((v) => [v.name, v.value]));
  // With this set, T3 lists only its delegation tools and `tool_call`. Without it every tool has its
  // own name, so Droid can block some, and Droid loads them on demand anyway.
  if (name === T3) delete env.T3_ACP_MCP_TOOL_EXPOSURE;
  return { name, command, args: args ?? [], env };
}

export class McpServers {
  readonly #all: McpServerConfig[];
  readonly #agentsToo: boolean;
  #checked = false;
  #checking = false;

  /** `agentsToo` is whether agents get the user's servers as well. */
  constructor(servers: readonly McpServer[] = [], agentsToo = true) {
    this.#agentsToo = agentsToo;
    this.#all = servers.map(toDroid);
    const twice = this.#all.find((s, i) => this.#all.findIndex((other) => other.name === s.name) !== i);
    if (twice !== undefined) throw RequestError.invalidParams(undefined, `There are two MCP servers named ${twice.name}.`);
  }

  get #hasT3(): boolean {
    return this.#all.some((s) => s.name === T3);
  }

  /** What a new orchestrator starts with. `note` and `extra` go into its system prompt too, which takes only one text. */
  forStart(note?: string, extra?: string) {
    const append = [note, this.#hasT3 ? GUIDE : undefined, extra?.trim() || undefined].filter(Boolean).join('\n\n');
    return {
      ...this.#named(this.#all),
      ...(this.#hasT3 ? { disabledToolIds: WITHHELD } : {}),
      ...(append === '' ? {} : { systemPrompt: { type: 'preset' as const, preset: 'droid' as const, append } }),
    };
  }

  /**
   * What the bridge gives an agent when it starts to follow it. Droid does not pass the orchestrator's
   * servers on, and agents do most of the work, so they get the user's. T3's own stays with the
   * orchestrator: several agents acting as the one thread would get in each other's way.
   */
  forAgent() {
    return this.#named(this.#agentsToo ? this.#all.filter((s) => s.name !== T3) : []);
  }

  /** Joins an orchestrator that already runs. Its servers are replaced, as T3's tokens change. */
  async join(droid: Droid, id: string, options: ResumeOptions): Promise<DroidSession> {
    const orchestrator = await droid.sessions.resume(id, { ...options, ...this.#named(this.#all) });
    if (!this.#hasT3) return orchestrator;
    // Naming the blocked tools in the resume would lift blocks that were set elsewhere.
    const blocked = orchestrator.settings.disabledToolIds ?? [];
    const missing = WITHHELD.filter((tool) => !blocked.includes(tool));
    if (missing.length === 0) return orchestrator;
    try {
      await orchestrator.updateSettings({ disabledToolIds: [...blocked, ...missing] });
    } catch (error) {
      await orchestrator.detach().catch(() => {});
      throw error;
    }
    return orchestrator;
  }

  /**
   * Logs the T3 tools that are on neither list, as a later T3 may bring another way to start agents.
   * Droid does not say when a server's tools are there, so this looks each time the orchestrator goes
   * idle, until it has seen them.
   */
  async check(n: DroidSessionNotification, orchestrator: DroidSession): Promise<void> {
    if (this.#checked || this.#checking || !this.#hasT3 || n.type !== 'droid_working_state_changed' || n.newState !== 'idle') return;
    this.#checking = true;
    try {
      const tools = (await orchestrator.listTools()).map((tool) => tool.id).filter((id) => id.startsWith(`${T3}__`));
      this.#checked = tools.length > 0;
      const unknown = tools.filter((id) => !ALLOWED.has(id) && !WITHHELD.includes(id));
      if (unknown.length > 0) {
        console.error(`T3 has tools this version does not know, and the orchestrator can use them: ${unknown.join(', ')}. Update t3-droid-workstreams or report an issue if any of them start agents or threads.`);
      }
    } catch (error) {
      console.error("could not check T3's tools:", error);
    } finally {
      this.#checking = false;
    }
  }

  #named(servers: McpServerConfig[]): { mcpServers?: McpServerConfig[] } {
    return servers.length === 0 ? {} : { mcpServers: servers };
  }
}
