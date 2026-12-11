import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, zonesOf, split } from './swarmod.mjs';

test('analyze extracts symbols/imports across languages', () => {
  const php = analyze(`<?php\n/**\n * Handles customer login flow\n */\nuse App\\Models\\User;\nfinal class LoginController {\n  public static function authenticate($u) {}\n}`);
  assert.equal(php.role, 'Handles customer login flow');
  assert.deepEqual(php.symbols, ['class LoginController', 'authenticate']);
  assert.deepEqual(php.imports, ['App\\Models\\User']);

  const js = analyze(`import { a } from './a.js';\nexport const go = async (x) => x;\nexport default function main() {}`);
  assert.deepEqual(js.symbols, ['go', 'main']);
  assert.deepEqual(js.imports, ['./a.js']);

  const py = analyze(`from os import path\nclass Foo:\n    async def bar(self): pass`);
  assert.deepEqual(py.symbols, ['class Foo', 'bar']);
  assert.deepEqual(py.imports, ['os']);

  const go = analyze(`func (s *Srv) Handle() {}\ntype Srv struct {}`);
  assert.deepEqual(go.symbols, ['Handle', 'type Srv']);

  const rs = analyze(`pub(crate) async fn run() {}\npub struct Cfg;`);
  assert.deepEqual(rs.symbols, ['run', 'struct Cfg']);
});

test('zonesOf splits big directories', () => {
  const files = ['README.md', ...Array.from({ length: 50 }, (_, i) => `src/${i % 2 ? 'a' : 'b'}/f${i}.js`)];
  const z = zonesOf(files);
  assert.deepEqual([...z.keys()].sort(), ['.', 'src/a', 'src/b']);
  assert.equal(z.get('src/a').length, 25);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every temp dir a test makes is removed at the end of the run.
const made = [];
const tmp = prefix => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { contextTokens } from './swarmod.mjs';

// Test sessions must not land in the real ~/.swarmod/projects.json.
const TEST_HOME = tmp('swarmod-reg-');
const run = (cmd, input, env = {}) =>
  execFileSync('node', [fileURLToPath(new URL('./swarmod.mjs', import.meta.url)), cmd],
    { input: JSON.stringify(input), env: { ...process.env, SWARMOD_HOME: TEST_HOME, ...env } }).toString();

test('session hook maps git projects and consumes the handoff once', () => {
  const dir = tmp('swarmod-');
  const bare = run('session', { cwd: dir }); // not a project: orders only, no map, no find
  assert.match(bare, /swarmod orders/);
  assert.doesNotMatch(bare, /<swarmod-map>|find <words>/);
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'a.py'), 'class Foo:\n  pass\n');
  fs.mkdirSync(path.join(dir, '.swarmod'));
  fs.writeFileSync(path.join(dir, '.swarmod', 'HANDOFF.md'), '# Handoff — fix Foo');
  const first = run('session', { cwd: dir });
  assert.match(first, /<swarmod-map>[\s\S]*class Foo/);
  assert.match(first, /fix Foo/);
  assert.doesNotMatch(run('session', { cwd: dir }), /fix Foo/);
});

test('session hook never maps the home folder, even with ~/.swarmod and an unreadable entry', () => {
  const home = tmp('swarmod-home-');
  fs.mkdirSync(path.join(home, '.swarmod'));
  fs.writeFileSync(path.join(home, 'a.py'), 'class Foo:\n  pass\n');
  const out = run('session', { cwd: home }, { HOME: home });
  assert.match(out, /swarmod orders/);
  assert.doesNotMatch(out, /<swarmod-map>|map failed/);
  fs.mkdirSync(path.join(home, 'proj', '.git'), { recursive: true });
  fs.writeFileSync(path.join(home, 'proj', 'b.py'), 'class Bar:\n  pass\n');
  fs.mkdirSync(path.join(home, 'proj', 'locked')); fs.chmodSync(path.join(home, 'proj', 'locked'), 0);
  fs.writeFileSync(path.join(home, 'proj', 'secret.py'), 'x = 1\n'); fs.chmodSync(path.join(home, 'proj', 'secret.py'), 0);
  try {
    const p = run('session', { cwd: path.join(home, 'proj') }, { HOME: home });
    assert.match(p, /<swarmod-map>[\s\S]*class Bar/);
    assert.doesNotMatch(p, /map failed/);
  } finally { fs.chmodSync(path.join(home, 'proj', 'locked'), 0o755); fs.chmodSync(path.join(home, 'proj', 'secret.py'), 0o644); }
});

test('guard reads context size from the transcript', () => {
  const dir = tmp('swarmod-');
  const t = path.join(dir, 't.jsonl');
  const usage = n => JSON.stringify({ message: { usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: n } } });
  fs.writeFileSync(t, [usage(10), '{"type":"user"}', usage(150_000), '{"type":"user"}'].join('\n'));
  assert.equal(contextTokens(t), 150_002);
  const sid = `t${process.pid}${Date.now()}`;
  const first = run('guard', { cwd: dir, transcript_path: t, session_id: sid });
  assert.match(first, /~150k tokens[\s\S]*HANDOFF\.md/);
  assert.doesNotMatch(first, /run \/clear|tell the user to/);
  assert.match(run('guard', { cwd: dir, transcript_path: t, session_id: sid }), /HANDOFF\.md is not up to date/, 'repeated until written');
  fs.mkdirSync(path.join(dir, '.swarmod'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.swarmod', 'HANDOFF.md'), '# Handoff');
  assert.doesNotMatch(run('guard', { cwd: dir, transcript_path: t, session_id: sid }), /tokens/, 'written: silent');
  fs.appendFileSync(t, '\n' + usage(210_000));
  assert.match(run('guard', { cwd: dir, transcript_path: t, session_id: sid }), /~210k tokens/, '+50k: refresh it');
  assert.doesNotMatch(run('guard', { cwd: dir, transcript_path: t, session_id: sid + 'b' }, { SWARMOD_HANDOFF_TOKENS: '300000' }), /tokens/);
  fs.rmSync(path.join(os.tmpdir(), `swarmod-${sid}.json`), { force: true });
  assert.match(run('ctx', { transcript_path: t }), /swarmod ctx 191% \(210k\/110k\)/);
  assert.match(run('ctx', {}), /swarmod ctx 0%/);
});

import { keywordsOf, routeSkills, stateOf, projects } from './swarmod.mjs';

test('keyword skills: frontmatter forms, word-start match, plugin enablement, project skills, Vigie dedup', () => {
  assert.deepEqual(keywordsOf('---\nname: a\nkeywords: [Maquette, "intégration"]\n---\nx'), ['maquette', 'intégration']);
  assert.deepEqual(keywordsOf('---\nkeywords: pdf, ocr\n---\n'), ['pdf', 'ocr']);
  assert.deepEqual(keywordsOf('---\nkeywords:\n  - seo\n  - meta\n---\n'), ['seo', 'meta']);
  assert.deepEqual(keywordsOf('---\nname: a\n---\n'), []);

  const home = tmp('swarmod-home-'), cwd = tmp('swarmod-');
  const skill = (dir, name, kw, body = `do ${name}`) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\nkeywords: ${kw}\n---\n${body}`);
  };
  skill(path.join(home, '.claude', 'skills'), 'integ', 'maquette, intégration');
  skill(path.join(home, '.claude', 'plugins', 'cache', 'mk', 'on', '1.9.0', 'skills'), 'old', 'audit');
  skill(path.join(home, '.claude', 'plugins', 'cache', 'mk', 'on', '1.10.0', 'skills'), 'aud', 'audit');
  skill(path.join(home, '.claude', 'plugins', 'cache', 'mk', 'off', '1.0.0', 'skills'), 'aud', 'audit');
  skill(path.join(cwd, '.claude', 'skills'), 'local', 'ui');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'on@mk': true, 'off@mk': false } }));
  const names = p => routeSkills(p, home, cwd).map(s => s.name).sort();
  assert.deepEqual(names('Intègre la Maquette puis fais un audit'), ['integ', 'on:aud']);
  assert.deepEqual(names('puis on verra'), []); // "ui" only at a word start
  assert.deepEqual(names('le UI est cassé'), ['local']);
  assert.deepEqual(names('/integ la maquette'), []); // explicit /name is native
  fs.writeFileSync(path.join(home, '.claude', 'vigie-routing.json'), JSON.stringify({ skills: { integ: { mode: 'routee', keywords: ['maquette'] } } }));
  assert.deepEqual(names('la maquette'), []);
});

test('guard injects a matched skill body once per session', () => {
  const home = tmp('swarmod-home-'), cwd = tmp('swarmod-');
  fs.mkdirSync(path.join(home, '.claude', 'skills', 'integ'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'skills', 'integ', 'SKILL.md'), '---\nname: integ\nkeywords: maquette\n---\nCompare les screenshots.');
  const env = { HOME: home, USERPROFILE: home, SWARMOD_HOME: path.join(home, '.swarmod') }, sid = `s${process.pid}${Date.now()}`;
  const first = run('guard', { cwd, prompt: 'intègre la maquette', session_id: sid }, env);
  assert.match(first, /<swarmod-skill name="integ"[^>]*>\nCompare les screenshots\./);
  assert.doesNotMatch(run('guard', { cwd, prompt: 'la maquette encore', session_id: sid }, env), /swarmod-skill/);
  fs.rmSync(path.join(os.tmpdir(), `swarmod-${sid}.json`), { force: true });
});

test('STATE.md: last real request, edited files, last reply; injected after /clear only', () => {
  const dir = tmp('swarmod-');
  const L = o => JSON.stringify(o);
  const lines = [
    L({ type: 'user', message: { content: 'corrige le bug du login' } }),
    L({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: path.join(dir, 'src', 'login.js') } }] } }),
    L({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
    L({ type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }] } }),
    L({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: path.join(dir, 'agent.js') } }] } }),
    L({ type: 'assistant', message: { content: [{ type: 'text', text: 'Corrigé.' }] } }),
  ];
  const s = stateOf(lines, dir);
  assert.match(s, /## Last request \(verbatim\)\ncorrige le bug du login\n/);
  assert.match(s, /- src\/login\.js/);
  assert.doesNotMatch(s, /agent\.js|system-reminder/);
  assert.match(s, /## Last reply\nCorrigé\./);

  fs.mkdirSync(path.join(dir, '.swarmod'));
  const t = path.join(dir, 't.jsonl');
  fs.writeFileSync(t, lines.join('\n'));
  run('state', { cwd: dir, transcript_path: t });
  assert.match(fs.readFileSync(path.join(dir, '.swarmod', 'STATE.md'), 'utf8'), /corrige le bug du login/);
  assert.match(run('session', { cwd: dir, source: 'clear' }), /<swarmod-state>[\s\S]*corrige le bug du login/);
  const start = run('session', { cwd: dir, source: 'startup' });
  assert.doesNotMatch(start, /corrige le bug/);
  assert.match(start, /STATE\.md/);
});

test('projects: registered at session start, found by words, credentials stripped, deleted repos dropped', () => {
  const home = tmp('swarmod-home-'), env = { SWARMOD_HOME: home };
  const repo = name => {
    const d = path.join(tmp('swarmod-'), name);
    fs.mkdirSync(path.join(d, '.git'), { recursive: true });
    fs.writeFileSync(path.join(d, '.git', 'config'), `[remote "origin"]\n\turl = https://user:ghp_secret@github.com/me/${name}.git\n`);
    fs.writeFileSync(path.join(d, 'a.js'), 'export const a = 1;\n');
    return d;
  };
  const site = repo('site-vitrine'), shop = repo('boutique');
  fs.writeFileSync(path.join(home, 'projects.json'), '{"not": "a list"'); // corrupted: read as empty, never "map failed"
  assert.doesNotMatch(run('session', { cwd: site }, env), /map failed/);
  run('session', { cwd: site }, env);
  run('session', { cwd: shop }, env);
  run('session', { cwd: shop }, env); // no duplicate
  const reg = JSON.parse(fs.readFileSync(path.join(home, 'projects.json'), 'utf8'));
  assert.equal(reg.length, 2);
  assert.doesNotMatch(JSON.stringify(reg), /ghp_secret/);
  process.env.SWARMOD_HOME = home;
  try {
    assert.match(projects(['vitrine'])[0], /site-vitrine — .*site-vitrine — https:\/\/github\.com\/me\/site-vitrine\.git/);
    fs.rmSync(site, { recursive: true });
    run('session', { cwd: shop }, env);
    assert.deepEqual(projects(['vitrine']), []);
  } finally { delete process.env.SWARMOD_HOME; }
});

import { rankFiles } from './swarmod.mjs';

test('rankFiles ranks the most imported file first (relative + namespaced imports)', () => {
  const info = {
    'src/a.ts': { imports: ['./core'] },
    'src/b.ts': { imports: ['./core', './a'] },
    'src/core.ts': { imports: [] },
    'app/Http/Login.php': { imports: ['App\\Models\\User'] },
    'app/Models/User.php': { imports: [] },
    'lib/x.py': { imports: ['os'] },
  };
  const r = rankFiles(info);
  const order = Object.keys(info).sort((a, b) => r.get(b) - r.get(a));
  assert.equal(order[0], 'src/core.ts');
  assert.ok(r.get('app/Models/User.php') > r.get('app/Http/Login.php'));
});

test('zone notes are embedded in the zone file', () => {
  const dir = tmp('swarmod-');
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'a.js'), 'export function go() {}');
  fs.mkdirSync(path.join(dir, '.swarmod', 'notes'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.swarmod', 'notes', '_root.md'), '- tests: node --test');
  run('session', { cwd: dir });
  assert.match(fs.readFileSync(path.join(dir, '.swarmod', 'zones', '_root.md'), 'utf8'), /Notes[\s\S]*node --test[\s\S]*go/);
});

import { buildMap, find } from './swarmod.mjs';

test('big projects: overview stays in budget, every zone stays reachable, find answers', () => {
  const dir = tmp('swarmod-');
  for (let i = 0; i < 300; i++) {
    const d = path.join(dir, 'shop', `mod${i % 150}`, `part${i % 2}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `F${i}.php`), `<?php\n/* Copyright 2007-2020 PrestaShop */\nclass Thing${i}Core {}\n`);
  }
  buildMap(dir);
  const z = path.join(dir, '.swarmod', 'zones');
  assert.ok(fs.readFileSync(path.join(dir, '.swarmod', 'map.md'), 'utf8').length <= 6000);
  // Walk the index tree from _more.md: every zone must be listed somewhere, every index file small.
  const listed = new Set(), seen = new Set();
  (function walk(name) {
    if (seen.has(name)) return; seen.add(name);
    const text = fs.readFileSync(path.join(z, `${name}.md`), 'utf8');
    assert.ok(text.split('\n').length <= 160, `${name} too long`);
    for (const m of text.matchAll(/^\| `([^`…]+)` \|/gm)) listed.add(m[1]);
    for (const m of text.matchAll(/→ `(_more[^`]*)\.md`/g)) walk(m[1]);
  })('_more');
  for (const m of fs.readFileSync(path.join(dir, '.swarmod', 'map.md'), 'utf8').matchAll(/^\| `([^`]+)` \|/gm)) listed.add(m[1]);
  const all = fs.readdirSync(z).filter(f => !f.startsWith('_more')).length;
  assert.equal(listed.size, all);
  const hits = find(dir, ['Thing42Core']);
  assert.match(hits[0], /F42\.php — class Thing42Core$/); // license header is not a role
});

import { refreshFile, lint, recordNotes } from './swarmod.mjs';

test('edit refresh, lint, find ranking and checks line', () => {
  const dir = tmp('swarmod-');
  fs.mkdirSync(path.join(dir, 'classes'));
  fs.mkdirSync(path.join(dir, 'tests'));
  fs.writeFileSync(path.join(dir, 'classes', 'Cart.php'), '<?php\nclass CartCore {}\n');
  fs.writeFileSync(path.join(dir, 'classes', 'CartRule.php'), '<?php\nclass CartRuleCore {}\n');
  fs.writeFileSync(path.join(dir, 'tests', 'CartTest.php'), '<?php\nclass Cart {}\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{"scripts":{"test":"x","lint":"y"}}');
  buildMap(dir);
  assert.match(fs.readFileSync(path.join(dir, '.swarmod', 'map.md'), 'utf8'), /Checks: npm run test · npm run lint/);
  assert.match(find(dir, ['cart'])[0], /^classes\/Cart\.php/); // basename + prefix beat the test fixture
  // a new file in a known zone shows up in find and its zone file without a rebuild
  const added = path.join(dir, 'classes', 'Wishlist.js');
  fs.writeFileSync(added, 'export function addToWishlist() {}\n');
  assert.equal(refreshFile(dir, added), true);
  assert.match(find(dir, ['addToWishlist'])[0], /Wishlist\.js/);
  assert.match(fs.readFileSync(path.join(dir, '.swarmod', 'zones', '_root.md'), 'utf8'), /Wishlist\.js/);
  assert.equal(lint(added), '');
  fs.writeFileSync(added, 'export function (\n');
  assert.notEqual(lint(added), '');
  fs.writeFileSync(path.join(dir, 'bad.json'), '{');
  assert.notEqual(lint(path.join(dir, 'bad.json')), '');
});

test('recently committed or uncommitted zones lead the map (git)', () => {
  const dir = tmp('swarmod-');
  const git = (...a) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    const d = path.join(dir, i < 50 ? `core/m${i % 2}` : 'custom');
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `f${i}.js`), `import './x.js';\nexport function f${i}() {}\n`);
  }
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'base');
  for (let i = 0; i < 40; i++) git('commit', '-q', '--allow-empty', '-m', `e${i}`); // push "base" out of the last 30
  fs.appendFileSync(path.join(dir, 'custom', 'f55.js'), '// wip\n');
  buildMap(dir);
  const map = fs.readFileSync(path.join(dir, '.swarmod', 'map.md'), 'utf8');
  assert.match(map, /Recently active: custom/);
  assert.match(map.split('|---|---|---|\n')[1], /^\| `custom` /);
});

test('intel hook keeps proven NOTE lines in zone notes, drops unproven ones', () => {
  const dir = tmp('swarmod-');
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'lib', 'a.js'), 'export function a() {}\n// two\n// three\n');
  buildMap(dir);
  const report = [
    'STATUS: done',
    'NOTE .: a() is the only export — proof: lib/a.js:1',
    'NOTE .: invented fact — proof: lib/a.js:99',
    'NOTE .: outside the project — proof: ../x.js:1',
    'NOTE nozone: unknown zone and file — proof: nofile.js:1',
  ].join('\n');
  const transcript = path.join(dir, 'agent.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message: report } }] } }) + '\n');
  const input = { cwd: dir, agent_type: 'swarmod:scout', agent_transcript_path: transcript, last_assistant_message: 'ok' };
  run('intel', input);
  run('intel', input); // same report twice: no duplicate
  const notes = fs.readFileSync(path.join(dir, '.swarmod', 'notes', '_root.md'), 'utf8');
  assert.equal(notes.trim().split('\n').length, 1);
  assert.match(notes, /^- a\(\) is the only export — proof: lib\/a\.js:1 \(scout, \d{4}-\d\d-\d\d\)/);
  assert.match(fs.readFileSync(path.join(dir, '.swarmod', 'zones', '_root.md'), 'utf8'), /a\(\) is the only export/);
  assert.equal(recordNotes(dir, 'NOTE .: range — proof: lib/a.js:2-3, `lib/a.js:1`'), 1);
  assert.equal(recordNotes(dir, 'NOTE shortname: zone taken from the proof — proof: lib/a.js:2'), 1); // agents shorten zone names
});

test('guard repeats the split reminder on every prompt, even in an empty folder', () => {
  const dir = tmp('swarmod-');
  const t = path.join(dir, 't.jsonl');
  fs.writeFileSync(t, '');
  assert.match(run('guard', { cwd: dir, transcript_path: t, prompt: 'any task' }), /fan out/);
});

test('split cuts code into balanced batches in path order, skipping tests and non-code', () => {
  const f = (bytes, code = true) => ({ key: `1:${bytes}`, symbols: code ? ['x'] : [], imports: [] });
  const info = { 'a/1.js': f(100), 'a/2.js': f(100), 'b/1.js': f(100), 'b/2.js': f(100), 'big.js': f(400),
    'README.md': f(999, false), 'tests/t.js': f(999) };
  const b = split(info, 2);
  assert.deepEqual(b.map(x => x.files), [['a/1.js', 'a/2.js', 'b/1.js', 'b/2.js'], ['big.js']]);
  assert.deepEqual(split(info, 3, ['b/']).map(x => x.files), [['b/1.js'], ['b/2.js']]);
});

test('every role brief named in the skill exists', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'skills/swarmod');
  const named = [...fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').matchAll(/`(\w+)\.md`/g)].map(m => m[1])
    .filter(n => n !== '_more');
  assert.ok(named.length >= 10, `only ${named.length} briefs named`);
  for (const n of named) assert.ok(fs.existsSync(path.join(dir, 'briefs', n + '.md')), `briefs/${n}.md missing`);
});
