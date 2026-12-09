// Cleanup + final state check for LLM State Server v1 validation.
// Reads the token from .env, never prints it.
const fs = require('node:fs');
const path = require('node:path');
const DIR = '/home/andrey-karasev/llm-state-server';
const BASE = 'http://127.0.0.1:3202/mcp';
const token = fs.readFileSync(path.join(DIR, '.env'), 'utf8')
  .split('\n').find((l) => l.startsWith('STATE_SERVER_TOKEN=')).split('=')[1].trim();

let sessionId = null;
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
  await rpc('initialize', {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'v1-cleanup', version: '1.0.0'}}, 1);
  await fetch(BASE, {method: 'POST', headers: {'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', 'Authorization': 'Bearer ' + token, ...(sessionId ? {'Mcp-Session-Id': sessionId} : {})}, body: JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}).catch(() => {});
  // Shared rows are stored with seat='*'; try deleting the leftover that way.
  try {
    const del = await callTool('env_delete', {seat: '*', key: 'V1_SHARED'});
    console.log('delete shared via seat * ::', JSON.stringify(del));
  } catch (e) { console.log('delete shared via seat * FAILED ::', e.message); }
  const afterA = await callTool('env_get', {seat: 'v1probe-a', key: 'V1_SHARED'});
  console.log('V1_SHARED after cleanup (seat A) ::', JSON.stringify(afterA));
  const listA = await callTool('env_list', {seat: 'v1probe-a'});
  const listB = await callTool('env_list', {seat: 'v1probe-b'});
  console.log('env_list v1probe-a ::', JSON.stringify(listA));
  console.log('env_list v1probe-b ::', JSON.stringify(listB));
  const sessions = await callTool('list_sessions', {});
  console.log('list_sessions all ::', JSON.stringify(sessions));
  const decs = await callTool('list_decisions', {});
  console.log('list_decisions ::', JSON.stringify(decs));
}
main().catch((e) => { console.error('FATAL', e.message); process.exit(2); });
