#!/usr/bin/env node
// sudoclock <install|uninstall|agents|connect|disconnect|pair|unpair|start|stop|status>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AGENTS, OLD, SCRIPT, connect, isConnected, isOff, keepOldChoices, listAgents, removeHooks, wasConnected } from './agents.mjs';
import { local } from './text.mjs';
import { socketIn } from './windows.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = process.env.SUDOCLOCK_HOME || path.join(os.homedir(), '.sudoclock');
const APP = path.join(DIR, 'app');
const SOCK = socketIn(DIR);
const OFF = path.join(DIR, 'off');

const call = (p, timeout = 3000, socketPath = SOCK) => new Promise((ok, bad) => {
  const r = http.request({ socketPath, path: p, method: 'POST', timeout }, (res) => {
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
  spawn(process.execPath, [path.join(HERE, 'server.mjs')], { detached: true, stdio: ['ignore', out, out], cwd: os.homedir(), windowsHide: true }).unref();
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    if (await alive()) return true;
  }
  return false;
}

async function halt() {
  if (!(await alive())) return;
  await call('/ctl/stop').catch(() => {});
  for (let i = 0; i < 20 && await alive(); i++) await sleep(100);
  await sleep(200);
}

/** The copy installed under the old name would keep the port, and sessions already open would start it again. */
async function retireOld() {
  if (!OLD || !fs.existsSync(path.join(OLD, 'app'))) return false;
  fs.writeFileSync(path.join(OLD, 'off'), '');
  const sock = path.join(OLD, 'hook.sock');
  await call('/ctl/stop', 3000, sock).catch(() => {});
  for (let i = 0; i < 20 && fs.existsSync(sock); i++) await sleep(100);
  await sleep(200);
  return true;
}

const quiet = process.argv.includes('--quiet');
const say = (...a) => quiet || console.log(...a);
const failStart = () => { console.error(local('startFailed', path.join(DIR, 'bridge.log'))); process.exitCode = 1; };

async function toggle(on) {
  const id = process.argv[3];
  if (!Object.hasOwn(AGENTS, id || '')) { console.error(local('whichAgent', Object.keys(AGENTS).join(', '))); process.exitCode = 1; return; }
  if (!(await start())) return failStart();
  const r = JSON.parse(await call(`/ctl/agent?id=${id}&on=${on ? 1 : 0}`, 20_000)); // the bridge does it, so that it knows
  if (r.error) { console.error(r.error); process.exitCode = 1; return; }
  await commands.agents();
  if (r.agents.find((a) => a.id === id).state === 'review') say(local('reviewHooks'));
}

const commands = {
  async install() {
    fs.mkdirSync(APP, { recursive: true, mode: 0o700 });
    await halt();
    const old = await retireOld();
    if (old) keepOldChoices();
    if (path.resolve(HERE) !== path.resolve(APP)) {
      for (const f of ['cli.mjs', 'server.mjs', 'agents.mjs', 'codex.mjs', 'text.mjs', 'windows.mjs', 'hook.sh', 'hook.mjs']) fs.copyFileSync(path.join(HERE, f), path.join(APP, f));
    }
    fs.chmodSync(SCRIPT, 0o755);
    // Claude Code from the start, unless it was disconnected; the others once they have been connected.
    for (const id of Object.keys(AGENTS)) {
      if (!(id === 'claude' ? !isOff(id) : isConnected(id) || (!isOff(id) && wasConnected(id)))) continue;
      const backup = connect(id);
      if (backup) say(local('hooksAdded', AGENTS[id].file, backup));
    }
    fs.rmSync(OFF, { force: true });
    if (!(await start())) return failStart();
    say(local('installed'));
    if (old) say(local('renamed', OLD));
  },
  async uninstall() {
    for (const id of Object.keys(AGENTS)) {
      const backup = removeHooks(id);
      if (backup) say(local('hooksRemoved', AGENTS[id].file, backup));
    }
    await halt();
    say(local('uninstalled', DIR));
  },
  async agents() {
    for (const a of await listAgents()) say(` - ${a.id}: ${a.name}, ${local(`agent_${a.state}`)}`);
  },
  connect: () => toggle(true),
  disconnect: () => toggle(false),
  async start() {
    fs.rmSync(OFF, { force: true });
    if (!(await start())) return failStart();
    if (!quiet) say(local('running')); // quiet runs at every session start: do not look up the language
  },
  async stop() {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(OFF, ''); // keeps SessionStart from bringing it back
    await halt();
    say(local('paused'));
  },
  async pair() {
    if (!(await start())) return failStart();
    const p = JSON.parse(await call('/ctl/pair'));
    const at = p.ips.map((i) => (p.port === 8787 ? i : `${i}:${p.port}`)).join(`  ${local('or')}  `) || local('noNetwork');
    say(local('pairCode', `${p.code.slice(0, 3)} ${p.code.slice(3)}`, at));
  },
  async unpair() {
    if (!(await start())) return failStart();
    await call('/ctl/unpair');
    say(local('unpaired'));
  },
  async status() {
    const s = await alive();
    if (!s) return say(local('notRunning'));
    const seen = s.lastWatchSeen ? local('seen', Math.round((Date.now() - s.lastWatchSeen) / 1000)) : '';
    say(local('status', s.pid, s.port, s.watches.join(', '), seen));
    for (const x of s.sessions) say(` - [${x.status}] ${x.agent}, ${x.project}: ${x.title || local('noPrompt')}`);
  },
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const run = commands[process.argv[2]];
  if (run) await run();
  else { console.log(local('usage')); process.exitCode = 1; }
}
