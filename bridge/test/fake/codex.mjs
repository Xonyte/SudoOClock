#!/usr/bin/env node
// Codex must only receive local hook queries, even if the bridge inherited credentials.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const home = process.env.CLAUDEWATCH_HOME;
const record = (line) => fs.appendFileSync(path.join(home, 'calls'), line + '\n');
record(process.argv.slice(2).join(' '));
if (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) record('unexpected API key');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  record(method);
  if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
  if (method !== 'hooks/list') return;
  const config = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, 'hooks.json'), 'utf8'));
  const trustStatus = fs.existsSync(path.join(home, 'trusted')) ? 'trusted' : 'untrusted';
  const hooks = Object.entries(config.hooks).flatMap(([event, groups]) => groups.flatMap((g) =>
    g.hooks.map((h) => ({ eventName: event[0].toLowerCase() + event.slice(1), command: h.command, enabled: true, trustStatus }))));
  console.log(JSON.stringify({ id, result: { data: [{ hooks }] } }));
});
