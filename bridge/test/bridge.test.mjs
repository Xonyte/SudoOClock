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
import { hooksConfig, withoutOurs } from '../cli.mjs';
import { LANGUAGES } from '../text.mjs';

const BR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'cw-'));
const env = { ...process.env, CLAUDEWATCH_HOME: HOME, CLAUDEWATCH_PORT: '18787', CLAUDEWATCH_NO_MDNS: '1', CLAUDEWATCH_LANG: 'en',
  CLAUDEWATCH_SETTINGS: path.join(HOME, 'settings.json'), CLAUDEWATCH_NOTIFY_DELAY: '500', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_PROJECT_DIR: '' };
env.CLAUDEWATCH_ASK = path.join(HOME, 'ask.sh'); // stands in for the dialog on the screen
fs.writeFileSync(env.CLAUDEWATCH_ASK, `#!/bin/sh\nprintf '%s' "$1" > "${HOME}/asked"\ncat "${HOME}/reply"\n`, { mode: 0o755 });
const SID = 'aaaaaaaa-1';
let token;

const api = (method, p, body, tok = token, lang = '') => new Promise((ok, bad) => {
  const r = https.request({ host: '127.0.0.1', port: 18787, path: p, method, rejectUnauthorized: false, agent: false,
    headers: { ...(tok && { Authorization: `Bearer ${tok}` }), ...(lang && { 'Accept-Language': lang }) } }, (res) => {
    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok({ code: res.statusCode, body: JSON.parse(d) }));
  });
  r.on('error', bad); r.end(body && JSON.stringify(body));
});
function hook(mode, input) {
  const c = spawn(path.join(BR, 'hook.sh'), [mode], { env });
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
  const root = fs.mkdtempSync(path.join(os.homedir(), '.cw-test-'));
  const cwd = path.join(root, 'proj');
  fs.mkdirSync(cwd);
  fs.symlinkSync('/etc', path.join(cwd, 'link'));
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

test('stop is applied at the next tool call, once', async () => {
  const tool = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'x' } };
  await hook('event', { hook_event_name: 'UserPromptSubmit', prompt: 'lavora' });
  await api('POST', '/stop', { sessionId: SID });
  assert.equal(JSON.parse((await hook('event', tool)).out).continue, false);
  assert.equal((await hook('event', tool)).out, '');
});

test('the project is the folder where the session was opened, even after a cd', async () => {
  const c = spawn(path.join(BR, 'hook.sh'), ['event'], { env: { ...env, CLAUDE_PROJECT_DIR: '/x/Città' } });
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
  const merged = { ...other };
  for (const [k, v] of Object.entries(hooksConfig('/s.sh'))) merged[k] = [...(merged[k] || []), ...v];
  assert.deepEqual(withoutOurs(merged, '/s.sh'), other);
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
  for (const f of ['server.mjs', 'cli.mjs']) {
    for (const [, k] of fs.readFileSync(path.join(BR, f), 'utf8').matchAll(/\b(?:msg|local)\('(\w+)'/g)) assert.ok(k in en, `${f}: ${k}`);
  }
});

test('install copies every file the bridge needs', () => {
  const home = path.join(HOME, 'installed');
  const e = { ...env, CLAUDEWATCH_HOME: home, CLAUDEWATCH_PORT: '18788', CLAUDEWATCH_SETTINGS: path.join(home, 'settings.json') };
  const run = (cmd) => execFileSync(process.execPath, [path.join(BR, 'cli.mjs'), cmd], { env: e, encoding: 'utf8' });
  try {
    assert.match(run('install'), /Bridge running/);
    assert.match(execFileSync(process.execPath, [path.join(home, 'app/cli.mjs'), 'status'], { env: e, encoding: 'utf8' }), /port 18788/);
    run('stop');
    execFileSync(process.execPath, [path.join(home, 'app/cli.mjs'), 'start'], { env: e }); // from the copy, as the hooks do
  } finally { run('stop'); }
});

test('without a bridge the hooks stay silent', async () => {
  const c = spawn(path.join(BR, 'hook.sh'), ['decide'], { env: { ...env, CLAUDEWATCH_HOME: '/nonexistent' } });
  let out = ''; c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (out += d));
  c.stdin.end('{}');
  assert.equal(await new Promise((r) => c.on('close', r)), 0);
  assert.equal(out, '');
});
