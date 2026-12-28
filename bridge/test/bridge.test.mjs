// node --test bridge/test/*.mjs   — runs a private bridge in a temp dir, never touches ~/.claude
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AGENTS, withOurs, withoutOurs } from '../agents.mjs';
import { DatabaseSync } from 'node:sqlite';
import { openThreads } from '../codex.mjs';
import { LANGUAGES } from '../text.mjs';

const WIN = process.platform === 'win32';
const BR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sudoclock-')));
const env = { ...process.env, SUDOCLOCK_HOME: HOME, SUDOCLOCK_PORT: '18787', SUDOCLOCK_NO_MDNS: '1', SUDOCLOCK_LANG: 'en',
  SUDOCLOCK_SETTINGS: path.join(HOME, 'settings.json'), SUDOCLOCK_NOTIFY_DELAY: '500', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PROJECT_DIR: '' };
env.CODEX_HOME = path.join(HOME, 'codex'); // never the real one
env.SUDOCLOCK_CODEX = path.join(HOME, 'codex.mjs'); // stands in for Codex
env.SUDOCLOCK_IDLE = path.join(HOME, 'idle.mjs'); // stands in for the mouse and keyboard
env.SUDOCLOCK_FAILED = '300';
env.SUDOCLOCK_SETTLE = '300';
fs.mkdirSync(path.join(HOME, 'codex'));
fs.mkdirSync(path.join(HOME, 'project'));
env.OPENAI_API_KEY = env.CODEX_API_KEY = 'test-only';
env.SUDOCLOCK_SCAN_MS = '100';
env.PATH = HOME + path.delimiter + env.PATH;
const inventory = path.join(HOME, 'open-files');
fs.writeFileSync(inventory, '');
fs.writeFileSync(path.join(HOME, 'lsof'), `#!/bin/sh\ncat "${inventory}"\n`, { mode: 0o755 });
fs.writeFileSync(env.SUDOCLOCK_IDLE, `#!/usr/bin/env node\nimport fs from 'node:fs';\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(path.join(HOME, 'idle'))}));\n`, { mode: 0o755 });
fs.copyFileSync(path.join(BR, 'test/fake/codex.mjs'), env.SUDOCLOCK_CODEX);
fs.chmodSync(env.SUDOCLOCK_CODEX, 0o755);
env.SUDOCLOCK_ASK = path.join(HOME, 'ask.mjs'); // stands in for the dialog on the screen
fs.writeFileSync(env.SUDOCLOCK_ASK, `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(path.join(HOME, 'asked'))}, process.argv[2]);\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(path.join(HOME, 'reply'))}));\n`, { mode: 0o755 });
const SID = 'aaaaaaaa-1';
let token;

const api = (method, p, body, tok = token, lang = '') => new Promise((ok, bad) => {
  const r = https.request({ host: '127.0.0.1', port: 18787, path: p, method, rejectUnauthorized: false, agent: false,
    headers: { ...(tok && { Authorization: `Bearer ${tok}` }), ...(lang && { 'Accept-Language': lang }) } }, (res) => {
    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok({ code: res.statusCode, body: JSON.parse(d) }));
  });
  r.on('error', bad); r.end(body && JSON.stringify(body));
});
const runHook = (args, env) => (WIN ? spawn(process.execPath, [path.join(BR, 'hook.mjs'), ...args], { env }) : spawn(path.join(BR, 'hook.sh'), args, { env }));
function hook(mode, input, agent) {
  const c = runHook(agent ? [mode, agent] : [mode], env);
  let out = '', err = '';
  c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d));
  c.stdin.end(JSON.stringify({ session_id: SID, cwd: '/x/demo', ...input }));
  return new Promise((ok) => c.on('close', (code) => ok({ code, out, err })));
}
const cli = (...a) => execFileSync(process.execPath, [path.join(BR, 'cli.mjs'), ...a], { env, encoding: 'utf8' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = async () => (await api('GET', '/state?rev=0')).body;
const ask = (tool_name, tool_input, more) => hook('decide', { hook_event_name: 'PermissionRequest', tool_name, tool_input, ...more });
async function until(pred) { // wait for the bridge to reach a state
  for (let i = 0; i < 100; i++) { const s = await state(); if (pred(s)) return s; await sleep(30); }
  assert.fail('state never reached');
}
const oneRequest = async () => (await until((s) => s.requests.length === 1)).requests[0];

test.before(() => cli('start'));
test.after(() => { cli('stop'); fs.rmSync(HOME, { recursive: true }); });

test('pairing: needs the code, locks after 5 tries, works once', async () => {
  assert.equal((await api('GET', '/state', null, 'nope')).code, 401);
  assert.equal((await api('POST', '/pair', { code: '000000' })).code, 403);
  const read = () => /(\d{3}) (\d{3})/.exec(cli('pair')).slice(1).join('');
  let code = read();
  const wrong = code === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i++) assert.equal((await api('POST', '/pair', { code: wrong })).code, 403);
  assert.equal((await api('POST', '/pair', { code })).code, 403);
  code = read();
  const ok = await api('POST', '/pair', { code, name: 'test' });
  assert.equal(ok.code, 200);
  token = ok.body.token;
  assert.equal((await api('POST', '/pair', { code })).code, 403);
  assert.ok(!fs.readFileSync(path.join(HOME, 'tokens.json'), 'utf8').includes(token), 'token is not stored in clear');
});

test('pairing by consent: one click, same number on both sides, a refusal blocks new requests', async () => {
  const nonce = 'n0nce-n0nce-n0nce', body = { nonce, name: 'Galaxy <b>"Watch"</b>' };
  const reply = (t) => fs.writeFileSync(path.join(HOME, 'reply'), t);
  assert.equal((await api('POST', '/pair', { name: 'x' })).code, 400);
  cli('pair');
  assert.equal((await api('POST', '/pair', body)).code, 501, 'a code on the screen wins');
  cli('unpair'); cli('stop'); cli('start');
  reply('Connect');
  const ok = await api('POST', '/pair', body);
  assert.equal(ok.code, 200);
  token = ok.body.token;
  assert.equal((await api('GET', '/state?rev=0')).code, 200);
  const pin = new crypto.X509Certificate(fs.readFileSync(path.join(HOME, 'cert.pem'))).fingerprint256.replaceAll(':', '').toLowerCase();
  const n = String(parseInt(crypto.createHash('sha256').update(`${pin}:${nonce}`).digest('hex').slice(0, 8), 16) % 1e6).padStart(6, '0');
  const asked = fs.readFileSync(path.join(HOME, 'asked'), 'utf8');
  assert.ok(asked.includes(`${n.slice(0, 3)} ${n.slice(3)}`));
  assert.ok(!/[<>"]/.test(asked));
  reply('Decline');
  assert.equal((await api('POST', '/pair', body)).code, 403);
  reply('Connect');
  assert.equal((await api('POST', '/pair', body)).code, 429);
});

test('allow and deny reach Claude Code; notify flips after the delay', async () => {
  const p = ask('Bash', { command: 'npm test' });
  const r = await oneRequest();
  assert.equal(r.detail, 'npm test');
  assert.equal(r.notify, false);
  assert.equal((await state()).sessions[0].status, 'waiting');
  await until((s) => s.requests[0].notify);
  assert.equal((await api('POST', '/answer', { id: r.id, behavior: 'allow' })).code, 428, 'a command needs the second step');
  assert.equal((await api('POST', '/answer', { id: r.id, behavior: 'allow', confirmed: true })).code, 200);
  assert.equal(JSON.parse((await p).out).hookSpecificOutput.decision.behavior, 'allow');
  assert.equal((await api('POST', '/answer', { id: r.id, behavior: 'allow' })).code, 410);
  const q = ask('Bash', { command: 'rm x' });
  await api('POST', '/answer', { id: (await oneRequest()).id, behavior: 'deny', message: 'no' });
  assert.equal(JSON.parse((await q).out).hookSpecificOutput.decision.behavior, 'deny');
});

test('"always" returns only the suggested rule', async () => {
  const rule = { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], destination: 'localSettings' };
  const p = ask('Bash', { command: 'ls' }, { permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits' }, rule] });
  const r = await oneRequest();
  assert.equal(r.always, 'Bash(ls)');
  await api('POST', '/answer', { id: r.id, behavior: 'allow', always: true, confirmed: true });
  assert.deepEqual(JSON.parse((await p).out).hookSpecificOutput.decision.updatedPermissions, [rule]);
});

test('only reads and plain edits inside the project skip the second step', async () => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.sudoclock-test-'));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd);
  fs.symlinkSync(HOME, path.join(cwd, 'link'), 'junction'); // the kind counts only on Windows, where links need special rights
  const cases = [
    ['Read', { file_path: '/etc/hosts' }, false],
    ['Edit', { file_path: `${cwd}/src/new/a.js`, old_string: 'a', new_string: 'b' }, false],
    ['Write', { file_path: `${cwd}/a.js`, content: 'x'.repeat(5000) }, true],
    ['Write', { file_path: `${cwd}/../b.js`, content: 'x' }, true],
    ['Write', { file_path: `${cwd}/link/hosts`, content: 'x' }, true],
    ['Write', { file_path: `${cwd}/.git/hooks/pre-commit`, content: 'x' }, true],
    ['Bash', { command: 'ls' }, true],
    ['mcp__x__send', {}, true],
  ];
  try {
    for (const [tool, input, risky] of cases) {
      const p = ask(tool, input, { session_id: 'bbbbbbbb-1', cwd });
      const r = await oneRequest();
      assert.equal(r.risky, risky, `${tool} ${JSON.stringify(input).slice(0, 80)}`);
      await api('POST', '/answer', { id: r.id, behavior: 'deny' });
      await p;
    }
    const p = ask('Write', { file_path: path.join(os.homedir(), 'x.txt'), content: 'x' }, { session_id: 'cccccccc-1', cwd: os.homedir() });
    const r = await oneRequest();
    assert.equal(r.risky, true, 'home folder as project');
    await api('POST', '/answer', { id: r.id, behavior: 'deny' });
    await p;
  } finally { fs.rmSync(root, { recursive: true }); }
  for (const id of ['bbbbbbbb-1', 'cccccccc-1']) await hook('event', { session_id: id, hook_event_name: 'SessionEnd' });
});

test('answering on the Mac withdraws only that request', async () => {
  const a = ask('Bash', { command: 'one' }), b = ask('Bash', { command: 'two' });
  await until((s) => s.requests.length === 2);
  await hook('event', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'one' } });
  assert.equal((await a).out, '');
  assert.deepEqual((await state()).requests.map((r) => r.detail), ['two']);
  await hook('event', { hook_event_name: 'Stop', last_assistant_message: 'ok' });
  assert.equal((await b).out, '');
});

test('questions need every answer', async () => {
  const input = { questions: [{ question: 'Quale?', header: 'h', options: [{ label: 'A' }, { label: 'B' }] }] };
  const p = ask('AskUserQuestion', input);
  const r = await oneRequest();
  assert.equal((await api('POST', '/answer', { id: r.id, behavior: 'allow', answers: {} })).code, 400);
  await api('POST', '/answer', { id: r.id, behavior: 'allow', answers: { 'Quale?': 'B' } });
  assert.deepEqual(JSON.parse((await p).out).hookSpecificOutput.decision.updatedInput, { ...input, answers: { 'Quale?': 'B' } });
});

test('a message wakes the newest waiter; a queued one is delivered later', async () => {
  const old = hook('wait', { hook_event_name: 'SessionStart' });
  await until((s) => s.sessions[0].reachable);
  const cur = hook('wait', { hook_event_name: 'Stop' });
  assert.equal((await old).code, 0);
  await api('POST', '/prompt', { sessionId: SID, text: 'ciao "è" $HOME' });
  const r = await cur;
  assert.equal(r.code, 2);
  assert.match(r.err, /ciao "è" \$HOME/);
  assert.equal((await api('POST', '/prompt', { sessionId: SID, text: 'dopo' })).body.queued, true);
  const late = await hook('wait', { hook_event_name: 'Stop' });
  assert.equal(late.code, 2);
  assert.match(late.err, /dopo/);
});

test('claude -p is not kept waiting for a message', async () => {
  const c = runHook(['wait'], { ...env, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' });
  c.stdin.end(JSON.stringify({ session_id: 'headless-1', hook_event_name: 'SessionStart' }));
  assert.equal(await new Promise((r) => c.on('close', r)), 0);
  assert.ok((await state()).sessions.every((s) => s.id !== 'headless-1'));
});

test('stop is applied at the next tool call, once', async () => {
  const tool = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'x' } };
  await hook('event', { hook_event_name: 'UserPromptSubmit', prompt: 'lavora' });
  await api('POST', '/stop', { sessionId: SID });
  assert.equal(JSON.parse((await hook('event', tool)).out).continue, false);
  assert.equal((await hook('event', tool)).out, '');
});

test('the project is the folder where the session was opened, even after a cd', async () => {
  const c = runHook(['event'], { ...env, CLAUDE_PROJECT_DIR: '/x/Città' });
  c.stdin.end(JSON.stringify({ session_id: 'dddddddd-1', cwd: '/x/Città/sub', hook_event_name: 'PostToolUse' }));
  await new Promise((r) => c.on('close', r));
  assert.equal((await state()).sessions.find((s) => s.id === 'dddddddd-1').project, 'Città');
  await hook('event', { session_id: 'dddddddd-1', hook_event_name: 'SessionEnd' });
});

test('with the app closed the watch is woken only by what it shows', async () => {
  const tool = (command) => hook('event', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
  const wakes = async (rev, quiet) => { // starts a poll, tells whether it was answered and with what
    const w = { body: null };
    w.done = api('GET', `/state?rev=${rev}${quiet ? '&quiet=1' : ''}`).then((r) => (w.body = r.body));
    await sleep(100);
    return w;
  };
  await tool('one');
  const { rev } = await state();
  const open = await wakes(rev, false), closed = await wakes(rev, true);
  await tool('one');
  await sleep(400);
  assert.equal(open.body, null, 'same state, no wake-up');
  await tool('two');
  assert.equal((await open.done).sessions[0].activity, 'two');
  const brief = ask('Bash', { command: 'answered on the Mac at once' });
  await oneRequest();
  await hook('event', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'answered on the Mac at once' } });
  await brief;
  await sleep(700);
  assert.equal(closed.body, null, 'tool calls and requests already answered stay on the Mac');
  const p = ask('Bash', { command: 'three' });
  const alert = await closed.done;
  assert.equal(alert.requests[0].notify, true);
  assert.equal(alert.sessions[0].status, 'waiting');
  const after = await wakes(alert.rev, true);
  await api('POST', '/answer', { id: alert.requests[0].id, behavior: 'deny' });
  await p;
  assert.deepEqual((await after.done).requests, [], 'the alert is taken away');
  const idle = await wakes((await state()).rev, true);
  await hook('event', { hook_event_name: 'Stop', last_assistant_message: 'ok' });
  assert.equal((await idle.done).sessions[0].status, 'idle');
  assert.equal((await api('GET', '/state?rev=5&quiet=1')).code, 200, 'an old number is answered at once');
});

test('new session refuses folders that are not trusted', async () => {
  assert.equal((await api('POST', '/new', { path: '/etc', text: 'x' })).code, 400);
});

test('settings: other hooks survive install and uninstall', () => {
  const other = { Stop: [{ hooks: [{ type: 'command', command: 'altro' }] }], PreCompact: [{ matcher: 'auto', hooks: [{ type: 'command', command: 'b' }] }] };
  for (const id of Object.keys(AGENTS)) {
    const merged = withOurs(id, other, "/it's here/s.sh");
    assert.deepEqual(merged.Stop[0], other.Stop[0], 'ours go last: Codex ties the trust of the others to their position');
    assert.deepEqual(withOurs(id, merged, "/it's here/s.sh"), merged, 'twice is the same as once');
    assert.deepEqual(withoutOurs(merged, "/it's here/s.sh"), other);
  }
});

test('the watch gets its own language, the computer keeps the system one', async () => {
  const inLang = async (lang) => (await api('GET', '/state?rev=0', null, token, lang)).body;
  await hook('event', { hook_event_name: 'UserPromptSubmit', prompt: 'x' });
  assert.equal((await inLang('it')).sessions[0].activity, 'Sta pensando…');
  assert.equal((await inLang('en')).sessions[0].activity, 'Thinking…');
  assert.equal((await inLang('fr')).sessions[0].activity, 'Thinking…');
  assert.equal((await inLang('')).sessions[0].activity, 'Thinking…', 'no language sent: the system one');
  const p = ask('Write', { file_path: '/x/demo/a.js', content: 'x'.repeat(5000) });
  const r = await oneRequest();
  assert.equal(r.summary, 'Write a.js');
  assert.match(r.detail, /characters, see the computer\]$/);
  const it = (await inLang('it')).requests[0];
  assert.equal(it.summary, 'Scrive a.js');
  assert.match(it.detail, /caratteri, vedi sul computer\]$/);
  assert.equal((await api('POST', '/answer', { id: 'x' }, token, 'it')).body.error, 'Già gestita sul computer');
  assert.equal((await api('POST', '/answer', { id: 'x' }, token, 'en')).body.error, 'Already handled on the computer');
  await api('POST', '/answer', { id: r.id, behavior: 'deny' });
  await p;
  await hook('event', { hook_event_name: 'StopFailure', error: 'overloaded' });
  assert.equal((await inLang('it')).sessions[0].last, 'Errore: overloaded');
  assert.equal((await inLang('en')).sessions[0].last, 'Error: overloaded');
});

test('both languages have the same texts, and the code uses only those', () => {
  const { en, it } = LANGUAGES;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(it).sort());
  for (const k of Object.keys(en)) assert.equal(typeof en[k] === 'function' && en[k].length, typeof it[k] === 'function' && it[k].length, k);
  for (const f of ['server.mjs', 'cli.mjs', 'agents.mjs']) {
    for (const [, k] of fs.readFileSync(path.join(BR, f), 'utf8').matchAll(/\b(?:msg|local)\('(\w+)'/g)) assert.ok(k in en, `${f}: ${k}`);
  }
});

test('install copies every file the bridge needs', () => {
  const home = path.join(HOME, 'installed');
  const e = { ...env, SUDOCLOCK_HOME: home, SUDOCLOCK_PORT: '18788', SUDOCLOCK_SETTINGS: path.join(home, 'settings.json') };
  const run = (cmd) => execFileSync(process.execPath, [path.join(BR, 'cli.mjs'), cmd], { env: e, encoding: 'utf8' });
  try {
    assert.match(run('install'), /Bridge running/);
    assert.match(execFileSync(process.execPath, [path.join(home, 'app/cli.mjs'), 'status'], { env: e, encoding: 'utf8' }), /port 18788/);
    run('stop');
    execFileSync(process.execPath, [path.join(home, 'app/cli.mjs'), 'start'], { env: e }); // from the copy, as the hooks do
  } finally { run('stop'); }
});

test('subagents: the session is done only when they are, and each request says who asks', async () => {
  const id = 'ffffffff-1', sub = { agent_id: 'a1', agent_type: 'Explore' };
  const ev = (hook_event_name, more) => hook('event', { session_id: id, hook_event_name, ...more });
  const now = async () => (await state()).sessions.find((s) => s.id === id);
  const done = async () => (await state()).events.filter((e) => e.sessionId === id && e.type === 'done').length;
  const bash = (command, more) => ({ tool_name: 'Bash', tool_input: { command }, ...more });
  const paused = { last_assistant_message: 'waiting for it', background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', agent_type: 'Explore' }, { id: 'b', type: 'shell', status: 'running' }] };
  await ev('UserPromptSubmit', { prompt: 'go' });
  await ev('SubagentStart', sub);
  await ev('PreToolUse', bash('grep x', sub));
  assert.equal((await now()).activity, 'Explore: grep x');
  await ev('Stop', paused);
  assert.deepEqual([(await now()).status, (await now()).activity, (await now()).last], ['busy', '1 subagent at work', 'waiting for it']);

  const p = ask('Bash', { command: 'rm y' }, { session_id: id, ...sub });
  let r = await oneRequest();
  assert.equal(r.summary, 'Explore: rm y');
  await ev('UserPromptSubmit', { prompt: 'meanwhile' });
  await ev('PostToolUse', bash('rm y', { agent_id: 'a2', agent_type: 'Plan' }));
  await ev('Stop', paused);
  assert.equal((await state()).requests.length, 1, 'its request outlives the turns of the parent');
  await ev('PostToolUse', bash('rm y', sub));
  assert.equal((await p).out, '');

  const q = ask('Bash', { command: 'rm z' }, { session_id: id, ...sub });
  await oneRequest();
  await ev('SubagentStop', sub);
  assert.equal((await q).out, '', 'it goes away with who asked');
  assert.equal((await now()).status, 'busy', 'the parent is about to pick it up');
  await ev('PostToolUse', bash('late', sub));
  await ev('PreToolUse', bash('late', sub));
  await ev('UserPromptSubmit', { prompt: '<task-notification>\n<task-id>a1</task-id>' });
  assert.equal((await now()).title, 'meanwhile');
  await sleep(400);
  assert.equal((await now()).status, 'busy', 'the timer is off');
  await ev('Stop', { last_assistant_message: 'all done', background_tasks: [] });
  assert.deepEqual([(await now()).status, (await now()).last], ['idle', 'all done']);
  await ev('SubagentStart', { agent_id: 'helper', agent_type: '' });
  assert.equal((await now()).status, 'idle', 'its own helpers do not count');
  await ev('SubagentStop', { agent_id: 'helper', agent_type: '' });

  await ev('SubagentStart', sub); // resumed; this time nobody picks up the result
  await ev('Stop', paused);
  await ev('SubagentStop', sub);
  assert.equal((await now()).status, 'busy');
  await until((s) => s.sessions.find((x) => x.id === id).status === 'idle');

  assert.equal(await done(), 0, 'short turns stay silent');
  const waiting = hook('wait', { session_id: id, hook_event_name: 'Stop' });
  await until((s) => s.sessions.find((x) => x.id === id).reachable);
  await api('POST', '/prompt', { sessionId: id, text: 'from the watch' });
  await waiting;
  await ev('SubagentStart', sub);
  await ev('Stop', paused);
  assert.equal(await done(), 0, 'no alert while a subagent works');
  await ev('SubagentStop', sub);
  await ev('UserPromptSubmit', { prompt: '<task-notification>' });
  await ev('Stop', { last_assistant_message: 'ok', background_tasks: [] });
  assert.equal(await done(), 1, 'one alert, at the real end');

  await ev('SubagentStart', sub);
  await ev('Interrupt', {});
  assert.equal((await now()).status, 'idle', 'an interruption takes the subagents along');
  await ev('SessionEnd', {});
});

test('stop reaches the subagents left at work', async () => {
  const id = 'ffffffff-2', sub = { agent_id: 'a1', agent_type: 'Explore' };
  const ev = (hook_event_name, more) => hook('event', { session_id: id, hook_event_name, ...more });
  const now = async () => (await state()).sessions.find((s) => s.id === id);
  const tool = { tool_name: 'Bash', tool_input: { command: 'x' } };
  await ev('UserPromptSubmit', { prompt: 'go' });
  await ev('SubagentStart', sub);
  await ev('Stop', { background_tasks: [{ id: 'a1', type: 'subagent', agent_type: 'Explore' }] });
  await api('POST', '/stop', { sessionId: id });
  assert.equal((await now()).stopping, true);
  assert.equal(JSON.parse((await ev('PreToolUse', { ...tool, ...sub })).out).continue, false);
  await ev('SubagentStop', sub);
  await ev('UserPromptSubmit', { prompt: '<task-notification>' });
  assert.equal(JSON.parse((await ev('PreToolUse', tool)).out).continue, false, 'the parent does not carry on either');
  assert.deepEqual([(await now()).status, (await now()).stopping], ['idle', false]);
  await ev('UserPromptSubmit', { prompt: 'again' });
  assert.equal((await ev('PreToolUse', tool)).out, '');
  await ev('SessionEnd', {});
});

test('compaction: shown while it lasts, then back to what it was', async () => {
  const id = 'ffffffff-3';
  const ev = (hook_event_name, more) => hook('event', { session_id: id, hook_event_name, ...more });
  const now = async () => { const s = (await state()).sessions.find((x) => x.id === id); return [s.status, s.activity]; };
  await ev('SessionStart', { source: 'startup' });
  await ev('PreCompact', { trigger: 'manual' });
  assert.deepEqual(await now(), ['busy', 'Compacting the conversation…']);
  await ev('SessionStart', { source: 'compact' });
  assert.equal((await now())[0], 'idle');
  await ev('UserPromptSubmit', { prompt: 'go' });
  await ev('PreCompact', { trigger: 'auto' });
  assert.deepEqual(await now(), ['busy', 'Compacting the conversation…']);
  await ev('PostCompact', { trigger: 'auto' });
  assert.deepEqual(await now(), ['busy', 'Thinking…']);
  await ev('SessionEnd', {});
});

test('install takes over from the copy with the old name', { skip: WIN && 'it never ran on Windows' }, () => {
  const home = path.join(HOME, 'renamed'), old = path.join(HOME, "o'ld"), codexHome = path.join(HOME, 'codex-old');
  const oldScript = path.join(old, 'app/hook.sh'), script = path.join(home, 'app/hook.sh');
  fs.mkdirSync(path.join(old, 'app'), { recursive: true }); fs.mkdirSync(home); fs.mkdirSync(codexHome);
  const file = path.join(home, 'settings.json'), theirs = [{ hooks: [{ type: 'command', command: 'altro' }] }];
  const e = { ...env, SUDOCLOCK_HOME: home, SUDOCLOCK_OLD: old, SUDOCLOCK_PORT: '18789', SUDOCLOCK_SETTINGS: file, CODEX_HOME: codexHome };
  const before = (id) => { // as 1.6 left them, with someone else's hook after ours
    const h = AGENTS[id].hooks(oldScript);
    for (const ev of ['SubagentStart', 'SubagentStop', 'PreCompact', 'PostCompact']) delete h[ev];
    return { hooks: { ...h, Stop: [...h.Stop, ...theirs] } };
  };
  fs.writeFileSync(file, JSON.stringify(before('claude')));
  fs.writeFileSync(path.join(codexHome, 'hooks.json'), JSON.stringify(before('codex')));
  const run = (cmd) => execFileSync(process.execPath, [path.join(BR, 'cli.mjs'), cmd], { env: e, encoding: 'utf8' });
  try {
    assert.match(run('install'), /new name/);
    for (const [id, f] of [['claude', file], ['codex', path.join(codexHome, 'hooks.json')]]) {
      const want = AGENTS[id].hooks(script);
      assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')).hooks, { ...want, Stop: [...want.Stop, ...theirs] }, `${id}: same places, new path`);
    }
    assert.ok(fs.existsSync(path.join(old, 'off')), 'the old bridge does not come back');
    run('uninstall');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).hooks, { Stop: theirs });
  } finally { run('stop'); }
});

// ---------- Codex ----------
const CX = 'cccccccc-9';
const codex = (event, more) => hook('event', { session_id: CX, hook_event_name: event, ...more }, 'codex');
const codexAsk = (command, more) => hook('decide', { session_id: CX, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command, description: 'why' }, ...more }, 'codex');
const setIdle = (s) => fs.writeFileSync(path.join(HOME, 'idle'), String(s));
const codexSession = async () => (await state()).sessions.find((s) => s.id === CX);
const hooksFile = () => JSON.parse(fs.readFileSync(path.join(HOME, 'codex/hooks.json'), 'utf8'));
const agentNow = async (id) => (await api('GET', '/agents')).body.agents.find((a) => a.id === id).state;

test('Codex: connected from the watch, then approved on the computer', async () => {
  const theirs = { Stop: [{ hooks: [{ type: 'command', command: 'altro' }] }] };
  fs.writeFileSync(path.join(HOME, 'codex/hooks.json'), JSON.stringify({ description: 'mine', hooks: theirs }));
  assert.equal(await agentNow('codex'), 'off');
  assert.equal((await api('POST', '/agents', { id: 'constructor', on: true })).code, 400);
  const on = await api('POST', '/agents', { id: 'codex', on: true });
  assert.equal(on.body.agents.find((a) => a.id === 'codex').state, 'review');
  assert.equal(hooksFile().Stop, undefined);
  assert.equal(hooksFile().description, 'mine');
  assert.equal(hooksFile().hooks.Stop.length, 2);
  assert.equal((await api('POST', '/new', { agent: 'codex', path: path.join(HOME, 'project'), text: 'x' })).code, 409, 'its hooks are not approved yet');
  fs.writeFileSync(path.join(HOME, 'trusted'), '');
  assert.equal(await agentNow('codex'), 'on');
  assert.deepEqual((await state()).agents, ['Codex']);
});

test('Codex: waits for the watch only while nobody is at the computer', async () => {
  setIdle(999);
  await codex('SessionStart', { cwd: '/x/demo', source: 'startup' });
  const p = codexAsk('touch a');
  const r = await oneRequest();
  assert.equal(r.agent, 'Codex');
  assert.equal(r.summary, 'why');
  assert.equal(r.detail, 'touch a');
  assert.equal(r.risky, true);
  await api('POST', '/answer', { id: r.id, behavior: 'allow', confirmed: true });
  assert.deepEqual(JSON.parse((await p).out).hookSpecificOutput.decision, { behavior: 'allow' }, 'Codex refuses any other field');
  const q = codexAsk('touch b');
  await oneRequest();
  setIdle(0);
  assert.equal((await q).out, '', 'back to the prompt on the computer');
  assert.equal((await state()).requests.length, 0);
  setIdle(999);
});

test('Codex: a patch inside the project needs one step, elsewhere two', async () => {
  const patch = (...lines) => `*** Begin Patch\n${lines.join('\n')}\n*** End Patch`;
  const cwd = path.join(os.homedir(), 'sudoclock-none'); // outside the temp folder; nothing is written
  for (const [command, risky, summary] of [
    [patch('*** Update File: src/a.js', '-a', '+b', '*** Add File: b.js', '+x'), false, 'Change a.js, b.js'],
    [patch('*** Update File: src/a.js', '*** Move to: ../a.js'), true, 'Change a.js'],
    [patch('*** Delete File: a.js'), true, 'Change a.js'],
    ['something else', true, 'Change '],
  ]) {
    const p = hook('decide', { session_id: 'eeeeeeee-9', cwd, hook_event_name: 'PermissionRequest', tool_name: 'apply_patch', tool_input: { command } }, 'codex');
    const r = await oneRequest();
    assert.deepEqual([r.risky, r.summary], [risky, summary]);
    await api('POST', '/answer', { id: r.id, behavior: 'deny', message: 'no' });
    assert.deepEqual(Object.keys(JSON.parse((await p).out).hookSpecificOutput.decision), ['behavior', 'message']);
  }
  await hook('event', { session_id: 'eeeeeeee-9', hook_event_name: 'SessionEnd' }, 'codex');
});

test('Codex: even older watches cannot start a turn or queue a message', async () => {
  await codex('Stop', { last_assistant_message: 'ok' });
  assert.equal((await codexSession()).reachable, false);
  assert.deepEqual((await api('GET', '/projects?agent=codex')).body.projects, []);
  assert.equal((await api('POST', '/new', { agent: 'codex', path: path.join(HOME, 'project'), text: 'ask me' })).code, 409);
  assert.equal((await api('POST', '/prompt', { sessionId: CX, text: 'hello' })).code, 409);
  assert.equal((await codexSession()).queued, 0);
  const calls = fs.readFileSync(path.join(HOME, 'calls'), 'utf8').trim().split('\n');
  assert.ok(calls.every((m) => ['app-server', 'initialize', 'initialized', 'hooks/list'].includes(m)));
});

test('Codex: stop refuses every action until the turn ends', async () => {
  const tool = { tool_name: 'Bash', tool_input: { command: 'x' } };
  await codex('UserPromptSubmit', { prompt: 'go' });
  assert.equal((await codex('PreToolUse', tool)).out, '');
  await api('POST', '/stop', { sessionId: CX });
  for (let i = 0; i < 2; i++) assert.equal(JSON.parse((await codex('PreToolUse', tool)).out).hookSpecificOutput.permissionDecision, 'deny');
  await codex('Stop', { last_assistant_message: 'ok, I stop' });
  assert.equal((await codexSession()).last, 'Stopped from the watch.');
  await codex('UserPromptSubmit', { prompt: 'again' });
  assert.equal((await codex('PreToolUse', tool)).out, '');
});

test('Codex: a model error ends the turn only if it does not recover', async () => {
  const failed = { status: 'failed', error: '{"error":{"message":"usage limit"}}' };
  await codex('PostModelRequest', failed);
  await codex('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'x' } });
  await sleep(450);
  assert.equal((await codexSession()).status, 'busy');
  await codex('PostModelRequest', failed);
  const s = (await until((x) => x.sessions.find((y) => y.id === CX).status === 'idle')).sessions.find((y) => y.id === CX);
  assert.equal(s.last, 'Error: usage limit');
});

test('Codex: /clear takes away the conversation it leaves, not those in other windows', async () => {
  const at = (session_id, cwd, source) => hook('event', { session_id, cwd, source, hook_event_name: 'SessionStart' }, 'codex');
  await at('w1', '/x/one', 'startup'); await at('w2', '/x/two', 'startup'); await at('w3', '/x/one', 'clear');
  const ids = (await state()).sessions.map((s) => s.id);
  assert.deepEqual(['w1', 'w2', 'w3'].map((id) => ids.includes(id)), [false, true, true]);
  for (const id of ['w2', 'w3']) await hook('event', { session_id: id, hook_event_name: 'SessionEnd' }, 'codex');
});

const live = '01a22222-3333-7444-8555-666666666666';
const other = '01a33333-3333-7444-8555-666666666666';
const lock = (id) => `n${env.CODEX_HOME}/thread-writer-locks/${id}.lock`;

test('Codex: read only open files under CODEX_HOME, including paginated rollouts', () => {
  const file = `sessions/2026/12/28/rollout-2026-12-28T14-18-44-${live}_${other}.jsonl`;
  const files = ['p22', 'n/another/' + file, 'n' + env.CODEX_HOME + '/' + file, 'p33', lock(other)];
  assert.deepEqual([...openThreads(files.join('\n'), env.CODEX_HOME)], [[live, 22], [other, 33]]);
});

test('Codex: on restart discover live sessions, merge hooks and remove closed sessions', { skip: WIN && 'needs lsof' }, async () => {
  const db = new DatabaseSync(path.join(env.CODEX_HOME, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, cwd TEXT, name TEXT, title TEXT, updated_at INTEGER, archived INTEGER, agent_role TEXT, source TEXT)');
  const add = db.prepare("INSERT INTO threads VALUES(?, '/x/demo', ?, 'first message', 100, 0, NULL, 'vscode')");
  add.run(live, 'My task');
  add.run(other, 'Closed');
  db.close();
  const turns = new DatabaseSync(path.join(env.CODEX_HOME, 'thread_history_1.sqlite'));
  turns.exec('CREATE TABLE thread_turns(thread_id TEXT, status TEXT, turn_id TEXT, rollout_ordinal INTEGER)');
  turns.prepare("INSERT INTO thread_turns VALUES(?, 'inProgress', 'turn', 1)").run(live);
  turns.close();
  fs.writeFileSync(inventory, ['p' + process.pid, lock(live)].join('\n'));
  cli('stop'); cli('start');
  const current = (x) => x.sessions.find((s) => s.id === live);
  const x = await until(current);
  assert.equal(x.sessions.length, 1);
  assert.deepEqual([current(x).project, current(x).title, current(x).status, current(x).canStop], ['demo', 'My task', 'busy', false]);
  assert.equal((await api('POST', '/stop', { sessionId: live })).code, 409);
  await codex('UserPromptSubmit', { session_id: live, prompt: 'new title', turn_id: 'main' });
  await codex('PostModelRequest', { session_id: live, agent_id: 'child', status: 'failed' });
  await sleep(450);
  assert.equal(current(await state()).status, 'busy');
  await codex('Stop', { session_id: live, last_assistant_message: 'done' });
  await sleep(220);
  const after = await state();
  assert.equal(after.sessions.length, 1);
  assert.deepEqual([current(after).title, current(after).status, current(after).last], ['new title', 'idle', 'done']);
  fs.writeFileSync(inventory, '');
  await until((x) => !current(x));
  fs.writeFileSync(inventory, ['p' + process.pid, lock(live)].join('\n'));
  await until(current);
});

test('Codex: once disconnected its sessions go away, and stay away', async () => {
  await api('POST', '/agents', { id: 'codex', on: false });
  assert.deepEqual(Object.keys(hooksFile().hooks), ['Stop']);
  await codex('UserPromptSubmit', { prompt: 'still open' });
  await sleep(250);
  assert.ok((await state()).sessions.every((s) => s.agent !== 'Codex'));
  assert.equal(await agentNow('codex'), 'off');
});

test('without a bridge the hooks stay silent', async () => {
  const c = runHook(['decide'], { ...env, SUDOCLOCK_HOME: '/nonexistent' });
  let out = ''; c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (out += d));
  c.stdin.end('{}');
  assert.equal(await new Promise((r) => c.on('close', r)), 0);
  assert.equal(out, '');
});
