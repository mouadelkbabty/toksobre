#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const HOME = os.homedir();
const DIR = process.env.TOKSOBRE_HOME || path.join(HOME, '.toksobre');
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const CODEX = process.env.CODEX_HOME || path.join(HOME, '.codex');
const MIN_GAIN = 200; // en dessous, l'indication ajoutée ne vaut pas le coup
const KEEP_DAYS = 7;

// Estimation : environ 4 caractères par token.
const tokens = (s) => Math.ceil(s.length / 4);

// ---------- Nettoyage ----------

const ALERT = /error|warn|fail|exception|fatal|critical|severe|timeout|timed out|denied|refused|erreur|échec|refus|caused by/i;
const LOG = /^\s*\[?(?:\d{4}-\d\d-\d\d[T ]\d\d:\d\d|\d\d:\d\d:\d\d).*\b(?:INFO|DEBUG|TRACE)\b/;
const FRAME = /^\s*at (?:[\w.]+\/)?(?:org\.(?:springframework|apache|hibernate|junit|eclipse)\.|java\.|javax\.|jakarta\.|jdk\.|sun\.|com\.sun\.|io\.netty\.)|^\s*at .*(?:node:internal|node_modules[\\/])/;
const DOWNLOAD = /^(?:\[INFO\] )?(?:Downloading|Downloaded) from |^Progress \(\d+\)|^npm http fetch /;
const READS_FILE = /^\s*(?:sudo\s+)?(?:cat|head|tail|sed|awk|less|more|bat|grep|rg|nl|diff|type|Get-Content|git\s+(?:-\S+\s+)*(?:diff|show|log|blame|grep))\b/;

// Du code lu par une commande doit rester exact, sinon l'agent rate ses modifications.
function readsSource(command) {
  return command.split(/&&|\|\||;|\n/).some((c) => READS_FILE.test(c) && !/\.(?:log|out)\b/.test(c));
}

function kind(line) {
  if (DOWNLOAD.test(line)) return 'download';
  if (FRAME.test(line)) return 'frame';
  if (LOG.test(line) && !ALERT.test(line)) return 'log:' + line.replace(/\d+/g, '#');
  return 'same:' + line;
}

function collapse(run, k) {
  const n = run.length;
  if (k === 'download') return n < 3 ? run : [`[… ${n} lignes de téléchargement]`];
  if (k === 'frame') return n < 3 ? run : [run[0], `\t[… ${n - 1} appels internes du framework]`];
  if (n < 4) return run;
  if (k.startsWith('log:')) return [run[0], `[… ${n - 2} lignes similaires]`, run[n - 1]];
  return [run[0], `[… même ligne ${n} fois]`];
}

function clean(text, command = '') {
  if (readsSource(command)) return text;
  const trimmed = text.trim();
  if (/^[[{]/.test(trimmed)) {
    try {
      JSON.parse(trimmed);
      // Retire seulement les espaces hors des chaînes : aucune valeur n'est réécrite.
      return trimmed.replace(/("(?:\\.|[^"\\])*")|\s+/g, (m, str) => str || '');
    } catch { /* pas du JSON */ }
  }
  const lines = text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((l) => l.replace(/\r+$/, '').replace(/^[\s\S]*\r/, '').trimEnd());
  const out = [];
  for (let i = 0; i < lines.length;) {
    const k = kind(lines[i]);
    let j = i + 1;
    while (j < lines.length && kind(lines[j]) === k) j++;
    out.push(...(lines[i] === '' ? [''] : collapse(lines.slice(i, j), k)));
    i = j;
  }
  return out.join('\n');
}

// Renvoie null si le gain est trop faible pour toucher à la sortie.
function optimize(text, command) {
  const cleaned = clean(text, command);
  const gain = tokens(text) - tokens(cleaned);
  return gain >= MIN_GAIN && gain >= tokens(text) * 0.15 ? cleaned : null;
}

// ---------- Coach ----------

function coach(prompt) {
  const p = prompt.trim();
  const words = p.split(/\s+/).length;
  if (words > 14 || p.startsWith('/') || p.startsWith('!')) return null;
  const precise = /[\w-]+\.\w{1,5}\b|[\\/]\w|`|#\d+|@\w|[a-z][A-Z]|\w_\w|:\d+|https?:/.test(p);
  if (precise) return null;
  if (/(?:marche|fonctionne) (?:pas|plus)|\bbugg?(?:e|é|s)?\b|plante|doesn'?t work|not working|broken/i.test(p)) {
    return "Prompt vague : ajoute le message d'erreur, le fichier concerné et ce que tu attendais. Tu éviteras un aller-retour.";
  }
  if (/^(?:peux[- ]tu |tu peux |can you |please )?(?:corrige|répare|améliore|optimise|refactor\w*|nettoie|fix|improve|optimi[sz]e|clean)\b/i.test(p)) {
    return "Prompt vague : précise le fichier, le résultat voulu et comment le vérifier (test, commande). L'agent explorera moins de fichiers.";
  }
  return null;
}

// ---------- Hook (appelé par Claude Code et Codex) ----------

function saveOriginal(text) {
  const dir = path.join(DIR, 'originals');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const limit = Date.now() - KEEP_DAYS * 864e5;
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).mtimeMs < limit) fs.unlinkSync(p);
  }
  const file = path.join(dir, crypto.createHash('sha256').update(text).digest('hex').slice(0, 12) + '.txt');
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

function hook(input, agent) {
  if (input.hook_event_name === 'UserPromptSubmit') {
    const advice = coach(input.prompt || '');
    return advice && { systemMessage: 'toksobre · ' + advice };
  }
  if (input.hook_event_name !== 'PostToolUse' || input.tool_name !== 'Bash') return null;
  const res = input.tool_response;
  const text = typeof res === 'string' ? res : res && res.stdout;
  if (typeof text !== 'string' || (res && res.isImage)) return null;
  const cleaned = optimize(text, (input.tool_input && input.tool_input.command) || '');
  if (cleaned === null) return null;

  const result = `${cleaned}\n[toksobre : sortie raccourcie, original complet dans ${saveOriginal(text)}]`;
  fs.appendFileSync(path.join(DIR, 'log.jsonl'),
    JSON.stringify({ t: new Date().toISOString(), agent, before: tokens(text), after: tokens(result) }) + '\n', { mode: 0o600 });
  if (agent === 'codex') return { decision: 'block', reason: result };
  return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...res, stdout: result } } };
}

function runHook(agent) {
  // Ne jamais gêner l'agent : en cas de problème, la sortie d'origine passe telle quelle.
  try {
    const out = hook(JSON.parse(fs.readFileSync(0, 'utf8')), agent);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch { /* silencieux */ }
}

// ---------- Installation ----------

const SCRIPT = path.join(DIR, 'toksobre.js');
const TARGETS = [
  { agent: 'claude', name: 'Claude Code', dir: CLAUDE, file: path.join(CLAUDE, 'settings.json') },
  { agent: 'codex', name: 'Codex', dir: CODEX, file: path.join(CODEX, 'hooks.json') },
];

const isOurs = (h) => /toksobre\.js" hook/.test(h.command || '');

function withoutHooks(config) {
  const hooks = {};
  for (const [event, groups] of Object.entries(config.hooks || {})) {
    const kept = groups
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !isOurs(h)) }))
      .filter((g) => g.hooks.length);
    if (kept.length) hooks[event] = kept;
  }
  const { hooks: _, ...rest } = config;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

function withHooks(config, agent) {
  const c = withoutHooks(config);
  const h = { type: 'command', command: `node "${SCRIPT.replace(/\\/g, '/')}" hook ${agent}`, timeout: 10 };
  const hooks = { ...(c.hooks || {}) };
  hooks.PostToolUse = [...(hooks.PostToolUse || []), { matcher: 'Bash', hooks: [h] }];
  hooks.UserPromptSubmit = [...(hooks.UserPromptSubmit || []), { hooks: [h] }];
  return { ...c, hooks };
}

function configure(install) {
  let found = false;
  if (install) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    if (path.resolve(__filename) !== path.resolve(SCRIPT)) fs.copyFileSync(__filename, SCRIPT);
  }
  for (const t of TARGETS) {
    if (!fs.existsSync(t.dir)) continue;
    found = true;
    const exists = fs.existsSync(t.file);
    if (!exists && !install) continue;
    const raw = exists ? fs.readFileSync(t.file, 'utf8') : '{}';
    let config;
    try { config = JSON.parse(raw); } catch {
      console.log(`✗ ${t.name} : ${t.file} n'est pas un JSON valide, je n'y touche pas.`);
      process.exitCode = 1;
      continue;
    }
    if (exists) fs.writeFileSync(t.file + '.toksobre-backup', raw, { mode: 0o600 });
    fs.writeFileSync(t.file, JSON.stringify(install ? withHooks(config, t.agent) : withoutHooks(config), null, 2) + '\n');
    console.log(`✓ ${t.name} : ${install ? 'activé' : 'retiré'} (${t.file})`);
    if (install && t.agent === 'codex') console.log('  → Dans Codex, tape /hooks et approuve toksobre, sinon il reste inactif.');
  }
  if (!found) console.log('Ni Claude Code ni Codex trouvé sur cette machine.');
  else if (install) console.log('Relance ton agent pour en profiter.');
}

// ---------- Rapports ----------

const nb = (n) => Math.round(n).toLocaleString('fr-FR').replace(/\s/g, ' ');
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0) + ' %';

function stats() {
  const file = path.join(DIR, 'log.jsonl');
  if (!fs.existsSync(file)) return console.log("Rien d'enregistré pour l'instant.");
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const before = rows.reduce((s, r) => s + r.before, 0);
  const after = rows.reduce((s, r) => s + r.after, 0);
  console.log(`${nb(rows.length)} sorties raccourcies depuis le ${rows[0].t.slice(0, 10)}`);
  console.log(`${nb(before)} → ${nb(after)} tokens (−${pct(before - after, before)}, estimation)`);
}

function* jsonlFiles(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* jsonlFiles(p);
    else if (e.name.endsWith('.jsonl')) yield p;
  }
}

const textOf = (c) => typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text || '').join('') : '';

// Ramène les deux formats d'historique à : appel {id, tool, command} ou résultat {id, text, failed}.
function events(o) {
  if (o.message && Array.isArray(o.message.content)) {
    return o.message.content.flatMap((c) =>
      c.type === 'tool_use' ? [{ id: c.id, tool: c.name, command: (c.input && c.input.command) || '' }]
        : c.type === 'tool_result' ? [{ id: c.tool_use_id, text: textOf(c.content), failed: c.is_error }] : []);
  }
  const p = o.payload || {};
  if (p.type === 'function_call' || p.type === 'custom_tool_call') {
    let a = {};
    try { a = JSON.parse(p.arguments); } catch { /* format libre */ }
    const cmd = a.cmd || a.command;
    return [{ id: p.call_id, tool: cmd ? 'Bash' : p.name, command: Array.isArray(cmd) ? cmd[cmd.length - 1] : cmd || '' }];
  }
  if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') return [{ id: p.call_id, text: textOf(p.output) }];
  return [];
}

async function audit() {
  const tools = {};
  let sessions = 0, total = 0, saved = 0, bash = 0;
  for (const dir of [path.join(CLAUDE, 'projects'), path.join(CODEX, 'sessions')]) {
    for (const file of jsonlFiles(dir)) {
      sessions++;
      const calls = {};
      for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        for (const e of events(o)) {
          if (e.tool) { calls[e.id] = e; continue; }
          const call = calls[e.id];
          if (!call) continue;
          delete calls[e.id];
          const n = tokens(e.text);
          total += n;
          tools[call.tool] = (tools[call.tool] || 0) + n;
          if (call.tool !== 'Bash') continue;
          bash += n;
          const cleaned = e.failed ? null : optimize(e.text, call.command);
          if (cleaned !== null) saved += n - tokens(cleaned);
        }
      }
    }
  }
  if (!total) return console.log('Aucun historique Claude Code ou Codex trouvé.');
  console.log(`${nb(sessions)} sessions analysées, ${nb(total)} tokens renvoyés par les outils (estimation)\n`);
  for (const [name, n] of Object.entries(tools).sort((a, b) => b[1] - a[1]).slice(0, 6)) {
    console.log(`  ${name.slice(0, 28).padEnd(28)} ${nb(n).padStart(12)}  ${pct(n, total).padStart(5)}`);
  }
  console.log(`\nAvec toksobre : −${nb(saved)} tokens, soit ${pct(saved, bash)} des sorties de commandes et ${pct(saved, total)} du total.`);
}

const HELP = `toksobre : moins de tokens inutiles dans Claude Code et Codex

  toksobre audit       analyse ton historique, sans rien modifier
  toksobre install     active le nettoyage et le coach
  toksobre stats       affiche les tokens évités
  toksobre uninstall   retire tout des configurations`;

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'hook') runHook(arg);
  else if (cmd === 'install') configure(true);
  else if (cmd === 'uninstall') configure(false);
  else if (cmd === 'stats') stats();
  else if (cmd === 'audit') audit();
  else console.log(HELP);
}

module.exports = { clean, optimize, coach, events, withHooks, withoutHooks };
