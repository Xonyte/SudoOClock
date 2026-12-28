// Everything people read, in English and Italian. Other languages get English.
//  - on the watch: the language of the watch, sent with each request
//  - on the computer: the language of the system
import { execFileSync } from 'node:child_process';

const TEXT = {
  en: {
    // activity and requests, shown on the watch
    clipped: (head, more) => `${head}\n… [+${more} characters, see the computer]`,
    edits: (file) => `Edit ${file}`,
    writes: (file) => `Write ${file}`,
    reads: (file) => `Read ${file}`,
    opensPage: 'Open a web page',
    searches: 'Search the web',
    changes: (files) => `Change ${files}`,
    plan: 'Plan to approve',
    question: 'Question',
    questionThere: 'Asks a question: answer on the computer',
    accessTo: (dirs) => `access to ${dirs}`,
    thinking: 'Thinking…',
    by: (who, what) => `${who}: ${what}`,
    subagents: (n) => (n === 1 ? '1 subagent at work' : `${n} subagents at work`),
    compacting: 'Compacting the conversation…',
    gotMessage: 'Got your message',
    failed: (why) => `Error: ${why}`,
    stopped: 'Stopped from the watch.',
    // errors, shown on the watch
    handled: 'Already handled on the computer',
    badRequest: 'Invalid request',
    needsConfirm: 'Needs confirmation: open the request in the app',
    missingAnswer: 'An answer is missing',
    codexLocal: 'Start Codex sessions and send messages on the computer',
    unknownAgent: 'Unknown agent',
    reviewFirst: 'First approve the hooks: open Codex and type /hooks',
    agentMissing: (name) => `${name} is not on this computer`,
    notConnected: (name) => `${name} is not connected`,
    badProject: 'Invalid project or text',
    sessionClosed: 'Session closed',
    emptyMessage: 'Empty message',
    updateApp: 'Update the app on the watch',
    typeCode: 'Enter the code shown on the computer',
    alreadyAsking: 'A request is already open on the computer',
    waitAMinute: 'Wait a minute and try again',
    runPair: 'Run "sudoclock pair" on the computer',
    refused: 'Declined on the computer',
    noAnswer: 'No answer from the computer',
    wrongCode: 'Wrong code',
    notPaired: 'Watch not linked',
    notFound: 'Not found',
    // on the computer
    stopReason: "Stopped from the watch (Sudo O'Clock)",
    watch: 'Watch',
    connect: 'Connect',
    decline: 'Decline',
    askPair: (name, n) => `Connect the watch ${name}?\n\nIt will be able to control the coding agents on this computer. Accept only if the watch shows the number ${n}.`,
    startFailed: (log) => `The bridge does not start. See ${log}`,
    hooksAdded: (file, backup) => `Hooks added to ${file}\nBackup: ${backup}`,
    installed: "Bridge running. Open Sudo O'Clock on the watch and accept the request that appears here:\nfrom then on every Claude Code session shows up by itself.\nTo follow Codex too: sudoclock connect codex",
    renamed: (dir) => `\nThe app has a new name: remove the old one from the watch, install the new one and link it again.\nThe old copy in ${dir} is no longer used: you can delete it.`,
    hooksRemoved: (file, backup) => `Hooks removed from ${file}\nBackup: ${backup}`,
    uninstalled: (dir) => `Bridge stopped.\nTo delete the certificate and the linked watches too, delete ${dir}`,
    agent_on: 'connected',
    agent_off: 'not connected',
    agent_missing: 'not on this computer',
    agent_review: 'waiting for you to approve its hooks',
    whichAgent: (ids) => `Which agent? ${ids}`,
    reviewHooks: 'One step left: open Codex, type /hooks and approve the ones by Sudo O\'Clock.\nUntil then Codex ignores them.',
    running: 'Bridge running.',
    paused: 'Bridge stopped. Use "start" to resume.',
    notRunning: 'Bridge not running.',
    or: 'or',
    noNetwork: 'no network',
    pairCode: (code, at) => `\n   Code:     ${code}   (valid for 5 minutes)\n   Address:  ${at}\n`,
    unpaired: 'All watches have been unlinked.',
    seen: (s) => `, seen ${s}s ago`,
    status: (pid, port, watches, seen) => `Bridge running (pid ${pid}, port ${port})\nWatches: ${watches || 'none'}${seen}`,
    noPrompt: '(no prompt)',
    usage: 'Usage: sudoclock install | agents | connect <agent> | disconnect <agent> | pair | status | start | stop | unpair | uninstall',
  },
  it: {
    clipped: (head, more) => `${head}\n… [+${more} caratteri, vedi sul computer]`,
    edits: (file) => `Modifica ${file}`,
    writes: (file) => `Scrive ${file}`,
    reads: (file) => `Legge ${file}`,
    opensPage: 'Apre una pagina web',
    searches: 'Cerca sul web',
    changes: (files) => `Cambia ${files}`,
    plan: 'Piano da approvare',
    question: 'Domanda',
    questionThere: 'Fa una domanda: rispondi sul computer',
    accessTo: (dirs) => `accesso a ${dirs}`,
    thinking: 'Sta pensando…',
    by: (who, what) => `${who}: ${what}`,
    subagents: (n) => (n === 1 ? '1 subagente al lavoro' : `${n} subagenti al lavoro`),
    compacting: 'Riassume la conversazione…',
    gotMessage: 'Ha ricevuto il messaggio',
    failed: (why) => `Errore: ${why}`,
    stopped: 'Fermato dall’orologio.',
    handled: 'Già gestita sul computer',
    badRequest: 'Richiesta non valida',
    needsConfirm: 'Serve una conferma: apri la richiesta nell’app',
    missingAnswer: 'Manca una risposta',
    codexLocal: 'Avvia le sessioni Codex e invia i messaggi dal computer',
    unknownAgent: 'Agente sconosciuto',
    reviewFirst: 'Prima approva gli hook: apri Codex e scrivi /hooks',
    agentMissing: (name) => `${name} non è su questo computer`,
    notConnected: (name) => `${name} non è collegato`,
    badProject: 'Progetto o testo non valido',
    sessionClosed: 'Sessione chiusa',
    emptyMessage: 'Messaggio vuoto',
    updateApp: 'Aggiorna l’app sull’orologio',
    typeCode: 'Scrivi il codice mostrato sul computer',
    alreadyAsking: 'C’è già una richiesta aperta sul computer',
    waitAMinute: 'Aspetta un minuto e riprova',
    runPair: 'Sul computer esegui "sudoclock pair"',
    refused: 'Rifiutato sul computer',
    noAnswer: 'Nessuna risposta dal computer',
    wrongCode: 'Codice errato',
    notPaired: 'Orologio non associato',
    notFound: 'Non trovato',
    stopReason: "Fermato dall’orologio (Sudo O'Clock)",
    watch: 'Orologio',
    connect: 'Collega',
    decline: 'Rifiuta',
    askPair: (name, n) => `Collegare l’orologio ${name}?\n\nPotrà comandare gli agenti di coding su questo computer. Accetta solo se sull’orologio vedi il numero ${n}.`,
    startFailed: (log) => `Il bridge non parte. Guarda ${log}`,
    hooksAdded: (file, backup) => `Hook aggiunti a ${file}\nCopia di sicurezza: ${backup}`,
    installed: "Bridge attivo. Apri Sudo O'Clock sull’orologio e accetta la richiesta che compare qui:\nda lì in poi ogni sessione di Claude Code compare da sola.\nPer seguire anche Codex: sudoclock connect codex",
    renamed: (dir) => `\nL’app ha un nuovo nome: togli quella vecchia dall’orologio, installa la nuova e collegala di nuovo.\nLa vecchia copia in ${dir} non serve più: puoi eliminarla.`,
    hooksRemoved: (file, backup) => `Hook rimossi da ${file}\nCopia di sicurezza: ${backup}`,
    uninstalled: (dir) => `Bridge fermo.\nPer cancellare anche certificato e associazioni, elimina ${dir}`,
    agent_on: 'collegato',
    agent_off: 'non collegato',
    agent_missing: 'non è su questo computer',
    agent_review: 'aspetta che approvi i suoi hook',
    whichAgent: (ids) => `Quale agente? ${ids}`,
    reviewHooks: 'Manca un passo: apri Codex, scrivi /hooks e approva quelli di Sudo O\'Clock.\nFino ad allora Codex li ignora.',
    running: 'Bridge attivo.',
    paused: 'Bridge fermo. "start" per riattivarlo.',
    notRunning: 'Bridge fermo.',
    or: 'oppure',
    noNetwork: 'nessuna rete',
    pairCode: (code, at) => `\n   Codice:     ${code}   (vale 5 minuti)\n   Indirizzo:  ${at}\n`,
    unpaired: 'Tutti gli orologi sono stati scollegati.',
    seen: (s) => `, visto ${s}s fa`,
    status: (pid, port, watches, seen) => `Bridge attivo (pid ${pid}, porta ${port})\nOrologi: ${watches || 'nessuno'}${seen}`,
    noPrompt: '(nessun prompt)',
    usage: 'Uso: sudoclock install | agents | connect <agente> | disconnect <agente> | pair | status | start | stop | unpair | uninstall',
  },
};
export const LANGUAGES = TEXT; // for the tests

const pick = (tag) => (/^it\b/i.test(String(tag).trim().replace('_', '-')) ? 'it' : 'en');

let system;
export function systemLang() {
  if (system) return system;
  let tag = process.env.SUDOCLOCK_LANG;
  if (!tag && process.platform === 'darwin') { // LANG is often missing when Claude Code is not opened from a terminal
    try { tag = /[A-Za-z][\w-]+/.exec(execFileSync('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))?.[0]; } catch {}
  }
  if (!tag && process.platform === 'win32') tag = Intl.DateTimeFormat().resolvedOptions().locale; // no LANG there
  tag ||= process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || 'en';
  return (system = pick(tag));
}
export const requestLang = (req) => (req.headers['accept-language'] ? pick(req.headers['accept-language']) : systemLang());

/** Text for the computer, right away. */
export const local = (key, ...args) => render(new Message(key, args), systemLang());

/** Text for the watch: kept as a key, and written out only when its language is known. */
class Message {
  constructor(key, args) { this.key = key; this.args = args; }
}
export const msg = (key, ...args) => new Message(key, args);
export const isMsg = (v) => v instanceof Message;
export function render(v, lang) {
  if (!isMsg(v)) return v;
  const t = TEXT[lang][v.key];
  return typeof t === 'function' ? t(...v.args.map((a) => render(a, lang))) : t;
}
