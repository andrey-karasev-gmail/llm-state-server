#!/usr/bin/env bash
set +x
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
node_bin=${NODE_BIN:-node}
url=http://127.0.0.1:3202/mcp
token=$(sed -n 's/^STATE_SERVER_TOKEN=//p' .env)
[[ $token =~ ^[a-f0-9]{64}$ ]]
seat="smoke-$$-$RANDOM"

post() {
  printf 'header = "Authorization: Bearer %s"\n' "$token" |
    curl -q --config - --silent --show-error --fail --max-time 5 \
      -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
      --data "$1" "$url"
}

call() {
  post '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"'"$1"'","arguments":'"$2"'}}'
}

assert_json() {
  "$node_bin" -e 'let body = ""; process.stdin.on("data", chunk => {body += chunk}); process.stdin.on("end", () => {
    const assert = require("node:assert/strict");
    const message = JSON.parse(body);
    assert.equal(message.error, undefined);
    const result = message.result;
    '"$1"'
  });'
}

cleanup() {
  local status=$?
  if kill -0 "$server_pid" 2>/dev/null; then
    kill "$server_pid"
  fi
  wait "$server_pid" 2>/dev/null || true
  exit "$status"
}

"$node_bin" server.js &
server_pid=$!
trap cleanup EXIT
trap 'exit 1' INT TERM

status=
for ((attempt = 0; attempt < 50; attempt++)); do
  kill -0 "$server_pid"
  status=$(curl -q --silent --output /dev/null --write-out '%{http_code}' --max-time 1 "$url") || true
  [[ $status == 401 ]] && break
  sleep 0.1
done
[[ $status == 401 ]]
[[ $(curl -q --silent --output /dev/null --write-out '%{http_code}' --max-time 5 \
  -H 'Authorization: Bearer invalid' "$url") == 401 ]]

post '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}' |
  assert_json 'assert.equal(result.protocolVersion, "2025-11-25"); assert.deepEqual(result.capabilities.tools, {});'
post '{"jsonrpc":"2.0","method":"notifications/initialized"}'
post '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' |
  assert_json 'assert.deepEqual(result.tools.map(tool => tool.name).sort(), [
    "env_delete", "env_get", "env_list", "env_set", "join_session", "list_decisions",
    "list_sessions", "record_decision", "save_session", "session_delete"
  ]);'

var='{"seat":"'"$seat"'","key":"SMOKE_VALUE"}'
call env_set '{"seat":"'"$seat"'","key":"SMOKE_VALUE","value":"round trip"}' |
  assert_json 'assert.deepEqual(JSON.parse(result.content[0].text), {ok:true});'
call env_get "$var" |
  assert_json 'assert.equal(JSON.parse(result.content[0].text), "round trip");'
call env_list '{"seat":"'"$seat"'","include_shared":false}' |
  assert_json 'assert.deepEqual(JSON.parse(result.content[0].text), [{key:"SMOKE_VALUE",value:"round trip",scope:"seat"}]);'
call env_delete "$var" |
  assert_json 'assert.deepEqual(JSON.parse(result.content[0].text), {deleted:true});'
call env_get "$var" |
  assert_json 'assert.equal(JSON.parse(result.content[0].text), null);'
call env_set '{"seat":"'"$seat"'","key":"test_AuTh_value","value":"example"}' |
  assert_json 'assert.equal(result.isError, true);'
printf '%s\n' 'Smoke test passed (authentication, initialize, 10 tools, env round-trip, secret-key refusal).'
