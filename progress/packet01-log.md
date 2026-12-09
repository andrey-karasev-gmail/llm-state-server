# Packet 01 log — LLM State Server v1

## Transfer (coordinator)

- 20:37 EST Dec 3: design doc + packet transferred to the host via
  host-exec base64 chunks, md5-verified: design
  `95ad7ba3ca4e638b5cbff3105b96176f`, packet
  `e6583cf8fc29310dee4dbb41800782bd`.
- Custom MCP client `mcp-call-state.py` written (the hubble client
  hardcodes hubble paths) and transferred (md5 `340e4834c562438578c83bbec8c307a3`,
  later updated for optional cwd, md5 `98d898744712517d371be768b18606bf`).
- Tunnel pattern inspected on the host: codex config
  (`~/codex-mcp-server/cloudflared-config.yml`), `cloudflared-codex.service`,
  `cloudflared tunnel list` (tunnels: chrome-bridge, codex, homeassistant).

## Phase A (Codex via Codex MCP server)

- First run failed fast (59 ms, exit 1, `Error: No such file or
  directory (os error 2)`): relative cwd `llm-state-server` resolved
  against the codex-mcp-server service's WorkingDirectory
  (`/home/andrey-karasev/codex-mcp-server`). Probe with default cwd
  returned OK (7.5 s); probe with absolute cwd
  `/home/andrey-karasev/llm-state-server` returned OK (24.5 s).
  Root cause: relative cwd. All later runs use the absolute path.
- Phase A run (timeout 480 s, actual ~180 s, exit 0): `node:sqlite`
  passed on Node v24.16.0, no fallback. Created server.js,
  package.json, `.env` (mode 600), state.db, .gitignore,
  tests/smoke.sh, progress/phase-a-report.md. Smoke test passed
  (401s, 10 tools, env round-trip, secret-pattern refusal, WAL).
  Server stopped after testing; Phase B untouched.

## Phase B (Codex via Codex MCP server)

- Phase B run (timeout 480 s, actual ~240 s, exit 0): wrapper checks
  passed (shared scope, shell quoting, export capture, secret-pattern
  rejection). `llm-state-server.service` enabled and running; local MCP
  endpoint returned all 10 tools.
- Tunnel: tunnel `state` created (`773b8732-39bc-4b20-b791-c32941abe18e`),
  but `cloudflared tunnel route dns state state.karasev.com` reported
  writing the CNAME for `3d1fddc8-d94c-409d-b015-6a98cca82754`
  (homeassistant). Connector service `cloudflared-state.service` was
  not written; public URL unverified. The Phase B report
  (`progress/phase-b-report.md`, "Commands for Andrey") holds the exact
  correction commands (overwrite-dns, config, service, verification).
  This step was left for Andrey.

## Validation (coordinator, live server, host-exec)

- `tests/validate-v1.cjs` (written by the coordinator; `.js` failed
  first — package.json has `"type": "module"`, so the script is `.cjs`):
  checks 1, 2, 3, 6, 7 all PASS with exact evidence (see result doc).
  Check-4 marker `V1_PERSIST='survives-restart'` set.
- Restart + wrapper sequence: `systemctl --user restart
  llm-state-server.service` (active after); `state-env print` showed
  `V1_PERSIST='survives-restart'` post-restart; `state-exec` exported
  `V1_WRAPPED=newval` and `MY_TOKEN=secret123`.
- `tests/check45.cjs`: checks 4 and 5 PASS (`V1_PERSIST` survived,
  `V1_WRAPPED` captured, `MY_TOKEN` null).
- `tests/cleanup.cjs`: all test rows removed. Note: the shared var
  `V1_SHARED` survived `env_delete` with the originating seat and
  needed `env_delete` with seat `'*'` (`{deleted: true}`). Final state:
  both probe seats' `env_list` empty, `list_sessions` empty,
  `list_decisions` holds only id 1 (validation record, append-only by
  design).
