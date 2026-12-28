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

// Plus lente mais plus juste, pour comparer deux écritures : mots, chiffres par 3, ponctuation.
function weigh(s) {
  let n = 0;
  for (const m of s.match(/\p{L}+|\d{1,3}|\s{2,}|\n|[^\s\p{L}\d]+/gu) || []) n += /^\p{L}/u.test(m) ? 1 + Math.floor((m.length - 1) / 7) : /^[\s\d]/.test(m) ? 1 : Math.ceil(m.length / 2);
  return n;
}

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

// Une donnée encodée dans une adresse web fait partie du lien : elle reste entière.
const shortenBlobs = (s) => s.replace(/[A-Za-z0-9+/]{400,}={0,2}/g, (m, i) =>
  /https?:\/\/\S*$/.test(s.slice(Math.max(0, i - 300), i)) ? m : `[… ${m.length} caractères encodés]`);

// Coupe seulement les lignes minifiées. Un long paragraphe contient beaucoup d'espaces : il reste entier.
function shortenLines(s) {
  const minified = (l) => l.length > 3000 && (l.match(/\s/g) || []).length < l.length * 0.04;
  return s.split('\n').map((l) => minified(l) ? `${l.slice(0, 800)} [… ${l.length - 1000} caractères] ${l.slice(-200)}` : l).join('\n');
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

const isObject = (o) => Boolean(o) && typeof o === 'object' && !Array.isArray(o);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Sépare ce qui est commun à tous les objets, ce qui se déduit d'un autre champ, et le reste.
// Les noms de champs restent dans chaque élément : rien n'est à deviner par la position.
function factor(rows) {
  const common = {}, derived = {};
  const rest = rows.map(() => ({}));
  const keys = Object.keys(rows[0]).filter((k) => rows.every((r) => k in r));
  for (const k of keys) {
    const values = rows.map((r) => r[k]);
    if (values.every((v) => same(v, values[0]))) { common[k] = values[0]; continue; }
    if (values.every((v) => isObject(v) && Object.keys(v).length)) {
      const sub = factor(values);
      if (Object.keys(sub.common).length) common[k] = sub.common;
      if (Object.keys(sub.derived).length) derived[k] = sub.derived;
      sub.rest.forEach((v, i) => { if (Object.keys(v).length) rest[i][k] = v; });
      continue;
    }
    // "https://…/issues/12" avec number: 12 → "https://…/issues/{number}"
    const base = typeof values[0] === 'string' && values[0].length > 15 && keys.find((j) => {
      if (j === k || !/^\w+$/.test(j) || derived[j] || !['string', 'number'].includes(typeof rows[0][j]) || rows.every((r) => same(r[j], rows[0][j]))) return false;
      const model = templateOf(values[0], rows[0][j], j);
      return model && rows.every((r) => typeof r[k] === 'string' && ['string', 'number'].includes(typeof r[j]) && templateOf(r[k], r[j], j) === model);
    });
    if (base) derived[k] = templateOf(values[0], rows[0][base], base);
    else values.forEach((v, i) => { rest[i][k] = compact(v); });
  }
  rows.forEach((r, i) => Object.keys(r).forEach((k) => { if (!keys.includes(k)) rest[i][k] = compact(r[k]); }));
  return { common, derived, rest };
}

function templateOf(text, value, name) {
  const v = String(value);
  const i = v && !/[{}]/.test(text) ? text.lastIndexOf(v) : -1;
  return i < 0 ? null : `${text.slice(0, i)}{${name}}${text.slice(i + v.length)}`;
}

function compact(v) {
  if (Array.isArray(v)) {
    if (v.length >= 2 && v.every((o) => isObject(o) && Object.keys(o).length)) {
      const { common, derived, rest } = factor(v);
      const out = {
        ...(Object.keys(common).length && { communs: common }),
        ...(Object.keys(derived).length && { deduits: derived }),
        elements: rest,
      };
      if (JSON.stringify(out).length < JSON.stringify(v).length * 0.95) return out;
    }
    return v.map(compact);
  }
  return isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, compact(x)])) : v;
}

const LEGEND = '[communs : valeurs identiques dans tous les éléments ; deduits : remplacer {champ} par sa valeur]';

// ---- Tableau : les noms de champs sont écrits une seule fois, dans l'en-tête ----

const SEP = '|';

// { a: { b: 1 } } → { 'a.b': 1 }. Renvoie null si un nom de champ rendrait le résultat ambigu.
function flatten(o, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(o)) {
    if (!k || /[.|{}[\]\n:,"]/.test(k)) return null;
    if (isObject(v) && Object.keys(v).length) { if (!flatten(v, `${prefix}${k}.`, out)) return null; }
    else out[prefix + k] = v;
  }
  return out;
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function layout(items) {
  const rows = items.map((o) => flatten(o));
  if (rows.some((r) => !r)) return null;
  const names = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const common = {}, derived = {}, subs = {};
  let columns = [];
  for (const c of names) {
    if (rows.length > 1 && rows.every((r) => has(r, c) && same(r[c], rows[0][c]))) common[c] = rows[0][c];
    else columns.push(c);
  }
  const scalar = (v) => typeof v === 'number' || (typeof v === 'string' && v !== '');
  for (const c of [...columns]) {
    if (!rows.every((r) => typeof r[c] === 'string' && r[c].length > 11)) continue;
    const base = columns.find((j) => {
      if (j === c || !rows.every((r) => scalar(r[j]))) return false;
      const model = templateOf(rows[0][c], rows[0][j], j);
      return model && rows.every((r) => templateOf(r[c], r[j], j) === model);
    });
    if (!base || has(derived, base)) continue;
    derived[c] = templateOf(rows[0][c], rows[0][base], base);
    columns = columns.filter((x) => x !== c);
  }
  // Début d'adresse ou de chemin commun à toute la colonne.
  const prefixes = {};
  for (const c of columns) {
    const values = rows.filter((r) => has(r, c)).map((r) => r[c]);
    if (values.length < 3 || !values.every((v) => typeof v === 'string' && v.length > 15)) continue;
    let p = values[0];
    for (const v of values) while (!v.startsWith(p)) p = p.slice(0, -1);
    p = p.slice(0, p.lastIndexOf('/') + 1);
    if (p.length < 15 || values.some((v) => v === p)) continue;
    prefixes[c] = p;
    rows.forEach((r) => { if (has(r, c)) r[c] = r[c].slice(p.length); });
  }
  // Listes d'objets dans une colonne : un seul en-tête pour toutes les lignes.
  for (const c of columns) {
    const lists = rows.filter((r) => has(r, c)).map((r) => r[c]);
    const all = lists.every((l) => Array.isArray(l) && l.every((o) => isObject(o) && Object.keys(o).length)) ? lists.flat() : [];
    const sub = all.length >= 3 && layout(all);
    if (!sub) continue;
    let i = 0;
    const cells = rows.map((r) => has(r, c) ? r[c].map(() => sub.cells[i++]) : undefined);
    subs[c] = { ...sub, cells: null };
    rows.forEach((r, n) => { if (cells[n]) r[c] = cells[n]; });
  }
  return { common, derived, prefixes, subs, columns, cells: rows.map((r) => columns.map((c) => has(r, c) ? { v: r[c], sub: has(subs, c) } : null)) };
}

// Une chaîne reste sans guillemets si elle ne peut pas être prise pour autre chose.
function plainCell(v) {
  if (!/^[^\s"[{(]/.test(v) || /[|\n\r()]|\s$/.test(v)) return false;
  try { JSON.parse(v); return false; } catch { return true; } // 12, true, null : guillemets gardés
}

function cell(c, codes) {
  if (!c) return '';
  if (c.sub && c.v.length) return c.v.map((row) => `(${row.map((x) => cell(x, codes)).join(SEP)})`).join('');
  const code = codes && codes.get(JSON.stringify(c.v));
  if (code) return code;
  return typeof c.v === 'string' && plainCell(c.v) ? c.v : JSON.stringify(c.v);
}

// Valeurs longues qui reviennent dans les cellules : écrites une fois, puis « ~1 ».
function cellCodes(layouts, mark, first) {
  const counts = new Map();
  const visit = (c) => {
    if (!c) return;
    if (c.sub) { c.v.forEach((row) => row.forEach(visit)); return; }
    const key = JSON.stringify(c.v);
    if (key.length > 8) counts.set(key, (counts.get(key) || 0) + 1);
  };
  layouts.forEach((l) => l.cells.forEach((row) => row.forEach(visit)));
  const codes = new Map();
  const legend = [];
  // Les plus rentables d'abord : elles ont les codes les plus courts.
  const gains = [...counts].filter(([, n]) => n > 1).map(([key, n]) => { const w = weigh(key.replace(/^"|"$/g, '')); return [key, (n - 1) * w - 3 * n - 5]; });
  for (const [key] of gains.filter(([, g]) => g > 0).sort((a, b) => b[1] - a[1])) {
    const code = `${mark}${first + codes.size}`;
    codes.set(key, code);
    legend.push(`${code} = ${key}`);
  }
  return { codes, legend };
}

function headerOf(l, name = '') {
  const label = name ? `${name}[] ` : '';
  return [
    ...(Object.keys(l.common).length ? [`${label}communs ${JSON.stringify(l.common)}`] : []),
    ...(Object.keys(l.derived).length ? [`${label}deduits ${JSON.stringify(l.derived)}`] : []),
    ...(Object.keys(l.prefixes).length ? [`${label}debuts ${JSON.stringify(l.prefixes)}`] : []),
    ...Object.entries(l.subs).flatMap(([c, sub]) => headerOf(sub, name ? `${name}[].${c}` : c)),
    ...(name ? [`${label}colonnes ${l.columns.join(SEP)}`] : []),
  ];
}

// Le mode d'emploi ne cite que ce qui est utilisé.
const tableLegend = (t) => `[Tableau : une ligne par élément, cellules dans l'ordre de l'en-tête, vide = champ absent${[
  [/^(?:\S+ )?communs /m, 'communs = identique partout'], [/^(?:\S+ )?deduits /m, 'deduits = remplacer {colonne}'],
  [/^(?:\S+ )?debuts /m, 'debuts = à remettre devant la valeur'], [/^\S+\[\] colonnes /m, 'x[] = liste de (…)'],
].filter(([re]) => re.test(t)).map(([, note]) => ` ; ${note}`).join('')}]`;

// Remplace chaque liste d'objets par « →T1 » et ajoute le tableau T1 à la suite. Renvoie null si rien à gagner.
function tables(value, mark, first = 1) {
  const layouts = [];
  const visit = (v) => {
    if (Array.isArray(v) && v.length >= 2 && v.every((o) => isObject(o) && Object.keys(o).length)) {
      const l = layout(v);
      const size = l && [...headerOf(l), l.columns.join(SEP), ...l.cells.map((r) => r.map((c) => cell(c)).join(SEP))].join('\n').length;
      if (l && size < JSON.stringify(v).length * 0.9) {
        layouts.push(l);
        return `→T${layouts.length}`;
      }
    }
    if (Array.isArray(v)) return v.map(visit);
    return isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, visit(x)])) : v;
  };
  const root = visit(value);
  if (!layouts.length) return null;
  const { codes, legend } = mark ? cellCodes(layouts, mark, first) : { legend: [] };
  const body = layouts.map((l, i) => [`T${i + 1} · ${l.cells.length} lignes`, ...headerOf(l), l.columns.join(SEP),
    ...l.cells.map((r) => r.map((c) => cell(c, codes)).join(SEP))].join('\n')).join('\n');
  return { legend, text: [tableLegend(body), ...(root === '→T1' ? [] : [JSON.stringify(root)]), body].join('\n') };
}

// Objet seul : un sous-objet déjà écrit est remplacé par son chemin, une URL par celle qui la contient.
function references(value) {
  const seen = new Map();
  // at : chemin du champ, ou null si un nom de champ rendrait ce chemin ambigu.
  const visit = (v, at) => {
    if (!v || typeof v !== 'object') return v;
    const key = JSON.stringify(v);
    if (key.length > 60) {
      if (seen.has(key)) return `→${seen.get(key)}`;
      if (at) seen.set(key, at);
    }
    if (Array.isArray(v)) return v.map((x, i) => visit(x, at === null ? null : `${at}[${i}]`));
    const out = {}, derived = {};
    const urls = Object.keys(v).filter((k) => typeof v[k] === 'string' && /^https?:\/\/\S{12,}$/.test(v[k]) && !/[{}]/.test(v[k]) && /^\w+$/.test(k));
    for (const k of Object.keys(v)) {
      const base = urls.includes(k) && urls.filter((j) => j !== k && v[k].startsWith(v[j]) && v[k] !== v[j]).sort((x, y) => v[y].length - v[x].length)[0];
      if (base) derived[k] = `{${base}}${v[k].slice(v[base].length)}`;
      else out[k] = visit(v[k], at === null || !/^\w+$/.test(k) ? null : at ? `${at}.${k}` : k);
    }
    return Object.keys(derived).length ? { ...out, deduits: derived } : out;
  };
  return visit(value, '');
}

// Phrases de modèle répétées dans les textes (issues, PR, tickets) : écrites une fois, puis « ~1 ».
function phrases(value, mark = '~') {
  const counts = new Map();
  const strings = (v, f) => typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map((x) => strings(x, f))
    : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strings(x, f)])) : v;
  const long = (t) => t.length >= 40;
  const count = (unit) => { if (long(unit)) counts.set(unit, (counts.get(unit) || 0) + 1); };
  // D'abord les paragraphes entiers, puis les lignes qui restent.
  const legend = [];
  const pass = (v, cut) => {
    counts.clear();
    strings(v, (t) => { if (t.includes('\n')) t.split(cut).forEach(count); return t; });
    const codes = new Map();
    for (const [unit, n] of counts) {
      if (n < 3) continue;
      legend.push(`${mark}${legend.length + 1} = ${JSON.stringify(unit)}`);
      codes.set(unit, `${mark}${legend.length}`);
    }
    return strings(v, (t) => t.includes('\n') ? t.split(cut).map((u) => codes.get(u) || u).join(cut) : t);
  };
  const out = pass(pass(value, '\n\n'), '\n');
  return { value: out, legend };
}

// Débuts d'adresses répétés : « https://site/rest/api/2/issue/1 » → « ~3/issue/1 ».
function hosts(value, mark, first) {
  const urls = [];
  const each = (v, f) => typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map((x) => each(x, f))
    : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, each(x, f)])) : v;
  each(value, (t) => { if (/^https?:\/\/\S+$/.test(t)) urls.push(t); return t; });
  const chosen = [];
  let left = urls;
  while (chosen.length < 9) {
    const gain = new Map();
    for (const u of left) for (let i = u.indexOf('/', 8); i > 0; i = u.indexOf('/', i + 1)) gain.set(u.slice(0, i), (gain.get(u.slice(0, i)) || 0) + i - 3);
    const [best, g] = [...gain].sort((a, b) => b[1] - a[1])[0] || [];
    if (!best || g < best.length + 40) break;
    chosen.push(best);
    left = left.filter((u) => !u.startsWith(best + '/'));
  }
  const by = [...chosen].sort((a, b) => b.length - a.length);
  const out = each(value, (t) => {
    const p = by.find((x) => t.startsWith(x + '/'));
    return p ? `${mark}${first + chosen.indexOf(p)}${t.slice(p.length)}` : t;
  });
  return { value: out, legend: chosen.map((p, i) => `${mark}${first + i} = ${JSON.stringify(p)}`) };
}

const REF_LEGEND = '[« →a.b » : même valeur que le champ a.b ; deduits : remplacer {champ} par sa valeur]';
const RESERVED = /"(?:communs|deduits|elements)":|"→/;

// Renvoie null si le texte n'est pas du JSON. « table » : le modèle lit bien les tableaux (voir readsTables).
function cleanJson(text, table) {
  const t = text.trim();
  if (!/^[[{]/.test(t)) return null;
  try {
    const value = JSON.parse(t);
    // Retire seulement les espaces hors des chaînes.
    const min = t.replace(/("(?:\\.|[^"\\])*")|\s+/g, (m, str) => str || '');
    // Regroupement seulement si l'aller-retour est exact (grands nombres, clés en double…).
    if (JSON.stringify(value) !== min || RESERVED.test(min)) return shortenBlobs(min);
    const mark = ['~', '§', '¤', '¬'].find((c) => !min.includes(c));
    const p = mark ? phrases(value, mark) : { value, legend: [] };
    const note = (lines) => lines.length ? `[Textes répétés, remplacés par leur code]\n${lines.join('\n')}\n` : '';
    const intro = note(p.legend);
    const h = mark ? hosts(p.value, mark, p.legend.length + 1) : { value: p.value, legend: [] };
    const legend = (v, text) => { const o = JSON.stringify(v); return RESERVED.test(o) ? `${o}\n${text}` : o; };
    const forms = [min, intro + legend(compact(p.value), LEGEND), intro + legend(references(p.value), REF_LEGEND), note([...p.legend, ...h.legend]) + legend(references(h.value), REF_LEGEND), ];
    const grid = table && tables(p.value, mark, p.legend.length + 1);
    if (grid) forms.push(note([...p.legend, ...grid.legend]) + grid.text);
    return shortenBlobs(forms.map((f) => [weigh(f), f]).sort((a, b) => a[0] - b[0])[0][1]);
  } catch { return null; }
}

// Un test publié par terse-mcp trouve la lecture de tableaux sans erreur avec Opus et presque avec Sonnet,
// moins bonne avec Haiku. Modèle plus petit ou inconnu : les noms de champs restent dans chaque élément.
const readsTables = (model) => /opus|sonnet|fable|mythos/i.test(model || '');

// ---------- Pages web vues par un navigateur MCP ----------

// Playwright : « - link "Aide" [ref=e12] [cursor=pointer]: » + « - /url: aide » → « link "Aide" #e12 →aide »
const PLAIN = /^(?:generic|paragraph|code|heading|term|definition|strong|emphasis|deletion|insertion|time|superscript|subscript|listitem|cell|row|rowheader|columnheader|rowgroup|blockquote|caption|separator|img|text)\b/;

function cleanPlaywright(text) {
  const m = text.match(/^([\s\S]*?```yaml\n)([\s\S]*?)(\n```[\s\S]*)$/) || (/^\s*- \w+.*\[ref=\w+\]/m.test(text) && [text, '', text, '']);
  if (!m || (m[2].match(/\[ref=\w+\]/g) || []).length < 20) return null;
  const root = { depth: -1, kids: [] };
  const stack = [root];
  for (const line of m[2].split('\n')) {
    const p = line.match(/^( *)- (.*)$/);
    if (!p) return null; // Format inattendu : la page passe telle quelle.
    const node = { depth: p[1].length, text: p[2].replace(/:$/, ''), kids: [] };
    while (stack[stack.length - 1].depth >= node.depth) stack.pop();
    stack[stack.length - 1].kids.push(node);
    stack.push(node);
  }
  const letters = (t) => t.replace(/[^\p{L}\p{N}]/gu, '');
  const spoken = (n) => n.kids.filter((k) => !k.text.startsWith('/url: ')).map((k) => spoken(k) || (k.text.match(/"(?:\\.|[^"\\])*"|: .*$/) || [''])[0]).join('');
  const out = [];
  const print = (n, level) => {
    const url = n.kids.find((k) => k.text.startsWith('/url: '));
    const own = (n.text.match(/^\w+ ("(?:\\.|[^"\\])*")/) || [])[1];
    // Retirés : l'adresse (remise à la suite du lien), les séparateurs et un texte identique au nom du parent.
    const kids = n.kids.filter((k) => k !== url && !/^text: "?[^\p{L}\p{N}"]{1,3}"?$/u.test(k.text)
      && !(own && !k.kids.length && /^(?:generic|text|img)\b/.test(k.text) && k.text.includes(own)));
    let t = n.text;
    const pointer = t.includes(' [cursor=pointer]');
    // Conteneur sans nom ni action : seul son contenu compte.
    if (/^(?:generic|rowgroup|table|cell|row|list|listitem|paragraph|group|strong|emphasis)(?: \[active\])?(?: \[ref=\w+\])?$/.test(t) && kids.length && !url) {
      if (kids.length === 1 || /^(?:generic|rowgroup|group)/.test(t)) return kids.forEach((k) => print(k, level));
    }
    // Nom d'une ligne ou d'une cellule déjà écrit par ses enfants.
    const name = t.match(/^(row|cell|listitem|table|rowheader|columnheader|gridcell) ("(?:\\.|[^"\\])*")/);
    if (name && kids.length && letters(spoken({ kids })).includes(letters(name[2]))) t = t.replace(` ${name[2]}`, '');
    t = t.replace(' [cursor=pointer]', /^(?:link|button|checkbox|radio|tab|menuitem|option|combobox|textbox)\b/.test(t) || !pointer ? '' : ' [clic]');
    // La référence sert à agir : inutile sur un simple texte.
    t = !pointer && PLAIN.test(t) ? t.replace(/ \[ref=\w+\]/, '') : t.replace(/\[ref=(\w+)\]/, '#$1');
    out.push(' '.repeat(level) + t + (url ? ` →${url.text.slice(6)}` : ''));
    kids.forEach((k) => print(k, level + 1));
  };
  root.kids.forEach((k) => print(k, 0));
  return `${m[1]}${out.join('\n')}${m[3]}\n[#e12 : ref=e12 ; → : url ; conteneurs sans nom et références des simples textes non affichés]`;
}

// Chrome DevTools : adresses du même site écrites en relatif, textes déjà donnés par le parent retirés.
function cleanDevtools(text) {
  if ((text.match(/^\s*uid=\S+ /gm) || []).length < 20) return null;
  const origin = (text.match(/RootWebArea.*? url="(https?:\/\/[^/"]+)/) || [])[1];
  const page = ((text.match(/RootWebArea.*? url="([^"#]+)/) || [])[1] || '').replace(origin, '');
  const spaced = (t) => { try { return decodeURIComponent(t).replace(/_/g, ' '); } catch { return t; } };
  const parents = [];
  const lines = [];
  let siblings = null; // textes simples qui se suivent au même niveau : une seule ligne
  for (const line of text.split('\n')) {
    const p = line.match(/^( *)uid=(\S+)(?: ([A-Za-z]\w*))?(?: ("(?:\\.|[^"\\])*"))?(.*)$/);
    if (!p) { lines.push(line); continue; }
    const [, pad, uid, role = 'StaticText', name = '', rest] = p;
    while (parents.length && parents[parents.length - 1].depth >= pad.length) parents.pop();
    const up = parents[parents.length - 1];
    parents.push({ depth: pad.length, name });
    if (role === 'StaticText' && name && up && up.name === name && !rest.trim()) continue;
    let short = origin && role !== 'RootWebArea' ? rest.split(`url="${origin}/`).join('url="/') : rest;
    if (page.length > 1) short = short.replace(`url="${page}#`, 'url="#');
    const about = (short.match(/ description="((?:\\.|[^"\\])*)"/) || [])[1];
    const target = (short.match(/ url="([^"]*)"/) || [])[1];
    if (about) {
      // Description déjà donnée par le nom ou par la fin de l'adresse, ou données codées pour une machine.
      const same = about === name.slice(1, -1) || (target && spaced(target.split('/').pop()) === about);
      if (same) short = short.replace(` description="${about}"`, '');
      else if (about.length > 120 && !about.includes(' ')) short = short.replace(about, `${about.slice(0, 20)}… [+${about.length - 20} caractères]`);
    }
    const plain = role === 'StaticText' && !short.trim();
    if (plain && siblings === pad.length) { lines[lines.length - 1] += ' ' + name; continue; }
    siblings = plain ? pad.length : null;
    lines.push(' '.repeat(pad.length / 2) + (role === 'StaticText' ? name : `${uid} ${role}${name && ' ' + name}`) + short.replace(' url="', ' →"').trimEnd());
  }
  return `${lines.join('\n')}\n[premier mot de chaque élément : uid ; texte seul sans uid ; → : url${origin ? ` ; adresses en / : ${origin} ; en # : cette page` : ''} ; descriptions identiques au nom ou à la fin de l'url non affichées]`;
}

const cleanPage = (text) => {
  const forms = [cleanPlaywright(text), cleanDevtools(text)].filter((t) => t && t.length < text.length);
  return forms[0] || null;
};

// « 12 résultats :\n[{…}] » : la phrase reste, le JSON est réduit.
function cleanMixedJson(text, table) {
  const m = text.match(/^([^[{]{1,300}?\n)([[{][\s\S]*[\]}])(\s*)$/);
  const json = m && cleanJson(m[2], table);
  return json ? m[1] + json : null;
}

function cleanJsonLines(text) {
  const lines = text.trim().split('\n');
  if (lines.length < 5 || !lines.every((l) => l.startsWith('{'))) return null;
  const out = cleanJson(`[${lines.join(',')}]`, true);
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

const cleanOutput = (text, table) => cleanJson(text, table) || cleanMixedJson(text, table) || cleanMarkup(text) || cleanText(text);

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
    // Imports regroupés par package, sans perte et dans l'ordre.
    if (/^(?:import|using) [\w.*]+;?\s*$/.test(lines[i])) {
      let j = i, n = 0;
      const packages = [];
      for (let m; j < lines.length && ((m = lines[j].match(/^(?:import|using) ([\w.]+)\.([\w*]+);?\s*$/)) || !lines[j].trim()); j++) {
        if (m) {
          // Seuls des imports qui se suivent sont réunis : l'ordre du fichier reste lisible.
          const last = packages[packages.length - 1];
          if (last && last[0] === m[1]) last[1].push(m[2]);
          else packages.push([m[1], [m[2]]]);
          n++;
        }
      }
      if (n >= 5) {
        const list = packages.map(([p, c]) => c.length > 1 ? `${p}.{${c.join(',')}}` : `${p}.${c[0]}`).join(' ');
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
  // Un fichier que l'agent peut modifier garde son texte exact en mode normal.
  if (/^(?:json|geojson|har)$/.test(ext)) return !max || CONFIG.test(file) || text.length < 4000 ? text : cleanJson(text, true) || text;
  if (/^(?:jsonl|ndjson)$/.test(ext)) return max ? cleanJsonLines(text) || cleanText(text) : text;
  if (/\.(?:log|out|trace)(?:\.\d+)?$/.test(file) || (max && ext === 'txt')) return cleanText(text);
  if (!CODE(ext)) return shortenBlobs(text);
  const code = cleanComments(/^(?:java|kt|cs)$/.test(ext) ? cleanJava(text) : text, ext, !max || tokens(text) < 1000);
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
  if (paths.length < 15 || !paths.every((p) => /^[^\s:*?"<>|{},]+$/.test(p) && !p.endsWith('/')) || !paths.some((p) => p.includes('/'))) return null;
  const dirs = new Map();
  for (const p of paths) {
    const i = p.lastIndexOf('/') + 1;
    dirs.set(p.slice(0, i), [...(dirs.get(p.slice(0, i)) || []), p.slice(i)]);
  }
  return [...dirs].map(([d, files]) => files.length > 1 ? `${d}{${files.join(',')}}` : d + files[0]);
}

// Empreinte courte, auteur et date sur une ligne. Le message et le diff ne changent pas.
const cleanGitLog = (text) => text.replace(/^commit ([0-9a-f]{10})[0-9a-f]{30}(.*)\n(?:Merge: .*\n)?Author: +(.*?) <[^>\n]*>\nDate: +(.*)$/gm, 'commit $1$2 $3, $4')
  .replace(/^Commit: ([0-9a-f]{10})[0-9a-f]{30}\nAuthor: (.*)\nDate: (.*)\nMessage: /gm, 'commit $1 $2, $3\n');

const cleanGitStatus = (text) => text.replace(/^\s*\(use "git .*\n/gm, '');

function cleanDiff(text) {
  return text.split(/^(?=diff --git )/m).map((part) => {
    const file = (part.match(/^diff --git a\/(\S+)/) || [])[1];
    return file && GENERATED.test(file) ? `diff --git ${file} [toksobre : fichier généré, ${part.split('\n').length} lignes de diff]\n` : part;
  }).join('');
}

const READS = /^\s*(?:sudo\s+)?(?:cat|head|tail|sed|awk|less|more|bat|nl|diff|type|Get-Content|git\s+(?:-\S+\s+)*blame)\b/;
const isLogFile = (c) => /\.(?:log|out)\b/.test(c);

function cleanCommand(command, text, max, table = max) {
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
  return list ? list.join('\n') : cleanOutput(text, table);
}

// ---------- Commandes en échec dans Claude Code ----------

// Claude Code ne laisse pas modifier la sortie d'une commande en échec. Pour les builds et les tests,
// l'échec est donc noté dans la sortie, puis rendu lisible par restoreFailure.
const BUILD = /^\s*(?:cd\s+\S+\s*&&\s*)?(?:\.[\\/])?(?:mvnw?|gradlew?|ant|npm|pnpm|yarn|npx|bun|pytest|python3?\s+-m\s+(?:pytest|unittest)|jest|vitest|tsc|eslint|cargo|go\s+(?:test|build|vet)|dotnet|make|docker)\b/;
const FAILED = /\n?\[toksobre-echec\]\n?/;

// Le mode auto peut refuser une commande modifiée par un hook. Si une commande marquée n'aboutit pas,
// toksobre n'en modifie plus aucune dans ce mode, jusqu'à la prochaine installation.
const AUTO = () => path.join(DIR, 'mode-auto');

function autoAllowed() {
  try { return !fs.existsSync(AUTO()); } catch { return false; }
}

function markFailure(input, mode) {
  const c = input.command || '';
  if ((mode === 'auto' && !autoAllowed()) || input.run_in_background || !BUILD.test(c) || /\n|<<|\|\||#|&\s*$|\\$/.test(c)) return null;
  return { ...input, command: `${c.trim().replace(/;$/, '')} || echo "[toksobre-echec]"` };
}

const restoreFailure = (s) => FAILED.test(s) ? `[La commande a échoué]\n${s.replace(FAILED, '')}` : s;

// ---------- Aiguillage par outil ----------

const worthIt = (before, after) => tokens(before) - tokens(after) >= Math.max(MIN_GAIN, Math.min(500, tokens(before) * 0.1));

// Au-delà de 50 000 caractères, Claude Code range le résultat MCP dans un fichier que l'agent doit relire
// morceau par morceau. S'il tient une fois réduit, il est donné directement : autant d'étapes évitées.
const MCP_LIMIT = 45000;

// items : nombre d'éléments gardés dans les listes internes ; le total est noté à côté.
function cut(v, max, items, inner = false) {
  if (typeof v === 'string') return v.length > max + 40 ? `${v.slice(0, max)}… [+${v.length - max} caractères]` : v;
  if (Array.isArray(v)) return (inner ? v.slice(0, items) : v).map((x) => cut(x, max, items, true));
  if (!isObject(v)) return v;
  return Object.fromEntries(Object.entries(v).flatMap(([k, x]) => [[k, cut(x, max, items, inner)],
    ...(inner && Array.isArray(x) && x.length > items ? [[`${k}_total`, x.length]] : [])]));
}

const howToRead = (file, example) => `pour lire une valeur en entier : node "${SCRIPT_PATH}" voir "${file.replace(/\\/g, '/')}" CHEMIN, par exemple ${example} ; premier élément = 0`;

// Mode --max : dans une grosse liste, début des longs textes et sans les champs qui ne servent qu'à des programmes.
const TECHNICAL = /^(?:node_id|gravatar_id|avatar_?urls?|_links|(?:.*_)?icon_?urls?)$/i;
function lighten(text) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (tokens(text) < 3000) return null;
  const removed = new Set();
  let path = null;
  const visit = (v, at, inList) => {
    if (Array.isArray(v)) return v.map((x, i) => visit(x, [...at, i], v.length > 4 || inList));
    if (isObject(v)) {
      return Object.fromEntries(Object.entries(v).filter(([k, x]) => {
        const drop = TECHNICAL.test(k) || (/url$/i.test(k) && typeof x === 'string' && /\{[/?]/.test(x));
        if (drop) removed.add(k);
        return !drop;
      }).map(([k, x]) => [k, visit(x, [...at, k], inList)]));
    }
    if (!inList || typeof v !== 'string' || v.length < 500) return v;
    path = path || at.join('.');
    return cut(v, 300);
  };
  const light = visit(value, [], false);
  if (!path && !removed.size) return null;
  const note = [path && 'longs textes coupés', removed.size && `champs retirés : ${[...removed].join(', ')}`].filter(Boolean).join(' ; ');
  return { text: JSON.stringify(light), note, path: path || '0' };
}

function largeMcp(file, done, table) {
  if (!fs.existsSync(file) || fs.statSync(file).size > MAX_UNZIPPED) return null;
  const full = savedText(file);
  let short = cleanPage(full) || cleanOutput(full, table);
  let note = `résultat complet réduit de ${full.length} à ${short.length} caractères, original dans ${file}`;
  if (short.length > MCP_LIMIT) {
    // Toujours trop gros : tous les éléments et leurs champs, avec le début des longs textes.
    let value;
    try { value = JSON.parse(full); } catch { return null; }
    short = [[1000, Infinity], [400, Infinity], [150, Infinity], [150, 5], [100, 2]]
      .map(([max, items]) => cleanJson(JSON.stringify(cut(value, max, items)), table)).find((t) => t.length <= MCP_LIMIT);
    if (!short) return null;
    note = `longs textes coupés${/_total/.test(short) ? ', longues listes internes limitées (x_total = nombre réel)' : ''} ; ${howToRead(file, Array.isArray(value) ? '0.body' : 'items.0.body')}`;
  }
  const text = `${short}\n[toksobre : ${note}]`;
  return done(text, text, text); // pas compté comme un gain : l'agent n'aurait lu qu'une partie du fichier
}

// Le fichier contient parfois les blocs MCP plutôt que leur texte.
function savedText(file) {
  const full = fs.readFileSync(file, 'utf8');
  try {
    const blocks = JSON.parse(full);
    if (Array.isArray(blocks) && blocks.length && blocks.every((b) => b && b.type === 'text' && typeof b.text === 'string')) return blocks.map((b) => b.text).join('\n');
  } catch { /* texte simple */ }
  return full;
}

function show(file, at = '') {
  try {
    const v = at.split('.').filter(Boolean).reduce((o, k) => o[k], JSON.parse(savedText(file)));
    if (v === undefined) throw new Error(`rien à ${at}`);
    console.log(typeof v === 'string' ? v : JSON.stringify(v));
  } catch (e) {
    console.log(`Lecture impossible : ${e.message}`);
    process.exitCode = 1;
  }
}

// Renvoie { response, before, after } ou null s'il n'y a rien à gagner.
// keep(texte) range l'original et renvoie son chemin.
function shorten(tool, input, res, keep = () => 'x'.repeat(50), max = false, table = max) {
  const done = (before, after, response) => ({ response, before: tokens(before), after: tokens(after) });
  const command = (input && input.command) || '';

  const withOriginal = (before, after) => `${after}\n[toksobre : raccourci, original dans ${keep(before)}]`;

  if (tool === 'Bash' || tool === 'PowerShell') {
    if (typeof res === 'string') {
      const after = cleanCommand(command, res, max, table);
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
      const short = cleanCommand(command, full, max, table);
      if (short.length > 12000 || !worthIt(full, short)) return null;
      const { persistedOutputPath, persistedOutputSize, ...others } = res;
      const text = `${short}\n[toksobre : raccourci, original dans ${persistedOutputPath}]`;
      return done(text, text, { ...others, stdout: text });
    }
    const stdout = restoreFailure(res.stdout);
    const stderr = res.stderr || '';
    const both = stdout + (stderr && '\n' + stderr);
    const out = cleanCommand(command, stdout, max, table);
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
    // Un fichier lu par MCP peut être modifié ensuite : il reste exact.
    const name = tool.split('__').pop();
    if (/read|file|source|content/i.test(name) && !/list|search|find|tree/i.test(name) && Object.keys(input || {}).some((k) => /path|file|uri/i.test(k))) return null;
    const saved = typeof res === 'string' && res.match(/^Error: result \([\s\S]{1,80}? characters[\s\S]*?Output has been saved to (.+?\.(?:txt|json))\.?\s/);
    if (saved) return largeMcp(saved[1], done, table);
    const blocks = Array.isArray(res) ? res : res && Array.isArray(res.content) ? res.content : typeof res === 'string' ? [{ type: 'text', text: res }] : null;
    if (!blocks || !blocks.some((b) => b.type === 'text' && typeof b.text === 'string')) return null;
    const isText = (b) => b.type === 'text' && typeof b.text === 'string';
    const before = blocks.filter(isText).map((b) => b.text).join('\n');
    // Images et liens passent tels quels, à leur place.
    const clean = (t) => (groupPaths(t.trim().split('\n')) || [cleanPage(t) || (/^commit [0-9a-f]{40}\n/im.test(t) ? cleanDiff(cleanGitLog(t)) : cleanOutput(t, table))]).join('\n');
    const light = max && blocks.length === 1 && lighten(before);
    const cleaned = blocks.map((b) => isText(b) ? { ...b, text: clean(light ? light.text : b.text) } : b);
    const after = cleaned.filter(isText).map((b) => b.text).join('\n');
    if (!worthIt(before, after)) return null;
    const file = keep(before);
    const note = `[toksobre : raccourci, original dans ${file}${light ? ` ; ${light.note} ; ${howToRead(file, light.path)}` : ''}]`;
    if (typeof res === 'string') return done(before, `${after}\n${note}`, `${after}\n${note}`);
    return done(before, `${after}\n${note}`, [...cleaned, { type: 'text', text: note }]);
  }
  return null;
}

// ---------- Résultats MCP répétés ----------

// Lignes retirées (-) et ajoutées (+), sous la dernière ligne inchangée (@). null si trop différent.
function changes(before, after) {
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0, end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const n = a.length - end - start, m = b.length - end - start;
  if ((n + 1) * (m + 1) > 1.2e7) return null;
  // Plus longue suite de lignes communes.
  const w = m + 1;
  const common = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    common[i * w + j] = a[start + i] === b[start + j] ? common[(i + 1) * w + j + 1] + 1 : Math.max(common[(i + 1) * w + j], common[i * w + j + 1]);
  }
  const out = [];
  let i = 0, j = 0, place = start ? a[start - 1].trim() : 'début', placed = false;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) { place = a[start + i].trim(); placed = false; i++; j++; continue; }
    if (!placed) { out.push(`@ ${place.length > 120 ? place.slice(0, 120) + '…' : place}`); placed = true; }
    if (i < n && (j >= m || common[(i + 1) * w + j] >= common[i * w + j + 1])) out.push(`- ${a[start + i++].trim()}`);
    else out.push(`+ ${b[start + j++]}`);
  }
  return out;
}

// Même outil rappelé (page revue après un clic, même requête) : seulement ce qui a changé.
// Le résultat complet doit être récent, car Claude Code peut effacer les anciens de la conversation.
const MAX_CALLS = 6;
const MAX_MINUTES = 10;
const seenFile = (input) => path.join(DIR, 'vus', crypto.createHash('sha256').update(`${input.session_id}|${input.agent_id || ''}`).digest('hex').slice(0, 16) + '.json');

function forgetSeen(input) {
  const dir = path.join(DIR, 'vus');
  if (!fs.existsSync(dir)) return;
  fs.rmSync(seenFile(input), { force: true });
  for (const f of fs.readdirSync(dir)) if (fs.statSync(path.join(dir, f)).mtimeMs < Date.now() - 864e5) fs.rmSync(path.join(dir, f), { force: true });
}

function repeated(input, r) {
  const file = seenFile(input);
  let seen = { calls: 0, results: {} };
  try { seen = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* premier appel */ }
  seen.calls++;
  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(seen), { mode: 0o600 });
  };
  const raw = input.tool_response;
  const blocks = typeof raw === 'string' ? [{ type: 'text', text: raw }] : Array.isArray(raw) ? raw : [];
  if (!/^mcp__/.test(input.tool_name) || !blocks.length || !blocks.every((b) => b.type === 'text') || (typeof raw === 'string' && /^Error/.test(raw))) {
    if (Object.keys(seen.results).length) save();
    return r;
  }
  const textIn = (x) => typeof x === 'string' ? x : x.map((b) => b.text).join('\n');
  const full = textIn(raw);
  if (tokens(full) < 400) { if (Object.keys(seen.results).length) save(); return r; }
  const text = (r ? textIn(r.response) : full).replace(/\n\[toksobre : raccourci, original dans [^\]\n]*\]$/, '');
  // Une page se compare à la page précédente, quel que soit l'appel ; le reste, à la même requête.
  const key = input.tool_name + (cleanPage(full) ? '' : JSON.stringify(input.tool_input || {}));
  const old = seen.results[key];
  const recent = old && seen.calls - old.call <= MAX_CALLS && Date.now() - old.t < MAX_MINUTES * 6e4;
  // Redemandé alors que rien n'a bougé depuis la dernière réponse abrégée : l'agent a besoin de le revoir en entier.
  const diff = recent && old.last !== text && changes(old.text, text);
  const answer = diff && [diff.length
    ? "[toksobre : même résultat que l'appel complet précédent de cet outil, sauf ces lignes. @ : ligne inchangée juste avant ; - : retirée ; + : ajoutée. Le reste, références comprises, est toujours valable.]"
    : "[toksobre : résultat identique à l'appel précédent de cet outil.]", ...diff,
  `[résultat complet dans ${saveOriginal(full)}]`].join('\n');
  if (answer && tokens(answer) < tokens(text) / 2 && worthIt(text, answer)) {
    old.last = text;
    save();
    return { response: typeof raw === 'string' ? answer : [{ type: 'text', text: answer }], before: r ? r.before : tokens(full), after: tokens(answer) };
  }
  seen.results[key] = { call: seen.calls, t: Date.now(), text };
  save();
  return r;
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
    forgetSeen(input); // nouvelle session, reprise ou contexte compacté : tout est redonné en entier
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
    if (updatedInput && input.permission_mode === 'auto') {
      fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(AUTO(), 'commande en cours');
    }
    return updatedInput && specific({ updatedInput });
  }
  if (event !== 'PostToolUse') return null;
  if (input.permission_mode === 'auto' && /\[toksobre-echec\]"$/.test((input.tool_input || {}).command || '')) fs.rmSync(AUTO(), { force: true });
  let r = shorten(input.tool_name, input.tool_input, input.tool_response, saveOriginal, options().max, options().max || readsTables(input.model));
  if (agent === 'claude' && input.session_id) r = repeated(input, r);
  if (!r) return null;
  if (r.after < r.before) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(DIR, 'log.jsonl'),
      JSON.stringify({ t: new Date().toISOString(), agent, cwd: input.cwd, tool: input.tool_name, before: r.before, after: r.after }) + '\n', { mode: 0o600 });
  }
  if (agent === 'codex') {
    const x = r.response;
    // Codex ne donne pas le code de sortie aux hooks, et son en-tête disparaît quand on remplace la sortie.
    if (Array.isArray(x) && !x.every((b) => b.type === 'text')) return null; // Codex perdrait les images
    return { decision: 'block', reason: typeof x === 'string' ? `${x}\n[code de sortie non transmis]` : x.map((b) => b.text).join('\n') };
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
  add('PostToolUse', agent === 'claude' ? 'Bash|PowerShell|Read|Grep|Glob|mcp__.*' : 'Bash|mcp__.*');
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
    fs.rmSync(AUTO(), { force: true });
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

// Claude Code nomme ses dossiers ainsi : C:\src\mon_projet → C--src-mon-projet.
const slug = (p) => String(p || '').replace(/[^A-Za-z0-9]/g, '-').toLowerCase();

function stats(project) {
  const file = path.join(DIR, 'log.jsonl');
  const rows = (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [])
    .map((l) => JSON.parse(l)).filter((r) => !project || slug(r.cwd).includes(slug(project)));
  if (!rows.length) return console.log("Rien d'enregistré pour l'instant" + (project ? ` pour « ${project} » (les projets sont notés depuis la version 0.4.0).` : '.'));
  const before = rows.reduce((s, r) => s + r.before, 0);
  const after = rows.reduce((s, r) => s + r.after, 0);
  console.log(`${nb(rows.length)} sorties raccourcies depuis le ${rows[0].t.slice(0, 10)}`);
  console.log(`${nb(before)} → ${nb(after)} tokens (−${pct(before - after, before)} sur ces sorties, estimation)`);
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
  try { r = res && shorten(call.tool, call.input, res, undefined, max, max || readsTables(e.model)); } catch { /* entrée illisible : comptée sans gain */ }
  return r ? { n: r.before, gain: Math.max(0, r.before - r.after) } : { gain: 0 };
}

async function audit(max, project) {
  const tools = {};
  const groups = {}; // par session si un projet est demandé, sinon par projet
  const used = { input: 0, cached: 0, output: 0 };
  let total = 0, saved = 0;
  for (const dir of [path.join(CLAUDE, 'projects'), path.join(CODEX, 'sessions')]) {
    for (const file of jsonlFiles(dir)) {
      const codex = dir.startsWith(CODEX);
      const parts = path.relative(dir, file).split(path.sep);
      let name = codex ? '' : parts[0];
      if (project && !codex && !slug(name).includes(slug(project))) continue;
      const session = codex ? path.basename(file, '.jsonl').slice(-36) : parts[1].replace('.jsonl', '');
      let group = null;
      const calls = {};
      let model = '';
      const usage = new Map();
      for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
        let o, list;
        try { o = JSON.parse(line); list = events(o); } catch { continue; }
        if (!name) name = (o.payload && o.payload.cwd) || 'codex';
        if (project && !slug(name).includes(slug(project))) break;
        group = groups[project ? session : name] || (groups[project ? session : name] = { n: 0, gain: 0, sessions: new Set(), last: '' });
        group.sessions.add(session);
        if (o.timestamp > group.last) group.last = o.timestamp;
        // Un même message est écrit sur plusieurs lignes, avec le même compteur.
        if (o.message && o.message.usage) usage.set(o.message.id, o.message.usage);
        if (o.message && o.message.model) model = o.message.model;
        for (const e of list) {
          e.model = model;
          if (e.tool) calls[e.id] = e;
          const call = !e.tool && calls[e.id];
          const { n = tokens(e.tool ? JSON.stringify(e.input) : e.text || ''), gain } = call ? gainOf(call, e, max) : {};
          total += n;
          group.n += n;
          if (!call) continue;
          delete calls[e.id];
          const t = tools[call.tool] || (tools[call.tool] = { n: 0, gain: 0 });
          t.n += n;
          t.gain += gain;
          group.gain += gain;
          saved += gain;
        }
      }
      for (const u of usage.values()) {
        used.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        used.cached += u.cache_read_input_tokens || 0;
        used.output += u.output_tokens || 0;
      }
    }
  }
  if (!total) return console.log(project ? `Aucune session trouvée pour « ${project} ». Lance « audit » seul pour voir la liste des projets.` : 'Aucun historique Claude Code ou Codex trouvé.');
  const all = Object.entries(groups);
  const sessions = all.reduce((s, [, g]) => s + g.sessions.size, 0);
  const row = (label, g) => console.log(`  ${label.padEnd(36)} ${nb(g.n).padStart(12)}  ${nb(g.gain).padStart(12)}  −${pct(g.gain, g.n)}`);
  const head = (label) => console.log(`\n  ${label.padEnd(36)} ${'tokens'.padStart(12)}  ${'évitables'.padStart(12)}`);

  console.log(`${nb(sessions)} sessions analysées, ${nb(total)} tokens de conversation (estimation)`);
  head(project ? 'Sessions (les plus lourdes)' : 'Projets (les plus lourds)');
  for (const [key, g] of all.sort((a, b) => b[1].n - a[1].n).slice(0, 10)) {
    row(project ? `${g.last.slice(0, 16).replace('T', ' ')}  ${key.slice(0, 8)}` : key.slice(-36), g);
  }
  head('Sorties de');
  for (const [name, t] of Object.entries(tools).sort((a, b) => b[1].n - a[1].n).slice(0, 8)) row(name.slice(0, 36), t);
  console.log(`\nAvec toksobre${max ? ' --max' : ''} : −${nb(saved)} tokens, soit ${pct(saved, total)} de toute la conversation.`);
  if (used.output) {
    console.log(`\nCompteurs réels de Claude Code : ${nb(used.input)} tokens d'entrée, ${nb(used.cached)} relus en cache, ${nb(used.output)} en sortie.`);
    console.log('Ils sont plus élevés : la conversation est relue à chaque étape, avec les instructions internes.');
  }
}

// Ce que coûtent les serveurs MCP, lesquels ne servent pas, et les réglages qui aident.
async function advise(project) {
  const servers = {};
  let calls = 0, first = '';
  for (const file of jsonlFiles(path.join(CLAUDE, 'projects'))) {
    if (project && !slug(path.relative(path.join(CLAUDE, 'projects'), file).split(path.sep)[0]).includes(slug(project))) continue;
    const open = {};
    let model = '';
    for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) {
      let o, list;
      try { o = JSON.parse(line); list = events(o); } catch { continue; }
      if (o.timestamp && (!first || o.timestamp < first)) first = o.timestamp;
      if (o.message && o.message.model) model = o.message.model;
      for (const e of list) {
        e.model = model;
        if (/^mcp__/.test(e.tool || '')) { open[e.id] = e; continue; }
        const call = !e.tool && open[e.id];
        if (!call) continue;
        delete open[e.id];
        const [, server, ...tool] = call.tool.split('__');
        const s = servers[server] || (servers[server] = {});
        const t = s[tool.join('__')] || (s[tool.join('__')] = { n: 0, tokens: 0, gain: 0 });
        const r = gainOf(call, e);
        t.n++;
        t.tokens += r.n || tokens(e.text || '');
        t.gain += r.gain;
        calls++;
      }
    }
  }
  const rows = Object.entries(servers).flatMap(([s, tools]) => Object.entries(tools).map(([t, v]) => ({ name: `${s} / ${t}`, ...v })));
  console.log(calls ? `${nb(calls)} appels MCP depuis le ${first.slice(0, 10)}\n` : 'Aucun appel MCP dans cet historique.');
  if (calls) console.log(`  ${'Serveur / outil'.padEnd(44)} ${'appels'.padStart(7)} ${'tokens'.padStart(11)} ${'par appel'.padStart(10)} ${'évitables'.padStart(10)}`);
  for (const r of rows.sort((a, b) => b.tokens - a.tokens).slice(0, 15)) {
    console.log(`  ${r.name.slice(0, 44).padEnd(44)} ${nb(r.n).padStart(7)} ${nb(r.tokens).padStart(11)} ${nb(r.tokens / r.n).padStart(10)} ${nb(r.gain).padStart(10)}`);
  }

  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
  const main = readJson(process.env.CLAUDE_CONFIG_DIR ? path.join(CLAUDE, '.claude.json') : path.join(HOME, '.claude.json'));
  const configured = new Set([...Object.keys(main.mcpServers || {}), ...Object.keys(readJson('.mcp.json').mcpServers || {})]);
  for (const [dir, p] of Object.entries(main.projects || {})) {
    if (!project || slug(dir).includes(slug(project))) Object.keys(p.mcpServers || {}).forEach((n) => configured.add(n));
  }
  const used = new Set(Object.keys(servers).map(slug));
  const unused = [...configured].filter((n) => !used.has(slug(n)));
  const tips = [];
  if (unused.length) tips.push(`Serveurs MCP configurés mais jamais appelés ici : ${unused.join(', ')}. Désactive-les avec /mcp.`);
  const heavy = rows.filter((r) => r.tokens / r.n > 5000);
  if (heavy.length) tips.push(`Outils MCP très bavards : ${heavy.slice(0, 5).map((r) => r.name).join(', ')}. Demande à Claude de filtrer ou de limiter le nombre de résultats.`);
  for (const f of ['CLAUDE.md', path.join(CLAUDE, 'CLAUDE.md')]) {
    const n = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').length : 0;
    if (n > 200) tips.push(`${f} fait ${n} lignes et il est chargé à chaque session. Vise moins de 200 lignes, le reste dans des skills.`);
  }
  if (fs.existsSync('pom.xml') || fs.existsSync('build.gradle')) tips.push('Projet Java : un plugin « code intelligence » (/plugin) permet à Claude de trouver une méthode sans lire plusieurs fichiers.');
  console.log(tips.length ? `\nConseils\n${tips.map((t) => `  • ${t}`).join('\n')}` : '\nRien à signaler dans la configuration.');
}

const HELP = `toksobre : moins de tokens inutiles dans Claude Code et Codex

  toksobre audit [PROJET] [--max]   analyse ton historique, sans rien modifier
  toksobre install     active le nettoyage et le coach
                       --max    réduit plus (commentaires, longues fonctions, JSON en tableau), moins sûr
                       --court  demande des réponses plus concises
  toksobre lire FICHIER   affiche le texte d'un docx, xlsx, pptx, odt ou pdf
  toksobre stats [PROJET]   affiche les tokens évités
  toksobre conseils [PROJET]   montre ce que coûtent les MCP et quoi régler
  toksobre voir FICHIER CHEMIN   affiche une valeur d'un gros résultat MCP
  toksobre uninstall   retire tout des configurations`;

if (require.main === module) {
  const [cmd, arg, ...rest] = process.argv.slice(2);
  if (cmd === 'hook') runHook(arg);
  else if (cmd === 'install') configure(true, [arg, ...rest]);
  else if (cmd === 'uninstall') configure(false);
  else if (cmd === 'stats') stats(arg);
  else if (cmd === 'audit') audit([arg, ...rest].includes('--max'), [arg, ...rest].find((a) => a && !a.startsWith('--')));
  else if (cmd === 'conseils') advise(arg);
  else if (cmd === 'lire') readDocument(arg);
  else if (cmd === 'voir') show(arg, rest[0]);
  else console.log(HELP);
}

module.exports = { cleanText, cleanJson, compact, phrases, tables, references, cleanPage, readsTables, cleanJava, cleanComments, skeleton, cleanFile, officeText, cleanCommand, cleanMarkup, changes, groupLog, groupPaths, markFailure, shorten, coach, hook, events, withHooks, withoutHooks };
