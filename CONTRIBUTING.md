# Contributing to `t3-droid-workstreams`

Thanks for your interest in contributing. This guide covers local setup, code conventions, upgrading the pinned experimental SDKs, and pull request guidelines.

## Prerequisites

- **OS:** macOS or Linux (WSL on Windows; native Windows is not supported).
- **Node.js 24+** (`node -v`) and **npm**. Bun is not required and cannot run the CLI (the bridge uses Node 24 APIs such as `module.registerHooks` and `node:util` `diff`).
- **Optional for live smoke tests:** [Factory Droid CLI](https://docs.factory.com/droid-cli/quickstart) (`1.23+`) and [T3 Code](https://t3.codes) (`0.1.18+`).

## Local setup

```sh
git clone https://github.com/edlsh/t3-droid-workstreams.git
cd t3-droid-workstreams
npm install
npm run check
npm test
```

- `npm run check` runs TypeScript type checking (`tsc --noEmit`).
- `npm test` runs the full Node test suite (`node --test --test-timeout=20000 --test-concurrency=3 'test/*.test.ts'`).
- Run a single test file while iterating:
  ```sh
  node --test test/options.test.ts
  ```
- To test your checkout in T3 Code, run `npm link` (or configure T3 Code with your Node 24 binary as **Command** and `/abs/path/to/bin/t3-droid-workstreams.js` as the first argument row).

## Code style and layout

- **TypeScript strictness:** `tsconfig.json` enables `strict`, `noUncheckedIndexedAccess`, `erasableSyntaxOnly`, and `verbatimModuleSyntax`, with explicit `.ts` extensions on relative imports. Because Node 24 executes `src/*.ts` directly via type-stripping (and `bin/t3-droid-workstreams.js` handles type-stripping when installed under `node_modules/`), avoid non-erasable TypeScript syntax such as `enum`, `namespace`, or parameter properties.
- **Formatting and comments:** Match surrounding file style and keep comments concise, explaining non-obvious invariants or protocol quirks rather than narrating code.

### Key modules in `src/`

| File(s) | Responsibility |
|---|---|
| `bin/t3-droid-workstreams.js`, `src/cli.ts` | CLI entry point, Node 24 version guard, `node_modules` type-stripping hook, flags, and env parsing. |
| `src/daemon.ts`, `src/doctor.ts` | `droid daemon` discovery, `daemonEnv()` filtering, startup locking, WebSocket attachment, and `--doctor` diagnostics. |
| `src/agent.ts`, `src/session.ts`, `src/thread.ts`, `src/turn.ts` | ACP v2 bridge lifecycle, workstream session orchestration, and turn handling. |
| `src/roster.ts`, `src/dialogs.ts`, `src/approvals.ts`, `src/forms.ts` | Subagent tracking, permission prompts, and `AskUser` question cards. |
| `src/options.ts`, `src/model-menu.ts`, `src/settings.ts`, `src/planmode.ts` | Model/effort/autonomy pickers, `models.json` ordering/hiding, and Plan mode enforcement. |
| `src/mcp.ts`, `src/prompts.ts`, `src/skills.ts` | T3 MCP tool allow/withhold lists, `prompt.md` overlay, prompt envelopes, and skill caching. |
| `src/commands.ts`, `src/plan.ts`, `src/reviews.ts`, `src/folder.ts` | Slash commands, task syncing, Shared File Space links, and document review requests. |
| `src/state.ts`, `src/status.ts`, `src/redact.ts`, `src/trace.ts` | Atomic session persistence, companion status JSON snapshots, secret redaction, and `--debug` tracing. |

## Upgrading pinned experimental SDKs

Both runtime dependencies in `package.json` are exact-pinned because this bridge consumes experimental and internal APIs:

- `@agentclientprotocol/sdk`: imports `@agentclientprotocol/sdk/experimental/v2`.
- `@factory/droid-sdk`: uses `droid.unstable.workstreams.*` and internal `droid.controller` hooks (`src/daemon.ts` for disconnect handling and `src/reviews.ts` for pending attention requests).

When raising either dependency:

1. Update the exact version in `package.json` and reinstall (`npm install`, which updates `package-lock.json`).
2. Run `npm run check` and fix any type or signature changes.
3. Run `npm test` and confirm every test passes.
4. Verify global-install packaging under Node 24:
   ```sh
   npm pack
   # Install the generated .tgz into a temporary directory, then run:
   # node_modules/.bin/t3-droid-workstreams --version
   # node_modules/.bin/t3-droid-workstreams --help
   ```
   Remove the temporary tarball and directory when finished.
5. Run one small real workstream in T3 Code (start a thread, spawn an agent, run `/status`, toggle Plan/Autonomy, and stop/resume) to confirm live daemon and T3 Code behavior.

## Updating T3 Code MCP tool lists

`src/mcp.ts` maintains `WITHHELD` and `ALLOWED` lists for T3 Code's built-in `t3-code` MCP server. When a newer T3 Code release introduces unrecognized tools, the bridge logs their names to stderr.

To classify new tools in a PR:

- Add any tool that starts agents or threads, moves a worktree or machine, or invokes arbitrary tools dynamically to `WITHHELD`.
- Add safe thread-level tools to `ALLOWED`.
- Update `test/mcp.test.ts` to cover the change.

## Pull request guidelines

- Keep pull requests focused on one change or fix.
- Add or update unit tests under `test/` for new behavior and bug fixes.
- Update `README.md` and `src/cli.ts` (`HELP`) whenever flags, environment variables, config files, or user-visible behavior change.
- Run `npm run check` and `npm test` on your final commit before opening or updating a PR.
- **Privacy and hygiene:** Never commit personal config files (`models.json`, `prompt.md`, `.env`), API keys or tokens, local home paths, or private account/proxy prefixes. Use synthetic placeholder IDs and paths in docs, examples, tests, and fixtures.
