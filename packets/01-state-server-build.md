# Packet 01 — build the LLM State Server (v1)

Goal: implement `~/workspace/llm-state-server/state-server-design.md` on the
Ubuntu host and validate it. Read the design doc first — it is the spec.
Nothing in this packet goes to Kepler/AfterQuery. No submission anywhere.

## Constraints (hard)

- Work only under `~/llm-state-server/` on the host.
- NEVER read anything under `~/.cloudflared/`. Tunnel work is CLI-only
  (`cloudflared tunnel list/create/route dns/info`, journalctl, systemctl).
- Do NOT create a new Cloudflare tunnel. Public URL
  (`https://state.karasev.com/mcp`) is a Phase-B step ONLY if it reuses an
  existing tunnel/config pattern without new credentials; otherwise stop
  that step and report the exact commands for Andrey.
- No secrets in files, logs, or reports. `STATE_SERVER_TOKEN` goes in
  `~/llm-state-server/.env` (mode 600); Codex generates it with
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
  Never print it.
- Token economy: Codex does the build. The coordinator (you) runs all
  validation itself via host-exec — Codex sessions cannot be trusted for
  live checks.
- Host-exec transfers: base64 chunks ≤ 14,000 chars, 4-aligned,
  arguments-file JSON, no heredocs. Verify md5s after transfer.

## Phases (Codex via the Codex MCP server, `codex_exec`, timeoutSec ≤ 600)

- A: scaffold. Node 24 + `node:sqlite` (verify it works; fall back to
  `better-sqlite3` only with a note). MCP Streamable HTTP server on
  127.0.0.1:3202, Bearer auth from `.env`. SQLite schema + WAL mode.
  All 10 tools from the design doc. No stubs.
- B: wrapper. `bin/state-env <seat> print` (shell-quoted exports) and
  `bin/state-exec <seat> -- <command...>` (apply seat env, run, diff
  `export -p`, upsert added/changed vars, refuse secret-pattern keys).
  Systemd user service for the server (enabled, running). Tunnel step per
  the constraint above.
- C: validate. Run every check in the design doc's Validation section
  (1–7) against the LIVE server on the host, both directions (tool calls
  + wrapper), and restart-persistence. Fix failures, re-run until green.

## Deliverables on the host

- Code: `~/llm-state-server/` (server.js, package.json, .env, bin/,
  state.db, tests/).
- Result: `~/llm-state-server/results/packet01-result.md` — verdict,
  what was built, validation table with exact numbers, any deviation
  from the design doc, and what is still open (tunnel, Finch connector).
- Log: `~/llm-state-server/progress/packet01-log.md` — phases, Codex
  rounds, fixes.
- Status: `~/llm-state-server/progress/status.md` — final lines.

## Verdict

BUILD-READY only if all 7 validation checks pass with exact evidence.
Otherwise report the failing check by name and what blocks it.
