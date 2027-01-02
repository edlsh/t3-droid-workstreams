<div align="center">
  <p>
    <a href="https://factory.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/factory-dark.svg"><source media="(prefers-color-scheme: light)" srcset="docs/assets/factory-light.svg"><img src="docs/assets/factory-light.svg" alt="Factory" height="44" align="middle"></picture></a>&nbsp;&nbsp;&nbsp;&nbsp;×&nbsp;&nbsp;&nbsp;&nbsp;<a href="https://t3.codes"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/t3-dark.svg"><source media="(prefers-color-scheme: light)" srcset="docs/assets/t3-light.svg"><img src="docs/assets/t3-light.svg" alt="T3 Code" height="44" align="middle"></picture></a>
  </p>
  <h1>t3-droid-workstreams</h1>
  <p><strong>Factory Droid Workstreams inside T3 Code.</strong><br>Run an orchestrator thread with live subagent timelines, Plan mode, approvals, tasks, and MCP tools over ACP v2.</p>
  <p>
    <a href="https://www.npmjs.com/package/t3-droid-workstreams"><img alt="npm version" src="https://img.shields.io/npm/v/t3-droid-workstreams?style=for-the-badge&amp;color=2563eb&amp;logo=npm&amp;logoColor=white"></a>
    <a href="#requirements"><img alt="Node.js 24+" src="https://img.shields.io/badge/node-24%2B-339933?style=for-the-badge&amp;logo=nodedotjs&amp;logoColor=white"></a>
    <a href="#requirements"><img alt="Platform: macOS or Linux (WSL)" src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20(WSL)-18181b?style=for-the-badge"></a>
    <a href="https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md"><img alt="ACP v2" src="https://img.shields.io/badge/protocol-ACP%20v2-7c3aed?style=for-the-badge"></a>
    <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-179e8a?style=for-the-badge"></a>
  </p>
  <p>
    <a href="#install">Install</a> ·
    <a href="#t3-code-setup">T3 Code setup</a> ·
    <a href="#configuration">Configuration</a> ·
    <a href="#commands">Commands</a> ·
    <a href="#autonomy-and-plan">Autonomy &amp; Plan</a> ·
    <a href="#status-files">Status files</a> ·
    <a href="#troubleshooting">Troubleshooting</a>
  </p>
</div>

> **Unofficial project.** `t3-droid-workstreams` is an independent, unofficial community bridge. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. (makers of T3 Code) or Factory. T3 Code and Factory names and logos are trademarks of their respective owners.

Runs Factory [Workstreams](https://docs.factory.com/workstreams/overview) as a local [ACP v2](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md) provider in [T3 Code](https://t3.codes). A T3 thread becomes your workstream orchestrator, and every agent it spawns shows up as a subagent with its own live timeline.

```text
┌───────────┐  ACP v2 (stdio)  ┌──────────────────────┐  WebSocket  ┌──────────────┐
│  T3 Code  │ ◄──────────────► │ t3-droid-workstreams │ ◄─────────► │ droid daemon │
│  (thread) │                  │    (local bridge)    │  127.0.0.1  │ (persistent) │
└───────────┘                  └──────────────────────┘             └──────┬───────┘
                                                                           │
                            ┌──────────────────────────────┬───────────────┘
                            ▼                              ▼
                      Orchestrator                 Subagents (1..N)
                 (T3 tools + your MCPs)         (own timelines + MCPs)
```

## What you get

- **Live subagent timelines.** Watch every spawned agent's work, message one directly with `/tell`, or stop one with `/stop` while the orchestrator keeps going.
- **Persistent background daemon.** The bridge starts `droid daemon` automatically when nothing listens on its port. Closing T3 Code stops nothing; workstreams keep running and catch up when you return.
- **Autonomy ceilings and Plan mode.** Enforce Off-to-High autonomy limits or read-only Plan mode across the orchestrator and every subagent, even if settings change in the Factory app.
- **Native T3 integration.** Sync workstream tasks, approval cards, `AskUser` question forms, Shared File Space links, Droid `$` skills, your MCP servers, and T3's own tools (`html_preview`/`html_render`, pull requests, browser, devices, and secrets).
- **Opt-in local customization.** Hide or reorder models with `models.json` and append personal orchestrator instructions with `prompt.md`, keeping local preferences outside the repo.
- **Companion status snapshots.** Writes atomic `0600` JSON snapshots for companion clients such as [`edlsh/captains`](https://github.com/edlsh/captains) that display richer agent and document state.

## Install

### Requirements

| Requirement | Supported | Notes |
| --- | --- | --- |
| **OS** | macOS, Linux, or Windows via WSL | Native Windows is not supported. |
| **Runtime** | **Node.js 24+** (`node -v`) | Bun is not required and cannot run this CLI (it lacks Node APIs used at runtime). |
| **Droid CLI** | [`droid`](https://docs.factory.com/droid-cli/quickstart) **1.23+** (`droid update`) | Signed in to a Factory account and organization with Workstreams enabled (available on Factory plans unless an org admin restricts **Workstream Access**). |
| **T3 Code** | [T3 Code](https://t3.codes) **0.1.18+** ([source](https://github.com/pingdotgg/t3code)) | Uses local-command [ACP v2 providers](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md). |

### 1. Sign in to `droid`

Run `droid` in a terminal and sign in (type `/login` if it does not prompt):

```sh
droid
```

Sign in to the **same Factory account and organization** that owns your `FACTORY_API_KEY`. Without a matching local sign-in, `droid` refuses every API key.

### 2. Install the CLI

**From npm (recommended):**

```sh
npm install -g t3-droid-workstreams
```

*(You can also install globally with `bun add -g t3-droid-workstreams`, as long as Node 24+ is on `PATH` to execute it.)*

**Or from source:**

```sh
git clone https://github.com/edlsh/t3-droid-workstreams.git
cd t3-droid-workstreams
npm install
npm link
```

## T3 Code setup

T3 Code is the app where you open a project folder, start threads, and pick a coding agent. Install it from [t3.codes](https://t3.codes) if you have not yet.

### 3. Add the provider in T3 Code

Open **Settings → Providers → Add provider → Set up manually → Run a local command** in T3 Code *(on mobile: **Add provider → Enter manually**, then set **Agent source** to **Local command**)*.

| Field | Value |
| --- | --- |
| **Name** | Any label you like, such as `Droid Workstreams` |
| **Command** | `t3-droid-workstreams` |
| **Arguments** | Leave blank for normal use (each row is one literal argument; no shell splitting). Add `--debug` on its own row only when tracing protocol messages. |
| **Environment variables** | Add `FACTORY_API_KEY` from [Factory API Keys](https://app.factory.ai/settings/api-keys) (for the same account and organization as `droid`) and keep it marked as **Sensitive** (secret). |

> **GUI app `PATH` / Node 24 note:** Desktop GUI apps often launch with a minimal `PATH` that misses `nvm`, `fnm`, `mise`, `volta`, Homebrew (`/opt/homebrew/bin`), or global npm bin folders, so `#!/usr/bin/env node` either fails to find `node` or picks up an older system Node. Fix this in one of two ways:
> 1. Set `PATH` under the provider's **Environment variables** to include Node 24's `bin` directory (`dirname "$(which node)"`), your global npm `bin` directory, and standard system directories (for example `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`); **or**
> 2. Set **Command** to the full path of Node 24 (from `which node`) and put the full path to `bin/t3-droid-workstreams.js` (inside `$(npm root -g)/t3-droid-workstreams` or your clone) as the first argument row.

### 4. Verify with `--doctor`

Run `--doctor` in a terminal to verify Node, `droid`, the daemon, your API key, models, and optional config files:

```sh
FACTORY_API_KEY=<YOUR_FACTORY_API_KEY> t3-droid-workstreams --doctor
```

`--doctor` cannot read environment variables saved inside T3 Code, so export `FACTORY_API_KEY` (and any `DROID_WS_*` or `XDG_*` variables you changed) in the same terminal. A healthy setup prints:

```text
ok      Node 24.x.x
skipped prompt.md (not present)
ok      droid 1.42.0 at /home/user/.local/bin/droid
ok      agents can run droid
starting droid daemon on port 37643
ok      the droid daemon answers on port 37643
ok      Factory accepts the key
ok      42 models
```

When `--doctor` has to start the daemon, the `starting droid daemon on port 37643` line appears. On later runs, `ok      agents can run droid` becomes a `skipped whether agents can run droid…` line instead; that is normal.

### 5. Run your first workstream

In T3 Code, click **Add project** (or open a folder), choose **New thread**, pick this provider and an orchestrator model in the composer's model menu, and send a message. The workstream starts with that first message and uses Factory credits from then on; opening an empty thread uses no credits. Every agent the orchestrator spawns appears as a subagent with its own live timeline, for example after:

```text
Start an agent that reads this project and summarizes what it does, then tell me what it found.
```

> **Commands run without asking by default.** T3 Code's default permission mode is **Full access**, and this bridge's Autonomy defaults to `high` unless your Droid setting says otherwise, so agents edit files and run commands without approval. Choosing **Supervised** in T3 Code alone does not change that: also choose an **Autonomy** level below **High** in the picker (see [Autonomy and Plan](#autonomy-and-plan)).

## Configuration

### CLI flags

| Flag | Description |
| --- | --- |
| `--doctor` | Checks Node, `droid`, the daemon, `FACTORY_API_KEY`, usable models, `DROID_WS_MODEL`, and optional `models.json`/`prompt.md` files (summary counts only, never contents). Starts the daemon if needed. Exits `1` when any check fails. |
| `--debug` | Logs each ACP protocol message name and metadata to stderr without prompts, files, or tool payloads. In T3 Code, add `--debug` as its own literal argument row. |
| `-v`, `--version` | Prints the installed version. |
| `-h`, `--help` | Prints CLI usage and environment variables. |

### Environment variables

Set these under **Environment variables** in T3 Code's provider settings (same place as `FACTORY_API_KEY`).

| Variable | Default | Description |
| --- | --- | --- |
| `FACTORY_API_KEY` | *(none)* | **Required.** Factory API key from [Factory API Keys](https://app.factory.ai/settings/api-keys) for the same account and organization signed in to `droid`. |
| `DROID_WS_MODEL` | Droid's orchestrator default | Default orchestrator model ID for new threads (see [Finding model IDs](#finding-model-ids)). |
| `DROID_WS_AUTONOMY` | Your Droid setting, else `high` | `off`, `low`, `medium`, or `high`. `high` runs commands without asking. |
| `DROID_WS_AGENT_MCP` | `on` | `on` or `off`. `off` limits your MCP servers to the orchestrator only, saving memory when running many agents. |
| `DROID_WS_PORT` | `37643` | Loopback port (`1`-`65535`) for `droid daemon`. |
| `DROID_WS_DROID` | `~/.local/bin/droid`, then `PATH` | Full path to the `droid` binary. Agents invoke `droid` by name (for `droid space`), so the file should be named `droid`. |
| `XDG_CONFIG_HOME` | `~/.config` | Base directory for optional `t3-droid-workstreams/models.json` and `t3-droid-workstreams/prompt.md`. Must be an absolute path. |
| `XDG_STATE_HOME` | `~/.local/state` | Base directory for `t3-droid-workstreams/` sessions, `skills.json`, and `daemon.log`. Must be an absolute path. (`status/` always stays under `~/.local/state/t3-droid-workstreams/status`; see [Status files](#status-files).) |

### Customizing the model menu (`models.json`)

**Optional: skip this unless you want to reorder or hide models in T3 Code's pickers.**

On startup, the bridge reads `~/.config/t3-droid-workstreams/models.json` if present (or `$XDG_CONFIG_HOME/t3-droid-workstreams/models.json` when `XDG_CONFIG_HOME` is an absolute path). Copy [`examples/models.example.json`](examples/models.example.json) or start with a small `hide` list:

```json
{
  "hide": ["acme-pro-2", "acme-legacy-"]
}
```

- **`hide`** removes matching models from new picker choices.
  - **Exact ID vs. prefix rule:** an entry ending with `-` (such as `"acme-legacy-"` or `"custom:team-old-"`) matches every model ID starting with that prefix. Any entry without a trailing `-` (such as `"acme-pro-2"`) matches only that exact model ID, so hiding `"acme-pro-2"` does not hide `"acme-pro-2-5"`.
  - Threads already using a hidden model keep it, and their current selection can still appear. Hiding changes display only, not access, billing, defaults, or standalone Droid.
- **`order`** lists model ID prefixes to show first. The longest matching prefix wins, and models within each group keep Droid's order. Unmatched models remain available after the ordered groups.

All fields are optional. Invalid files (bad JSON, unknown keys, empty/untrimmed/duplicate entries, or invalid `nativeAfter`/`nativeWorkers`) log a specific warning to stderr without echoing file contents and fall back to the default menus; `--doctor` validates the file too. After editing `models.json`, click **Refresh provider status** in T3 Code's provider settings.

#### Finding model IDs

- **Built-in Factory models:** listed at [docs.factory.com/models](https://docs.factory.com/models).
- **Custom BYOK models:** listed in `~/.factory/settings.json` (typically prefixed with `custom:`).

#### Advanced BYOK ordering

If you manage large custom/BYOK model lists across multiple accounts or proxies and want built-in Factory models placed right after a preferred group while staying within T3 Code's 64-option agent picker cap (63 models plus **Same as orchestrator**), add `nativeAfter` and optionally `nativeWorkers`:

```json
{
  "order": ["custom:team-", "custom:team-backup-"],
  "nativeAfter": "custom:team-",
  "nativeWorkers": ["acme-pro-2-5", "acme-fast-2"],
  "hide": ["acme-legacy-1", "custom:team-old-"]
}
```

- **`nativeAfter`** names one prefix from `order`. Built-in models matching that group (via the `behavesLikeModelId` mapping Droid reports for custom models) appear right after it. In the orchestrator menu, the remaining built-in models follow there too; in the agent menu, they move after every preferred group to save agent picker slots.
- **`nativeWorkers`** (optional, requires `nativeAfter`) lists exact built-in model IDs to keep in the agent menu right after `nativeAfter` (preserving Droid's order), moving all other built-ins after the preferred groups. Set `"nativeWorkers": []` to reserve no slots. Does not change the orchestrator menu.

### Custom orchestrator instructions (`prompt.md`)

**Optional:** create `~/.config/t3-droid-workstreams/prompt.md` (or `$XDG_CONFIG_HOME/t3-droid-workstreams/prompt.md` when `XDG_CONFIG_HOME` is an absolute path) to append personal instructions to the orchestrator's system prompt for new workstreams.

- Missing or whitespace-only files are ignored silently.
- Must be a regular file of at most **32 KiB** (`32,768` UTF-8 bytes). Oversized, non-regular, or unreadable files log a warning without printing file contents and are ignored.
- Trimmed contents are appended whether or not T3 Code's built-in MCP server is attached.
- `--doctor` validates `prompt.md` and reports only size/line counts (never contents).
- Keep local `prompt.md` and `models.json` files out of version control.

### Agent model and effort

**Agent model** and **Agent effort** in T3 Code's model menu apply to the agents that the orchestrator starts. **Same as orchestrator** shares the orchestrator's model and effort.

- **Agent effort** choices follow the selected agent route: the chosen agent model, or the orchestrator model when shared. A level a model does not advertise, or that Droid disabled, is not offered.
- If a saved or requested level is no longer supported on that route, or Droid reports a different level right after you set it, the bridge keeps your request visible and blocks your next message, `/tell`, or `/compact` until you pick another level. Supported requests, including `max` where the route advertises it, reach Droid unchanged.
- T3 Code 0.1.18 can skip a stored option value that its old option list does not offer before the bridge sees it. If a thread does not apply the agent effort you expected after a model switch or upgrade, pick a supported level again in that thread.

## Commands

| Command | Description |
| --- | --- |
| `/agents` | Lists the agents and what they are doing. |
| `/tell <agent> <message>` | Messages one agent directly, with whatever you attach. |
| `/stop <agent>`, `/stop all` | Stops one agent or all of them. The orchestrator keeps running. |
| `/tasks` | Lists the workstream tasks. |
| `/status` | Shows the models, agents, tasks, and context usage. |
| `/space [part of a path]` | Lists documents in the Shared File Space. |
| `/compact [what to keep]` | Summarizes the orchestrator's conversation to free up context. |
| `/rename <title>` | Renames the workstream in Droid. The T3 thread keeps its name. |

`<agent>` can be its number from `/agents`, its title, or its ID. Quote a title when it has spaces or is a number.

- Type `$` to list your Droid skills once at least one workstream has run on this machine (cached in `<stateDir>/skills.json`).
- T3 Code has no Compact button for this provider, so use `/compact`.
- T3 Code passes PDFs and text files as paths; Droid opens them directly, so leave them in place while the thread uses them.

## Autonomy and Plan

### Autonomy

**Autonomy** in T3 Code's model menu sets when Droid asks before acting: **Off**, **Low**, **Medium**, **High**, or [Plan](#plan). Because T3 cannot display each thread's own level, the picker shows **As set in Droid** until you make a pick; `/status` and thread notices report the active level.

- A thread without a pick starts on your default (or keeps its current level). A thread with a pick is held to that ceiling: if someone raises autonomy in the Factory app, the bridge lowers it back before your next message, while lower settings stay lower.
- **As set in Droid** does not end Plan or clear a pick; choose an explicit level instead.
- If switching models causes T3 to send a saved option that would end Plan or raise Autonomy, your message is held back with an explanation so you can confirm by sending again. *(Switching to another model and back bypasses this guard and reports the higher level via a notice.)*
- Effort and agent settings shown in the picker can reflect another thread without changing what Droid is allowed to do.

### Plan

Pick **Plan** under **Autonomy** to keep the orchestrator and all agents read-only: they can read, search, message each other, and update tasks, but cannot edit files or run commands. MCP tools (including read-only ones) are disabled during Plan. Pick any Autonomy level to leave Plan.

<details>
<summary><strong>Plan edge cases and enforcement details</strong></summary>

- T3 sends a new pick with your next message; running work continues until then. New threads inherit your last pick (including Plan) and show "Plan is on" on the first message.
- Starting Plan stops any command the orchestrator is running; unread queued messages are not delivered and are named in the thread. Commands already started by agents run to completion.
- If Droid cannot switch to Plan or a lower level, your message is held back with the reason so you can resend to retry.
- If only some agent cannot be limited, one message per pick is held back and names that agent. Resend to continue anyway, or `/stop` the agent first. During Plan its approval requests are refused (though actions allowed without asking by its autonomy level can still run), and `/tell` waits until limits apply. If the orchestrator messages that agent, the bridge retries limiting it as soon as it sees the delivery.
- If someone lifts Plan limits in the Factory app, the bridge reapplies them. Starting or ending Plan briefly opens closed and archived agents to apply or release limits.
- An agent previously set lower than the thread returns to that lower level when Plan ends, even if you pick a higher one. After a restart, the bridge verifies each subagent's level (including subagents started via Droid's `Task` tool) before restoring its tools; if Droid cannot report a subagent's level, that subagent stays restricted and your message waits for a retry.

</details>

### Approvals, tasks, and MCP tools

- **Approvals and questions:** Droid asks when the **Autonomy** level requires it, and T3 Code decides whether to show a card. T3 defaults to **Full access** (auto-approves everything); choose **Supervised** in T3 plus an Autonomy level below **High** to review actions. With **Auto-accept edits**, project file edits are approved automatically, while Droid `Script` calls always ask. Agent cards are prefixed with the agent's name; skipping a question lets Droid continue without an answer.
- **Tasks, reviews, and notices:** Workstream tasks sync to T3's task list (enable **Agent tasks** under **Settings → Appearance → Thread details** to show the card). Document review requests appear as links at the end of the turn's last message. Updates between turns arrive with your next message. Renaming a workstream in Droid does not rename the T3 thread.
- **MCP servers and T3's tools:** The orchestrator gets your T3 MCP servers plus T3's built-in tools for charts (`html_preview`/`html_render`, used instead of `<json-render>`), pull requests, browser, devices, and secrets. T3's agent-spawning and thread-moving tools are withheld because Workstreams manages agents itself. Every agent also receives your MCP servers (not T3's built-in tools); each open agent runs its own copy (14 idle copies used ~430 MB in one measurement), so set `DROID_WS_AGENT_MCP=off` to keep MCP servers on the orchestrator only.

<details>
<summary><strong>More on approvals and MCP forwarding</strong></summary>

- **Always allow this session** is T3's label, but approves only that single request so Droid may ask again. To raise autonomy permanently, use the **Autonomy** picker.
- Cards answered in the Factory app close in T3 (they may remain visible until the turn ends, and late clicks are ignored). Cards open when T3 quits return when you continue the thread.
- MCP servers proxied by T3 stop working while T3 is closed. If Droid's `~/.factory/mcp.json` defines a server with the same name, Droid uses that entry.
- Workstreams started before MCP forwarding was enabled receive the tools without the T3 tool usage instructions.
- If a newer T3 Code adds tools this bridge does not recognize yet, the bridge logs their names to stderr and leaves them enabled so you can update `t3-droid-workstreams` or open an issue.

</details>

## Status files

For every attached workstream, the bridge writes a local JSON snapshot at:

```text
~/.local/state/t3-droid-workstreams/status/<sessionId>.json
```

This path is intentionally fixed outside `XDG_STATE_HOME` so companion clients such as [`edlsh/captains`](https://github.com/edlsh/captains) can read thread details T3 Code omits (each agent's real model and effort, pending approvals/questions, tasks between turns, Shared File Space path, Plan state, and review requests) without inheriting provider environment variables.

- Written only after the bridge attaches to a workstream (unused threads write nothing), atomically with mode `0600` inside a `0700` directory.
- Throttled to at most once per second while attached, flushed immediately on detach (`attached: false`), and deleted when the session is deleted.
- Kept under `1,000,000` bytes (~1 MB) so clients that truncate at 1 MiB always receive valid JSON; if needed, the bridge drops `tasks`, then `attention`, then `agents` in that order.

```json
{
  "v": 1,
  "updatedAt": 1767225600000,
  "attached": true,
  "plan": true,
  "docsRoot": "/path/to/.factory/spaces/<spaceId>/docs",
  "agents": [
    {
      "id": "agent-session-id",
      "title": "Backend API",
      "state": "waiting",
      "model": "Model Name",
      "effort": "high",
      "waitingFor": {
        "kind": "question",
        "questions": ["Which port should the dev server use?"]
      }
    }
  ],
  "tasks": [
    {
      "id": "TASK-1",
      "title": "Add status endpoint",
      "status": "in_progress",
      "stage": "implementation"
    }
  ],
  "attention": [
    {
      "path": "specs/api.md",
      "heading": "Schema",
      "note": "Review the response fields before rollout"
    }
  ]
}
```

<details>
<summary><strong>Full status JSON field reference (<code>v: 1</code>)</strong></summary>

| Field | Type | Notes |
| --- | --- | --- |
| `v` | `1` | Schema version (always `1`). |
| `updatedAt` | `number` | Unix timestamp in milliseconds when written. |
| `attached` | `boolean` | `true` while the bridge follows the workstream; `false` after detach. |
| `plan` | `true` *(optional)* | Present when Plan mode holds the thread. |
| `docsRoot` | `string` *(optional)* | Local directory for the workstream's Shared File Space documents. |
| `agents` | `AgentStatus[]` *(optional)* | Subagents in the workstream. |
| `agents[].id` | `string` | Agent session ID. |
| `agents[].title` | `string` | Agent display title. |
| `agents[].state` | `"working" \| "waiting" \| "idle" \| "failed" \| "stopped"` | Current agent state. |
| `agents[].model` | `string` *(optional)* | Display name of the agent's model (falls back to model ID). |
| `agents[].effort` | `string` *(optional)* | Reasoning effort (omitted when unset or `"none"`). |
| `agents[].archived` | `true` *(optional)* | Present when the agent is archived. |
| `agents[].error` | `string` *(optional)* | Error message when `state` is `"failed"`. |
| `agents[].waitingFor` | `WaitingFor` *(optional)* | Present while waiting on the user: `{ kind: "approval", toolCallId }` (matching `session/request_permission`) or `{ kind: "question", questions }`. |
| `tasks` | `TaskStatus[]` *(optional)* | Workstream tasks: `{ id, title, status, stage? }`, where `status` is Droid's task status string. |
| `attention` | `Attention[]` *(optional)* | Open document review requests: `{ path, heading?, note }`. |

</details>

## Troubleshooting

### Run `--doctor` first

```sh
FACTORY_API_KEY=<YOUR_FACTORY_API_KEY> t3-droid-workstreams --doctor
```

Export any custom `DROID_WS_*` or `XDG_*` variables in the same terminal so `--doctor` validates the exact configuration T3 Code uses.

### "The provider needs you to sign in" or "Droid refused FACTORY_API_KEY"

- If `--doctor` prints `Droid refused FACTORY_API_KEY`, the reason shows what to fix: "Check that the key and droid use the same account and organization" means they differ, so sign `droid` in to the account that issued the key (or use a key from the signed-in account); "(Authentication failed)" means the key itself was rejected, for example because it is wrong or was revoked, so create a new key at [Factory API Keys](https://app.factory.ai/settings/api-keys).
- Verify `FACTORY_API_KEY` is set in the provider's **Environment variables** in T3 Code.
- Verify `droid` is signed in locally (`droid`, then `/login`) to the **exact same Factory account and organization** that issued `FACTORY_API_KEY`.
- Open the provider's settings in T3 Code and click **Sign in** (or run `--doctor`) to see the exact reason.

### Command not found or "needs Node 24 or newer" in T3 Code

GUI apps often start with a minimal `PATH` that omits version managers (`nvm`, `fnm`, `mise`, `volta`) and Homebrew.

1. In a working terminal, run `which node && node -v` and `which t3-droid-workstreams`.
2. Either set `PATH` under the provider's **Environment variables** to include both directories plus standard system directories (`/usr/bin:/bin`), or set **Command** to the full `node` path and pass the full path to `bin/t3-droid-workstreams.js` as the first argument row.

### Stopping or restarting `droid daemon`

`droid daemon` has no built-in `stop` command. Wait until no agents are working, find the PID listening on `DROID_WS_PORT` (default `37643`), and terminate it:

```sh
# macOS
lsof -nP -iTCP:37643 -sTCP:LISTEN

# Linux
ss -ltnp 'sport = :37643'

# Stop the PID
kill <PID>
```

The bridge starts a fresh `droid daemon` automatically on the next thread or `--doctor` run.

### Logs (`daemon.log` and `--debug`)

- **Daemon log:** `~/.local/state/t3-droid-workstreams/daemon.log` (or `$XDG_STATE_HOME/t3-droid-workstreams/daemon.log`; rotated to `daemon.log.1` on startup once over 5 MB).
- **Protocol trace:** add `--debug` as an argument row in T3 Code's provider settings to log ACP message names and errors to stderr without prompts or file contents.

### Corporate proxies, custom CAs, and BYOK environment variables

When the bridge auto-starts `droid daemon`, it strips unrelated secrets (including `FACTORY_API_KEY` and launcher tokens) so agent shells never inherit them. It forwards standard session variables along with `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (upper and lowercase), `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, and `DBUS_SESSION_BUS_ADDRESS`.

If `droid daemon` needs additional variables (for example `${VAR}` API key references in `~/.factory/settings.json` or `SSL_CERT_DIR`), start it first from a shell that exports them:

```sh
droid daemon --port 37643
```

### Other common errors

- **Port already in use:** another process holds `37643`. Set `DROID_WS_PORT` to a free port in T3 Code's provider settings.
- **"Session limit reached":** `droid daemon` reached the limit on live sessions set by your Factory organization. `--max-sessions` replaces that ceiling when you start the daemon yourself, and the `maxDaemonSessions` setting can lower it. End agents or workstreams you no longer need, then try again.
- **MCP server needs sign-in:** run `droid mcp auth <server>` in a terminal.
- **Damaged session file (`*.json.damaged`):** unparseable state files under `<stateDir>/sessions/` are kept aside as `<id>.json.damaged` so T3 can keep opening other threads.

## Good to know

<details>
<summary><strong>What T3 Code shows (known UI limits)</strong></summary>

T3 Code renders full views for the orchestrator and simpler views for subagents. The bridge cannot change these limits *(unless paired with a custom frontend such as [`edlsh/captains`](https://github.com/edlsh/captains))*:

- An agent's edits and commands appear as text rows rather than T3's diff and command views, and its thinking is hidden.
- T3 labels every agent with the orchestrator's model name even when the agent runs on another model (renamed agents do show their new name).
- Output inside an open agent command row freezes until you reopen the row or the command finishes.
- Each tool call inside a Droid `Script` appears as its own row. Files and PDFs read by a script open without their text, and script source appears only when it called no tools or failed.
- T3 truncates diffs at 32 KiB and includes failed writes in "Changed N files" (the file's own row shows the error).
- Shared File Space document links open the file, not the heading anchor.
- Enable **Context window** under **Settings → Appearance → Thread details** to see the context meter. T3 receives thread credits without displaying them, and per-turn tokens are hidden on plans that omit them. The meter and `/status` can differ (for example 14% vs. 3%) because Droid measures context in two ways with different limits.
- After restarting T3, earlier agent work can display "Worked for 0s" because T3 timestamps it when re-rendered.

</details>

<details>
<summary><strong>Operational behaviors and lifecycle notes</strong></summary>

- **Credits and startup:** a workstream starts on your first message; opening an empty thread uses no credits.
- **Auto Model:** Droid cannot run a workstream on Auto Model, so it is omitted from pickers (new threads fall back to the next usable model in your Droid settings).
- **Mid-turn messages and Stop:** sending a message mid-turn does not interrupt the current step unless it starts Plan; Droid reads it right after, and any step waiting for approval is refused. T3's **Stop** button stops the orchestrator and all agents and dismisses open questions without answers, while quitting T3 stops nothing and preserves open questions for your next message. Switching providers mid-turn stops the orchestrator on your next message while agents continue.
- **Background commands:** **Stop** does not terminate background commands Droid already launched; they finish without waking any agent. If the orchestrator ends a turn with its own background command still running, T3 shows a running command until it exits, then the orchestrator resumes automatically.
- **Disconnects and restarts:** work completed while T3 is disconnected catches up on your next message. After a restart, T3 reports stopped background work; the bridge instead tells the orchestrator which agents are still working. If the daemon drops, active agents appear failed until your next message reconnects and catches up. Threads also open offline from T3's local history (model or effort changes made offline are lost if T3 quits before sending). Closed and archived agents stay closed until messaged.
- **Archiving and resuming:** deleting a T3 thread does not archive its workstream. To stop and archive a workstream and its local agents (restorable in the Factory app; remote agents are untouched), delete its T3 thread first if it has one (**Delete** stays disabled until you do), then open **Settings → Providers → [provider] → Native sessions**, choose the project whose folder matches the workstream, and click **Delete** next to the session. The card needs at least one project added in T3 Code, and lists only sessions from the chosen project's folder; click **Refresh provider status** at the top of **Providers** if the card is missing. Workstreams started in the Factory app appear under **List sessions** for that folder (click **Refresh** to reload) and can be imported and resumed.
- **Short text generation:** when T3 uses this provider for **Settings → Threads → Text generation model** (thread titles, commit messages), it runs a plain local-only Droid session instead of a workstream.
- **Effort and command queuing:** **Agent effort** changes take effect on an agent's next turn; a level the route does not support, or Droid does not accept, blocks work until changed ([details](#agent-model-and-effort)). T3 queues slash commands while the orchestrator is busy, so `/stop` for one agent waits for the current orchestrator turn to finish.
- **Pinned SDKs and logs:** both underlying SDKs use experimental APIs and are exact-pinned in `package.json` (see [`CONTRIBUTING.md`](CONTRIBUTING.md)). Session state, `skills.json`, and `daemon.log` live in `~/.local/state/t3-droid-workstreams` (or `$XDG_STATE_HOME/t3-droid-workstreams`).

</details>

## Update and uninstall

### Update

```sh
# Installed from npm
npm install -g t3-droid-workstreams@latest

# Installed from source
cd /path/to/t3-droid-workstreams && git pull && npm install
```

Then click **Refresh provider status** in T3 Code's **Providers** settings (or restart T3 Code).

### Uninstall

1. Remove the provider in T3 Code (**Settings → Providers**).
2. Remove the CLI:
   ```sh
   # Installed from npm
   npm uninstall -g t3-droid-workstreams

   # Linked from source
   npm unlink -g t3-droid-workstreams
   ```
3. *(Optional)* Stop `droid daemon` if nothing else uses it (see [Stopping or restarting `droid daemon`](#stopping-or-restarting-droid-daemon)).
4. *(Optional)* Remove local state and config folders:
   - `~/.local/state/t3-droid-workstreams` (and `$XDG_STATE_HOME/t3-droid-workstreams` if set)
   - `~/.config/t3-droid-workstreams` (or `$XDG_CONFIG_HOME/t3-droid-workstreams`)

## Development and license

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE)
