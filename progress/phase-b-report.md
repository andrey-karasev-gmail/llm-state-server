# Phase B report

## Wrapper

- Installed executable `bin/state-env` and `bin/state-exec` using Node v24.16.0 and the existing SQLite database in WAL mode.
- Verified shared visibility, seat precedence, environment injection, and capture through `bash -lc` and a direct `export`. Verified new and changed values, an empty value, shell quoting with an apostrophe and newline, command exit status, and exclusion of a mixed-case secret-pattern key. Removed the test rows.
- The wrapper and server import the same secret pattern. The Phase A database schema and MCP behavior are unchanged.
- Capture covers exports in the wrapper's Bash process, including direct `bash -c` and `bash -lc` commands. Exports confined to a separate subprocess and shell exits that bypass or replace the capture trap cannot be captured. Only valid Bash variable names and values that can be represented in the process environment are applied.

## Services and endpoint

| Component | Result |
| --- | --- |
| `llm-state-server.service` | Enabled and active. The authenticated `tools/list` request to `http://127.0.0.1:3202/mcp` returned 10 tools. |
| `cloudflared-state.service` | Setup stopped before the unit and config were written. |
| Cloudflare tunnel `state` | Created as `773b8732-39bc-4b20-b791-c32941abe18e`. Lookup by UUID reported zero active connections. |
| DNS and public MCP endpoint | `cloudflared tunnel route dns state state.karasev.com` reported that it wrote the CNAME for `3d1fddc8-d94c-409d-b015-6a98cca82754`. `cloudflared tunnel info state` identified that UUID as `homeassistant`. Public MCP verification was withheld after the wrong destination was identified. |

The latest Phase B instructions authorized creating a new tunnel, superseding the design and packet's existing-tunnel constraint. Public deployment is incomplete because the named DNS command reported the wrong destination.

## Commands for Andrey

The first command replaces the DNS record for `state.karasev.com`. The tunnel UUID is the one printed by the successful creation command. Continue once the route command reports that same UUID.

```bash
set +x
set -eo pipefail
cd /home/andrey-karasev/llm-state-server
cloudflared tunnel route dns --overwrite-dns 773b8732-39bc-4b20-b791-c32941abe18e state.karasev.com
```

```bash
set +x
set -eo pipefail
cd /home/andrey-karasev/llm-state-server
cat > cloudflared-config.yml <<'YAML'
tunnel: 773b8732-39bc-4b20-b791-c32941abe18e
credentials-file: /home/andrey-karasev/.cloudflared/773b8732-39bc-4b20-b791-c32941abe18e.json
ingress:
  - service: http://localhost:3202
YAML

cat > cloudflared-state.service <<'UNIT'
[Unit]
Description=Cloudflare Tunnel connector for LLM State Server
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/cloudflared --no-autoupdate --config /home/andrey-karasev/llm-state-server/cloudflared-config.yml tunnel run
Restart=on-failure

[Install]
WantedBy=default.target
UNIT

systemctl --user enable --now "$PWD/cloudflared-state.service"
systemctl --user is-enabled cloudflared-state.service
systemctl --user is-active cloudflared-state.service
cloudflared tunnel info 773b8732-39bc-4b20-b791-c32941abe18e
```

After the tunnel shows active connections, verify the public MCP endpoint.

```bash
set +x
set -eo pipefail
cd /home/andrey-karasev/llm-state-server
token=$(sed -n 's/^STATE_SERVER_TOKEN=//p' .env)
[[ $token =~ ^[a-f0-9]{64}$ ]]
printf 'header = "Authorization: Bearer %s"\n' "$token" |
  curl -q --config - --fail --silent --show-error --max-time 15 \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    --data '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
    https://state.karasev.com/mcp |
  /home/andrey-karasev/.nvm/versions/node/v24.16.0/bin/node -e \
    'const {result}=JSON.parse(require("node:fs").readFileSync(0)); if(result?.tools?.length!==10) process.exit(1); console.log("Public MCP tools/list returned 10 tools");'
unset token
```
