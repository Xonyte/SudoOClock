// Local, read-only Codex integration. Never submit a prompt, start a thread or attach to a conversation.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { WIN, command } from './windows.mjs';

export const CODEX = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const run = promisify(execFile);

// The only RPCs we need are initialization and the local hook registry.
export async function listHooks(bin) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([k]) => !/^(CODEX_(?!HOME$)|OPENAI_)/.test(k)));
  const child = spawn(...command(bin, ['app-server']), { env, windowsHide: true, cwd: os.homedir(), stdio: ['pipe', 'pipe', 'ignore'], timeout: 8000 });
  child.stdin.on('error', () => {});
  child.on('error', () => child.stdout.destroy());
  const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
  const lines = createInterface({ input: child.stdout });
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'sudoclock', title: "Sudo O'Clock", version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false } } });
    for await (const line of lines) {
      const m = JSON.parse(line);
      if (m.method) continue;
      if (m.error) throw new Error(m.error.message);
      if (m.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [os.homedir()] } });
      }
      if (m.id === 2) return m.result.data.flatMap((e) => e.hooks);
    }
    throw new Error('Codex closed');
  } finally {
    lines.close();
    child.stdin.end();
  }
}

// A lock file may outlive a crash. Only a descriptor held open by this user's Codex counts.
// Some versions keep just the rollout open. Its name can include a second UUID after the thread id.
const uuid = '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const lock = new RegExp('^thread-writer-locks/(' + uuid + ')[.]lock$');
const rollout = new RegExp('^sessions/(?:[0-9]+/)*rollout-[0-9T:-]+-(' + uuid + ')(?:_' + uuid + ')?[.]jsonl$');
export function openThreads(output, home) {
  const found = new Map();
  let pid;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (!(pid > 1) || !line.startsWith('n' + home + '/')) continue;
    const file = line.slice(home.length + 2);
    const id = (lock.exec(file) || rollout.exec(file))?.[1];
    if (id) found.set(id, pid);
  }
  return found;
}

// Private schemas vary across releases. Read a few columns for open ids only, never messages or transcripts.
function readRows(DatabaseSync, file, sql, ids) {
  let db;
  try {
    db = new DatabaseSync(path.join(CODEX, file), { readOnly: true });
    const query = db.prepare(sql);
    return new Map([...ids].map((id) => [id, query.get(id)]));
  } catch { return new Map(); }
  finally { db?.close(); }
}

export async function activeCodex() {
  if (WIN) return []; // no lsof: only the sessions seen through hooks
  const home = fs.realpathSync(CODEX);
  let output;
  try {
    ({ stdout: output } = await run('lsof', ['-nP', '-a', '-u', String(process.getuid()), '-c', 'codex', '-Fpn'],
      { timeout: 4000, maxBuffer: 8e6 }));
  } catch (e) {
    if (e.code === 1 && !e.stdout && !e.stderr) return []; // no Codex process
    throw e; // unavailable inventory must not be interpreted as every session closing
  }
  const open = openThreads(output, home);
  if (!open.size) return [];
  const { DatabaseSync } = await import('node:sqlite');
  const info = readRows(DatabaseSync, 'state_5.sqlite',
    'SELECT cwd, name, title, updated_at, archived, agent_role, source FROM threads WHERE id = ?', open.keys());
  const turns = readRows(DatabaseSync, 'thread_history_1.sqlite',
    'SELECT status, turn_id FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1', open.keys());
  const result = [];
  for (const [id, pid] of open) {
    const row = info.get(id);
    if (row?.archived || row?.agent_role || row?.source?.includes('subagent')) continue;
    const turn = turns.get(id);
    result.push({ id, pid, cwd: row?.cwd, title: row?.name || row?.title, updated: row?.updated_at * 1000,
      turnId: turn?.turn_id, busy: turn && turn.status === 'inProgress' });
  }
  return result;
}
