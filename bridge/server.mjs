// Sudo O'Clock bridge: hooks of the coding agents <-> watch. No dependencies, no cloud.
//  - hooks talk to a unix socket, or a named pipe on Windows (only this user can use it)
//  - the watch talks HTTPS on the local network, with a pairing token and a pinned certificate
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { AGENTS, connect, disconnect, findAgent, isConnected, isOff, listAgents, trustedProjects } from './agents.mjs';
import { activeCodex } from './codex.mjs';
import { isMsg, local, msg, render, requestLang, systemLang } from './text.mjs';
import { WIN, announce, command, createCertificate, idleSeconds as windowsIdle, realpath, socketIn, windowsDialog } from './windows.mjs';

const DIR = process.env.SUDOCLOCK_HOME || path.join(os.homedir(), '.sudoclock');
const PORT = Number(process.env.SUDOCLOCK_PORT || 8787);
const SOCK = socketIn(DIR);
const TOKENS = path.join(DIR, 'tokens.json');
const HOST = os.hostname().split('.')[0];
const HOOK_POLL_MS = 50_000;
const WATCH_POLL_MS = 25_000;
const QUIET_POLL_MS = 240_000; // app closed: the watch sleeps between one answer and the next
const NOTIFY_DELAY_MS = Number(process.env.SUDOCLOCK_NOTIFY_DELAY || 4000); // time to answer on the Mac first
const DETAIL_MAX = 2500;
const BLIND_HOLD_MS = 30_000; // how long Codex waits for the watch when we cannot tell if someone is at the computer
const FAILED_MS = Number(process.env.SUDOCLOCK_FAILED || 20_000); // Codex tries again by itself: only then is it an error
const SETTLE_MS = Number(process.env.SUDOCLOCK_SETTLE || 5000); // the last subagent is done: time for its session to pick up the work again
const COMPACT_MAX_MS = 5 * 60_000; // a compaction that fails says nothing
const LONG_TURN_MS = 30_000; // shorter turns do not buzz the wrist, unless started from it

fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
fs.chmodSync(DIR, 0o700);

// ---------- state ----------
const sessions = new Map(); // id -> session
const requests = new Map(); // id -> pending permission / question
let events = [];            // things worth a notification
let seq = Date.now();       // monotonic across restarts
let rev = Date.now();       // same: after a restart the watch must not find its old number
let quietRev = rev;         // last rev that matters to a watch with the app closed
let pollers = new Set();
let pairing = null;
let lastWatchSeen = 0;
let tokens = [];
try { tokens = JSON.parse(fs.readFileSync(TOKENS, 'utf8')); } catch {}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const clip = (s, n) => {
  if (isMsg(s) && s.key !== 'clipped') return s;
  const [text, more] = isMsg(s) ? s.args : [String(s ?? '').trim(), 0];
  return text.length > n ? msg('clipped', text.slice(0, n), more + text.length - n) : isMsg(s) ? s : text;
};
// The watch shows plain text: drop the Markdown marks, keep the words.
const plain = (s) => String(s ?? '').replace(/^```.*$/gm, '').replace(/^#{1,6} /gm, '').replace(/^(\s*)[-*] /gm, '$1• ')
  .replace(/\*\*|`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\n{3,}/g, '\n\n');
const oneLine = (s, n) => {
  if (isMsg(s)) return s;
  s = String(s ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

// Every wake-up costs the watch battery: none when nothing changed and, with the app closed, only for what an
// alert or the watch face shows.
let shape = '', quietShape = '';
function changed() {
  const full = JSON.stringify({ ...snapshot(), rev: 0 });
  const quiet = JSON.stringify([seq, [...sessions.values()].map((s) => [s.id, s.project, statusOf(s, true)]),
    [...requests.values()].filter((r) => r.notify).map((r) => r.id)]);
  if (full === shape && quiet === quietShape) return;
  rev++;
  if (quiet !== quietShape) quietRev = rev;
  shape = full; quietShape = quiet;
  for (const p of [...pollers]) if (!p.quiet || quietRev === rev) p.wake();
}

function pushEvent(type, s, text) {
  events.push({ seq: ++seq, type, sessionId: s.id, agent: AGENTS[s.agent].name, project: s.project, text: clip(text, 600) });
  events = events.slice(-20);
}

const agentOf = (req) => (Object.hasOwn(AGENTS, req?.headers['x-agent'] || '') ? req.headers['x-agent'] : 'claude');

function getSession(input, req) {
  const id = input.session_id;
  if (!id || isOff(agentOf(req))) return null; // disconnected, but a session opened before still runs our hooks
  const agent = agentOf(req);
  const s = sessions.get(id) || createSession(id, agent);
  if (s.agent !== agent) return null;
  if (agent === 'codex') s.hooked = true;
  const project = agent === 'claude' && req.headers['x-project'];
  setProject(s, project ? Buffer.from(project, 'latin1').toString('utf8') : input.cwd);
  const pid = Number(req.headers['x-agent-pid']);
  if (pid > 1 && !s.discovered) s.pid = pid;
  s.updated = Date.now();
  return s;
}

function createSession(id, agent) {
  const s = { id, agent, status: 'idle', title: '', last: '', activity: '', updated: Date.now(),
    queue: [], stop: false, turnStart: 0, fromWatch: false, waiter: null, waiterId: null, retired: new Set(),
    agents: new Map(), gone: new Set(), paused: false, compacting: false }; // agents: subagents at work, id -> type
  sessions.set(id, s);
  const text = startedText(s);
  if (text) adopt(s, text);
  return s;
}

function setProject(s, cwd) {
  s.cwd ||= cwd;
  s.project = s.cwd ? path.basename(s.cwd) || '/' : AGENTS[s.agent].name;
}

// ---------- pending requests ----------
/** Closes a request with a decision, or with null to leave it to the computer. */
function finish(r, d) {
  if (!requests.delete(r.id)) return;
  clearTimeout(r.timer);
  clearInterval(r.watching);
  r.reply(d);
  changed();
}
const withdraw = (pred) => { for (const r of [...requests.values()]) if (pred(r)) finish(r, null); };

const hookReply = (agent, res) => (d) => {
  if (res.writableEnded || res.destroyed) return;
  if (!d) return res.end('');
  // Codex refuses the whole answer when it finds a field it does not know.
  const decision = agent !== 'codex' ? d : d.behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: d.message };
  res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
};

/** The files a Codex patch touches. */
const patched = (patch) => [...String(patch || '').matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/gm)]
  .map(([, what, file]) => ({ file: file.trim(), gone: what === 'Delete File' }));

function describe(tool, i = {}) {
  switch (tool) {
    case 'Bash': case 'PowerShell': case 'Monitor':
      return { summary: i.description || oneLine(i.command, 80), detail: i.command || '' };
    case 'Edit':
      return { summary: msg('edits', path.basename(i.file_path || '')), detail: `${i.file_path}\n\n- ${i.old_string}\n\n+ ${i.new_string}` };
    case 'Write':
      return { summary: msg('writes', path.basename(i.file_path || '')), detail: `${i.file_path}\n\n${i.content}` };
    case 'Read':
      return { summary: msg('reads', path.basename(i.file_path || '')), detail: i.file_path || '' };
    case 'WebFetch': return { summary: msg('opensPage'), detail: i.url || '' };
    case 'WebSearch': return { summary: msg('searches'), detail: i.query || '' };
    case 'ExitPlanMode': return { summary: msg('plan'), detail: i.plan || '' };
    case 'apply_patch': {
      const names = [...new Set(patched(i.command).map((p) => path.basename(p.file)))];
      return { summary: msg('changes', names.join(', ')), detail: i.command || '' };
    }
    case 'request_user_input': return { summary: msg('questionThere'), detail: '' };
    case 'AskUserQuestion': return { summary: i.questions?.[0]?.question || msg('question'), detail: '' };
    default: return { summary: tool, detail: JSON.stringify(i, null, 1) };
  }
}

// Low risk: reading, and editing ordinary files inside the project. Everything else needs a second
// confirmation on the watch, including any text too long to be shown there in full.
const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebSearch']);
const EDITS = new Set(['Edit', 'Write', 'NotebookEdit']);
function realPath(p) { // resolves links even when the file does not exist yet
  try { return realpath(p); } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(realPath(up), path.basename(p));
  }
}
function isRisky(tool, input, cwd, detail) {
  if (tool === 'AskUserQuestion' || READ_ONLY.has(tool)) return false;
  if (detail.length > DETAIL_MAX || !cwd) return true;
  if (tool === 'apply_patch') {
    const files = patched(input.command);
    return !files.length || files.some((p) => p.gone || isRiskyFile(p.file, cwd));
  }
  const file = input.file_path || input.notebook_path;
  return !EDITS.has(tool) || !file || isRiskyFile(file, cwd);
}
function isRiskyFile(file, cwd) {
  const root = realPath(cwd), home = realPath(os.homedir());
  const rel = path.relative(root, realPath(path.resolve(cwd, file)));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true; // outside the project
  const up = path.relative(root, home);
  if (!up.startsWith('..') && !path.isAbsolute(up)) return true; // "project" is the home folder or above
  return rel.split(path.sep).some((part) => part.startsWith('.')); // .git, .claude, .env and similar
}

const describeRule = (u) => u.type === 'addDirectories'
  ? msg('accessTo', (u.directories || []).join(', '))
  : (u.rules || []).map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ');

function answerRequest(b) {
  const r = requests.get(b.id);
  if (!r) return [410, { error: msg('handled') }];
  if (b.behavior === 'deny') {
    finish(r, { behavior: 'deny', message: b.message ? `The user denied this from their watch and said: ${b.message}` : 'The user denied this from their watch.' });
    return [200, { ok: true }];
  }
  if (b.behavior !== 'allow') return [400, { error: msg('badRequest') }];
  if ((r.risky || b.always) && b.confirmed !== true) return [428, { error: msg('needsConfirm') }];
  const d = { behavior: 'allow' };
  if (r.tool === 'AskUserQuestion') {
    const answers = {};
    for (const q of r.input.questions || []) {
      const a = b.answers?.[q.question];
      if (typeof a !== 'string' || !a) return [400, { error: msg('missingAnswer') }];
      answers[q.question] = a;
    }
    d.updatedInput = { ...r.input, answers };
  } else if (r.tool === 'ExitPlanMode') {
    d.updatedInput = r.input;
  }
  if (b.always && r.always) d.updatedPermissions = [r.always];
  finish(r, d);
  return [200, { ok: true }];
}

// ---------- subagents ----------
// They share their parent's session id: only agent_id tells their events apart, and those say nothing about the parent's
// turn. The parent may end its turn while they work in the background: the session is then paused, not done.
const agentLabel = (s, input) => s.agents.get(input.agent_id) || oneLine(input.agent_type, 30);
const by = (s, input, what) => (input.agent_id && agentLabel(s, input) ? msg('by', agentLabel(s, input), what) : what);

function trackAgent(s, id, type) {
  // Without a type it is one of the agent's own helpers. Hooks may arrive out of order: whoever is gone stays gone.
  if (id && type && !s.gone.has(id)) s.agents.set(id, oneLine(type, 30));
}
function agentGone(s, id) {
  if (!id) return;
  s.agents.delete(id);
  s.gone.add(id);
  if (s.gone.size > 100) s.gone.delete(s.gone.values().next().value);
  withdraw((r) => r.sessionId === s.id && r.agentId === id);
  if (s.status !== 'idle') return;
  s.activity = s.agents.size ? msg('subagents', s.agents.size) : s.paused ? msg('thinking') : '';
  if (s.agents.size) return;
  if (!s.paused) s.stop = false;
  else { // normally the parent goes on by itself: if it does not, this was the end
    clearTimeout(s.settling);
    s.settling = setTimeout(() => endTurn(s, false, '', s.last, s.stop), SETTLE_MS).unref();
  }
}

/** The session itself is at work, whatever it was waiting for. */
function goesOn(s) {
  clearTimeout(s.settling);
  s.status = 'busy'; s.paused = s.compacting = false;
}

function startCompact(s) {
  if (s.status === 'idle' && !s.paused) { // asked by hand, between one turn and the next
    s.compacting = true;
    s.status = 'busy';
    s.settling = setTimeout(() => { endCompact(s); changed(); }, COMPACT_MAX_MS).unref();
  }
  s.activity = msg('compacting');
}
function endCompact(s) {
  if (s.compacting) { clearTimeout(s.settling); s.status = 'idle'; s.stop = false; }
  s.activity = s.compacting ? '' : msg('thinking');
  s.compacting = false;
}

// ---------- hook side ----------
function onEvent(input, req) {
  const s = getSession(input, req);
  if (!s) return '';
  const mine = (r) => r.sessionId === s.id;
  const codex = s.agent === 'codex';
  // Subagents share the parent session id. Their retries must not finish the parent's turn.
  if (codex && input.hook_event_name === 'PostModelRequest' &&
      (input.agent_id || (input.turn_id && s.turnId && input.turn_id !== s.turnId))) return '';
  if (input.hook_event_name !== 'PostModelRequest' && !input.agent_id) clearTimeout(s.failing); // it goes on: the error was not the last word
  switch (input.hook_event_name) {
    case 'SessionStart':
      if (input.source === 'compact') endCompact(s);
      // Codex says nothing about the conversation that /clear leaves behind. Its windows may share one process:
      // take the last one used in that folder, and only if it is at rest.
      if (codex && input.source === 'clear') {
        const left = [...sessions.values()].filter((o) => o !== s && o.agent === 'codex' && !o.discovered && o.pid === s.pid && o.cwd === s.cwd).sort((a, b) => b.updated - a.updated)[0];
        if (left?.status === 'idle') dropSession(left);
      }
      break;
    case 'UserPromptSubmit': {
      const p = String(input.prompt || '');
      if (p && !p.startsWith('<') && !p.includes(MARK)) {
        s.fromWatch = p.trim() === startedText(s);
        s.title = oneLine(p, 90);
      }
      s.turnId = input.turn_id;
      goesOn(s); s.activity = msg('thinking');
      // News from a subagent: the same work goes on, and so does a Stop pressed meanwhile.
      if (p.trimStart().startsWith('<task-notification>')) s.turnStart ||= Date.now();
      else { s.turnStart = Date.now(); s.stop = s.refused = false; }
      withdraw((r) => mine(r) && !s.agents.has(r.agentId));
      break;
    }
    case 'PreToolUse':
      if (input.agent_id) trackAgent(s, input.agent_id, input.agent_type);
      else { goesOn(s); s.turnStart ||= Date.now(); }
      s.activity = by(s, input, oneLine(describe(input.tool_name, input.tool_input).summary, 90));
      if (codex && s.stop) { // it cannot be interrupted from a hook: refuse every action until it gives up
        s.refused = true;
        changed();
        return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
          permissionDecisionReason: 'The user pressed Stop on their watch. Do not run anything else: end your turn now.' } });
      }
      break;
    case 'PostModelRequest': // Codex: the only sign of a turn that ends with an error
      clearTimeout(s.failing);
      if (input.status === 'failed') s.failing = setTimeout(() => endTurn(s, true, errorText(input.error)), FAILED_MS).unref();
      return '';
    case 'PostToolUse': case 'PostToolUseFailure': {
      // Answered on the computer: Claude Code leaves our hook running, so withdraw it ourselves.
      const same = JSON.stringify(input.tool_input);
      withdraw((r) => mine(r) && r.tool === input.tool_name && (!r.agentId || !input.agent_id || r.agentId === input.agent_id) &&
        (r.tool === 'AskUserQuestion' || r.tool === 'ExitPlanMode' || JSON.stringify(r.input) === same));
      break;
    }
    case 'SubagentStart':
      s.gone.delete(input.agent_id); // it can be resumed
      trackAgent(s, input.agent_id, input.agent_type);
      break;
    case 'SubagentStop': agentGone(s, input.agent_id); break;
    case 'PreCompact': if (!input.agent_id) startCompact(s); break;
    case 'PostCompact': if (!input.agent_id) endCompact(s); break;
    case 'Stop': case 'StopFailure': case 'Interrupt': {
      const stopped = s.refused;
      // Claude Code lists what still runs, which also covers a start or an end we missed. Codex does not: take the turn as over.
      if (Array.isArray(input.background_tasks)) {
        s.agents.clear();
        for (const t of input.background_tasks) if (t?.type === 'subagent') trackAgent(s, t.id, t.agent_type || 'agent');
      } else if (input.hook_event_name !== 'StopFailure') s.agents.clear();
      endTurn(s, input.hook_event_name === 'StopFailure', input.error || '', plain(input.last_assistant_message), input.hook_event_name === 'Interrupt' || stopped);
      if (stopped) s.last = msg('stopped');
      break;
    }
    case 'SessionEnd': dropSession(s); break;
  }
  changed();
  if (!codex && s.stop && ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(input.hook_event_name)) {
    if (!input.agent_id) { // the parent. Subagents still at work are stopped at their own next action
      s.status = 'idle'; s.activity = ''; s.last = msg('stopped');
      s.stop = s.paused = s.agents.size > 0;
      changed();
    }
    return JSON.stringify({ continue: false, stopReason: local('stopReason') });
  }
  return '';
}

function endTurn(s, failed, error, last, silent) {
  const long = s.turnStart && Date.now() - s.turnStart > LONG_TURN_MS;
  withdraw((r) => r.sessionId === s.id && !s.agents.has(r.agentId));
  clearTimeout(s.settling);
  s.status = 'idle'; s.activity = ''; s.compacting = false;
  if (last) s.last = clip(last, 3000);
  else if (failed) s.last = clip(msg('failed', error || 'API'), 3000);
  s.paused = !failed && s.agents.size > 0;
  if (s.paused) { s.activity = msg('subagents', s.agents.size); return changed(); } // the alert waits for the real end
  s.stop = s.refused = false;
  if (!silent && (long || s.fromWatch) && !s.queue.length) pushEvent(failed ? 'error' : 'done', s, s.last);
  s.turnStart = 0;
  changed();
}
const errorText = (e) => { try { return JSON.parse(e).error.message; } catch { return oneLine(e, 200); } };

/** Seconds since someone last touched this computer, or null when there is no way to know. */
const idleSeconds = () => new Promise((ok) => {
  if (WIN && !process.env.SUDOCLOCK_IDLE) return ok(windowsIdle());
  const [cmd, args, read] = process.env.SUDOCLOCK_IDLE ? [...command(process.env.SUDOCLOCK_IDLE, []), (out) => parseFloat(out)]
    : process.platform === 'darwin' ? ['/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-r', '-d', '1', '-k', 'HIDIdleTime'], (out) => /"HIDIdleTime" = (\d+)/.exec(out)?.[1] / 1e9]
    : ['xprintidle', [], (out) => parseFloat(out) / 1000];
  execFile(cmd, args, { timeout: 2000, windowsHide: true }, (err, out) => { const n = err ? NaN : read(out); ok(Number.isFinite(n) ? n : null); });
});

/**
 * Codex shows its own prompt only once our hook has answered. So it waits for the watch while nobody is at the computer,
 * and gets the request back at the first touch of the mouse or keyboard.
 */
function giveBackWhenHere(r, remote) {
  r.watching = setInterval(async () => {
    if (!tokens.length || Date.now() - watchSeen() > 60_000) return finish(r, null);
    const waited = (Date.now() - r.created) / 1000;
    const idle = remote ? null : await idleSeconds();
    if (idle === null ? waited * 1000 > BLIND_HOLD_MS : idle < waited - 0.5) finish(r, null);
  }, 1000);
}

function onDecide(input, req, res) {
  const s = getSession(input, req);
  // Headless runs have no dialog on the computer: do not hang them when nobody is watching.
  const interactive = (req.headers['x-entrypoint'] || 'cli') === 'cli';
  if (!s || !tokens.length || (!interactive && Date.now() - watchSeen() > 120_000)) return res.end('');
  if (s.agent === 'codex') {
    if (s.stop) return hookReply(s.agent, res)({ behavior: 'deny', message: 'Stopped from the watch.' });
    if (Date.now() - watchSeen() > 60_000) return res.end(''); // it would only keep the prompt away
  }
  const tool = input.tool_name;
  trackAgent(s, input.agent_id, input.agent_type);
  const { summary, detail } = describe(tool, input.tool_input);
  const special = tool === 'AskUserQuestion' || tool === 'ExitPlanMode';
  const always = special || s.agent === 'codex' ? null : (input.permission_suggestions || [])
    .find((u) => (u.type === 'addRules' && u.behavior === 'allow') || u.type === 'addDirectories') || null;
  const r = addRequest(s, { tool, input: input.tool_input || {}, agentId: input.agent_id, summary: by(s, input, oneLine(summary, 140)), detail: clip(detail, DETAIL_MAX), always,
    risky: isRisky(tool, input.tool_input || {}, s.cwd, detail), reply: hookReply(s.agent, res) });
  res.on('close', () => finish(r, null));
  if (s.agent === 'codex') giveBackWhenHere(r, !!req.headers['x-remote']);
}

function addRequest(s, more) {
  const r = { id: crypto.randomUUID(), sessionId: s.id, project: s.project, notify: false, created: Date.now(), ...more };
  r.timer = setTimeout(() => { r.notify = true; changed(); }, s.fromWatch ? 0 : NOTIFY_DELAY_MS);
  requests.set(r.id, r);
  changed();
  return r;
}

const MARK = "Sudo O'Clock message";
const wrap = (text) => `[${MARK}] The user dictated or typed this on their smartwatch. ` +
  `It is their next prompt for you: act on it as if typed here, and keep the final reply short enough for a watch.\n\n${text}`;

function onWait(input, req, res, url) {
  const s = getSession(input, req);
  if (!s || s.agent !== 'claude') return res.end('release');
  const id = url.searchParams.get('id');
  if (s.retired.has(id)) return res.end('release');
  if (id !== s.waiterId) { // a newer hook takes over; the old one is told to go
    if (s.waiterId) s.retired.add(s.waiterId);
    s.waiterId = id;
    s.waiter?.('release');
  }
  let timer;
  const done = (text) => {
    clearTimeout(timer);
    if (s.waiter === done) s.waiter = null;
    s.waiterSeen = Date.now();
    if (!res.writableEnded && !res.destroyed) res.end(text);
  };
  s.waiter = done;
  timer = setTimeout(() => done('again'), HOOK_POLL_MS);
  res.on('close', () => { clearTimeout(timer); if (s.waiter === done) s.waiter = null; });
  flush(s);
  changed();
}

function flush(s) {
  if (!s.queue.length || !s.waiter) return;
  const text = s.queue.splice(0).join('\n\n');
  s.retired.add(s.waiterId);
  s.waiterId = null;
  if (s.paused) s.stop = false;
  goesOn(s); s.activity = msg('gotMessage'); s.turnStart ||= Date.now();
  s.waiter('send' + wrap(text));
}

function dropSession(s) {
  withdraw((r) => r.sessionId === s.id);
  s.waiter?.('release');
  clearTimeout(s.failing);
  clearTimeout(s.settling);
  sessions.delete(s.id);
}

setInterval(() => {
  for (const s of [...sessions.values()]) {
    if (!s.pid) continue;
    try { process.kill(s.pid, 0); } catch (e) { if (e.code === 'ESRCH') { dropSession(s); changed(); } }
  }
}, 15_000).unref();

// ---------- watch side ----------
const watchSeen = () => (pollers.size ? Date.now() : lastWatchSeen);
// With the app closed a request exists only once it is worth an alert: until then it may be answered on the computer.
const visible = (quiet) => [...requests.values()].filter((r) => !quiet || r.notify);
const working = (s) => s.status === 'busy' || s.paused || s.agents.size > 0;
const statusOf = (s, quiet) => (visible(quiet).some((r) => r.sessionId === s.id) ? 'waiting' : working(s) ? 'busy' : s.status);

function snapshot(quiet = false, lang = systemLang()) {
  const t = (v) => render(v, lang);
  return {
    rev, seq, host: HOST, agents: [...connected].map((id) => AGENTS[id].name), events: events.map((e) => ({ ...e, text: t(e.text) })),
    sessions: [...sessions.values()].sort((a, b) => b.updated - a.updated).map((s) => ({
      id: s.id, agent: AGENTS[s.agent].name, project: s.project, title: s.title, last: t(s.last), activity: t(s.activity),
      status: statusOf(s, quiet), stopping: s.stop, queued: s.queue.length,
      reachable: s.agent === 'claude' && (!!s.waiter || Date.now() - (s.waiterSeen || 0) < 5000),
      canStop: s.agent === 'claude' || !!s.hooked,
    })),
    requests: visible(quiet).map((r) => ({
      id: r.id, sessionId: r.sessionId, agent: AGENTS[sessions.get(r.sessionId)?.agent || 'claude'].name, project: r.project, tool: r.tool, summary: t(r.summary), detail: t(r.detail),
      notify: r.notify, risky: r.risky, always: r.always ? t(describeRule(r.always)) : '',
      questions: r.tool === 'AskUserQuestion' ? (r.input.questions || []).map((q) => ({
        question: q.question, multi: !!q.multiSelect,
        options: (q.options || []).map((o) => ({ label: o.label, description: o.description || '' })) })) : [],
    })),
  };
}

function longPoll(req, res, url) {
  const quiet = url.searchParams.has('quiet'); // the app is closed, only alerts are on
  const known = Number(url.searchParams.get('rev'));
  let timer;
  const stop = () => { clearTimeout(timer); pollers.delete(poller); };
  const send = () => { stop(); lastWatchSeen = Date.now(); json(res, 200, snapshot(quiet, requestLang(req))); };
  // Batch bursts of tool events, so the watch radio is not woken for each one.
  const poller = { quiet, wake: () => { stop(); timer = setTimeout(send, 150); } };
  if (known > rev || known < (quiet ? quietRev : rev)) return send();
  pollers.add(poller);
  timer = setTimeout(send, quiet ? QUIET_POLL_MS : WATCH_POLL_MS);
  res.on('close', stop);
}

// ---------- agents ----------
let connected = new Set();
let scanning = false;
function checkConnected() {
  connected = new Set(Object.keys(AGENTS).filter(isConnected));
  changed();
  if (connected.has('codex')) refreshCodex();
}

// Hooks have no replay. Reconcile already-open threads on startup and after reconnecting.
// Never synthesize permission requests, replies or notifications from the local inventory.
async function refreshCodex() {
  if (scanning || !connected.has('codex')) return;
  scanning = true;
  const before = connected;
  try {
    const threads = await activeCodex();
    if (connected !== before) return;
    const seen = new Set();
    for (const t of threads) {
      seen.add(t.id);
      const s = sessions.get(t.id) || createSession(t.id, 'codex');
      if (s.agent !== 'codex') continue;
      s.discovered = true;
      s.missed = false;
      s.pid = t.pid;
      setProject(s, t.cwd);
      if (!s.hooked) {
        s.updated = t.updated || s.updated;
        s.title = oneLine(t.title, 90);
        s.status = t.busy ? 'busy' : 'idle';
        s.turnStart = t.busy ? s.turnStart || Date.now() : 0;
      } else if (!s.title && t.title) s.title = oneLine(t.title, 90);
    }
    for (const s of sessions.values()) {
      if (!s.discovered || seen.has(s.id)) continue;
      if (s.missed) dropSession(s);
      else s.missed = true; // allow for a lock being reopened during a resume
    }
    changed();
  } catch { /* lsof or local metadata unavailable: hooks still work */ }
  finally { scanning = false; }
}
setInterval(refreshCodex, Number(process.env.SUDOCLOCK_SCAN_MS || 10_000)).unref();

async function setAgent(id, on) {
  if (!Object.hasOwn(AGENTS, id || '')) return [400, { error: msg('unknownAgent') }];
  if (on && !findAgent(id)) return [404, { error: msg('agentMissing', AGENTS[id].name) }];
  const backup = (on ? connect : disconnect)(id);
  log(on ? 'connected' : 'disconnected', id, backup || '(already so)');
  if (!on) for (const s of [...sessions.values()]) if (s.agent === id) dropSession(s);
  checkConnected();
  return [200, { agents: await listAgents() }];
}

function startSession(b, res) {
  const agent = b.agent || 'claude'; // older apps know only that one
  if (!Object.hasOwn(AGENTS, agent)) return json(res, 400, { error: msg('unknownAgent') });
  if (agent === 'codex') return json(res, 409, { error: msg('codexLocal') });
  const text = String(b.text || '').trim();
  const project = trustedProjects(agent).find((p) => p.path === b.path);
  if (!text || !project) return json(res, 400, { error: msg('badProject') });
  return startClaude(project, text, res);
}

function startClaude(project, text, res) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE(CODE|_CODE|_EFFORT|_PROJECT)/.test(k)));
  const extra = process.env.SUDOCLOCK_CLAUDE_ARGS ? JSON.parse(process.env.SUDOCLOCK_CLAUDE_ARGS) : [];
  // execFile: no shell. "--" keeps dictated text from being read as a flag.
  execFile(...command(findAgent('claude') || 'claude', ['--bg', ...extra, '--', text]), { cwd: project.path, env, timeout: 30_000, windowsHide: true }, (err, out, errOut) => {
    if (err) { log('new session failed', errOut || err.message); return json(res, 500, { error: oneLine(errOut || err.message, 200) }); }
    const short = /claude (?:attach|logs|stop) ([0-9a-f]{8})/.exec(out)?.[1];
    if (short) {
      started.set(short, text);
      for (const s of sessions.values()) if (s.id.startsWith(short)) adopt(s, text);
    }
    json(res, 200, { ok: true });
  });
}
const started = new Map(); // id (Claude Code gives only its start) -> prompt, for sessions born on the watch
const startedText = (s) => s.agent === 'claude' ? started.get(s.id.slice(0, 8)) : undefined;
const adopt = (s, text) => { s.fromWatch = true; s.title = oneLine(text, 90); changed(); };

function sessionAction(b, action) {
  const s = sessions.get(b.sessionId);
  if (!s) return [404, { error: msg('sessionClosed') }];
  return action(s);
}

const promptSession = (b) => sessionAction(b, (s) => {
  const text = String(b.text || '').trim();
  if (!text) return [400, { error: msg('emptyMessage') }];
  if (s.agent === 'codex') return [409, { error: msg('codexLocal') }];
  s.queue.push(text); s.title = oneLine(text, 90); s.fromWatch = true;
  flush(s); changed();
  return [200, { ok: true, queued: s.queue.length > 0 }];
});

const stopSession = (b) => sessionAction(b, (s) => {
  if (s.agent === 'codex' && !s.hooked) return [409, { error: msg('reviewFirst') }];
  const pending = [...requests.values()].filter((r) => r.sessionId === s.id);
  if (pending.length) {
    for (const r of pending) finish(r, { behavior: 'deny', message: 'Stopped from the watch.', interrupt: true });
    if (s.agent === 'codex') s.stop = s.refused = true; // the refusal alone does not end its turn
    else { s.status = 'idle'; s.activity = ''; s.stop = s.agents.size > 0; }
  } else if (working(s)) s.stop = true; // applied at the next tool call
  if (s.agent !== 'codex') s.queue = [];
  changed();
  return [200, { ok: true }];
});

// Pairing by consent: the watch asks, this computer shows a dialog, one click and it is done.
// Both sides derive the number from the certificate, so it differs if someone sits in the middle.
const ASK_SECONDS = 60;
let asking = false;
let askAgainAt = 0; // anyone on the network can ask: do not let them flood the screen
function dialog(message) { // [command, args, how to read its outcome, options], or null when there is no screen to ask on
  const yes = local('connect'), no = local('decline');
  if (process.env.SUDOCLOCK_ASK) return [...command(process.env.SUDOCLOCK_ASK, [message]), (code, out) => (code ? null : out.trim() === yes)];
  if (WIN) return windowsDialog(message, ASK_SECONDS);
  if (process.platform === 'darwin') {
    return ['/usr/bin/osascript', ['-e', `on run {m, okLabel, noLabel}
      beep
      set r to display dialog m with title "Sudo O'Clock" buttons {noLabel, okLabel} default button noLabel with icon note giving up after ${ASK_SECONDS}
      if gave up of r then return "timeout"
      return button returned of r
    end run`, message, yes, no], (code, out) => (code ? null : out.trim() === 'timeout' ? undefined : out.trim() === yes)];
  }
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return null;
  return ['zenity', ['--question', "--title=Sudo O'Clock", `--ok-label=${yes}`, `--cancel-label=${no}`, `--timeout=${ASK_SECONDS}`, `--text=${message}`],
    (code) => (code === 0 ? true : code === 1 ? false : code === 5 ? undefined : null)];
}
function ask(message, res) { // true, false, undefined (no answer) or null (cannot ask)
  const d = dialog(message);
  if (!d) return Promise.resolve(null);
  return new Promise((ok) => {
    const child = execFile(d[0], d[1], d[3] || {}, (err, out) => ok(res.destroyed ? undefined : d[2](err ? err.code ?? 1 : 0, out)));
    res.on('close', () => child.kill()); // the watch gave up: take the dialog away
  });
}
async function pairByConsent(b, res) {
  const nonce = String(b.nonce || '');
  if (!/^[\w-]{16,64}$/.test(nonce)) return [400, { error: msg('updateApp') }];
  if (pairing && Date.now() < pairing.expires) return [501, { error: msg('typeCode') }];
  if (asking) return [429, { error: msg('alreadyAsking') }];
  if (Date.now() < askAgainAt) return [429, { error: msg('waitAMinute') }];
  asking = true;
  try {
    const name = oneLine(String(b.name || '').replace(/[^\p{L}\p{N} ._()-]/gu, ''), 40) || local('watch');
    const n = String(parseInt(sha(`${PIN}:${nonce}`).slice(0, 8), 16) % 1e6).padStart(6, '0');
    const yes = await ask(local('askPair', name, `${n.slice(0, 3)} ${n.slice(3)}`), res);
    if (yes === true) return [200, grant(name)];
    if (yes === null) return [501, { error: msg('runPair') }];
    askAgainAt = Date.now() + (yes === false ? 60_000 : 5_000);
    return [403, { error: msg(yes === false ? 'refused' : 'noAnswer') }];
  } finally { asking = false; }
}

function grant(name) {
  const token = crypto.randomBytes(32).toString('base64url');
  tokens.push({ hash: sha(token), name, at: new Date().toISOString() });
  saveTokens();
  log('paired', name);
  return { token, host: HOST };
}

function pair(b) {
  if (!pairing || Date.now() > pairing.expires) return [403, { error: msg('runPair') }];
  const given = Buffer.from(sha(String(b.code || '')));
  if (!crypto.timingSafeEqual(given, Buffer.from(sha(pairing.code)))) {
    if (--pairing.tries <= 0) pairing = null;
    return [403, { error: msg('wrongCode') }];
  }
  pairing = null;
  return [200, grant(oneLine(b.name, 40) || local('watch'))];
}
const saveTokens = () => fs.writeFileSync(TOKENS, JSON.stringify(tokens, null, 1), { mode: 0o600 });

function authorized(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const h = Buffer.from(sha(m[1]));
  return tokens.some((t) => crypto.timingSafeEqual(h, Buffer.from(t.hash)));
}

// ---------- servers ----------
function json(res, code, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body.error ? { ...body, error: render(body.error, res.lang) } : body));
}
function readBody(req, limit) {
  return new Promise((ok, bad) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { req.destroy(); bad(new Error('too large')); } else chunks.push(c); });
    req.on('end', () => { try { ok(n ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { bad(e); } });
    req.on('error', bad);
  });
}
const safe = (fn) => async (req, res) => {
  res.lang = requestLang(req);
  try { await fn(req, res, new URL(req.url, 'http://x')); }
  catch (e) { log('request error', e.message); json(res, 400, { error: msg('badRequest') }); }
};

const hookServer = http.createServer(safe(async (req, res, url) => {
  const input = await readBody(req, 50e6);
  if (url.pathname === '/hook/event') return res.end(onEvent(input, req));
  if (url.pathname === '/hook/decide') return onDecide(input, req, res);
  if (url.pathname === '/hook/wait') return onWait(input, req, res, url);
  if (url.pathname === '/ctl/status') return json(res, 200, { pid: process.pid, port: PORT, watches: tokens.map((t) => t.name), lastWatchSeen: watchSeen(), ...snapshot() });
  if (url.pathname === '/ctl/pair') {
    pairing = { code: String(crypto.randomInt(0, 1e6)).padStart(6, '0'), expires: Date.now() + 5 * 60_000, tries: 5 };
    return json(res, 200, { code: pairing.code, port: PORT, ips: lanIps() });
  }
  if (url.pathname === '/ctl/agent') return json(res, ...await setAgent(url.searchParams.get('id'), url.searchParams.get('on') === '1'));
  if (url.pathname === '/ctl/unpair') { tokens = []; saveTokens(); return json(res, 200, { ok: true }); }
  if (url.pathname === '/ctl/stop') { res.end('ok'); return shutdown(); }
  json(res, 404, {});
}));
hookServer.requestTimeout = 0;

const lanIps = () => Object.values(os.networkInterfaces()).flat()
  .filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')).map((i) => i.address);

function certificate() {
  const key = path.join(DIR, 'key.pem'), cert = path.join(DIR, 'cert.pem');
  if (!fs.existsSync(key) || !fs.existsSync(cert)) {
    if (WIN) createCertificate(key, cert);
    else execFileSync(process.platform === 'darwin' ? '/usr/bin/openssl' : 'openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-pkeyopt', 'ec_param_enc:named_curve', '-nodes',
      '-sha256', '-days', '3650', '-subj', '/CN=SudoOClock', '-keyout', key, '-out', cert], { stdio: 'pipe' });
    fs.chmodSync(key, 0o600);
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

checkConnected();
const identity = certificate();
const PIN = new crypto.X509Certificate(identity.cert).fingerprint256.replaceAll(':', '').toLowerCase(); // as the watch computes it

const watchServer = https.createServer(identity, safe(async (req, res, url) => {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'POST /pair') {
    const b = await readBody(req, 4096);
    return json(res, ...(b.code ? pair(b) : await pairByConsent(b, res)));
  }
  if (!authorized(req)) return json(res, 401, { error: msg('notPaired') });
  lastWatchSeen = Date.now();
  if (route === 'GET /state') return longPoll(req, res, url);
  if (route === 'GET /projects') return json(res, 200, { projects: trustedProjects(url.searchParams.get('agent') || 'claude') });
  if (route === 'GET /agents') { checkConnected(); return json(res, 200, { agents: await listAgents() }); }
  const b = await readBody(req, 65536);
  if (route === 'POST /answer') return json(res, ...answerRequest(b));
  if (route === 'POST /prompt') return json(res, ...await promptSession(b));
  if (route === 'POST /agents') return json(res, ...await setAgent(b.id, b.on === true));
  if (route === 'POST /stop') return json(res, ...stopSession(b));
  if (route === 'POST /new') return startSession(b, res);
  json(res, 404, { error: msg('notFound') });
}));

let mdns;
function shutdown() {
  mdns?.kill();
  try { fs.unlinkSync(SOCK); } catch {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

watchServer.on('error', (e) => { log('cannot listen', e.message); process.exit(1); });
watchServer.listen(PORT, () => {
  // The port is ours, so no other bridge is alive and a leftover socket is stale.
  try { fs.unlinkSync(SOCK); } catch {}
  process.umask(0o077);
  hookServer.listen(SOCK, () => log(`ready on ${lanIps().join(', ')} port ${PORT}`));
  if (!process.env.SUDOCLOCK_NO_MDNS) {
    // The id lets a paired watch find this computer again when its address changes.
    const id = `id=${PIN.slice(0, 16)}`;
    mdns = WIN ? announce(HOST, os.hostname(), PORT, PIN.slice(0, 16)) : process.platform === 'darwin'
      ? spawn('/usr/bin/dns-sd', ['-R', HOST, '_sudoclock._tcp', 'local', String(PORT), id], { stdio: 'ignore' })
      : spawn('avahi-publish', ['-s', HOST, '_sudoclock._tcp', String(PORT), id], { stdio: 'ignore' });
    mdns.on('error', (e) => log('mdns', e.message));
  }
});
