// hook.sh for Windows, where there is no sh: same modes, same answers. Keep the two aligned.
// Usage: node hook.mjs start|event|decide|wait [agent]   (hook JSON on stdin)
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parentOf, socketIn } from './windows.mjs';

const DIR = process.env.SUDOCLOCK_HOME || path.join(os.homedir(), '.sudoclock');
const [mode, agent = 'claude'] = process.argv.slice(2);
// Codex runs its hooks through cmd.exe, which is gone right after: look further up, but only once per session, as it is slow.
const agentPid = agent !== 'codex' ? process.ppid : mode === 'start' ? parentOf(process.ppid) : 0;
const input = fs.readFileSync(0);

/** The answer of the bridge, or null if there is none. */
const post = (url, seconds) => new Promise((ok) => {
  const headers = { 'X-Agent-Pid': agentPid, 'X-Agent': agent, 'X-Remote': process.env.SSH_CONNECTION ? '1' : '',
    'X-Entrypoint': process.env.CLAUDE_CODE_ENTRYPOINT || '', 'Content-Type': 'application/json', 'Content-Length': input.length,
    'X-Project': Buffer.from(process.env.CLAUDE_PROJECT_DIR || '').toString('latin1') }; // the bytes of its UTF-8, as curl does
  const r = http.request({ socketPath: socketIn(DIR), path: url, method: 'POST', headers, agent: false }, (res) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => done(res.statusCode < 400 ? Buffer.concat(chunks).toString('utf8') : null));
    res.on('error', () => done(null));
  });
  const timer = setTimeout(() => r.destroy(new Error('timeout')), seconds * 1000);
  const done = (v) => { clearTimeout(timer); ok(v); };
  r.on('error', () => done(null));
  r.end(input);
});
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };

if (mode === 'start') {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.mjs');
  if (!fs.existsSync(path.join(DIR, 'off'))) spawnSync(process.execPath, [cli, 'start', '--quiet'], { stdio: 'ignore', windowsHide: true });
}
if (mode === 'start' || mode === 'event') fs.writeSync(1, await post('/hook/event', 2) || '');
if (mode === 'decide') fs.writeSync(1, await post('/hook/decide', 3590) || '');
if (mode === 'wait' && process.env.CLAUDE_CODE_ENTRYPOINT !== 'sdk-cli') { // claude -p would not go on, nor end, before this hook does
  const id = `${process.pid}-${Date.now()}`;
  for (let fails = 0; fails <= 40 && alive(agentPid);) {
    const out = await post(`/hook/wait?id=${id}`, 60);
    if (out === null) { fails++; await new Promise((r) => setTimeout(r, 3000)); continue; }
    fails = 0;
    if (out === 'again') continue;
    if (out.startsWith('send')) { fs.writeSync(2, out.slice(4) + '\n'); process.exitCode = 2; }
    break;
  }
}
