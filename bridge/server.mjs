// Sudo O'Clock bridge: Claude Code hooks <-> watch. No dependencies, no cloud.
//  - hooks talk to a unix socket (only this user can open it)
//  - the watch talks HTTPS on the local network, with a pairing token and a pinned certificate
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { isMsg, local, msg, render, requestLang, systemLang } from './text.mjs';

const DIR = process.env.CLAUDEWATCH_HOME || path.join(os.homedir(), '.claudewatch');
const PORT = Number(process.env.CLAUDEWATCH_PORT || 8787);
const SOCK = path.join(DIR, 'hook.sock');
const TOKENS = path.join(DIR, 'tokens.json');
const HOST = os.hostname().split('.')[0];
const HOOK_POLL_MS = 50_000;
const WATCH_POLL_MS = 25_000;
const QUIET_POLL_MS = 240_000; // app closed: the watch sleeps between one answer and the next
const NOTIFY_DELAY_MS = Number(process.env.CLAUDEWATCH_NOTIFY_DELAY || 4000); // time to answer on the Mac first
const DETAIL_MAX = 2500;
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
  events.push({ seq: ++seq, type, sessionId: s.id, project: s.project, text: clip(text, 600) });
  events = events.slice(-20);
}

function getSession(input, req) {
  const id = input.session_id;
  if (!id) return null;
  let s = sessions.get(id);
  if (!s) {
    s = { id, status: 'idle', title: '', last: '', activity: '', updated: Date.now(),
      queue: [], stop: false, turnStart: 0, fromWatch: false, waiter: null, waiterId: null, retired: new Set() };
    sessions.set(id, s);
    const text = started.get(id.slice(0, 8));
    if (text) adopt(s, text);
  }
  if (!s.cwd) { // Claude may have moved to a subfolder since: prefer where the session was opened
    s.cwd = Buffer.from(req?.headers['x-project'] || '', 'latin1').toString('utf8') || input.cwd;
    if (s.cwd) s.project = path.basename(s.cwd) || '/';
  }
  s.project ||= 'Claude';
  const pid = Number(req?.headers['x-claude-pid']);
  if (pid > 1) s.pid = pid;
  s.updated = Date.now();
  return s;
}

// ---------- pending requests ----------
function finish(r, body) {
  if (!requests.delete(r.id)) return;
  clearTimeout(r.timer);
  if (!r.res.writableEnded && !r.res.destroyed) r.res.end(body ? JSON.stringify(body) : '');
  changed();
}
const withdraw = (pred) => { for (const r of [...requests.values()]) if (pred(r)) finish(r, null); };

const decision = (d) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: d } });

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
    case 'AskUserQuestion': return { summary: i.questions?.[0]?.question || msg('question'), detail: '' };
    default: return { summary: tool, detail: JSON.stringify(i, null, 1) };
  }
}

// Low risk: reading, and editing ordinary files inside the project. Everything else needs a second
// confirmation on the watch, including any text too long to be shown there in full.
const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebSearch']);
const EDITS = new Set(['Edit', 'Write', 'NotebookEdit']);
function realPath(p) { // resolves links even when the file does not exist yet
  try { return fs.realpathSync(p); } catch {
    const up = path.dirname(p);
    return up === p ? p : path.join(realPath(up), path.basename(p));
  }
}
function isRisky(tool, input, cwd, detail) {
  if (tool === 'AskUserQuestion' || READ_ONLY.has(tool)) return false;
  if (!EDITS.has(tool) || detail.length > DETAIL_MAX || !cwd) return true;
  const file = input.file_path || input.notebook_path;
  if (!file) return true;
  const root = realPath(cwd), home = realPath(os.homedir());
  const rel = path.relative(root, realPath(path.resolve(cwd, file)));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true; // outside the project
  if (!path.relative(root, home).startsWith('..')) return true; // "project" is the home folder or above
  return rel.split(path.sep).some((part) => part.startsWith('.')); // .git, .claude, .env and similar
}

const describeRule = (u) => u.type === 'addDirectories'
  ? msg('accessTo', (u.directories || []).join(', '))
  : (u.rules || []).map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ');

function answerRequest(b) {
  const r = requests.get(b.id);
  if (!r) return [410, { error: msg('handled') }];
  if (b.behavior === 'deny') {
    finish(r, decision({ behavior: 'deny', message: b.message ? `The user denied this from their watch and said: ${b.message}` : 'The user denied this from their watch.' }));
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
  finish(r, decision(d));
  return [200, { ok: true }];
}

// ---------- hook side ----------
function onEvent(input, req) {
  const s = getSession(input, req);
  if (!s) return '';
  const mine = (r) => r.sessionId === s.id;
  switch (input.hook_event_name) {
    case 'SessionStart': break;
    case 'UserPromptSubmit': {
      const p = String(input.prompt || '');
      if (p && !p.startsWith('<') && !p.includes(MARK)) {
        s.fromWatch = p.trim() === started.get(s.id.slice(0, 8));
        s.title = oneLine(p, 90);
      }
      s.status = 'busy'; s.activity = msg('thinking'); s.turnStart = Date.now(); s.stop = false;
      withdraw(mine);
      break;
    }
    case 'PreToolUse':
      if (s.status !== 'busy') { s.status = 'busy'; s.turnStart = Date.now(); }
      s.activity = oneLine(describe(input.tool_name, input.tool_input).summary, 90);
      break;
    case 'PostToolUse': case 'PostToolUseFailure': {
      // Answered on the computer: Claude Code leaves our hook running, so withdraw it ourselves.
      const same = JSON.stringify(input.tool_input);
      withdraw((r) => mine(r) && r.tool === input.tool_name &&
        (r.tool === 'AskUserQuestion' || r.tool === 'ExitPlanMode' || JSON.stringify(r.input) === same));
      break;
    }
    case 'Stop': case 'StopFailure': case 'Interrupt': {
      const long = s.turnStart && Date.now() - s.turnStart > LONG_TURN_MS;
      const failed = input.hook_event_name === 'StopFailure';
      withdraw(mine);
      s.status = 'idle'; s.activity = ''; s.stop = false;
      if (input.last_assistant_message) s.last = clip(plain(input.last_assistant_message), 3000);
      if (failed) s.last = clip(input.last_assistant_message || msg('failed', input.error || 'API'), 3000);
      if (input.hook_event_name !== 'Interrupt' && (long || s.fromWatch) && !s.queue.length) {
        pushEvent(failed ? 'error' : 'done', s, s.last);
      }
      s.turnStart = 0;
      break;
    }
    case 'SessionEnd': dropSession(s); break;
  }
  changed();
  if (s.stop && ['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(input.hook_event_name)) {
    s.stop = false; s.status = 'idle'; s.activity = ''; s.last = msg('stopped');
    changed();
    return JSON.stringify({ continue: false, stopReason: local('stopReason') });
  }
  return '';
}

function onDecide(input, req, res) {
  const s = getSession(input, req);
  // Headless runs have no dialog on the computer: do not hang them when nobody is watching.
  const interactive = (req.headers['x-entrypoint'] || 'cli') === 'cli';
  if (!s || !tokens.length || (!interactive && Date.now() - watchSeen() > 120_000)) return res.end('');
  const tool = input.tool_name;
  const { summary, detail } = describe(tool, input.tool_input);
  const special = tool === 'AskUserQuestion' || tool === 'ExitPlanMode';
  const always = special ? null : (input.permission_suggestions || [])
    .find((u) => (u.type === 'addRules' && u.behavior === 'allow') || u.type === 'addDirectories') || null;
  const r = { id: crypto.randomUUID(), sessionId: s.id, project: s.project, tool, input: input.tool_input || {},
    summary: oneLine(summary, 140), detail: clip(detail, DETAIL_MAX), always,
    risky: isRisky(tool, input.tool_input || {}, s.cwd, detail), notify: false, created: Date.now(), res };
  r.timer = setTimeout(() => { r.notify = true; changed(); }, s.fromWatch ? 0 : NOTIFY_DELAY_MS);
  requests.set(r.id, r);
  res.on('close', () => finish(r, null));
  changed();
}

const MARK = "Sudo O'Clock message";
const wrap = (text) => `[${MARK}] The user dictated or typed this on their smartwatch. ` +
  `It is their next prompt for you: act on it as if typed here, and keep the final reply short enough for a watch.\n\n${text}`;

function onWait(input, req, res, url) {
  const s = getSession(input, req);
  if (!s) return res.end('release');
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
  s.status = 'busy'; s.activity = msg('gotMessage'); s.turnStart ||= Date.now();
  s.waiter('send' + wrap(text));
}

function dropSession(s) {
  withdraw((r) => r.sessionId === s.id);
  s.waiter?.('release');
  sessions.delete(s.id);
}

setInterval(() => {
  for (const s of [...sessions.values()]) {
    if (!s.pid) continue;
    try { process.kill(s.pid, 0); } catch (e) { if (e.code === 'ESRCH') { dropSession(s); changed(); } }
  }
}, 15_000).unref();

// ---------- watch side ----------
function trustedProjects() {
  // Only folders already trusted in Claude Code, most recently used first.
  try {
    const conf = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    const known = conf.projects || {};
    const trusted = (p) => known[p]?.hasTrustDialogAccepted || (path.dirname(p) !== p && trusted(path.dirname(p)));
    return Object.keys(known)
      .filter((p) => p !== os.homedir() && !p.includes('/.claude/worktrees/') && trusted(p))
      .map((p) => {
        const t = path.join(os.homedir(), '.claude/projects', p.replace(/[^a-zA-Z0-9]/g, '-'));
        let used = 0; try { fs.statSync(p); used = fs.statSync(t).mtimeMs; } catch { }
        return { path: p, name: path.basename(p), used };
      })
      .filter((p) => p.used).sort((a, b) => b.used - a.used).slice(0, 15)
      .map(({ path: p, name }) => ({ path: p, name }));
  } catch { return []; }
}

const watchSeen = () => (pollers.size ? Date.now() : lastWatchSeen);
// With the app closed a request exists only once it is worth an alert: until then it may be answered on the computer.
const visible = (quiet) => [...requests.values()].filter((r) => !quiet || r.notify);
const statusOf = (s, quiet) => (visible(quiet).some((r) => r.sessionId === s.id) ? 'waiting' : s.status);

function snapshot(quiet = false, lang = systemLang()) {
  const t = (v) => render(v, lang);
  return {
    rev, seq, host: HOST, events: events.map((e) => ({ ...e, text: t(e.text) })),
    sessions: [...sessions.values()].sort((a, b) => b.updated - a.updated).map((s) => ({
      id: s.id, project: s.project, title: s.title, last: t(s.last), activity: t(s.activity),
      status: statusOf(s, quiet), stopping: s.stop, queued: s.queue.length,
      reachable: !!s.waiter || Date.now() - (s.waiterSeen || 0) < 5000,
    })),
    requests: visible(quiet).map((r) => ({
      id: r.id, sessionId: r.sessionId, project: r.project, tool: r.tool, summary: t(r.summary), detail: t(r.detail),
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

function findClaude() {
  const own = path.join(os.homedir(), '.local/bin/claude');
  return process.env.CLAUDEWATCH_CLAUDE || (fs.existsSync(own) ? own : 'claude');
}

function startSession(b, res) {
  const text = String(b.text || '').trim();
  const project = trustedProjects().find((p) => p.path === b.path);
  if (!text || !project) return json(res, 400, { error: msg('badProject') });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^CLAUDE(CODE|_CODE|_EFFORT|_PROJECT)/.test(k)));
  const extra = process.env.CLAUDEWATCH_CLAUDE_ARGS ? JSON.parse(process.env.CLAUDEWATCH_CLAUDE_ARGS) : [];
  // execFile: no shell. "--" keeps dictated text from being read as a flag.
  execFile(findClaude(), ['--bg', ...extra, '--', text], { cwd: project.path, env, timeout: 30_000 }, (err, out, errOut) => {
    if (err) { log('new session failed', errOut || err.message); return json(res, 500, { error: oneLine(errOut || err.message, 200) }); }
    const short = /claude (?:attach|logs|stop) ([0-9a-f]{8})/.exec(out)?.[1];
    if (short) {
      started.set(short, text);
      for (const s of sessions.values()) if (s.id.startsWith(short)) adopt(s, text);
    }
    json(res, 200, { ok: true });
  });
}
const started = new Map(); // short id -> prompt, for sessions born on the watch
const adopt = (s, text) => { s.fromWatch = true; s.title = oneLine(text, 90); changed(); };

function sessionAction(b, action) {
  const s = sessions.get(b.sessionId);
  if (!s) return [404, { error: msg('sessionClosed') }];
  return action(s);
}

const promptSession = (b) => sessionAction(b, (s) => {
  const text = String(b.text || '').trim();
  if (!text) return [400, { error: msg('emptyMessage') }];
  s.queue.push(text); s.title = oneLine(text, 90); s.fromWatch = true;
  flush(s); changed();
  return [200, { ok: true, queued: s.queue.length > 0 }];
});

const stopSession = (b) => sessionAction(b, (s) => {
  const pending = [...requests.values()].filter((r) => r.sessionId === s.id);
  if (pending.length) {
    for (const r of pending) finish(r, decision({ behavior: 'deny', message: 'Stopped from the watch.', interrupt: true }));
    s.status = 'idle'; s.activity = '';
  } else if (s.status === 'busy') s.stop = true; // applied at the next tool call
  s.queue = [];
  changed();
  return [200, { ok: true }];
});

// Pairing by consent: the watch asks, this computer shows a dialog, one click and it is done.
// Both sides derive the number from the certificate, so it differs if someone sits in the middle.
const ASK_SECONDS = 60;
let asking = false;
let askAgainAt = 0; // anyone on the network can ask: do not let them flood the screen
function dialog(message) { // [command, args, how to read its outcome], or null when there is no screen to ask on
  const yes = local('connect'), no = local('decline');
  if (process.env.CLAUDEWATCH_ASK) return [process.env.CLAUDEWATCH_ASK, [message], (code, out) => (code ? null : out.trim() === yes)];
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
    const child = execFile(d[0], d[1], (err, out) => ok(res.destroyed ? undefined : d[2](err ? err.code ?? 1 : 0, out)));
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
    execFileSync(process.platform === 'darwin' ? '/usr/bin/openssl' : 'openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-pkeyopt', 'ec_param_enc:named_curve', '-nodes',
      '-sha256', '-days', '3650', '-subj', '/CN=ClaudeWatch', '-keyout', key, '-out', cert], { stdio: 'pipe' });
    fs.chmodSync(key, 0o600);
  }
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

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
  if (route === 'GET /projects') return json(res, 200, { projects: trustedProjects() });
  const b = await readBody(req, 65536);
  if (route === 'POST /answer') return json(res, ...answerRequest(b));
  if (route === 'POST /prompt') return json(res, ...promptSession(b));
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
  if (!process.env.CLAUDEWATCH_NO_MDNS) {
    // The id lets a paired watch find this computer again when its address changes.
    const id = `id=${PIN.slice(0, 16)}`;
    mdns = process.platform === 'darwin'
      ? spawn('/usr/bin/dns-sd', ['-R', HOST, '_claudewatch._tcp', 'local', String(PORT), id], { stdio: 'ignore' })
      : spawn('avahi-publish', ['-s', HOST, '_claudewatch._tcp', String(PORT), id], { stdio: 'ignore' });
    mdns.on('error', (e) => log('mdns', e.message));
  }
});
