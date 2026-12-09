// Validation for LLM State Server v1 - checks 1,2,3,6,7 (local MCP API) + check-4 marker.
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

const EXPECTED_TOOLS = ['env_set','env_get','env_list','env_delete','save_session','join_session','list_sessions','session_delete','record_decision','list_decisions'];

async function main() {
  await rpc('initialize', {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'v1-validate', version: '1.0.0'}}, 1);
  await fetch(BASE, {method: 'POST', headers: {'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Authorization': 'Bearer ' + token, ...(sessionId ? {'Mcp-Session-Id': sessionId} : {})}, body: JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}).catch(() => {});

  // Check 1: list-tools returns exactly the 10 tools.
  const listed = await rpc('tools/list', {}, 2);
  const names = (listed.tools || []).map((t) => t.name).sort();
  check('1 list-tools = 10 tools', JSON.stringify(names) === JSON.stringify([...EXPECTED_TOOLS].sort()), names.join(','));

  const A = 'v1probe-a', B = 'v1probe-b';
  // Check 2: round-trip on seat A.
  await callTool('env_set', {seat: A, key: 'V1_CHECK', value: 'alpha'});
  const got = await callTool('env_get', {seat: A, key: 'V1_CHECK'});
  check('2 env_get after env_set', got && (got.value === 'alpha' || got === 'alpha'), JSON.stringify(got));
  const listedA = await callTool('env_list', {seat: A});
  const rowsA = Array.isArray(listedA) ? listedA : listedA.vars || listedA.env || [];
  check('2 env_list contains V1_CHECK=alpha', rowsA.some((r) => r.key === 'V1_CHECK' && r.value === 'alpha'), JSON.stringify(rowsA));
  await callTool('env_delete', {seat: A, key: 'V1_CHECK'});
  const gone = await callTool('env_get', {seat: A, key: 'V1_CHECK'});
  check('2 env_get after env_delete is null', gone === null || gone.value === null || gone === undefined, JSON.stringify(gone));

  // Check 3: save_session -> change -> join_session restores.
  await callTool('env_set', {seat: A, key: 'V1_CHECK', value: 'one'});
  const saved = await callTool('save_session', {seat: A, label: 'v1probe'});
  const sid = saved.session_id || saved.id;
  check('3 save_session returns id', typeof sid === 'string' && sid.length > 0, JSON.stringify(saved));
  await callTool('env_set', {seat: A, key: 'V1_CHECK', value: 'two'});
  const mid = await callTool('env_get', {seat: A, key: 'V1_CHECK'});
  check('3 var changed to two before join', (mid && mid.value === 'two') || mid === 'two', JSON.stringify(mid));
  const joined = await callTool('join_session', {session_id: sid});
  check('3 join_session restores var', JSON.stringify(joined).includes('one'), JSON.stringify(joined));
  const after = await callTool('env_get', {seat: A, key: 'V1_CHECK'});
  check('3 env_get after join is one', (after && after.value === 'one') || after === 'one', JSON.stringify(after));
  const sessions = await callTool('list_sessions', {seat: A});
  const srows = Array.isArray(sessions) ? sessions : sessions.sessions || [];
  check('3 list_sessions shows saved session', srows.some((s) => s.id === sid), JSON.stringify(srows));
  await callTool('session_delete', {session_id: sid});

  // Check 6: seat isolation + shared var.
  await callTool('env_set', {seat: A, key: 'V1_ONLY_A', value: 'a1'});
  await callTool('env_set', {seat: B, key: 'V1_ONLY_B', value: 'b1'});
  const crossA = await callTool('env_get', {seat: A, key: 'V1_ONLY_B'});
  const crossB = await callTool('env_get', {seat: B, key: 'V1_ONLY_A'});
  check('6 seat A cannot see seat B var', crossA === null || crossA.value === null, JSON.stringify(crossA));
  check('6 seat B cannot see seat A var', crossB === null || crossB.value === null, JSON.stringify(crossB));
  await callTool('env_set', {seat: A, key: 'V1_SHARED', value: 's', scope: 'shared'});
  const sharedB = await callTool('env_get', {seat: B, key: 'V1_SHARED'});
  check('6 shared var visible to seat B', (sharedB && sharedB.value === 's') || sharedB === 's', JSON.stringify(sharedB));
  const sharedA = await callTool('env_get', {seat: A, key: 'V1_SHARED'});
  check('6 shared var visible to seat A', (sharedA && sharedA.value === 's') || sharedA === 's', JSON.stringify(sharedA));

  // Check 7: decisions verbatim.
  const pkg = JSON.stringify({decision: 'v1-probe', reason: 'validation', n: 42, nested: {a: [1, 2, 3]}});
  const rec = await callTool('record_decision', {package: pkg});
  const did = rec.id ?? rec.decision_id;
  check('7 record_decision returns id', typeof did === 'number' || typeof did === 'string', JSON.stringify(rec));
  const decs = await callTool('list_decisions', {});
  const drows = Array.isArray(decs) ? decs : decs.decisions || [];
  const found = drows.find((d) => String(d.id) === String(did));
  check('7 list_decisions returns package verbatim', !!found && (found.package === pkg || JSON.stringify(found.package) === pkg), JSON.stringify(found));

  // Check-4 marker (restart persistence, verified by a second run after restart).
  await callTool('env_set', {seat: A, key: 'V1_PERSIST', value: 'survives-restart'});

  // Cleanup (best effort).
  for (const [seat, key] of [[A, 'V1_CHECK'], [A, 'V1_ONLY_A'], [B, 'V1_ONLY_B'], [A, 'V1_SHARED']]) {
    try { await callTool('env_delete', {seat, key}); } catch {}
  }
  console.log(failures === 0 ? 'ALL CHECKS PASSED (1,2,3,6,7 + marker set)' : failures + ' CHECK(S) FAILED');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e.message); process.exit(2); });
