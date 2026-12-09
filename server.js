import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { secretPattern } from './secret-pattern.js';

const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i;

function resolveStateFile(name) {
  const cwdPath = resolve(process.cwd(), name);
  return existsSync(cwdPath) ? cwdPath : fileURLToPath(new URL(name, import.meta.url));
}

const { STATE_SERVER_TOKEN } = parseEnv(readFileSync(resolveStateFile('.env'), 'utf8'));
const token = (STATE_SERVER_TOKEN ?? '').trim();
const digest = (value) => createHash('sha256').update(value).digest();
// When no valid token is configured, Cloudflare Access OAuth is the auth
// layer: skip the bearer check and rely on the localhost-only bind below.
const tokenDigest = /^[a-f0-9]{64}$/.test(token) ? digest(token) : undefined;
if (token !== '' && tokenDigest === undefined) {
  console.error('Warning: STATE_SERVER_TOKEN in .env is not a 64-hex token; bearer check disabled');
}

const db = new DatabaseSync(resolveStateFile('state.db'));
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, seat TEXT, label TEXT, created_at TEXT, updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS session_env (session_id TEXT, key TEXT, value TEXT);
  CREATE TABLE IF NOT EXISTS env_vars (
    seat TEXT, key TEXT, value TEXT, scope TEXT, updated_at TEXT,
    PRIMARY KEY (seat, key)
  );
  CREATE TABLE IF NOT EXISTS decisions (
    id INTEGER PRIMARY KEY, session_id TEXT, package TEXT, created_at TEXT
  );
`);

const upsertEnv = db.prepare(`
  INSERT INTO env_vars (seat, key, value, scope, updated_at) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (seat, key) DO UPDATE SET
    value = excluded.value, scope = excluded.scope, updated_at = excluded.updated_at
`);
const now = () => new Date().toISOString();

function transaction(operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

class ToolError extends Error {}

const string = { type: 'string' };
const seatField = { type: 'string', minLength: 1 };
const toolRegistry = new Map();

function tool(name, description, properties, required, run) {
  const inputSchema = { type: 'object', properties, required, additionalProperties: false };
  toolRegistry.set(name, { definition: { name, description, inputSchema }, run });
}

tool('env_set', 'Set a seat-local or shared environment variable.',
  { seat: seatField, key: string, value: string, scope: { enum: ['seat', 'shared'], type: 'string' } },
  ['seat', 'key', 'value'], ({ seat, key, value, scope = 'seat' }) => {
    if (secretPattern.test(key)) throw new ToolError('Secret-pattern keys are refused');
    if (seat === '*' && scope === 'seat') throw new ToolError('Use shared scope for seat *');
    upsertEnv.run(scope === 'shared' ? '*' : seat, key, value, scope, now());
    return { ok: true };
  });

tool('env_get', 'Read a variable, falling back to shared state.',
  { seat: seatField, key: string }, ['seat', 'key'], ({ seat, key }) =>
    db.prepare(`
      SELECT value FROM env_vars WHERE seat IN (?, '*') AND key = ?
      ORDER BY seat = ? DESC LIMIT 1
    `).get(seat, key, seat)?.value ?? null);

tool('env_list', 'List effective variables, with seat variables taking precedence.',
  { seat: seatField, include_shared: { type: 'boolean' } }, ['seat'],
  ({ seat, include_shared = true }) => db.prepare(`
    SELECT key, value, scope FROM env_vars AS env
    WHERE seat = ? OR (
      ? AND seat = '*' AND NOT EXISTS (
        SELECT 1 FROM env_vars WHERE seat = ? AND key = env.key
      )
    )
    ORDER BY key
  `).all(seat, Number(include_shared), seat));

tool('env_delete', 'Delete a variable from the specified seat. Use * for shared state.',
  { seat: seatField, key: string }, ['seat', 'key'], ({ seat, key }) => ({
    deleted: db.prepare('DELETE FROM env_vars WHERE seat = ? AND key = ?').run(seat, key).changes > 0,
  }));

tool('save_session', 'Save a snapshot of a seat’s local variables.',
  { seat: seatField, label: string }, ['seat'], ({ seat, label = null }) => transaction(() => {
    if (seat === '*') throw new ToolError('Shared state cannot be saved as a seat session');
    const id = randomUUID();
    const timestamp = now();
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run(id, seat, label, timestamp, timestamp);
    db.prepare(`
      INSERT INTO session_env (session_id, key, value)
      SELECT ?, key, value FROM env_vars WHERE seat = ?
    `).run(id, seat);
    return { session_id: id };
  }));

tool('join_session', 'Replace the original seat’s local variables with the saved snapshot.',
  { session_id: string }, ['session_id'], ({ session_id }) => transaction(() => {
    const session = db.prepare('SELECT seat FROM sessions WHERE id = ?').get(session_id);
    if (!session) throw new ToolError('Session not found');
    const timestamp = now();
    db.prepare('DELETE FROM env_vars WHERE seat = ?').run(session.seat);
    const restored = db.prepare(`
      INSERT INTO env_vars (seat, key, value, scope, updated_at)
      SELECT ?, key, value, 'seat', ? FROM session_env WHERE session_id = ? ORDER BY key
      RETURNING key, value, scope
    `).all(session.seat, timestamp, session_id);
    db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(timestamp, session_id);
    return restored;
  }));

tool('list_sessions', 'List saved sessions, optionally filtered by seat.',
  { seat: seatField }, [], ({ seat = null }) => db.prepare(`
    SELECT id, seat, label, updated_at FROM sessions WHERE (? IS NULL OR seat = ?)
    ORDER BY updated_at DESC, id
  `).all(seat, seat));

tool('session_delete', 'Delete a saved snapshot.',
  { session_id: string }, ['session_id'], ({ session_id }) => transaction(() => {
    db.prepare('DELETE FROM session_env WHERE session_id = ?').run(session_id);
    return { deleted: db.prepare('DELETE FROM sessions WHERE id = ?').run(session_id).changes > 0 };
  }));

tool('record_decision', 'Append a Decision Package to the shared log.',
  { session_id: string, package: {} }, ['package'],
  ({ session_id = null, package: decisionPackage }) => ({
    id: db.prepare('INSERT INTO decisions (session_id, package, created_at) VALUES (?, ?, ?)')
      .run(session_id, JSON.stringify(decisionPackage), now()).lastInsertRowid,
  }));

tool('list_decisions', 'Read the shared decision log, optionally filtered by session.',
  { session_id: string }, [], ({ session_id = null }) => db.prepare(`
    SELECT id, session_id, package, created_at FROM decisions WHERE (? IS NULL OR session_id = ?)
    ORDER BY id
  `).all(session_id, session_id).map((row) => ({ ...row, package: JSON.parse(row.package) })));

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function callTool(params) {
  const entry = toolRegistry.get(params?.name);
  const args = params?.arguments === undefined ? {} : params.arguments;
  try {
    if (!entry) throw new ToolError('Unknown tool');
    const { properties, required } = entry.definition.inputSchema;
    if (!isObject(args) || required.some((key) => !Object.hasOwn(args, key))) {
      throw new ToolError('Missing required arguments or invalid arguments object');
    }
    for (const [key, value] of Object.entries(args)) {
      if (!Object.hasOwn(properties, key)) throw new ToolError('Unexpected argument');
      const { type, minLength, enum: allowed } = properties[key];
      if ((type && typeof value !== type) || (minLength && value.length < minLength)
          || (allowed && !allowed.includes(value))) {
        throw new ToolError('Invalid argument value');
      }
    }
    const data = entry.run(args);
    return { content: [{ type: 'text', text: JSON.stringify(data) }] };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: 'text', text: error instanceof ToolError ? error.message : 'State operation failed' }],
    };
  }
}

const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const allowedOrigins = new Set(['http://127.0.0.1:3202', 'http://localhost:3202', 'https://state.karasev.com']);

function json(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(message));
}

function rpcError(res, status, id, code, message) {
  json(res, status, { jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(req, res) {
  if (tokenDigest !== undefined) {
    const authorization = /^Bearer ([^ ]+)$/i.exec(req.headers.authorization ?? '');
    const authenticated = timingSafeEqual(digest(authorization?.[1] ?? ''), tokenDigest);
    if (!authenticated) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
  } else if (req.headers.origin !== undefined || !LOOPBACK_HOST.test(req.headers.host ?? '')) {
    res.writeHead(403).end();
    return;
  }
  if (req.headers.origin !== undefined && !allowedOrigins.has(req.headers.origin)) {
    res.writeHead(403).end();
    return;
  }
  if (req.url !== '/mcp') {
    res.writeHead(404).end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }
  const version = req.headers['mcp-protocol-version'];
  if (version !== undefined && !supportedVersions.includes(version)) {
    rpcError(res, 400, null, -32600, 'Unsupported MCP protocol version');
    return;
  }
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    res.writeHead(415).end();
    return;
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      res.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    chunks.push(chunk);
  }
  let message;
  try {
    message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    rpcError(res, 400, null, -32700, 'Parse error');
    return;
  }

  const id = message?.id;
  if (!isObject(message) || message.jsonrpc !== '2.0'
      || typeof message.method !== 'string'
      || (id !== undefined && typeof id !== 'string' && typeof id !== 'number')) {
    rpcError(res, 400, null, -32600, 'Invalid Request');
    return;
  }
  if (id === undefined) {
    res.writeHead(202).end();
    return;
  }

  let result;
  switch (message.method) {
    case 'initialize': {
      const requested = message.params?.protocolVersion;
      result = {
        protocolVersion: supportedVersions.includes(requested) ? requested : supportedVersions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'llm-state-server', version: '1.0.0' },
      };
      break;
    }
    case 'ping':
      result = {};
      break;
    case 'tools/list':
      result = { tools: Array.from(toolRegistry.values(), ({ definition }) => definition) };
      break;
    case 'tools/call':
      result = callTool(message.params);
      break;
    default:
      rpcError(res, 200, id, -32601, 'Method not found');
      return;
  }
  json(res, 200, { jsonrpc: '2.0', id, result });
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch(() => {
    if (!res.headersSent && !res.destroyed) rpcError(res, 500, null, -32603, 'Internal error');
    else res.destroy();
  });
});

server.listen(3202, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => db.close()));
}
