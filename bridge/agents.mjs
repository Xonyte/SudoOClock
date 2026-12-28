// The coding agents the watch can follow: where each keeps its hooks, and how to tell whether it is connected.
// To add one: an entry in AGENTS, plus whatever server.mjs must do differently for it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODEX, listHooks } from './codex.mjs';

const HOME = os.homedir();
const DIR = process.env.CLAUDEWATCH_HOME || path.join(HOME, '.claudewatch');
export const SCRIPT = path.join(DIR, 'app', 'hook.sh');
const OFF = path.join(DIR, 'agents-off.json'); // disconnected on purpose: sessions already open still run our hooks

function claudeHooks(script) {
  const h = (mode, extra = {}) => ({ type: 'command', command: script, args: [mode], timeout: 5, ...extra });
  const event = h('event');
  const wait = h('wait', { asyncRewake: true, timeout: 604800 });
  const group = (...hooks) => [{ hooks }];
  return {
    SessionStart: group(h('start', { timeout: 15 }), wait),
    UserPromptSubmit: group(event, wait),
    PreToolUse: group(event),
    PostToolUse: group(event),
    PostToolUseFailure: group(event),
    PermissionRequest: group(h('decide', { timeout: 3600 })),
    Stop: group(event, wait),
    StopFailure: group(event),
    Interrupt: group(event),
    SessionEnd: group(h('event', { timeout: 2 })),
  };
}

// Codex trusts each hook by its exact definition: any change here makes its user review them again.
function codexHooks(script) {
  const h = (mode, extra = {}) => [{ hooks: [{ type: 'command', command: `'${script.replaceAll("'", "'\\''")}' ${mode} codex`, timeout: 5, ...extra }] }];
  return {
    SessionStart: h('start', { timeout: 15 }),
    UserPromptSubmit: h('event'),
    PreToolUse: h('event'),
    PostToolUse: h('event'),
    PermissionRequest: h('decide', { timeout: 3600, statusMessage: "Sudo O'Clock: answer on the watch, or move the mouse to answer here" }),
    PostModelRequest: h('event'),
    Stop: h('event'),
    Interrupt: h('event', { timeout: 2 }),
    SessionEnd: h('event', { timeout: 2 }),
  };
}

export const AGENTS = {
  claude: { name: 'Claude Code', bin: 'claude', env: 'CLAUDEWATCH_CLAUDE', hooks: claudeHooks,
    file: process.env.CLAUDEWATCH_SETTINGS || path.join(HOME, '.claude/settings.json') },
  codex: { name: 'Codex', bin: 'codex', env: 'CLAUDEWATCH_CODEX', hooks: codexHooks, file: path.join(CODEX, 'hooks.json') },
};

/** Hooks often run with a short PATH: look in the usual places too. */
export function findAgent(id) {
  const { bin, env } = AGENTS[id];
  if (process.env[env]) return process.env[env];
  const dirs = [path.join(HOME, '.local/bin'), ...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', path.join(HOME, '.npm-global/bin')];
  return dirs.filter(Boolean).map((d) => path.join(d, bin)).find((f) => { try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; } }) || null;
}

const ours = (x, script) => x.command === script || !!x.command?.startsWith(`'${script.replaceAll("'", "'\\''")}' `);
export function withoutOurs(hooks, script) {
  const out = {};
  for (const [ev, groups] of Object.entries(hooks || {})) {
    const kept = groups
      .map((g) => (g.hooks?.some((x) => ours(x, script)) ? { ...g, hooks: g.hooks.filter((x) => !ours(x, script)) } : g))
      .filter((g) => !g.hooks || g.hooks.length);
    if (kept.length) out[ev] = kept;
  }
  return out;
}
/** Ours go last: Codex remembers the trust given to the others by their position. */
export function withOurs(id, hooks, script) {
  const out = withoutOurs(hooks, script);
  for (const [ev, groups] of Object.entries(AGENTS[id].hooks(script))) out[ev] = [...(out[ev] || []), ...groups];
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
  fs.writeFileSync(real + '.claudewatch-tmp', JSON.stringify(next, null, 2) + '\n', { mode: fs.existsSync(real) ? fs.statSync(real).mode & 0o777 : 0o600 });
  fs.renameSync(real + '.claudewatch-tmp', real);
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

export function isConnected(id) {
  if (isOff(id)) return false;
  try { return Object.values(JSON.parse(fs.readFileSync(AGENTS[id].file, 'utf8')).hooks || {}).flat().some((g) => g.hooks?.some((x) => ours(x, SCRIPT))); }
  catch { return false; }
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
  return Object.keys(known).filter((p) => !p.includes('/.claude/worktrees/') && trusted(p)).map((p) => {
    fs.statSync(p, { throwIfNoEntry: false }) || (p = null);
    return p && { path: p, used: fs.statSync(path.join(HOME, '.claude/projects', p.replace(/[^a-zA-Z0-9]/g, '-')), { throwIfNoEntry: false })?.mtimeMs };
  });
};
export function trustedProjects(id) {
  if (id !== 'claude') return [];
  try {
    return claudeProjects()
      .filter((p) => p?.used && p.path !== HOME).sort((a, b) => b.used - a.used).slice(0, 15)
      .map((p) => ({ path: p.path, name: path.basename(p.path) }));
  } catch { return []; }
}
