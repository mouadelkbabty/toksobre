'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { cleanText, cleanJson, compact, cleanJava, cleanFile, cleanCommand, cleanMarkup, groupPaths, markFailure, shorten, coach, hook, withHooks, withoutHooks } = require('./toksobre.js');

const times = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const beats = times(40, (i) => `2026-12-24 08:10:${10 + i} INFO Heartbeat from P${i}`);
const logs = [...beats.slice(0, 20), '2026-12-24 08:11:00 ERROR Timeout P7', ...beats.slice(20)].join('\n');

test('logs : messages mélangés regroupés, erreur intacte', () => {
  const out = cleanText(logs);
  assert.match(out, /ERROR Timeout P7/);
  assert.match(out, /P0 \[×40 similaires, dernière 2026-12-24 08:10:49\]/);
  assert.equal(out.split('\n').length, 2);
  const mixed = times(20, (i) => `08:10:${10 + i} DEBUG ${i % 2 ? 'poll' : 'tick'} ${i}`).join('\n');
  assert.equal(cleanText(mixed).split('\n').length, 2);
});

test('journal : alertes avec trois exemples, données datées intactes', () => {
  const l = times(60, (i) => i % 2 ? `2026-12-24 08:10:10,123 - WARN lien ${i} coupé` : `2026-12-24 08:10:10,123 - INFO poll ${i}`);
  const out = cleanText([...l, '2026-12-24 08:11:00,000 - ERROR disque plein', '\tat com.acme.A.b(A.java:1)'].join('\n'));
  assert.equal(out.match(/coupé/g).length, 3);
  assert.match(out, /×30 similaires, dernière 2026-12-24 08:10:10,123/);
  assert.match(out, /ERROR disque plein\n\tat com\.acme\.A\.b/);
  const data = times(60, (i) => `2026-12-24 08:10:10 | ${i} | ${i * 3}`).join('\n');
  assert.equal(cleanText(data), data);
});

test('git log et git status', () => {
  assert.equal(cleanCommand('git log -1', `commit ${'a1'.repeat(20)}\nAuthor: Mouad <m@x.fr>\nDate:   Thu Dec 24\n\n    Message\n`), 'commit a1a1a1a1a1 Mouad, Thu Dec 24\n\n    Message\n');
  assert.equal(cleanCommand('git status', 'Changes:\n  (use "git add")\n\tmodified: a\n'), 'Changes:\n\tmodified: a\n');
});

test('logs : alertes différentes toutes gardées', () => {
  const warn = times(10, (i) => `2026-12-24 08:10:1${i} INFO request ${i} failed`).join('\n');
  assert.equal(cleanText(warn), warn);
  const access = (s) => times(6, (i) => `1.1.1.1 - - [24/Dec/2026] "GET /a/${i} HTTP/1.1" ${s} 12`).join('\n');
  assert.equal(cleanText(access(500)), access(500));
  assert.equal(cleanText(access(200)).split('\n').length, 1);
});

test('stack traces : code applicatif et causes gardés, piles répétées retirées', () => {
  const fw = times(20, () => '\tat org.springframework.web.Foo.bar(Foo.java:1)').join('\n');
  const one = `java.lang.IllegalStateException: KO\n\tat com.acme.Door.open(Door.java:42)\n${fw}\nCaused by: java.io.IOException: lien`;
  const out = cleanText(`${one}\n${one}`);
  assert.equal(out.match(/Door\.java:42/g).length, 1);
  assert.equal(out.match(/Caused by: java\.io\.IOException: lien/g).length, 2);
  assert.match(out, /même pile d'appels/);
});

test('tests : réussites regroupées, échecs gardés', () => {
  const ok = times(10, (i) => `[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s -- in A${i}`);
  const ko = '[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.1 s <<< FAILURE! -- in B';
  const out = cleanText([...ok, ko].join('\n'));
  assert.match(out, /10 lignes de tests réussis/);
  assert.ok(out.includes(ko));
});

test('rapport en arbre : seuls les échecs et leurs titres restent', () => {
  const out = cleanText(['> mocha', '', '  A', ...times(25, (i) => `    ✔ cas ${i}`), '  B', '    ✔ ok', '    1) casse', '', '  26 passing', '  1 failing'].join('\n'));
  assert.equal(out, '> mocha\n\n[… 26 tests réussis]\n  B\n    1) casse\n\n  26 passing\n  1 failing');
});

test('code : commentaires longs, TODO gardé, corps masqué en mode max', () => {
  const doc = (x) => ['/**', ` * ${x}`, ' * b', ' * c', ' */'].join('\n');
  const src = `${doc('Ouvre la porte.')}\n${doc('TODO revoir')}\nfunction f(a) {\n${times(400, (i) => `  a += ${i};`).join('\n')}\n}\n${times(450, (i) => `const c${i} = ${i};`).join('\n')}`;
  assert.equal(cleanFile('/a/x.ts', src), src);
  const out = cleanFile('/a/x.ts', src, true).split('\n');
  assert.equal(out.length, src.split('\n').length);
  assert.equal(out[0], '/** Ouvre la porte. [toksobre : +4 lignes de commentaire] */');
  assert.equal(out[6], ' * TODO revoir');
  assert.equal(out[11], '  [toksobre : corps masqué, lignes 12 à 411]');
  assert.equal(out[411], '}');
  assert.ok(cleanFile('/a/x.ts', src).includes('a += 399;'));
});

test('xlsx, docx : la session apprend la commande de lecture', () => {
  const r = hook({ hook_event_name: 'SessionStart' }, 'claude');
  assert.match(r.hookSpecificOutput.additionalContext, /toksobre\.js" lire <fichier>/);
});

test('listes numérotées non touchées', () => {
  const list = times(50, (i) => `valeur ${i}`).join('\n');
  assert.equal(cleanText(list), list);
});

test('barres de progression, couleurs, CRLF', () => {
  assert.equal(cleanText('10%\r50%\r100%\r\n\x1b[32mOK\x1b[0m\r\n'), '100%\nOK\n');
});

// Reconstruit le JSON d'origine à partir de communs, deduits et elements.
function expand(v) {
  if (Array.isArray(v)) return v.map(expand);
  if (!v || typeof v !== 'object') return v;
  if (v.elements && Object.keys(v).every((k) => ['communs', 'deduits', 'elements'].includes(k))) {
    return v.elements.map((e) => fill(merge(v.communs || {}, expand(e)), v.deduits || {}));
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)]));
}
const obj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const merge = (a, b) => {
  const out = { ...a };
  for (const k in b) out[k] = obj(a[k]) && obj(b[k]) ? merge(a[k], b[k]) : b[k];
  return out;
};
const fill = (o, d) => {
  const out = { ...o };
  for (const k in d) out[k] = obj(d[k]) ? fill(out[k] || {}, d[k]) : d[k].replace(/\{(\w+)\}/, (m, j) => out[j]);
  return out;
};

test('JSON : regroupement réversible, noms de champs gardés', () => {
  const issue = (i) => ({ number: i, state: 'open', url: `https://api.example.com/repos/a/b/issues/${i}/comments`, user: { login: `u${i % 3}`, type: 'User', page: `https://example.com/people/u${i % 3}` }, labels: i % 2 ? [] : [{ name: 'bug' }], ...(i % 4 ? {} : { milestone: null }) });
  const data = { total: 30, items: times(30, issue) };
  const out = compact(data);
  assert.deepEqual(expand(out), data);
  assert.equal(out.items.deduits.url, 'https://api.example.com/repos/a/b/issues/{number}/comments');
  assert.equal(out.items.communs.state, 'open');
  assert.equal(out.items.elements[7].number, 7);
});

test('JSON : aller-retour exact sur 3 000 données aléatoires', () => {
  let seed = 3;
  const r = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const words = ['', 'a', '1', '12', 'http://x/1/12/y', 'https://exemple.fr/item/12', '{id}', 'é"\\\n', '0'];
  const value = (d) => [() => r(20), () => words[r(words.length)], () => null, () => r(2) === 0, () => words[4 + r(2)] + r(30),
    () => (d ? times(r(7), () => value(d - 1)) : 0), () => (d ? record(d - 1) : 1)][r(7)]();
  const record = (d) => Object.fromEntries(['id', 'nom', 'url', 'x', 'y'].filter(() => r(5)).map((k) => [k, value(d)]));
  for (let i = 0; i < 3000; i++) {
    const rows = times(4 + r(5), (n) => ({ id: n, k: 'https://exemple.fr/item/' + n, ...record(2) }));
    assert.deepEqual(expand(compact({ rows })), { rows });
  }
});

test('JSON : grands nombres intacts, texte autour gardé, tableau en mode max', () => {
  assert.equal(cleanJson('{\n  "id": 12345678901234567890,\n  "t": "a  \\" b"\n}'), '{"id":12345678901234567890,"t":"a  \\" b"}');
  assert.equal(cleanJson('pas du json'), null);
  const pris = JSON.stringify(times(9, () => ({ elements: 1, a: 'xxxxxxxxxxxxxxxxxxxx' })));
  assert.equal(cleanJson(pris), pris);
  const rows = times(20, (i) => ({ id: i, etat: 'ouvert', nom: 'n' + i }));
  const wide = times(20, (i) => ({ identifiant: i, description: 'd' + i }));
  assert.deepEqual(JSON.parse(cleanJson(JSON.stringify(wide), true)).lignes.map((l) => ({ identifiant: l[0], description: l[1] })), wide);
  assert.match(cleanCommand('gh x', `20 résultats :\n${JSON.stringify(rows, null, 2)}`), /^20 résultats :\n\{"communs"/);
});

test('HTML et données encodées', () => {
  const out = cleanMarkup(`<!doctype html><script>${'x;'.repeat(500)}</script><p>Texte</p>`);
  assert.ok(out.includes('<p>Texte</p>') && out.length < 120);
  assert.match(cleanText('img ' + 'A'.repeat(500)), /500 caractères encodés/);
});

test('Java : imports regroupés sans perte, numéros de ligne gardés, logique intacte', () => {
  const src = ['package a;', '', ...times(6, (i) => `import java.util.C${i};`), 'import static x.Y.z;', 'class T {',
    ...times(3, (i) => [`    public int getA${i}() {`, `        return a${i};`, '    }', '', `    public void setA${i}(int a${i}) {`, `        this.a${i} = a${i};`, '    }', '']).flat(),
    '    public int getTotal() {', '        return a0 + a1;', '    }', '}'];
  const out = cleanJava(src.join('\n')).split('\n');
  assert.equal(out.length, src.length);
  assert.equal(out[2], '// [toksobre : 6 imports] java.util.{C0,C1,C2,C3,C4,C5}');
  assert.ok(out.includes('import static x.Y.z;'));
  assert.ok(out.some((l) => /accesseurs simples.*getA0 setA0 getA1 setA1 getA2 setA2/.test(l)));
  assert.equal(out.indexOf('        return a0 + a1;'), src.indexOf('        return a0 + a1;'));
});

test('fichiers : configuration intacte, fichier généré coupé', () => {
  const big = JSON.stringify({ a: times(500, (i) => 'v' + i) }, null, 2);
  assert.equal(cleanFile('/p/package.json', big), big);
  assert.equal(cleanFile('/p/data.json', big), big);
  assert.ok(cleanFile('/p/data.json', big, true).length < big.length);
  assert.ok(cleanFile('/p/package-lock.json', big).length < 1700);
});

test('listes de chemins : regroupement réversible', () => {
  const paths = times(40, (i) => `/srv/app/${i % 3 ? 'main' : 'test/sous-dossier'}/F${i}.java`).concat('LICENSE');
  const back = groupPaths(paths).flatMap((g) => {
    const m = g.match(/^(.*)\{(.*)\}$/);
    return m ? m[2].split(',').map((f) => m[1] + f) : g;
  });
  assert.deepEqual(back.sort(), [...paths].sort());
  assert.equal(groupPaths([...paths, 'a/x,y.txt']), null);
});

test('commandes : code exact, recherches et listes regroupées', () => {
  const src = '{\n  "a": 1\n}\n';
  for (const c of ['cat a.json', 'cd x && cat a.json', 'head -5 a.json', 'sed -n 1,5p T.java']) assert.equal(cleanCommand(c, src), src);
  assert.notEqual(cleanCommand('cat app.log', logs), logs);
  assert.equal(cleanCommand('grep -rn x .', 'src/A.java:1:x\nsrc/A.java:22:  x'), 'src/A.java\n1:x\n22:  x');
  assert.deepEqual(groupPaths(times(15, (i) => `src/F${i}.java`)), [`src/{${times(15, (i) => `F${i}.java`).join(',')}}`]);
  const diff = 'diff --git a/package-lock.json b/package-lock.json\n+x\n+y\ndiff --git a/A.java b/A.java\n+z\n';
  assert.match(cleanCommand('git diff', diff), /fichier généré, 4 lignes de diff\]\ndiff --git a\/A\.java b\/A\.java\n\+z/);
});

test('échecs de build : échec signalé', () => {
  assert.equal(markFailure({ command: 'mvn test' }).command, 'mvn test || echo "[toksobre-echec]"');
  for (const c of ['rm x', 'npm start &', 'mvn a || true', 'npm i <<E\nE']) assert.equal(markFailure({ command: c }), null);
  const r = shorten('Bash', { command: 'mvn test' }, { stdout: 'KO\n[toksobre-echec]\n', stderr: '' });
  assert.equal(r.response.stdout, '[La commande a échoué]\nKO');
});

test('très grosse sortie : erreur finale visible', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'toksobre-')), 'o.txt');
  fs.writeFileSync(file, times(3000, (i) => `08:10:10 INFO lot ${i}`).join('\n') + '\n08:11:00 ERROR fin KO');
  const r = shorten('Bash', { command: 'mvn x' }, { stdout: 'début', stderr: '', persistedOutputPath: file, persistedOutputSize: 9 });
  assert.match(r.response.stdout, /ERROR fin KO/);
  assert.ok(!('persistedOutputPath' in r.response));
});

test('audit : fichier de résultat effacé ou entrée abîmée, sans plantage', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toksobre-'));
  const dir = path.join(home, 'c', 'projects', 'p');
  fs.mkdirSync(dir, { recursive: true });
  const entry = (id, name, input, toolUseResult) => [
    { message: { content: [{ type: 'tool_use', id, name, input }] } },
    { message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x'.repeat(400) }] }, toolUseResult }];
  const lines = [
    ...entry('1', 'Bash', { command: 'mvn x' }, { stdout: 'a', stderr: '', persistedOutputPath: path.join(home, 'absent.txt'), persistedOutputSize: 9 }),
    ...entry('2', 'Read', { file_path: 'a.pdf' }, { type: 'pdf' }),
    ...entry('3', 'Read', { file_path: 'a.java' }, { type: 'text', file: { filePath: 3, content: 'x' } }),
    ...entry('4', 'Glob', {}, { filenames: [null] })];
  fs.writeFileSync(path.join(dir, 's.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: path.join(home, 'c'), CODEX_HOME: path.join(home, 'x') };
  const r = spawnSync('node', [path.join(__dirname, 'toksobre.js'), 'audit', '--max'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 sessions analysées/);
});

test('audit et stats par projet', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toksobre-'));
  const session = (project, id) => {
    const dir = path.join(home, 'c', 'projects', project);
    fs.mkdirSync(dir, { recursive: true });
    const usage = { input_tokens: 10, cache_read_input_tokens: 500, output_tokens: 7 };
    const lines = [
      { timestamp: '2026-12-24T09:00:00Z', message: { id: 'm', usage, content: [{ type: 'text', text: 'ok' }] } },
      { timestamp: '2026-12-24T09:00:01Z', message: { id: 'm', usage, content: [{ type: 'tool_use', id: '1', name: 'Bash', input: { command: 'docker logs a' } }] } },
      { timestamp: '2026-12-24T09:01:00Z', message: { content: [{ type: 'tool_result', tool_use_id: '1', content: logs }] }, toolUseResult: { stdout: logs, stderr: '' } }];
    fs.writeFileSync(path.join(dir, id + '.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  };
  session('C--src-mon-projet', 'aaaaaaaa-1');
  session('C--src-mon-projet', 'bbbbbbbb-2');
  session('C--src-autre', 'cccccccc-3');
  fs.mkdirSync(path.join(home, 't'));
  fs.writeFileSync(path.join(home, 't', 'log.jsonl'), '{"t":"2026-12-24","before":100,"after":10}\n{"t":"2026-12-24","cwd":"C:\\\\src\\\\mon_projet","before":100,"after":20}\n');
  const env = { ...process.env, TOKSOBRE_HOME: path.join(home, 't'), CLAUDE_CONFIG_DIR: path.join(home, 'c'), CODEX_HOME: path.join(home, 'x') };
  const run = (...args) => spawnSync('node', [path.join(__dirname, 'toksobre.js'), ...args], { env, encoding: 'utf8' }).stdout;
  assert.match(run('audit'), /3 sessions analysées[\s\S]*C--src-mon-projet/);
  const one = run('audit', 'mon_projet', '--max');
  assert.match(one, /2 sessions analysées[\s\S]*2026-12-24 09:01  aaaaaaaa/);
  assert.match(one, /20 tokens d'entrée, 1 000 relus en cache, 14 en sortie/);
  assert.match(run('audit', 'zzz'), /Aucune session trouvée/);
  assert.match(run('stats', 'mon_projet'), /1 sorties[\s\S]*100 → 20/);
});

test('Read : lecture ciblée exacte, vue réduite jamais réécrite', () => {
  const res = { type: 'text', file: { filePath: '/a/app.log', content: logs } };
  assert.ok(shorten('Read', { file_path: '/a/app.log' }, res));
  assert.equal(shorten('Read', { file_path: '/a/app.log', offset: 1 }, res), null);
  const write = (content) => hook({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { content } }, 'claude');
  assert.equal(write('// [toksobre : 6 imports] a').hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(!write('class A {}'));
});

test('MCP : texte réduit, image à sa place, fichier exact', () => {
  const text = JSON.stringify(times(50, (i) => ({ id: i, etat: 'OK' })), null, 2);
  const image = { type: 'image', data: 'x' };
  const r = shorten('mcp__x__liste', {}, [{ type: 'text', text }, image]).response;
  assert.deepEqual(r[1], image);
  assert.match(r[2].text, /original dans/);
  assert.equal(shorten('mcp__fs__read_file', { path: 'a.json' }, [{ type: 'text', text }]), null);
});

test('MCP trop gros : donné directement quand il tient une fois réduit', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'toksobre-')), 'mcp-x.txt');
  const message = `Error: result (276,272 characters across 13,202 lines) exceeds maximum allowed tokens. Output has been saved to ${file}.\nFormat: JSON`;
  fs.writeFileSync(file, JSON.stringify(times(600, (i) => ({ id: i, etat: 'ouvert', titre: 'Porte ' + i, url: `https://exemple.fr/portes/${i}` })), null, 2));
  const r = shorten('mcp__x__liste', {}, message);
  assert.match(r.response, /"titre":"Porte 599"/);
  assert.ok(r.response.length < 46000);
  fs.writeFileSync(file, 'x y '.repeat(30000));
  assert.equal(shorten('mcp__x__liste', {}, message), null);
});

test('mode auto : une commande modifiée qui n\'aboutit pas désactive la suite', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toksobre-'));
  const call = (event, command) => spawnSync('node', [path.join(__dirname, 'toksobre.js'), 'hook', 'claude'], {
    env: { ...process.env, TOKSOBRE_HOME: home }, encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: event, permission_mode: 'auto', tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'ok', stderr: '' } }),
  }).stdout;
  assert.match(call('PreToolUse', 'mvn test'), /toksobre-echec/);
  call('PostToolUse', 'mvn test || echo "[toksobre-echec]"');
  assert.match(call('PreToolUse', 'mvn test'), /toksobre-echec/);
  assert.equal(call('PreToolUse', 'mvn test'), '');
});

test('coach : seulement les demandes vagues', () => {
  for (const p of ['ça marche pas', 'corrige le bug', 'fix it']) assert.ok(coach(p), p);
  for (const p of ['oui', 'continue', 'vas-y', '/clear', 'corrige DoorService.java', 'corrige findDoor', 'explique le projet']) assert.equal(coach(p), null, p);
});

test('configuration : hooks existants gardés, double installation sans doublon', () => {
  const mine = { model: 'x', hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'lint' }] }] } };
  const twice = withHooks(withHooks(mine, 'claude'), 'claude');
  assert.equal(twice.hooks.PostToolUse.length, 2);
  assert.deepEqual(withoutHooks(twice), mine);
});

test('installation, hooks, stats et retrait dans un dossier temporaire', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'toksobre test '));
  const env = { ...process.env, TOKSOBRE_HOME: path.join(home, 't'), CLAUDE_CONFIG_DIR: path.join(home, 'c'), CODEX_HOME: path.join(home, 'x') };
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
  fs.mkdirSync(env.CODEX_HOME);
  fs.writeFileSync(path.join(home, 'x', 'hooks.json'), '{cassé');
  const run = (args, input) => spawnSync('node', [path.join(__dirname, 'toksobre.js'), ...args], { env, input, encoding: 'utf8' }).stdout;
  run(['install']);
  assert.match(fs.readFileSync(path.join(home, 'c', 'settings.json'), 'utf8'), /hook claude/);
  assert.equal(fs.readFileSync(path.join(home, 'x', 'hooks.json'), 'utf8'), '{cassé');

  const event = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'docker logs app' } };
  const c = JSON.parse(run(['hook', 'claude'], JSON.stringify({ ...event, tool_response: { stdout: logs, stderr: 'e', interrupted: false, isImage: false } })));
  const o = c.hookSpecificOutput.updatedToolOutput;
  assert.equal(o.stderr, 'e');
  assert.equal(fs.readFileSync(o.stdout.match(/original dans (.*)\]/)[1], 'utf8'), logs + '\ne');
  const x = JSON.parse(run(['hook', 'codex'], JSON.stringify({ ...event, tool_response: logs })));
  assert.equal(x.decision, 'block');
  assert.equal(run(['hook', 'claude'], 'pas du json'), '');
  assert.match(run(['stats']), /2 sorties/);
  run(['uninstall']);
  assert.equal(fs.readFileSync(path.join(home, 'c', 'settings.json'), 'utf8').trim(), '{}');
});
