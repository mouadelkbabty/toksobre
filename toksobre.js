#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const HOME = os.homedir();
const DIR = process.env.TOKSOBRE_HOME || path.join(HOME, '.toksobre');
const CLAUDE = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
const CODEX = process.env.CODEX_HOME || path.join(HOME, '.codex');
const MIN_GAIN = 80; // en tokens ; en dessous, l'indication ajoutée ne vaut pas le coup
const KEEP_DAYS = 7;

// Estimation : environ 4 caractères par token.
const tokens = (s) => Math.ceil(s.length / 4);

// ---------- Texte : logs, builds, tests, stack traces ----------

const ALERT = /error|warn|fail|exception|fatal|critical|severe|timeout|timed out|denied|refused|invalid|unable|cannot|could ?n.t|illegal|erreur|échec|refus|caused by/i;
const STAMP = /^\s*\[?(?:\d{2,4}[-/]\d\d[-/]\d\d[T ]\d\d:\d\d(?::\d\d)?|\d{6} \d{6}|\d\d:\d\d:\d\d|(?:[A-Z][a-z]{2} )?[A-Z][a-z]{2} +\d+ \d\d:\d\d:\d\d(?: \d{4})?)(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?\]?/;
const QUIET = /\b(?:INFO|DEBUG|TRACE)\b|"(?:level|severity)" ?: ?"(?:info|debug|trace)"/i;
const ACCESS = /^\S+ \S+ \S+ \[[^\]]+\] "[A-Z]+ [^"]*" [23]\d\d /; // nginx, Apache, Tomcat : 2xx et 3xx
const FRAME = /^\s*at (?:[\w.@$]+\/+)*(?:org\.(?:springframework|apache|hibernate|junit|eclipse|jboss|gradle|codehaus|mockito|postgresql|slf4j)|java|javax|jakarta|jdk|sun|com\.(?:sun|zaxxer|fasterxml|microsoft|mysql|google\.common|intellij)|ch\.qos|io\.(?:netty|micrometer|undertow|nats)|net\.(?:bytebuddy|sf)|kotlin|kotlinx|scala|reactor|System|Microsoft)\.|^\s*at .*(?:node:internal|node_modules[\\/])/;
const PYFRAME = /^\s*File ".*(?:site-packages|[\\/]lib[\\/]python)/;
const NOISE = /^(?:\[INFO\] )?(?:Downloading|Downloaded) from |^Progress \(\d+\)|^npm http fetch |^Requirement already satisfied|^Collecting |^\s+(?:Using cached|Downloading) |^(?:Get|Hit|Ign):\d+ http|^(?:Selecting previously|Preparing to unpack|Unpacking|Setting up) |^> Task \S+(?: (?:UP-TO-DATE|NO-SOURCE|FROM-CACHE|SKIPPED))?$|^\s+(?:Compiling|Downloaded|Checking) \S+ v\d|^#\d+ (?:sha256:|extracting |\d+\.\d+ (?:Get:|Unpacking |Setting up |Selecting |Preparing ))/;
const PASS = /^\s*(?:✓|✔|√|ok \d+ - |PASS\b|--- PASS)|\bPASSED(?:\s+\[ *\d+%\])?$|^test .* \.\.\. ok$|^(?:\[INFO\] )?Tests run: \d+, Failures: 0, Errors: 0.*Time elapsed|^\[INFO\] Running \S+$/;

const template = (l) => l.replace(/\b[0-9a-f]{8,}(?:-[0-9a-f]{4,})*\b|\d+/gi, '#');

function kind(line, previous) {
  if (NOISE.test(line)) return 'noise';
  if (FRAME.test(line)) return 'frame';
  if (PYFRAME.test(line) || (previous === 'pyframe' && /^\s{4}/.test(line))) return 'pyframe';
  if (PASS.test(line)) return 'pass';
  const log = STAMP.test(line) || /^\{.*"(?:level|severity)"/.test(line);
  if (((log && QUIET.test(line)) || ACCESS.test(line)) && !ALERT.test(line)) return 'log';
  return 'same:' + (log ? line.replace(STAMP, '') : line);
}

function collapse(run, k) {
  const n = run.length;
  if (k === 'noise') return n < 3 ? run : [`[… ${n} lignes de téléchargement ou d'installation]`];
  if (k === 'frame' || k === 'pyframe') return n < 3 ? run : [run[0], `\t[… ${n - 1} lignes internes au framework]`];
  if (n < 4) return run;
  if (k === 'pass') return [`[… ${n} lignes de tests réussis]`];
  if (k === 'log') {
    // Une ligne par modèle de message, avec le nombre et l'heure de la dernière.
    const groups = new Map();
    for (const l of run) {
      const t = template(l);
      groups.set(t, [...(groups.get(t) || []), l]);
    }
    return [...groups.values()].flatMap((g) => {
      if (g.length < 4) return g;
      const last = (g[g.length - 1].match(STAMP) || [''])[0].trim();
      return [`${g[0]} [×${g.length} similaires${last && `, dernière ${last}`}]`];
    });
  }
  return [run[0], `[… même ligne ${n} fois]`];
}

// Une pile d'appels déjà affichée n'est pas répétée.
function dedupeTraces(lines) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < lines.length;) {
    let j = i;
    while (j < lines.length && /^\s*(?:at \S|\.\.\. \d+ (?:more|common))/.test(lines[j])) j++;
    if (j - i < 4) { out.push(...lines.slice(i, Math.max(j, i + 1))); i = Math.max(j, i + 1); continue; }
    const block = lines.slice(i, j).join('\n');
    out.push(...(seen.has(block) ? [`\t[… même pile d'appels que plus haut, ${j - i} lignes]`] : lines.slice(i, j)));
    seen.add(block);
    i = j;
  }
  return out;
}

// Rapport en arbre (mocha, jest, vitest) : retire les tests réussis et les titres qui ne contiennent qu'eux.
function dropPassedTests(lines) {
  const passed = lines.map((l) => /^\s*(?:✓|✔|√) /.test(l));
  const n = passed.filter(Boolean).length;
  if (n < 20) return lines;
  const indent = (l) => l.match(/^\s*/)[0].length;
  const drop = [...passed];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (drop[i] || !lines[i].trim()) continue;
    let children = 0, kept = 0;
    for (let j = i + 1; j < lines.length && (!lines[j].trim() || indent(lines[j]) > indent(lines[i])); j++) {
      if (lines[j].trim()) { children++; if (!drop[j]) kept++; }
    }
    drop[i] = children > 0 && kept === 0;
  }
  const out = lines.filter((l, i) => !drop[i] && (l.trim() || (i && !drop[i - 1] && lines[i - 1].trim())));
  out.splice(drop.slice(0, drop.indexOf(true)).filter((d, i) => lines[i].trim() || (i && lines[i - 1].trim())).length, 0, `[… ${n} tests réussis]`);
  return out;
}

const shortenBlobs = (s) => s.replace(/[A-Za-z0-9+/]{400,}={0,2}/g, (m) => `[… ${m.length} caractères encodés]`);

function shortenLines(s) {
  return s.split('\n').map((l) => l.length > 3000 ? `${l.slice(0, 800)} [… ${l.length - 1000} caractères] ${l.slice(-200)}` : l).join('\n');
}

// Vrai journal : une entrée par type de message, dans l'ordre d'apparition.
// Les alertes gardent trois exemples. Une entrée comprend ses lignes de suite (stack trace).
function groupLog(lines) {
  // Sans niveau de log, seuls les formats syslog et Apache sont sûrs : une date en tête peut être une donnée.
  const isEntry = (l) => STAMP.test(l) && (/\b(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|FATAL|SEVERE)\b/i.test(l) || /^\[?(?:[A-Z][a-z]{2} )?[A-Z][a-z]{2} +\d+ \d\d:/.test(l));
  if (lines.length < 20 || lines.filter(isEntry).length < lines.length * 0.3) return lines;
  const entries = [];
  for (const l of lines) {
    if (isEntry(l) || !entries.length) entries.push([l]);
    else entries[entries.length - 1].push(l);
  }
  const groups = new Map();
  for (const e of entries) {
    const key = template(e.join('\n').replace(STAMP, ''));
    groups.set(key, [...(groups.get(key) || []), e]);
  }
  const hidden = new Set();
  const notes = new Map();
  for (const g of groups.values()) {
    const shown = ALERT.test(g[0].join('\n')) ? 3 : 1;
    if (g.length < shown + 3) continue;
    g.slice(shown).forEach((e) => hidden.add(e));
    const last = (g[g.length - 1][0].match(STAMP) || [''])[0].trim();
    notes.set(g[shown - 1], ` [×${g.length} similaires${last && `, dernière ${last}`}]`);
  }
  return entries.filter((e) => !hidden.has(e)).flatMap((e) => notes.has(e) ? [e[0] + notes.get(e), ...e.slice(1)] : e);
}

function cleanText(text) {
  const lines = groupLog(dropPassedTests(dedupeTraces(shortenBlobs(text)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map((l) => l.replace(/\r+$/, '').replace(/^[\s\S]*\r/, '').trimEnd()))));
  const kinds = [];
  for (const l of lines) kinds.push(kind(l, kinds[kinds.length - 1]));
  const out = [];
  for (let i = 0; i < lines.length;) {
    let j = i + 1;
    while (j < lines.length && kinds[j] === kinds[i]) j++;
    out.push(...(lines[i] === '' ? [''] : collapse(lines.slice(i, j), kinds[i])));
    i = j;
  }
  return shortenLines(out.join('\n'));
}

// ---------- JSON, HTML, XML ----------

// [{a:1,b:2},{a:3,b:2}…] → {"communs":{"b":2},"colonnes":["a"],"lignes":[[1],[3]]}
function toTable(v) {
  if (Array.isArray(v)) {
    const isObject = (o) => o && typeof o === 'object' && !Array.isArray(o);
    const keys = v.length >= 5 && v.every(isObject) ? Object.keys(v[0]) : [];
    if (keys.length > 1 && v.every((o) => Object.keys(o).join('\0') === keys.join('\0'))) {
      const same = keys.filter((k) => v.every((o) => JSON.stringify(o[k]) === JSON.stringify(v[0][k])));
      const cols = keys.filter((k) => !same.includes(k));
      return {
        ...(same.length && { communs: Object.fromEntries(same.map((k) => [k, v[0][k]])) }),
        colonnes: cols,
        lignes: v.map((o) => cols.map((k) => toTable(o[k]))),
      };
    }
    return v.map(toTable);
  }
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toTable(x)]));
  return v;
}

// Renvoie null si le texte n'est pas du JSON.
function cleanJson(text) {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return null;
  try {
    const value = JSON.parse(t);
    // Retire seulement les espaces hors des chaînes.
    const min = t.replace(/("(?:\\.|[^"\\])*")|\s+/g, (m, str) => str || '');
    // Tableau seulement si l'aller-retour est exact (grands nombres, clés en double…).
    const table = JSON.stringify(value) === min ? JSON.stringify(toTable(value)) : min;
    return shortenBlobs(table.length < min.length ? table : min);
  } catch { return null; }
}

function cleanJsonLines(text) {
  const lines = text.trim().split('\n');
  if (lines.length < 5 || !lines.every((l) => l.startsWith('{'))) return null;
  const out = cleanJson(`[${lines.join(',')}]`);
  return out && out.length < text.length ? out : null;
}

function cleanMarkup(text) {
  if (/^\s*<(?:!doctype html|html)/i.test(text)) {
    return text
      .replace(/<(script|style|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, (m, tag) => m.length < 200 ? m : `<${tag}>[… ${m.length} caractères]</${tag}>`)
      .replace(/<!--[\s\S]*?-->/g, '').replace(/^\s+/gm, '');
  }
  if (/^\s*<\?xml/.test(text) && !/xml:space|CDATA|<pre/.test(text)) return text.replace(/>\s+</g, '>\n<');
  return null;
}

const cleanOutput = (text) => cleanJson(text) || cleanMarkup(text) || cleanText(text);

// ---------- Code et fichiers ----------

const GENERATED = /(?:^|[\\/])(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock)$|\.min\.(?:js|css)$|\.(?:js|css)\.map$/;
const CONFIG = /(?:^|[\\/])(?:package|composer|manifest|tsconfig[^\\/]*|settings[^\\/]*|appsettings[^\\/]*|[^\\/]*config|\.[^\\/]+)\.json$/i;
const REREAD = 'relis avec offset/limit pour le texte exact';

const ACCESSOR = /^[ \t]*public (?:final )?(?:[\w.<>[\], ?]+) (?:(?:get|is)\w*\(\)\s*\{\s*return (?:this\.)?\w+;|(?:set\w*\((?:final )?[\w.<>[\], ?]+ (\w+)\)\s*\{\s*(?:this\.)?\w+ = \1;))\s*\}[ \t]*$/;

// Chaque bloc retiré est remplacé par autant de lignes, pour garder les bons numéros.
function blank(lines, from, to, note) {
  lines[from] = note;
  for (let i = from + 1; i < to; i++) lines[i] = '';
}

// Commentaires de 4 lignes ou plus : seule la première phrase reste. Tous langages.
const COMMENT = {
  '//': /^(?:java|kt|kts|js|mjs|cjs|jsx|ts|tsx|mts|c|h|cc|cpp|hpp|cs|go|rs|swift|php|scala|groovy|gradle|dart|css|scss|less|vue|svelte|proto|m)$/,
  '#': /^(?:py|rb|sh|bash|zsh|pl|r|jl|ex|exs|yaml|yml|toml|tf|ps1|dockerfile|mk|cmake|nix|php)$/,
  '--': /^(?:sql|lua|hs|elm|ada|vhd)$/,
};
const CODE = (ext) => Object.values(COMMENT).some((re) => re.test(ext));
const KEEP = /TODO|FIXME|HACK|XXX|IMPORTANT|WARNING|ATTENTION|deprecated|eslint|@ts-|noinspection|pragma|go:build|#!|shellcheck|noqa/i;

function cleanComments(text, ext, onlyLicence = false) {
  const lines = text.split('\n');
  const marks = Object.keys(COMMENT).filter((k) => COMMENT[k].test(ext));
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    let j = i;
    let close = '';
    if (t.startsWith('/*') && marks.includes('//')) {
      while (j < lines.length && !lines[j].includes('*/')) j++;
      if (j < lines.length && lines[j].trim().endsWith('*/')) { j++; close = ' */'; } else continue;
    } else if (ext === 'py' && /^[rRuU]?("""|\'\'\')/.test(t) && /:\s*(?:#.*)?$/.test((lines.slice(0, i).filter((l) => l.trim()).pop() || ''))) {
      const q = t.match(/"""|\'\'\'/)[0];
      if (t.split(q).length > 2) continue;
      for (j = i + 1; j < lines.length && !lines[j].includes(q); j++);
      if (j < lines.length && lines[j].trim().endsWith(q)) { j++; close = q; } else continue;
    } else {
      const m = marks.find((k) => t.startsWith(k));
      if (!m) continue;
      while (j < lines.length && lines[j].trim().startsWith(m)) j++;
    }
    const block = lines.slice(i, j);
    const legal = /licen[sc]e|copyright/i.test(block.join('\n'));
    if (block.length >= 4 && (legal || !onlyLicence) && !KEEP.test(block.join('\n'))) {
      const at = block.findIndex((l) => /[A-Za-zÀ-ÿ]{2}/.test(l));
      const open = lines[i].match(/^\s*(?:\/\*+|[rRuU]?"""|[rRuU]?\'\'\'|\/\/[/!]*|#+|--+)/)[0];
      const first = legal ? 'Licence' : at < 0 ? '' : block[at].trim().replace(/^(?:\/\*+|\*+|[rRuU]?"""|[rRuU]?\'\'\'|\/\/[/!]*|#+|--+)\s*/, '');
      blank(lines, i, j, `${open} ${first} [toksobre : +${block.length - 1} lignes de commentaire]${close}`);
    }
    i = j - 1;
  }
  return lines.join('\n');
}

// Mode max : dans les longs fichiers, le corps des longues fonctions est masqué.
// L'agent garde le plan du fichier avec les vrais numéros de ligne, et relit la plage utile.
const MAX_FILE_LINES = 300;
const MAX_BODY_LINES = 12;
const FUNCTION = /^\s*(?!(?:if|else|for|foreach|while|switch|catch|try|do|return|synchronized|using|lock|with|match|describe|class|interface|enum|struct|namespace|module|impl|trait|object|record|extension|type)\b)(?:.*\)[^;()]*\{|.*=>\s*\{|(?:async\s+)?def\s.*|.*\bfunc(?:tion)?\b.*\{|.*\bfn\s.*\{)\s*$/;

function skeleton(text) {
  const lines = text.split('\n');
  if (lines.length < MAX_FILE_LINES) return text;
  const indent = (l) => l.match(/^\s*/)[0].length;
  for (let i = 0; i < lines.length; i++) {
    if (!FUNCTION.test(lines[i])) continue;
    const base = indent(lines[i]);
    let start = i + 1;
    if (/^\s*(?:async\s+)?def\s/.test(lines[i])) while (start < lines.length && !/:\s*(?:#.*)?$/.test(lines[start - 1]) && start - i < 15) start++;
    let end = start;
    while (end < lines.length && (!lines[end].trim() || indent(lines[end]) > base)) end++;
    while (end > start && !lines[end - 1].trim()) end--;
    // Un bloc qui contient presque tout le fichier n'est pas une fonction à masquer.
    if (end - start < MAX_BODY_LINES || end - start > lines.length / 2) continue;
    blank(lines, start, end, `${' '.repeat(base + 2)}[toksobre : corps masqué, lignes ${start + 1} à ${end}]`);
    i = end - 1;
  }
  return lines.join('\n');
}

function cleanJava(text) {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    // Imports regroupés par package, sans perte.
    if (/^import [\w.*]+;\s*$/.test(lines[i])) {
      let j = i, n = 0;
      const packages = new Map();
      for (let m; j < lines.length && ((m = lines[j].match(/^import ([\w.]+)\.([\w*]+);\s*$/)) || !lines[j].trim()); j++) {
        if (m) { packages.set(m[1], [...(packages.get(m[1]) || []), m[2]]); n++; }
      }
      if (n >= 5) {
        const list = [...packages].map(([p, c]) => c.length > 1 ? `${p}.{${c.join(',')}}` : `${p}.${c[0]}`).join(' ');
        blank(lines, i, j, `// [toksobre : ${n} imports] ${list}`);
      }
      i = Math.max(i, j - 1);
    // Getters et setters sans logique.
    } else if (/^[ \t]*public /.test(lines[i])) {
      const names = [];
      let end = i;
      for (let k = i; k < lines.length;) {
        if (!lines[k].trim()) { k++; continue; }
        const size = [1, 3].find((s) => ACCESSOR.test(lines.slice(k, k + s).join('\n')));
        if (!size) break;
        names.push(lines[k].match(/(\w+)\(/)[1]);
        k += size;
        end = k;
      }
      if (names.length >= 4) {
        blank(lines, i, end, `    // [toksobre : accesseurs simples, ${REREAD}] ${names.join(' ')}`);
        i = end - 1;
      }
    }
  }
  return lines.join('\n');
}

const extension = (file) => (path.basename(file).match(/\.([^.]+)$/) || [, path.basename(file)])[1].toLowerCase();

function cleanFile(file, text, max) {
  const ext = extension(file);
  if (GENERATED.test(file)) return `${text.slice(0, 1500)}\n[toksobre : fichier généré de ${text.length} caractères, cherche dedans avec grep]`;
  if (/^(?:json|geojson|har)$/.test(ext)) return CONFIG.test(file) || text.length < 4000 ? text : cleanJson(text) || text;
  if (/^(?:jsonl|ndjson)$/.test(ext)) return cleanJsonLines(text) || cleanText(text);
  if (/\.(?:log|out|txt|trace)(?:\.\d+)?$/.test(file)) return cleanText(text);
  if (!CODE(ext)) return shortenBlobs(text);
  let code = /^(?:java|kt)$/.test(ext) ? cleanJava(text) : text;
  code = cleanComments(code, ext, tokens(text) < 1000);
  return shortenBlobs(max ? skeleton(code) : code);
}

// ---------- Documents : docx, xlsx, pptx, odt, pdf ----------

const OFFICE = /\.(?:docx|xlsx|pptx|odt)$/i;
const MAX_UNZIPPED = 50e6;

function unzip(buffer) {
  const files = {};
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('archive illisible');
  let at = buffer.readUInt32LE(end + 16);
  for (let n = buffer.readUInt16LE(end + 10); n > 0; n--) {
    const method = buffer.readUInt16LE(at + 10);
    const size = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const local = buffer.readUInt32LE(at + 42);
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength);
    if (/\.xml$/.test(name)) {
      const from = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(from, from + size);
      files[name] = () => (method ? zlib.inflateRawSync(data, { maxOutputLength: MAX_UNZIPPED }) : data).toString('utf8');
    }
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
  }
  return files;
}

const plain = (xml) => xml.replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&amp;/g, '&');

function officeText(file) {
  const files = unzip(fs.readFileSync(file));
  const parts = (re) => Object.keys(files).filter((f) => re.test(f)).sort((a, b) => a.match(/\d+/) - b.match(/\d+/));
  const tidy = (t) => t.replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();

  if (/\.xlsx$/i.test(file)) {
    const shared = files['xl/sharedStrings.xml'] ? files['xl/sharedStrings.xml']().match(/<si\b[\s\S]*?<\/si>|<si\/>/g) || [] : [];
    const names = [...files['xl/workbook.xml']().matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => plain(m[1]));
    return parts(/^xl\/worksheets\/sheet\d+\.xml$/).map((f, i) => {
      const rows = [...files[f]().matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((r) => {
        const row = [];
        for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const ref = (c[1].match(/\br="([A-Z]+)/) || [])[1];
          const col = ref ? [...ref].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1 : row.length;
          const raw = ((c[2] || '').match(/<(?:v|t)\b[^>]*>([\s\S]*?)<\/(?:v|t)>/) || [])[1] || '';
          row[col] = plain(/\bt="s"/.test(c[1]) ? shared[+raw] || '' : raw);
        }
        return Array.from(row, (v) => /[\t\n]/.test(v || '') ? JSON.stringify(v) : v || '').join('\t');
      });
      return `# ${names[i] || f}\n${rows.join('\n')}`;
    }).join('\n\n');
  }
  if (/\.pptx$/i.test(file)) {
    return parts(/^ppt\/slides\/slide\d+\.xml$/).map((f, i) =>
      `# Diapositive ${i + 1}\n${tidy(plain(files[f]().replace(/<\/a:p>/g, '\n')))}`).join('\n\n');
  }
  const xml = (files['word/document.xml'] || files['content.xml'])();
  return tidy(plain(xml
    .replace(/>\s+</g, '><')
    .replace(/<w:pStyle w:val="(?:Heading|Titre)(\d)"\/>/g, (m, n) => '#'.repeat(+n) + ' ')
    .replace(/<w:tab\/>|<text:tab\/>/g, '\t').replace(/<w:br\/>|<text:line-break\/>/g, '\n')
    .replace(/<(w:tc|table:table-cell)\b[^>]*>([\s\S]*?)<\/\1>/g, (m, tag, cell) => cell.replace(/<\/w:p>|<\/text:p>/g, ' ') + '| ')
    .replace(/<\/w:p>|<\/w:tr>|<\/text:p>|<\/text:h>|<\/table:table-row>/g, '\n')));
}

// pdftotext est fourni avec Git pour Windows et avec poppler. Sans lui, le PDF n'est pas touché.
function pdfText(file) {
  const r = spawnSync('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], { encoding: 'utf8', timeout: 8000, maxBuffer: MAX_UNZIPPED });
  if (r.status !== 0 || !r.stdout) return null;
  const pages = r.stdout.replace(/\f$/, '').split('\f');
  // Une page presque sans texte est sans doute un scan ou un schéma : il faut la voir.
  if (pages.some((p) => p.replace(/\s/g, '').length < 100)) return null;
  const text = pages.map((p, i) => `--- page ${i + 1} ---\n${p.replace(/ {3,}/g, '  ').replace(/\n{3,}/g, '\n\n').trim()}`).join('\n');
  return { text, pages: pages.length };
}

function readDocument(file) {
  try {
    if (OFFICE.test(file)) return console.log(officeText(file));
    const pdf = /\.pdf$/i.test(file || '') && pdfText(file);
    if (pdf) return console.log(pdf.text);
    console.log(/\.pdf$/i.test(file || '') ? 'Texte non extrait : pdftotext absent, ou PDF contenant des pages scannées.' : 'Formats acceptés : docx, xlsx, pptx, odt, pdf.');
  } catch (e) { console.log(`Lecture impossible : ${e.message}`); }
  process.exitCode = 1;
}

// ---------- Recherches, listes de fichiers, diffs ----------

// chemin:12:code répété → le chemin une seule fois, puis 12:code.
function groupMatches(text) {
  const out = [];
  let current = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^((?:[A-Za-z]:)?[^:\s][^:]*):(\d+:.*)$/);
    if (!m) { current = null; out.push(line); continue; }
    if (m[1] !== current) out.push(current = m[1]);
    out.push(m[2]);
  }
  const grouped = out.join('\n');
  return grouped.length < text.length ? grouped : text;
}

// Renvoie null si ce n'est pas une liste de chemins.
function groupPaths(paths) {
  if (paths.length < 15 || !paths.every((p) => /^[^\s:*?"<>|]+$/.test(p) && !p.endsWith('/')) || !paths.some((p) => p.includes('/'))) return null;
  const dirs = new Map();
  for (const p of paths) {
    const i = p.lastIndexOf('/') + 1;
    dirs.set(p.slice(0, i), [...(dirs.get(p.slice(0, i)) || []), p.slice(i)]);
  }
  return [...dirs].map(([d, files]) => files.length > 1 ? `${d}{${files.join(',')}}` : d + files[0]);
}

// Empreinte courte, auteur et date sur une ligne. Le message et le diff ne changent pas.
const cleanGitLog = (text) => text.replace(/^commit ([0-9a-f]{10})[0-9a-f]{30}(.*)\n(?:Merge: .*\n)?Author: +(.*?) <[^>\n]*>\nDate: +(.*)$/gm, 'commit $1$2 $3, $4');

const cleanGitStatus = (text) => text.replace(/^\s*\(use "git .*\n/gm, '');

function cleanDiff(text) {
  return text.split(/^(?=diff --git )/m).map((part) => {
    const file = (part.match(/^diff --git a\/(\S+)/) || [])[1];
    return file && GENERATED.test(file) ? `diff --git ${file} [toksobre : fichier généré, ${part.split('\n').length} lignes de diff]\n` : part;
  }).join('');
}

const READS = /^\s*(?:sudo\s+)?(?:cat|head|tail|sed|awk|less|more|bat|nl|diff|type|Get-Content|git\s+(?:-\S+\s+)*blame)\b/;
const isLogFile = (c) => /\.(?:log|out)\b/.test(c);

function cleanCommand(command, text, max) {
  const parts = command.split(/&&|\|\||;|\n/).filter((c) => c.trim() && !/^\s*cd\s/.test(c));
  if (parts.some((c) => /^\s*git\s+(?:-\S+\s+)*(?:diff|show|log)\b/.test(c))) return cleanDiff(cleanGitLog(text));
  if (parts.some((c) => /^\s*git\s+(?:-\S+\s+)*status\b/.test(c))) return cleanGitStatus(text);
  if (parts.some((c) => /^\s*(?:grep|rg|git\s+grep)\b/.test(c))) return groupMatches(text);
  // Du code lu par une commande doit rester exact, sinon l'agent rate ses modifications.
  if (parts.some((c) => READS.test(c) && !isLogFile(c))) {
    const file = parts.length === 1 && parts[0].match(/^\s*cat\s+(["']?)([^\s"'|<>*]+)\1\s*$/);
    return file ? cleanFile(file[2], text, max) : text;
  }
  const list = groupPaths(text.trim().split('\n'));
  return list ? list.join('\n') : cleanOutput(text);
}

// ---------- Commandes en échec dans Claude Code ----------

// Claude Code ne laisse pas modifier la sortie d'une commande en échec. Pour les builds et les tests,
// l'échec est donc noté dans la sortie, puis rendu lisible par restoreFailure.
const BUILD = /^\s*(?:cd\s+\S+\s*&&\s*)?(?:\.[\\/])?(?:mvnw?|gradlew?|ant|npm|pnpm|yarn|npx|bun|pytest|python3?\s+-m\s+(?:pytest|unittest)|jest|vitest|tsc|eslint|cargo|go\s+(?:test|build|vet)|dotnet|make|docker)\b/;
const FAILED = /\n?\[toksobre-echec\]\n?/;

function markFailure(input, mode) {
  const c = input.command || '';
  // En mode auto, une commande modifiée peut être refusée.
  if (mode === 'auto' || input.run_in_background || !BUILD.test(c) || /\n|<<|\|\||#|&\s*$|\\$/.test(c)) return null;
  return { ...input, command: `${c.trim().replace(/;$/, '')} || echo "[toksobre-echec]"` };
}

const restoreFailure = (s) => FAILED.test(s) ? `[La commande a échoué]\n${s.replace(FAILED, '')}` : s;

// ---------- Aiguillage par outil ----------

const worthIt = (before, after) => tokens(before) - tokens(after) >= Math.max(MIN_GAIN, tokens(before) * 0.1);

// Renvoie { response, before, after } ou null s'il n'y a rien à gagner.
// keep(texte) range l'original et renvoie son chemin.
function shorten(tool, input, res, keep = () => 'x'.repeat(50), max = false) {
  const done = (before, after, response) => ({ response, before: tokens(before), after: tokens(after) });
  const command = (input && input.command) || '';

  const withOriginal = (before, after) => `${after}\n[toksobre : raccourci, original dans ${keep(before)}]`;

  if (tool === 'Bash') {
    if (typeof res === 'string') {
      const after = cleanCommand(command, res, max);
      if (!worthIt(res, after)) return null;
      const text = withOriginal(res, after);
      return done(res, text, text);
    }
    if (!res || typeof res.stdout !== 'string' || res.isImage) return null;
    if (res.persistedOutputPath) {
      // Très grosse sortie : Claude Code n'en montre que le début. On montre plutôt tout le contenu utile.
      // Claude Code efface ces fichiers au bout d'un moment : l'audit peut ne plus les trouver.
      if (res.persistedOutputSize > MAX_UNZIPPED || !fs.existsSync(res.persistedOutputPath)) return null;
      const full = restoreFailure(fs.readFileSync(res.persistedOutputPath, 'utf8'));
      const short = cleanCommand(command, full, max);
      if (short.length > 12000 || !worthIt(full, short)) return null;
      const { persistedOutputPath, persistedOutputSize, ...others } = res;
      const text = `${short}\n[toksobre : raccourci, original dans ${persistedOutputPath}]`;
      return done(text, text, { ...others, stdout: text });
    }
    const stdout = restoreFailure(res.stdout);
    const stderr = res.stderr || '';
    const both = stdout + (stderr && '\n' + stderr);
    const out = cleanCommand(command, stdout, max);
    const err = stderr && cleanText(stderr);
    if (worthIt(both, out + err)) {
      const text = withOriginal(both, out);
      return done(both, text + err, { ...res, stdout: text, stderr: err });
    }
    return stdout === res.stdout ? null : done(both, both, { ...res, stdout });
  }

  if (tool === 'Read') {
    if (res && res.type === 'pdf' && !(input && input.pages)) {
      const pdf = pdfText(res.file.filePath);
      if (!pdf) return null;
      const content = `[toksobre : texte seul de ${pdf.pages} pages ; relis avec le paramètre pages pour voir les images et la mise en page]\n${pdf.text}`;
      const n = content.split('\n').length;
      // Estimation prudente : 1 000 tokens par page pour l'image, en plus du texte.
      return { before: tokens(pdf.text) + pdf.pages * 1000, after: tokens(content), response: { type: 'text', file: { filePath: res.file.filePath, content, numLines: n, startLine: 1, totalLines: n } } };
    }
    const f = res && res.type === 'text' && res.file;
    // Une lecture ciblée reste toujours exacte : c'est la porte de sortie de l'agent.
    if (!f || typeof f.content !== 'string' || (input && (input.offset || input.limit))) return null;
    let after = cleanFile(f.filePath || '', f.content, max);
    if (!worthIt(f.content, after)) return null;
    if (!CODE(extension(f.filePath))) after = `[toksobre : vue réduite, numéros de ligne non valables, ${REREAD}]\n${after}`;
    return done(f.content, after, { ...res, file: { ...f, content: after } });
  }

  if (tool === 'Grep' && res && typeof res.content === 'string' && res.mode === 'content') {
    const after = groupMatches(res.content);
    return worthIt(res.content, after) ? done(res.content, after, { ...res, content: after }) : null;
  }

  if ((tool === 'Glob' || tool === 'Grep') && res && Array.isArray(res.filenames)) {
    const list = groupPaths(res.filenames);
    const before = res.filenames.join('\n');
    return list && worthIt(before, list.join('\n')) ? done(before, list.join('\n'), { ...res, filenames: list }) : null;
  }

  if (/^mcp__/.test(tool)) {
    const blocks = Array.isArray(res) ? res : res && Array.isArray(res.content) ? res.content : typeof res === 'string' ? [{ type: 'text', text: res }] : null;
    if (!blocks || !blocks.length || !blocks.every((b) => b.type === 'text' && typeof b.text === 'string')) return null;
    const before = blocks.map((b) => b.text).join('\n');
    const after = blocks.map((b) => cleanOutput(b.text)).join('\n');
    if (!worthIt(before, after)) return null;
    const text = withOriginal(before, after);
    return done(before, text, typeof res === 'string' ? text : [{ type: 'text', text }]);
  }
  return null;
}

// ---------- Coach ----------

function coach(prompt) {
  const p = prompt.trim();
  if (tokens(p) > 3000) {
    return 'Prompt très long : mets les logs ou les données dans un fichier et donne son chemin. toksobre pourra les réduire.';
  }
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

const SHORT_ANSWERS = "Réponds de façon concise : pas d'introduction, pas de récapitulatif de ce qui est déjà visible, pas de code répété sans changement. Garde les avertissements et les explications nécessaires.";

function options() {
  try { return JSON.parse(fs.readFileSync(path.join(DIR, 'options.json'), 'utf8')); } catch { return {}; }
}

function hook(input, agent) {
  const event = input.hook_event_name;
  const specific = (o) => ({ hookSpecificOutput: { hookEventName: event, ...o } });

  if (event === 'SessionStart') {
    const read = `Pour lire un docx, xlsx, pptx${agent === 'codex' ? ', odt ou pdf' : ' ou odt'} : node "${SCRIPT_PATH}" lire <fichier>`;
    return specific({ additionalContext: [options().court && SHORT_ANSWERS, read].filter(Boolean).join('\n') });
  }
  if (event === 'UserPromptSubmit') {
    const advice = coach(input.prompt || '');
    return advice && { systemMessage: 'toksobre · ' + advice };
  }
  if (event === 'PreToolUse') {
    // Évite qu'une vue réduite soit réécrite dans un vrai fichier.
    if (/^(?:Write|Edit|MultiEdit)$/.test(input.tool_name)) {
      const { content = '', new_string: text = '', edits = [] } = input.tool_input || {};
      return /\[toksobre : /.test(content + text + JSON.stringify(edits)) && specific({
        permissionDecision: 'deny',
        permissionDecisionReason: `Ce texte contient un repère toksobre issu d'une vue réduite. Pour le fichier concerné, ${REREAD}, puis recommence.`,
      });
    }
    const updatedInput = input.tool_name === 'Bash' && markFailure(input.tool_input || {}, input.permission_mode);
    return updatedInput && specific({ updatedInput });
  }
  if (event !== 'PostToolUse') return null;
  const r = shorten(input.tool_name, input.tool_input, input.tool_response, saveOriginal, options().max);
  if (!r) return null;
  if (r.after < r.before) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(DIR, 'log.jsonl'),
      JSON.stringify({ t: new Date().toISOString(), agent, tool: input.tool_name, before: r.before, after: r.after }) + '\n', { mode: 0o600 });
  }
  if (agent === 'codex') {
    const x = r.response;
    // Codex ne donne pas le code de sortie aux hooks, et son en-tête disparaît quand on remplace la sortie.
    return { decision: 'block', reason: typeof x === 'string' ? `${x}\n[code de sortie non transmis]` : x[0].text };
  }
  return specific({ updatedToolOutput: r.response });
}

function runHook(agent) {
  // Ne jamais gêner l'agent : en cas de problème, la sortie d'origine passe telle quelle.
  if (process.env.TOKSOBRE_OFF) return;
  try {
    const out = hook(JSON.parse(fs.readFileSync(0, 'utf8')), agent);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch { /* silencieux */ }
}

// ---------- Installation ----------

const SCRIPT = path.join(DIR, 'toksobre.js');
const SCRIPT_PATH = SCRIPT.replace(/\\/g, '/');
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
  const h = { type: 'command', command: `node "${SCRIPT_PATH}" hook ${agent}`, timeout: 10 };
  const hooks = { ...(c.hooks || {}) };
  const add = (event, matcher) => {
    hooks[event] = [...(hooks[event] || []), { ...(matcher && { matcher }), hooks: [h] }];
  };
  add('PostToolUse', agent === 'claude' ? 'Bash|Read|Grep|Glob|mcp__.*' : 'Bash|mcp__.*');
  add('UserPromptSubmit');
  if (agent === 'claude') add('PreToolUse', 'Bash|Write|Edit|MultiEdit');
  add('SessionStart');
  return { ...c, hooks };
}

function configure(install, flags = []) {
  let found = false;
  const opts = { court: flags.includes('--court'), max: flags.includes('--max') };
  if (install) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(DIR, 'options.json'), JSON.stringify(opts));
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

const textOf = (c) => typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text || '').join('\n') : '';

// Ramène les deux formats d'historique à : message {text}, appel {id, tool, input} ou résultat {id, text, res}.
function events(o) {
  if (o.message && o.message.content) {
    const c = o.message.content;
    if (typeof c === 'string') return [{ text: c }];
    return c.flatMap((x) =>
      x.type === 'text' ? [{ text: x.text }]
        : x.type === 'tool_use' ? [{ id: x.id, tool: x.name, input: x.input || {} }]
          : x.type === 'tool_result' ? [{ id: x.tool_use_id, text: textOf(x.content), res: x.is_error ? null : o.toolUseResult, failed: x.is_error }] : []);
  }
  const p = o.payload || {};
  if (p.type === 'message' && p.role !== 'developer' && p.role !== 'system') return [{ text: textOf(p.content) }];
  if (p.type === 'function_call' || p.type === 'custom_tool_call') {
    let a = {};
    try { a = JSON.parse(p.arguments); } catch { /* format libre */ }
    const cmd = a.cmd || a.command;
    return [{ id: p.call_id, tool: cmd ? 'Bash' : p.name, input: cmd ? { command: Array.isArray(cmd) ? cmd[cmd.length - 1] : cmd } : a }];
  }
  if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') return [{ id: p.call_id, text: textOf(p.output), res: textOf(p.output) }];
  return [];
}

function gainOf(call, e, max) {
  // Un build en échec sera traité comme une sortie normale une fois toksobre installé.
  const res = e.failed && call.tool === 'Bash' && markFailure(call.input) ? e.text : e.res;
  // Le texte de l'historique ne contient pas les pages d'un PDF : r.before est alors plus juste.
  let r = null;
  try { r = res && shorten(call.tool, call.input, res, undefined, max); } catch { /* entrée illisible : comptée sans gain */ }
  return r ? { n: r.before, gain: Math.max(0, r.before - r.after) } : { gain: 0 };
}

async function audit(max) {
  const tools = {};
  let sessions = 0, total = 0, saved = 0;
  for (const dir of [path.join(CLAUDE, 'projects'), path.join(CODEX, 'sessions')]) {
    for (const file of jsonlFiles(dir)) {
      sessions++;
      const calls = {};
      for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
        let list;
        try { list = events(JSON.parse(line)); } catch { continue; }
        for (const e of list) {
          if (e.tool) calls[e.id] = e;
          const call = !e.tool && calls[e.id];
          const { n = tokens(e.tool ? JSON.stringify(e.input) : e.text || ''), gain } = call ? gainOf(call, e, max) : {};
          total += n;
          if (!call) continue;
          delete calls[e.id];
          const t = tools[call.tool] || (tools[call.tool] = { n: 0, gain: 0 });
          t.n += n;
          t.gain += gain;
          saved += gain;
        }
      }
    }
  }
  if (!total) return console.log('Aucun historique Claude Code ou Codex trouvé.');
  console.log(`${nb(sessions)} sessions analysées, ${nb(total)} tokens de conversation (estimation)\n`);
  console.log(`  ${'Sorties de'.padEnd(28)} ${'tokens'.padStart(12)}  ${'évitables'.padStart(12)}`);
  for (const [name, t] of Object.entries(tools).sort((a, b) => b[1].n - a[1].n).slice(0, 8)) {
    console.log(`  ${name.slice(0, 28).padEnd(28)} ${nb(t.n).padStart(12)}  ${nb(t.gain).padStart(12)}  −${pct(t.gain, t.n)}`);
  }
  console.log(`\nAvec toksobre : −${nb(saved)} tokens, soit ${pct(saved, total)} de toute la conversation.`);
  console.log('Hors instructions internes de l\'agent et réflexion du modèle, qui ne sont pas dans ce calcul.');
}

const HELP = `toksobre : moins de tokens inutiles dans Claude Code et Codex

  toksobre audit       analyse ton historique, sans rien modifier
  toksobre install     active le nettoyage et le coach
                       --max    masque le corps des longues fonctions dans les gros fichiers
                       --court  demande des réponses plus concises
  toksobre lire FICHIER   affiche le texte d'un docx, xlsx, pptx, odt ou pdf
  toksobre stats       affiche les tokens évités
  toksobre uninstall   retire tout des configurations`;

if (require.main === module) {
  const [cmd, arg, ...rest] = process.argv.slice(2);
  if (cmd === 'hook') runHook(arg);
  else if (cmd === 'install') configure(true, [arg, ...rest]);
  else if (cmd === 'uninstall') configure(false);
  else if (cmd === 'stats') stats();
  else if (cmd === 'audit') audit(arg === '--max');
  else if (cmd === 'lire') readDocument(arg);
  else console.log(HELP);
}

module.exports = { cleanText, cleanJson, cleanJava, cleanComments, skeleton, cleanFile, officeText, cleanCommand, cleanMarkup, groupLog, groupPaths, markFailure, shorten, coach, hook, events, withHooks, withoutHooks };
