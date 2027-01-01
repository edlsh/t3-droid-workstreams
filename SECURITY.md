# Security Policy

## Supported versions

Security fixes are applied to the latest published `0.x` release on `main` and npm. Older releases are not patched.

## Reporting a vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Report them privately via [GitHub Security Advisories](https://github.com/edlsh/t3-droid-workstreams/security/advisories/new). Include:

- Affected version (`t3-droid-workstreams --version`), Node.js version, and OS.
- Clear steps to reproduce or a minimal proof of concept.
- Expected impact (for example credential exposure, unintended command execution, or privilege boundary bypass).

## Security and privacy model

`t3-droid-workstreams` runs locally on your machine between T3 Code (over stdio) and `droid daemon` (over loopback WebSocket).

### `FACTORY_API_KEY` isolation

- At startup, `src/cli.ts` reads `FACTORY_API_KEY` into memory and immediately deletes it from `process.env` so child processes cannot inherit it.
- When auto-starting `droid daemon`, `daemonEnv()` (`src/daemon.ts`) strips unrelated environment variables and secrets, forwarding only an explicit allowlist of non-secret session variables, proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, upper and lowercase), custom CA variables (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`), and Linux D-Bus session routing (`DBUS_SESSION_BUS_ADDRESS`).

### Redaction and tracing

- `src/redact.ts` scrubs the active `FACTORY_API_KEY`, Factory key patterns (`fk-...`), and `Bearer` tokens from stderr output, bridge logs, and user-facing or persisted error messages.
- `--debug` (`src/trace.ts`) logs only protocol metadata (timestamp, direction, JSON-RPC ID, method, session/config ID, and status or error code). It never logs prompts, file contents, tool inputs/outputs, or MCP credentials.
- Warnings for invalid `models.json` or unreadable `prompt.md` files (and `--doctor` checks) never echo file contents.

### Local file permissions and stored data

- State directories (`sessions/`, `status/`, `skills.json`, `daemon.log`, and lock files) are created with mode `0700`.
- Files written by the bridge are created atomically with owner-only permissions (`0600`). Session and status IDs are validated before constructing filesystem paths.
- Local session and status JSON files retain thread metadata (such as working directory paths, task titles, review notes, error text, and open question text) until the session is deleted.
- `droid daemon` writes its own stdout/stderr directly to `daemon.log` (`0600`); treat that file as local sensitive data before sharing logs in bug reports.

### Network boundary and MCP credentials

- The bridge connects only to loopback (`ws://127.0.0.1:<port>`) and relies on `droid`'s local login matching `FACTORY_API_KEY`.
- MCP server definitions forwarded from T3 Code (which may contain tokens or auth headers) stay in memory and are not written to bridge logs or state files.

### Personal configuration hygiene

- Keep `~/.config/t3-droid-workstreams/models.json`, `~/.config/t3-droid-workstreams/prompt.md`, and any `.env` files strictly local; never commit them to a repository.
- Before sharing `--doctor` output, `--debug` traces, or `daemon.log` snippets in public issues, inspect them and remove any personal paths or sensitive details.
