#!/usr/bin/env node
// sudoclock <install|uninstall|pair|unpair|start|stop|status>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = process.env.CLAUDEWATCH_HOME || path.join(os.homedir(), '.claudewatch');
const APP = path.join(DIR, 'app');
const SOCK = path.join(DIR, 'hook.sock');
const OFF = path.join(DIR, 'off');
const SETTINGS = process.env.CLAUDEWATCH_SETTINGS || path.join(os.homedir(), '.claude/settings.json');

export function hooksConfig(script) {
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

export function withoutOurs(hooks, script) {
  const out = {};
  for (const [ev, groups] of Object.entries(hooks || {})) {
    const kept = groups
      .map((g) => (g.hooks?.some((x) => x.command === script) ? { ...g, hooks: g.hooks.filter((x) => x.command !== script) } : g))
      .filter((g) => !g.hooks || g.hooks.length);
    if (kept.length) out[ev] = kept;
  }
  return out;
}

function editSettings(change) {
  const real = fs.existsSync(SETTINGS) ? fs.realpathSync(SETTINGS) : SETTINGS;
  const raw = fs.existsSync(real) ? fs.readFileSync(real, 'utf8') : '{}';
  const conf = JSON.parse(raw); // throws before touching anything if the file is not valid JSON
  const next = JSON.stringify(change(conf), null, 2) + '\n';
  const backup = path.join(DIR, `settings-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(backup, raw, { mode: 0o600 });
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real + '.claudewatch-tmp', next, { mode: fs.existsSync(real) ? fs.statSync(real).mode & 0o777 : 0o600 });
  fs.renameSync(real + '.claudewatch-tmp', real);
  return backup;
}

const call = (p) => new Promise((ok, bad) => {
  const r = http.request({ socketPath: SOCK, path: p, method: 'POST', timeout: 3000 }, (res) => {
    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => ok(d));
  });
  r.on('error', bad); r.on('timeout', () => r.destroy(new Error('timeout'))); r.end();
});
const alive = () => call('/ctl/status').then(JSON.parse, () => null).catch(() => null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function start() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  if (await alive()) return true;
  const logFile = path.join(DIR, 'bridge.log');
  try { if (fs.statSync(logFile).size > 1e6) fs.renameSync(logFile, logFile + '.old'); } catch {}
  const out = fs.openSync(logFile, 'a', 0o600);
  spawn(process.execPath, [path.join(HERE, 'server.mjs')], { detached: true, stdio: ['ignore', out, out], cwd: os.homedir() }).unref();
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    if (await alive()) return true;
  }
  return false;
}

async function halt() {
  if (!(await alive())) return;
  await call('/ctl/stop').catch(() => {});
  for (let i = 0; i < 20 && fs.existsSync(SOCK); i++) await sleep(100);
  await sleep(200);
}

const quiet = process.argv.includes('--quiet');
const say = (...a) => quiet || console.log(...a);
const failStart = () => { console.error(`Il bridge non parte. Guarda ${path.join(DIR, 'bridge.log')}`); process.exitCode = 1; };

const commands = {
  async install() {
    fs.mkdirSync(APP, { recursive: true, mode: 0o700 });
    await halt();
    if (path.resolve(HERE) !== path.resolve(APP)) {
      for (const f of ['cli.mjs', 'server.mjs', 'hook.sh']) fs.copyFileSync(path.join(HERE, f), path.join(APP, f));
    }
    const script = path.join(APP, 'hook.sh');
    fs.chmodSync(script, 0o755);
    const backup = editSettings((c) => {
      const hooks = withoutOurs(c.hooks, script);
      for (const [ev, groups] of Object.entries(hooksConfig(script))) hooks[ev] = [...(hooks[ev] || []), ...groups];
      return { ...c, hooks };
    });
    fs.rmSync(OFF, { force: true });
    say(`Hook aggiunti a ${SETTINGS}\nCopia di sicurezza: ${backup}`);
    if (!(await start())) return failStart();
    say("Bridge attivo. Apri Sudo O'Clock sull’orologio e accetta la richiesta che compare qui:\nda lì in poi ogni sessione di Claude Code compare da sola.");
  },
  async uninstall() {
    const backup = editSettings((c) => {
      const { hooks: old, ...rest } = c;
      const hooks = withoutOurs(old, path.join(APP, 'hook.sh'));
      return Object.keys(hooks).length ? { ...c, hooks } : rest;
    });
    await halt();
    say(`Hook rimossi (copia di sicurezza: ${backup}).\nPer cancellare anche certificato e associazioni, elimina ${DIR}`);
  },
  async start() {
    fs.rmSync(OFF, { force: true });
    if (await start()) say('Bridge attivo.'); else failStart();
  },
  async stop() {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(OFF, ''); // keeps SessionStart from bringing it back
    await halt();
    say('Bridge fermo. "start" per riattivarlo.');
  },
  async pair() {
    if (!(await start())) return failStart();
    const p = JSON.parse(await call('/ctl/pair'));
    const at = p.ips.map((i) => (p.port === 8787 ? i : `${i}:${p.port}`)).join('  oppure  ') || 'nessuna rete';
    say(`\n   Codice:     ${p.code.slice(0, 3)} ${p.code.slice(3)}   (vale 5 minuti)\n   Indirizzo:  ${at}\n`);
  },
  async unpair() {
    if (!(await start())) return failStart();
    await call('/ctl/unpair');
    say('Tutti gli orologi sono stati scollegati.');
  },
  async status() {
    const s = await alive();
    if (!s) return say('Bridge fermo.');
    const seen = s.lastWatchSeen ? `, visto ${Math.round((Date.now() - s.lastWatchSeen) / 1000)}s fa` : '';
    say(`Bridge attivo (pid ${s.pid}, porta ${s.port})\nOrologi: ${s.watches.join(', ') || 'nessuno'}${seen}`);
    for (const x of s.sessions) say(` - [${x.status}] ${x.project}: ${x.title || '(nessun prompt)'}`);
  },
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const run = commands[process.argv[2]];
  if (run) await run();
  else { console.log('Uso: sudoclock install | pair | status | start | stop | unpair | uninstall'); process.exitCode = 1; }
}
