// The coding agents the watch can follow: where each keeps its hooks, and how to tell whether it is connected.
// To add one: an entry in AGENTS, plus whatever server.mjs must do differently for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { CODEX, listHooks } from './codex.mjs';
import { WIN, programs, realpath } from './windows.mjs';

const HOME = os.homedir();
const DIR = process.env.SUDOCLOCK_HOME || path.join(HOME, '.sudoclock');
export const SCRIPT = path.join(DIR, 'app', WIN ? 'hook.mjs' : 'hook.sh');
const OFF = path.join(DIR, 'agents-off.json'); // disconnected on purpose: sessions already open still run our hooks
// Until 1.6 the app had another name. Installing takes over from that copy; nothing else uses it.
export const OLD = process.env.SUDOCLOCK_OLD || (process.env.SUDOCLOCK_HOME ? '' : path.join(HOME, '.claudewatch'));
const OLD_SCRIPT = OLD && path.join(OLD, 'app', 'hook.sh');

function claudeHooks(script) {
  const h = (mode, extra = {}) => ({ type: 'command', ...(WIN ? { command: 'node', args: [script, mode] } : { command: script, args: [mode] }), timeout: 5, ...extra });
  const event = h('event');
  const wait = h('wait', { asyncRewake: true, timeout: 604800 });
  const group = (...hooks) => [{ hooks }];
  return {
    SessionStart: group(h('start', { timeout: 15 }), wait),
    UserPromptSubmit: group(event, wait),
    PreToolUse: group(event),
    PostToolUse: group(event),
    PostToolUseFailure: group(event),
    SubagentStart: group(event),
    SubagentStop: group(event),
    PreCompact: group(event),
    PostCompact: group(event),
    PermissionRequest: group(h('decide', { timeout: 3600 })),
    Stop: group(event, wait),
    StopFailure: group(event),
    Interrupt: group(event),
    SessionEnd: group(h('event', { timeout: 2 })),
  };
}

// Codex trusts each hook by its exact definition: any change here makes its user review them again.
const quote = (script) => (WIN ? `node "${script}"` : `'${script.replaceAll("'", "'\\''")}'`);
function codexHooks(script) {
  const h = (mode, extra = {}) => [{ hooks: [{ type: 'command', command: `${quote(script)} ${mode} codex`, timeout: 5, ...extra }] }];
  return {
    SessionStart: h('start', { timeout: 15 }),
    UserPromptSubmit: h('event'),
    PreToolUse: h('event'),
    PostToolUse: h('event'),
    SubagentStart: h('event'),
    SubagentStop: h('event'),
    PreCompact: h('event'),
    PostCompact: h('event'),
    PermissionRequest: h('decide', { timeout: 3600, statusMessage: "Sudo O'Clock: answer on the watch, or move the mouse to answer here" }),
    PostModelRequest: h('event'),
    Stop: h('event'),
    Interrupt: h('event', { timeout: 2 }),
    SessionEnd: h('event', { timeout: 2 }),
  };
}

export const AGENTS = {
  claude: { name: 'Claude Code', bin: 'claude', env: 'SUDOCLOCK_CLAUDE', hooks: claudeHooks,
    file: process.env.SUDOCLOCK_SETTINGS || path.join(HOME, '.claude/settings.json') },
  codex: { name: 'Codex', bin: 'codex', env: 'SUDOCLOCK_CODEX', hooks: codexHooks, file: path.join(CODEX, 'hooks.json') },
};

/** Hooks often run with a short PATH: look in the usual places too. */
export function findAgent(id) {
  const { bin, env } = AGENTS[id];
  if (process.env[env]) return process.env[env];
  const dirs = [path.join(HOME, '.local/bin'), ...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', path.join(HOME, '.npm-global/bin'), WIN && path.join(HOME, 'AppData/Roaming/npm')];
  return dirs.filter(Boolean).flatMap((d) => programs(bin).map((f) => path.join(d, f))).find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } }) || null;
}

const runs = (x, script) => !!script && (x.command === script || (WIN && x.command === 'node' && x.args?.[0] === script) || !!x.command?.startsWith(quote(script) + ' '));
const ours = (x, script) => runs(x, script) || runs(x, OLD_SCRIPT);
const strip = (groups, script) => groups
  .map((g) => (g.hooks?.some((x) => ours(x, script)) ? { ...g, hooks: g.hooks.filter((x) => !ours(x, script)) } : g))
  .filter((g) => !g.hooks || g.hooks.length);
const renamed = (x, script) => !runs(x, OLD_SCRIPT) ? x
  : { ...x, command: x.command === OLD_SCRIPT ? script : quote(script) + x.command.slice(quote(OLD_SCRIPT).length) };

export function withoutOurs(hooks, script) {
  const out = {};
  for (const [ev, groups] of Object.entries(hooks || {})) {
    const kept = strip(groups, script);
    if (kept.length) out[ev] = kept;
  }
  return out;
}
/** Codex remembers the trust given to each hook by its position: ours go last, and stay where they are if they are already right. */
export function withOurs(id, hooks, script) {
  const want = AGENTS[id].hooks(script);
  const out = {};
  for (const ev of new Set([...Object.keys(hooks || {}), ...Object.keys(want)])) {
    const groups = (hooks?.[ev] || []).map((g) => (g.hooks ? { ...g, hooks: g.hooks.map((x) => renamed(x, script)) } : g));
    const mine = groups.filter((g) => g.hooks?.some((x) => ours(x, script)));
    const next = isDeepStrictEqual(mine, want[ev]) ? groups : [...strip(groups, script), ...(want[ev] || [])];
    if (next.length) out[ev] = next;
  }
  return out;
}

function editHooks(id, change) {
  const { file } = AGENTS[id];
  const real = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const raw = fs.existsSync(real) ? fs.readFileSync(real, 'utf8') : '{}';
  const conf = JSON.parse(raw); // throws before touching anything if the file is not valid JSON
  const { hooks: old, ...rest } = conf;
  const hooks = change(old);
  const next = Object.keys(hooks).length ? { ...conf, hooks } : rest;
  if (JSON.stringify(next) === JSON.stringify(conf)) return null; // nothing to write, no backup to keep
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const backup = path.join(DIR, `${id === 'claude' ? 'settings' : id}-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(backup, raw, { mode: 0o600 });
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real + '.sudoclock-tmp', JSON.stringify(next, null, 2) + '\n', { mode: fs.existsSync(real) ? fs.statSync(real).mode & 0o777 : 0o600 });
  fs.renameSync(real + '.sudoclock-tmp', real);
  return backup;
}

const readOff = () => { try { return JSON.parse(fs.readFileSync(OFF, 'utf8')); } catch { return []; } };
export const isOff = (id) => readOff().includes(id);
function setOff(id, off) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(OFF, JSON.stringify([...readOff().filter((x) => x !== id), ...(off ? [id] : [])]), { mode: 0o600 });
}

/** They return the backup of the file they changed, or null when it was already so. */
export function connect(id) {
  const backup = editHooks(id, (hooks) => withOurs(id, hooks, SCRIPT));
  setOff(id, false);
  return backup;
}
export const removeHooks = (id) => editHooks(id, (hooks) => withoutOurs(hooks, SCRIPT));
export function disconnect(id) {
  const backup = removeHooks(id);
  setOff(id, true);
  return backup;
}

function hasHooks(id, script) {
  try { return Object.values(JSON.parse(fs.readFileSync(AGENTS[id].file, 'utf8')).hooks || {}).flat().some((g) => g.hooks?.some((x) => runs(x, script))); }
  catch { return false; }
}
export const isConnected = (id) => !isOff(id) && hasHooks(id, SCRIPT);

/** Connected under the old name. Its list of agents to leave alone is carried over too. */
export function wasConnected(id) {
  return !!OLD && hasHooks(id, OLD_SCRIPT);
}
export function keepOldChoices() {
  if (!OLD || fs.existsSync(OFF) || !fs.existsSync(path.join(OLD, 'agents-off.json'))) return;
  fs.copyFileSync(path.join(OLD, 'agents-off.json'), OFF);
}

/** missing: not on this computer. off. review: Codex ignores our hooks until its user approves them there. on. */
export async function agentState(id) {
  const bin = findAgent(id);
  if (!bin) return 'missing';
  if (!isConnected(id)) return 'off';
  if (id !== 'codex') return 'on';
  try {
    const mine = (await listHooks(bin)).filter((h) => ours(h, SCRIPT));
    const ready = Object.entries(codexHooks(SCRIPT)).every(([event, groups]) =>
      mine.some((h) => h.eventName === event[0].toLowerCase() + event.slice(1) && h.command === groups[0].hooks[0].command &&
        h.enabled && !h.async && ['trusted', 'managed'].includes(h.trustStatus)));
    return ready ? 'on' : 'review';
  } catch { return 'review'; }
}
export const listAgents = () => Promise.all(Object.entries(AGENTS).map(async ([id, a]) => ({ id, name: a.name, state: await agentState(id) })));

// ---------- projects where a new session may start ----------
const claudeProjects = () => {
  // Only folders already trusted in Claude Code, most recently used first.
  const known = JSON.parse(fs.readFileSync(path.join(HOME, '.claude.json'), 'utf8')).projects || {};
  const trusted = (p) => known[p]?.hasTrustDialogAccepted || (path.dirname(p) !== p && trusted(path.dirname(p)));
  return Object.keys(known).filter((p) => !p.replaceAll('\\', '/').includes('/.claude/worktrees/') && trusted(p)).map((p) => {
    fs.statSync(p, { throwIfNoEntry: false }) || (p = null);
    return p && { path: WIN ? realpath(p) : p, used: fs.statSync(path.join(HOME, '.claude/projects', p.replace(/[^a-zA-Z0-9]/g, '-')), { throwIfNoEntry: false })?.mtimeMs };
  });
};
export function trustedProjects(id) {
  if (id !== 'claude') return [];
  try {
    return claudeProjects()
      .filter((p) => p?.used && p.path !== HOME).sort((a, b) => b.used - a.used)
      .filter((p, i, all) => all.findIndex((o) => o.path === p.path) === i).slice(0, 15) // Windows: C:/ and c:/ are the same
      .map((p) => ({ path: p.path, name: path.basename(p.path) }));
  } catch { return []; }
}
