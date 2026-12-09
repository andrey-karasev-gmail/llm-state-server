import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { secretPattern } from '../secret-pattern.js';

const validKey = key => /^[a-z_][a-z0-9_]*$/i.test(key) && !secretPattern.test(key);

function openDatabase() {
  const db = new DatabaseSync(fileURLToPath(new URL('../state.db', import.meta.url)));
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  return db;
}

function environment(db, seat) {
  const rows = db.prepare(
    "SELECT key, value FROM env_vars WHERE seat IN (?, '*') ORDER BY seat = ?, key"
  ).all(seat, seat);
  return new Map(rows.filter(({ key, value }) => validKey(key) && !value.includes('\0'))
    .map(({ key, value }) => [key, value]));
}

export function printEnvironment(seat) {
  const db = openDatabase();
  try {
    for (const [key, value] of environment(db, seat)) {
      console.log("export %s='%s'", key, value.replaceAll("'", "'\\''"));
    }
  } finally {
    db.close();
  }
}

// Read exported scalar values without evaluating Bash's quoting. FD 3
// carries NUL-delimited name/value pairs separately from command output.
const capture = String.raw`
__state_snapshot() {
  local __state_line __state_name
  local __state_decl='^(declare -[rxilut]*x[rxilut]*|export) ([a-zA-Z_][a-zA-Z_0-9]*)='
  local __state_secret='${secretPattern.source}'
  while IFS= read -r __state_line; do
    if [[ $__state_line =~ $__state_decl ]]; then
      __state_name=${'${BASH_REMATCH[2]}'}
      if [[ ! ${'${__state_name^^}'} =~ $__state_secret ]]; then
        printf '%s\0%s\0' "$__state_name" "${'${!__state_name}'}"
      fi
    fi
  done < <(builtin export -p)
  printf '\0'
}
__state_snapshot >&3
trap '__state_snapshot >&3' EXIT
`;

function bashCommand(command) {
  const [program, ...args] = command;
  if (/(^|\/)bash$/.test(program)) {
    const flag = args.findIndex(arg => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
    if (flag !== -1 && flag + 1 < args.length && !args.slice(0, flag).includes('--')) {
      args[flag + 1] = capture + args[flag + 1];
      return [program, args];
    }
  }
  return ['/usr/bin/bash', ['-c', capture + '"$@"', 'state-exec', ...command]];
}

function snapshots(fields) {
  const snapshots = [];
  let values = new Map();
  for (let index = 0; index < fields.length - 1; index++) {
    const key = fields[index];
    if (key === '') {
      snapshots.push(values);
      values = new Map();
    } else {
      const value = fields[++index];
      if (validKey(key)) values.set(key, value);
    }
  }
  return snapshots;
}

export async function execute(seat, command) {
  const db = openDatabase();
  try {
    const [program, args] = bashCommand(command);
    const child = spawn(program, args, {
      env: { ...process.env, ...Object.fromEntries(environment(db, seat)) },
      stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
    });
    const chunks = [];
    const stream = child.stdio[3];
    stream.on('data', chunk => chunks.push(chunk));
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      stream.once('error', reject);
      child.once('close', (code, signal) => resolve(code ?? 128 + constants.signals[signal]));
    });
    const [before, after] = snapshots(Buffer.concat(chunks).toString('utf8').split('\0'));
    if (before && after) {
      const changed = [...after].filter(([key, value]) => before.get(key) !== value);
      if (changed.length) {
        const upsert = db.prepare(`
          INSERT INTO env_vars (seat, key, value, scope, updated_at)
          VALUES (?, ?, ?, 'seat', ?)
          ON CONFLICT (seat, key) DO UPDATE SET
            value = excluded.value, scope = excluded.scope, updated_at = excluded.updated_at
        `);
        db.exec('BEGIN IMMEDIATE');
        const timestamp = new Date().toISOString();
        for (const [key, value] of changed) upsert.run(seat, key, value, timestamp);
        db.exec('COMMIT');
      }
    }
    process.exitCode = result;
  } finally {
    db.close();
  }
}
