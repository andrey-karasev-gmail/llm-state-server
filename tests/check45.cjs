// Validation for LLM State Server v1 - checks 4 (restart persistence) and 5 (wrapper capture).
// Reads the token from .env, never prints it. Exits non-zero on any failure.
const fs = require('node:fs');
const path = require('node:path');
const DIR = '/home/andrey-karasev/llm-state-server';
const BASE = 'http://127.0.0.1:3202/mcp';
const token = fs.readFileSync(path.join(DIR, '.env'), 'utf8')
  .split('\n').find((l) => l.startsWith('STATE_SERVER_TOKEN=')).split('=')[1].trim();

let sessionId = null;
let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail !== undefined ? ' :: ' + detail : ''));
  if (!ok) failures++;
}

async function rpc(method, params, id) {
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    'Authorization': 'Bearer ' + token,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(BASE, {method: 'POST', headers, body: JSON.stringify({jsonrpc: '2.0', id, method, params})});
  const sid = res.headers.get('mcp-session-id');
  if (sid) sessionId = sid;
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch {
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    body = JSON.parse(line.slice(5));
  }
  if (body.error) throw new Error(method + ' error: ' + JSON.stringify(body.error));
  return body.result;
}

async function callTool(name, args) {
  const r = await rpc('tools/call', {name, arguments: args}, Math.floor(Math.random() * 1e9));
  const t = (r.content || []).map((c) => c.text || '').join('');
  if (r.isError) throw new Error(name + ' tool error: ' + t);
  try { return JSON.parse(t); } catch { return t; }
}

async function main() {
  await rpc('initialize', {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'v1-validate45', version: '1.0.0'}}, 1);
  await fetch(BASE, {method: 'POST', headers: {'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Authorization': 'Bearer ' + token, ...(sessionId ? {'Mcp-Session-Id': sessionId} : {})}, body: JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}).catch(() => {});

  const listed = await rpc('tools/list', {}, 2);
  check('1b server back after restart (10 tools)', (listed.tools || []).length === 10, (listed.tools || []).map((t) => t.name).join(','));

  // Check 4: marker set before the restart is still there.
  const persist = await callTool('env_get', {seat: 'v1probe-a', key: 'V1_PERSIST'});
  check('4 V1_PERSIST survives restart', persist === 'survives-restart' || (persist && persist.value === 'survives-restart'), JSON.stringify(persist));

  // Check 5: wrapper-captured var is in the DB; secret-pattern var is not.
  const wrapped = await callTool('env_get', {seat: 'v1probe-a', key: 'V1_WRAPPED'});
  check('5 state-exec captured V1_WRAPPED', wrapped === 'newval' || (wrapped && wrapped.value === 'newval'), JSON.stringify(wrapped));
  const secret = await callTool('env_get', {seat: 'v1probe-a', key: 'MY_TOKEN'});
  check('5 secret-pattern MY_TOKEN NOT persisted', secret === null || (secret && secret.value === null), JSON.stringify(secret));

  // Cleanup.
  for (const key of ['V1_PERSIST', 'V1_WRAPPED']) {
    try { await callTool('env_delete', {seat: 'v1probe-a', key}); } catch {}
  }
  console.log(failures === 0 ? 'ALL CHECKS PASSED (4, 5)' : failures + ' CHECK(S) FAILED');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e.message); process.exit(2); });
