# LLM State Server — design, v1

## Goal

One shared system on the Ubuntu host that ANY LLM can use: Codex (Windows),
Finch (cloud), Claude and others later. The Unix/MCP layer underneath is
stateless — every command is born and forgotten. This server adds the memory
beside it, without touching the executors.

House style: Node.js (all host MCP servers are Node). SQLite for storage.
State lives in the database; the MCP server itself stays stateless per
request, like the other servers — session identity travels in tool arguments,
not in the transport.

## Location and transport

- Host dir: `~/llm-state-server/` (server.js, package.json, .env, state.db,
  bin/, tests/).
- Node 24, `node:sqlite` (built-in, no native deps). Codex verifies at build;
  if `node:sqlite` is unusable, fall back to `better-sqlite3` and say so.
- MCP: Streamable HTTP, port `127.0.0.1:3202`. Public URL target:
  `https://state.karasev.com/mcp` via the existing Cloudflare tunnel.
- Auth: Bearer token `STATE_SERVER_TOKEN`, in `~/llm-state-server/.env`
  (mode 600). Token value never in chat, files, or logs — Andrey reads and
  enters it himself wherever a client needs it.
- SQLite in WAL mode. One writer at a time is fine; readers concurrent.

## Schema (v1)

- `sessions(id TEXT PK, seat TEXT, label TEXT, created_at, updated_at)`
  — a session is a NAMED SNAPSHOT of one seat's env set plus a pointer
  into the decision log.
- `session_env(session_id, key, value)` — the snapshot rows.
- `env_vars(seat TEXT, key TEXT, value TEXT, scope TEXT, updated_at,
  PRIMARY KEY(seat, key))` — the live env per seat. `scope` is `seat`
  (this model only) or `shared` (visible to every seat; stored with
  `seat = '*'`).
- `decisions(id INTEGER PK, session_id TEXT, package TEXT, created_at)`
  — Decision Package records, JSON text, append-only. The OFMM decision
  tree: shared across seats; this is the ONE shared memory. Per-seat
  memory stays per-seat.

## Tools (v1)

- `env_set {seat, key, value, scope?}` — upsert one var. Refuses
  secret-pattern keys (below).
- `env_get {seat, key}` — value or null (checks seat row, then shared).
- `env_list {seat, include_shared?}` — `[{key, value, scope}]`.
- `env_delete {seat, key}`.
- `save_session {seat, label?}` — snapshots the seat's current env set
  into `session_env`, returns `session_id`.
- `join_session {session_id}` — replaces the seat's live env with the
  snapshot (copy-on-join), returns the restored vars.
- `list_sessions {seat?}` — `[{id, seat, label, updated_at}]`.
- `session_delete {session_id}`.
- `record_decision {session_id?, package}` — appends a Decision Package,
  returns id. `list_decisions {session_id?}` — reads them back.

## Host-exec integration (v1)

The `exec` tool takes only a command string, so env travels as text:

- `bin/state-env <seat> print` — prints `export KEY='value'` lines,
  shell-quoted, for the seat (plus shared). The caller prepends them to
  the command. No prompt involvement, no model retyping.
- `bin/state-exec <seat> -- <command...>` — runs the command with the
  seat's env applied, then diffs `export -p` before/after and upserts
  added/changed vars into the same SQLite file (direct DB access, WAL
  mode). This is the capture path for vars a model sets inside bash.
- Session start (any client): `env_list` for the seat, then commands go
  through the wrapper or the prepended exports. A var changed mid-session
  via `env_set` is live for the next command.

## Secrets — hard boundary

Secret-pattern keys are NEVER stored: `*TOKEN*`, `*KEY*`, `*SECRET*`,
`*PASSWORD*`, `*AUTH*`, `*CREDENTIAL*`, `*PRIVATE*`, `*BEARER*`,
`*SESSION*`, `*COOKIE*`. Both `env_set` and the wrapper refuse them.
The state server knows at most the NAME of a secret variable; values live
only in `.env` files and the secure credential store, as before.

## Session semantics (v1)

- Sessions are per-seat. `join_session` restores into the same seat the
  snapshot was saved from. Cross-seat join is v2, not v1.
- `save_session` snapshots env only — not the decision log (the log is
  append-only and shared anyway).

## Non-goals (v1)

Task queue, per-LLM permissions/ACL, OFMM rounds, vector memory, skill
storage. Skills live as files, not in this DB — this server stores
session configuration (memory), not capabilities.

## Validation (v1, must all pass)

1. Server starts; MCP list-tools returns the 10 tools above.
2. `env_set` → `env_get` → `env_list` round-trip; `env_delete` removes.
3. `save_session` → change a var → `join_session` → var restored.
4. Restart the server → all data persists.
5. Wrapper: `state-exec` runs a command that exports a new var → the var
   is in the DB afterwards; a secret-pattern var is NOT persisted.
6. Two seats isolated; a `shared`-scope var is visible to both.
7. `record_decision` → `list_decisions` returns the package verbatim.
