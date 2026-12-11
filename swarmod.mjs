#!/usr/bin/env node
// swarmod — lightweight, language-agnostic project map for AI agents.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const OUT = '.swarmod';
const MAX_ZONE = 40;          // max files per zone before splitting by subdir
const MAX_SYMBOLS = 12;       // per file in zone detail
const MAX_FILE_BYTES = 512_000;
const MAP_BUDGET = 6000;      // chars of map.md (~1.5k tokens), injected at every session start
const IGNORE_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', 'out', 'target', '.next',
  '.nuxt', '.cache', 'coverage', '__pycache__', '.venv', 'venv', '.idea', '.vscode', OUT, 'var', 'tmp', 'graphify-out']);
const IGNORE_FILE = /(\.lock|-lock\.json|\.min\.(js|css)|\.map|\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|woff2?|ttf|eot|mp[34]|mov|exe|dll|so|o|a|class|jar|pyc))$/i;

// shortcut: regex extraction misses C/Java/C# methods and nested scopes; swap for tree-sitter tags when precision matters.
const SYMBOL_RES = [
  /^\s*(?:(?:export|default|async|public|private|protected|static|final|abstract|pub(?:\([\w:]+\))?|override|internal|unsafe|const)\s+)*(?:function\*?|def|fn|func(?:\s*\([^)]*\))?|sub|proc)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:(?:export|default|public|private|protected|static|final|abstract|sealed|partial|data|pub(?:\([\w:]+\))?|internal|readonly)\s+)*(class|interface|trait|enum|struct|record|module|object|impl|type)\s+([A-Za-z_$][\w$\\.]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/,
];
const IMPORT_RES = [
  /^\s*import\s+(?:[\s\S]*?\sfrom\s+)?['"]([^'"]+)['"]/,      // js/ts
  /require(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/,               // js/php/ruby
  /^\s*(?:include|include_once)\s*\(?\s*['"]([^'"]+)['"]/,     // php
  /^\s*use\s+([A-Za-z_][\w\\:]*)/,                            // php/rust
  /^\s*from\s+([\w.]+)\s+import/,                             // python
  /^\s*import\s+([\w.]+)\s*;?\s*$/,                           // python/java/kotlin
  /^\s*#include\s*[<"]([^>"]+)[>"]/,                          // c/c++
];
const COMMENT_LINE = /^\s*(?:\/\/+|#(?!!|include|\[)|\/\*+|\*+(?!\/)|"""|'''|--|;+)\s*(.*?)\s*(?:\*\/|"""|''')?\s*$/;
const NOT_ROLE = /copyright|license|licence|trademark|rights reserved|world-wide-web|https?:|\b(19|20)\d\d\b|@|^[-=*#\s]*$|eslint|prettier|<\?php|^!|coding[:=]|strict|todo|fixme|disclaimer|^\S+$/i;

export function analyze(text) {
  const lines = text.split('\n');
  const symbols = [], imports = [];
  let role = '';
  for (const [i, line] of lines.entries()) {
    if (!role && i < 30) {
      const m = line.match(COMMENT_LINE);
      if (m && m[1] && m[1].length > 8 && !NOT_ROLE.test(m[1])) role = m[1].slice(0, 120);
    }
    if (line.length > 400) continue; // minified / data lines
    for (const re of SYMBOL_RES) {
      const m = line.match(re);
      if (m) {
        const kind = m.length > 2 && m[2] ? m[1] : null;
        const name = kind ? m[2] : m[1];
        const label = kind && kind !== 'impl' ? `${kind} ${name}` : name;
        if (!symbols.includes(label)) symbols.push(label);
        break;
      }
    }
    for (const re of IMPORT_RES) {
      const m = line.match(re);
      if (m) { if (!imports.includes(m[1])) imports.push(m[1]); break; }
    }
  }
  return { role, symbols, imports };
}

function listFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: root, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
    const files = out.toString().split('\0').filter(Boolean);
    return files.filter(f => !f.split('/').some(p => IGNORE_DIRS.has(p)) && !IGNORE_FILE.test(f));
  } catch { /* not a git repo: walk */ }
  const files = [];
  (function walk(dir) {
    let ents;
    try { ents = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; } // unreadable dir (EACCES): skip it, don't fail the whole map
    for (const e of ents) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!IGNORE_DIRS.has(e.name) && !e.name.startsWith('.')) walk(rel); }
      else if (e.isFile() && !IGNORE_FILE.test(e.name)) files.push(rel);
    }
  })('');
  return files;
}

// Group files into zones: a directory is a zone unless it holds > MAX_ZONE files, then split by subdir.
export function zonesOf(files) {
  const zones = new Map();
  (function split(prefix, group) {
    const depth = prefix ? prefix.split('/').length : 0;
    const direct = group.filter(f => f.split('/').length === depth + 1);
    const subs = new Map();
    for (const f of group) {
      if (direct.includes(f)) continue;
      const d = f.split('/').slice(0, depth + 1).join('/');
      if (!subs.has(d)) subs.set(d, []);
      subs.get(d).push(f);
    }
    if (group.length <= MAX_ZONE || subs.size === 0) { zones.set(prefix || '.', group); return; }
    if (direct.length) zones.set(prefix || '.', direct);
    for (const [d, g] of subs) split(d, g);
  })('', files);
  return zones;
}

// Resolve imports to project files, then PageRank the import graph: central files rank high.
export function rankFiles(info) {
  const files = Object.keys(info), set = new Set(files), n = files.length;
  const bySuffix = new Map(); // last 2 path segments without extension → files (for namespaced imports)
  for (const f of files) {
    const k = f.replace(/\.[^./]+$/, '').split('/').slice(-2).join('/').toLowerCase();
    if (!bySuffix.has(k)) bySuffix.set(k, []);
    bySuffix.get(k).push(f);
  }
  const exts = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.php', '.py', '/index.js', '/index.ts', '/index.tsx'];
  const resolve = (from, imp) => {
    if (imp.startsWith('.')) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), imp));
      return exts.map(e => base + e).find(c => set.has(c));
    }
    const parts = imp.replace(/\\|::|\./g, '/').toLowerCase().split('/').filter(Boolean);
    const hits = bySuffix.get(parts.slice(-2).join('/'));
    return hits?.length === 1 ? hits[0] : undefined; // ambiguous → skip rather than guess
  };
  const out = new Map(files.map(f => [f, [...new Set(info[f].imports.map(i => resolve(f, i)).filter(t => t && t !== f))]]));
  let rank = new Map(files.map(f => [f, 1 / n]));
  for (let it = 0; it < 30; it++) {
    let dangling = 0;
    const next = new Map(files.map(f => [f, 0]));
    for (const f of files) {
      const o = out.get(f);
      if (!o.length) dangling += rank.get(f);
      else for (const t of o) next.set(t, next.get(t) + rank.get(f) / o.length);
    }
    for (const f of files) next.set(f, 0.15 / n + 0.85 * (next.get(f) + dangling / n));
    rank = next;
  }
  return rank;
}

const CACHE_VERSION = 5; // bump when analyze() or the cache shape changes
const ZONE_BUDGET = 8000;  // chars per zone file (~2k tokens): beyond it, files are listed by name only
const TABLE_HEAD = '| zone | files | main symbols |\n|---|---|---|';
const INDEX_MAX = 60;
const TESTS = /(^|\/)(tests?|__tests__|spec|fixtures?)(\/|$)/i;
const slug = z => (z === '.' ? '_root' : z.replace(/[\/\\]/g, '__'));
// Concurrent workers refresh in parallel: never leave a half-written file behind.
const writeAtomic = (file, text) => { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };

// Rank = PageRank × relevance: recently touched files up (only when mtimes vary), pure exception/interface files down.
// Files touched by the last 30 commits or uncommitted: the most reliable "where the work is" signal.
function gitHot(root) {
  try {
    const run = args => execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 }).toString();
    const prefix = run(['rev-parse', '--show-prefix']).trim(); // map root may be a subfolder of the repo
    const files = [...run(['log', '-n', '30', '--name-only', '--format=']).split('\n'),
      ...run(['status', '--porcelain']).split('\n').map(l => l.slice(3).split(' -> ').pop())];
    const hot = new Set(files.filter(f => f && f.startsWith(prefix)).map(f => f.slice(prefix.length)));
    // Shallow clone or one big import commit: "everything changed" says nothing about where the work is.
    return hot.size > 0.5 * Number(run(['ls-files', '-z']).split('\0').length) ? new Set() : hot;
  } catch { return null; } // not a git repo
}

function scoreFiles(info, root) {
  const rank = rankFiles(info);
  const mtime = i => Number(i.key.split(':')[0]);
  const since = Math.max(0, ...Object.values(info).map(mtime)) - 7 * 86_400_000; // a week before the latest edit
  const git = gitHot(root);
  // No git: mtimes, unless nearly everything is "recent" (fresh copy, bulk checkout), which says nothing.
  const meaningful = !git && Object.values(info).filter(i => mtime(i) >= since).length <= 0.3 * Object.keys(info).length;
  for (const [f, i] of Object.entries(info)) {
    i.hot = git ? git.has(f) : meaningful && mtime(i) >= since;
    const plumbing = i.symbols.length && i.symbols.every(s => /(exception|interface)$/i.test(s));
    i.r = rank.get(f) * (i.hot ? 4 : 1) * (plumbing ? 0.3 : 1) * (TESTS.test(f) ? 0.3 : 1);
  }
}

// Test/lint commands an agent would otherwise have to discover (~20 tokens).
function checks(root) {
  const out = [], has = f => fs.existsSync(path.join(root, f));
  const json = f => { try { return JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')); } catch { return null; } };
  const pkg = json('package.json');
  for (const s of ['test', 'lint', 'typecheck', 'build']) if (pkg?.scripts?.[s]) out.push(`npm run ${s}`);
  const comp = json('composer.json');
  for (const s of Object.keys(comp?.scripts ?? {})) if (/test|lint|stan|cs/i.test(s)) out.push(`composer ${s}`);
  if (has('phpunit.xml') || has('phpunit.xml.dist')) out.push('vendor/bin/phpunit');
  try {
    const mk = fs.readFileSync(path.join(root, 'Makefile'), 'utf8');
    for (const t of ['test', 'lint', 'check']) if (new RegExp(`^${t}:`, 'm').test(mk)) out.push(`make ${t}`);
  } catch { /* no Makefile */ }
  if (has('pytest.ini') || has('pyproject.toml')) out.push('pytest');
  if (has('Cargo.toml')) out.push('cargo test');
  if (has('go.mod')) out.push('go test ./...');
  return [...new Set(out)].slice(0, 6);
}

const isCode = i => i.symbols.length || i.imports.length;

export function buildMap(root) {
  const outDir = path.join(root, OUT);
  fs.mkdirSync(path.join(outDir, 'zones'), { recursive: true });
  const cachePath = path.join(outDir, 'cache.json');
  let cache = {};
  try {
    const c = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (c.v === CACHE_VERSION) cache = c.files;
  } catch { /* first run */ }

  const info = {};
  let analyzed = 0;
  for (const f of listFiles(root).sort()) {
    let st;
    try { st = fs.statSync(path.join(root, f)); } catch { continue; } // deleted but still in git index
    const key = `${st.mtimeMs}:${st.size}`;
    if (cache[f]?.key === key) { info[f] = cache[f]; continue; }
    try { info[f] = { key, ...analyzeFile(path.join(root, f), st.size) }; } catch { continue; } // unreadable file (EACCES): leave it out of the map
    analyzed++;
  }
  scoreFiles(info, root);
  const byR = (a, b) => info[b].r - info[a].r;
  // Zone weight counts code files only, so big data/translation folders don't float to the top.
  const weight = zf => zf.reduce((s, f) => s + (isCode(info[f]) ? info[f].r : 0), 0);
  // Zones with recently edited code come first (where the work is), then the most central ones.
  const lastEdit = zf => Math.max(0, ...zf.filter(f => info[f].hot && isCode(info[f])).map(f => Number(info[f].key.split(':')[0])));
  const zones = [...zonesOf(Object.keys(info))].map(([z, zf]) => [z, zf.sort(byR)])
    .sort((a, b) => lastEdit(b[1]) - lastEdit(a[1]) || weight(b[1]) - weight(a[1]));
  for (const [z, zf] of zones) for (const f of zf) info[f].z = z;
  writeAtomic(cachePath, JSON.stringify({ v: CACHE_VERSION, files: info }));

  for (const old of fs.readdirSync(path.join(outDir, 'zones'))) fs.unlinkSync(path.join(outDir, 'zones', old));
  const rowOf = (z, zf) => {
    const syms = zf.flatMap(f => info[f].symbols);
    const top = syms.filter(s => / /.test(s)); // types/classes first
    return `| \`${z}\` | ${zf.length} | ${(top.length ? top : syms).slice(0, 4).join(', ').slice(0, 120) || '—'} |`;
  };
  const keyFiles = Object.keys(info).filter(f => isCode(info[f])).sort(byR).slice(0, 10);
  const active = zones.filter(([, zf]) => lastEdit(zf)).slice(0, 8).map(([z]) => z);
  const chk = checks(root);
  const overview = [`# Map: ${path.basename(path.resolve(root))}`, '',
    `${Object.keys(info).length} files, ${zones.length} zones, most relevant first. Detail + notes: \`${OUT}/zones/<zone with / as __, . as _root>.md\`.`,
    ...(active.length ? [`Recently active: ${active.join(', ')}`] : []),
    `Key files: ${keyFiles.join(', ')}`, ...(chk.length ? [`Checks: ${chk.join(' · ')}`] : []), '', TABLE_HEAD];
  let size = overview.join('\n').length;
  const overflow = [];
  for (const [z, zf] of zones) {
    const row = rowOf(z, zf);
    // Budget: the overview is injected every session; the rest stays reachable through the index tree.
    if (size + row.length > MAP_BUDGET - 300) overflow.push({ z, row, files: zf.length });
    else { overview.push(row); size += row.length + 1; }
    writeZone(outDir, z, zf, info);
  }
  if (overflow.length) {
    overview.push('', `+${overflow.length} more zones: index tree from \`${OUT}/zones/_more.md\` (≤ ${INDEX_MAX} lines per file).`);
    writeIndex(outDir, '_more', 'More zones', overflow, 1);
  }
  writeAtomic(path.join(outDir, 'map.md'), overview.join('\n') + '\n');
  return { files: Object.keys(info).length, zones: zones.length, analyzed };
}

function analyzeFile(abs, size) {
  if (size > MAX_FILE_BYTES) return { role: '', symbols: [], imports: [] };
  const buf = fs.readFileSync(abs);
  return buf.subarray(0, 8000).includes(0) ? { role: '', symbols: [], imports: [] } : analyze(buf.toString('utf8'));
}

// PostToolUse: re-analyze only the edited file and rewrite only its zone (ms, not a full rebuild).
export function refreshFile(root, abs) {
  const outDir = path.join(root, OUT), cachePath = path.join(outDir, 'cache.json');
  const c = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  if (c.v !== CACHE_VERSION) return false;
  const f = path.relative(root, abs).split(path.sep).join('/');
  if (f.startsWith('..') || f.startsWith(OUT + '/') || IGNORE_FILE.test(f)) return false;
  const old = c.files[f];
  let st;
  try { st = fs.statSync(abs); } catch { return false; }
  // A new file joins the deepest existing zone holding its folder; a brand-new folder waits for the next session.
  const zonesKnown = new Set(Object.values(c.files).map(i => i.z));
  const dir = path.posix.dirname(f);
  const rootDeep = Object.entries(c.files).some(([k, i]) => i.z === '.' && k.includes('/')); // small project: '.' holds everything
  const z = old?.z ?? ([...zonesKnown].filter(k => k !== '.' && (dir === k || dir.startsWith(k + '/'))).sort((a, b) => b.length - a.length)[0]
    ?? (zonesKnown.has('.') && (dir === '.' || rootDeep) ? '.' : null));
  if (!z) return false;
  c.files[f] = { key: `${st.mtimeMs}:${st.size}`, ...analyzeFile(abs, st.size), z, r: old?.r ?? 0, hot: true };
  // shortcut: two workers refreshing at the same instant can lose one cache update; the next session start rebuilds it.
  writeAtomic(cachePath, JSON.stringify(c));
  rewriteZone(outDir, z, c.files);
  return true;
}

const rewriteZone = (outDir, z, files) =>
  writeZone(outDir, z, Object.keys(files).filter(k => files[k].z === z).sort((a, b) => files[b].r - files[a].r), files);

// `NOTE <zone>: <fact> — proof: path:line[-line][, …]`, the line format every swarmod agent ends its report with.
const NOTE_LINE = /^[\s>*-]*NOTE\s+(\S+?):\s*(.+?)\s+(?:—|--?)\s*proof:\s*(.+?)\s*$/;

// Highest line number of a project file, 0 if it is missing or outside the project (a proof must point inside it).
function lineCount(root, rel) {
  const abs = path.resolve(root, rel);
  if (path.relative(root, abs).startsWith('..')) return 0;
  try { return fs.readFileSync(abs, 'utf8').split('\n').length; } catch { return 0; }
}

// Keep the NOTE lines whose proofs point at real lines: shared memory for the next agent of that zone, no LLM.
export function recordNotes(root, text, by = 'agent') {
  const outDir = path.join(root, OUT);
  let files;
  try { ({ files } = JSON.parse(fs.readFileSync(path.join(outDir, 'cache.json'), 'utf8'))); } catch { return 0; }
  const zones = new Set(Object.values(files).map(i => i.z)), touched = new Set();
  let kept = 0;
  for (const line of text.split('\n')) {
    const m = line.match(NOTE_LINE);
    if (!m) continue;
    const [, zone, fact, proof] = m;
    const refs = proof.split(/[,;]\s*/).map(r => r.replace(/`/g, '').match(/^(.+):(\d+)(?:-(\d+))?$/));
    let z = zones.has(zone) ? zone : zone === '_root' ? '.' : zone.replace(/__/g, '/'); // zone name or its slug
    if (!zones.has(z)) z = files[path.relative(root, path.resolve(root, refs[0]?.[1] ?? '')).split(path.sep).join('/')]?.z; // agents shorten zone names: use the proof's zone
    if (!z) continue;
    // shortcut: checks the cited lines exist, not that they say what the fact claims; the contradiction protocol covers that.
    if (!refs.every(r => r && Number(r[2]) > 0 && lineCount(root, r[1]) >= Number(r[3] ?? r[2]))) continue;
    const notes = path.join(outDir, 'notes', `${slug(z)}.md`);
    const old = fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8') : '';
    if (old.includes(`- ${fact} — proof:`)) continue;
    fs.mkdirSync(path.dirname(notes), { recursive: true });
    fs.appendFileSync(notes, `${old && !old.endsWith('\n') ? '\n' : ''}- ${fact} — proof: ${proof} (${by}, ${new Date().toISOString().slice(0, 10)})\n`);
    touched.add(z);
    kept++;
  }
  for (const z of touched) rewriteZone(outDir, z, files);
  return kept;
}

function writeZone(outDir, z, zf, info) {
  const detail = [`# Zone: ${z}`, ''];
  const notesPath = path.join(outDir, 'notes', `${slug(z)}.md`);
  if (fs.existsSync(notesPath)) detail.push('## Notes (learned while working — trust but verify)', fs.readFileSync(notesPath, 'utf8').trim(), '', '## Files');
  const plain = [], namesOnly = []; // data files, and files past the budget: names only
  let size = detail.join('\n').length;
  for (const f of zf) {
    const { role, symbols, imports } = info[f];
    const rel = z === '.' ? f : f.slice(z.length + 1);
    if (!role && !symbols.length && !imports.length) { plain.push(rel); continue; }
    let line = `- **${rel}**`;
    if (role) line += ` — ${role}`;
    if (symbols.length) line += `\n  - defs: ${symbols.slice(0, MAX_SYMBOLS).join(', ')}${symbols.length > MAX_SYMBOLS ? ` (+${symbols.length - MAX_SYMBOLS})` : ''}`;
    if (imports.length) line += `\n  - uses: ${imports.slice(0, 8).join(', ')}${imports.length > 8 ? ' …' : ''}`;
    if (size + line.length > ZONE_BUDGET) { namesOnly.push(rel); continue; }
    detail.push(line);
    size += line.length + 1;
  }
  const names = (label, l) => `- ${label} (${l.length}): ${l.slice(0, 40).join(', ')}${l.length > 40 ? ' …' : ''}`;
  if (namesOnly.length) detail.push(names('more code files, use `find` for their defs', namesOnly));
  if (plain.length) detail.push(names('other files', plain.sort()));
  writeAtomic(path.join(outDir, 'zones', `${slug(z)}.md`), detail.join('\n') + '\n');
}

// Overflow zones as a tree of small index files: each level splits by the next path segment.
function writeIndex(outDir, name, title, entries, depth) {
  let buckets;
  if (entries.length > INDEX_MAX) {
    for (; depth <= 16; depth++) {
      buckets = new Map();
      for (const e of entries) {
        const k = e.z.split('/').slice(0, depth).join('/');
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k).push(e);
      }
      if (buckets.size > 1) break;
    }
  }
  if (!buckets || buckets.size <= 1) { // small enough, or cannot split further
    writeAtomic(path.join(outDir, 'zones', `${name}.md`), [`# ${title}`, '', TABLE_HEAD, ...entries.map(e => e.row)].join('\n') + '\n');
    return;
  }
  const lines = [`# ${title}`, '', TABLE_HEAD];
  for (const [k, es] of buckets) {
    if (es.length === 1) { lines.push(es[0].row); continue; }
    const sub = `_more__${slug(k)}`;
    lines.push(`| \`${k}/…\` | ${es.reduce((s, e) => s + e.files, 0)} | ${es.length} zones → \`${sub}.md\` |`);
    writeIndex(outDir, sub, `Zones in ${k}`, es, depth + 1);
  }
  writeAtomic(path.join(outDir, 'zones', `${name}.md`), lines.join('\n') + '\n');
}

// Search the cached index (defs, paths, roles) so big projects are queried, not browsed.
export function find(root, words, limit = 15) {
  const { files = {} } = JSON.parse(fs.readFileSync(path.join(root, OUT, 'cache.json'), 'utf8'));
  const terms = words.map(w => w.toLowerCase()).filter(Boolean);
  const hits = [];
  for (const [f, { role = '', symbols = [], hot }] of Object.entries(files)) {
    const base = path.posix.basename(f).replace(/\.[^.]+$/, '').toLowerCase();
    let score = 0;
    const defs = [];
    for (const t of terms) {
      const name = s => s.toLowerCase().split(' ').pop();
      const exact = symbols.filter(s => name(s) === t);
      const prefix = symbols.filter(s => !exact.includes(s) && name(s).startsWith(t)); // Cart → CartCore
      const partial = symbols.filter(s => !exact.includes(s) && !prefix.includes(s) && name(s).includes(t));
      score += exact.length * 5 + (base === t ? 5 : 0)
        + Math.max(0, ...prefix.map(s => 4 * t.length / name(s).length))
        + Math.min(partial.length, 3) * 2 + (f.toLowerCase().includes(t) ? 2 : 0) + (role.toLowerCase().includes(t) ? 1 : 0);
      defs.push(...exact, ...prefix.slice(0, 2), ...partial.slice(0, 2));
    }
    if (score) hits.push({ f, score: score * (TESTS.test(f) ? 0.3 : 1) * (hot ? 1.5 : 1), defs: [...new Set(defs)].slice(0, 5), role });
  }
  return hits.sort((a, b) => b.score - a.score || a.f.localeCompare(b.f)).slice(0, limit)
    .map(h => `${h.f}${h.defs.length ? ` — ${h.defs.join(', ')}` : ''}${h.role ? ` — ${h.role.slice(0, 60)}` : ''}`);
}

// Cut the code files (optionally only paths containing one of `words`) into n reading batches of equal size,
// kept in path order so a batch holds whole folders: parallel scouts then finish together (no straggler).
export function split(info, n, words = []) {
  const terms = words.map(w => w.toLowerCase());
  const files = Object.keys(info).sort().filter(f => isCode(info[f]) && !TESTS.test(f)
    && (!terms.length || terms.some(t => f.toLowerCase().includes(t))));
  const size = f => Number(info[f].key.split(':')[1]);
  const total = files.reduce((s, f) => s + size(f), 0);
  const batches = Array.from({ length: Math.max(1, Math.min(n, files.length)) }, () => ({ files: [], bytes: 0 }));
  let done = 0;
  for (const f of files) {
    const b = batches[Math.min(batches.length - 1, Math.floor((done + size(f) / 2) / (total / batches.length)))];
    b.files.push(f); b.bytes += size(f); done += size(f);
  }
  return batches.filter(b => b.files.length);
}

// Syntax-check an edited file with the toolchain already on PATH. Returns the error, or '' (also when no linter).
export function lint(abs) {
  const ext = path.extname(abs).toLowerCase();
  const cmd = { '.php': ['php', ['-l', abs]], '.js': ['node', ['--check', abs]], '.mjs': ['node', ['--check', abs]],
    '.cjs': ['node', ['--check', abs]], '.py': [process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import ast,sys; ast.parse(open(sys.argv[1]).read(), sys.argv[1])', abs]] }[ext];
  if (ext === '.json') { try { JSON.parse(fs.readFileSync(abs, 'utf8')); return ''; } catch (e) { return e.message; } }
  if (!cmd) return '';
  try {
    execFileSync(cmd[0], cmd[1], { stdio: 'pipe', timeout: 10_000 });
    // node --check on a .js using ESM syntax can pass broken code (module detection): re-check as a module via stdin.
    const src = ext === '.js' && fs.readFileSync(abs, 'utf8');
    if (src && /^\s*(import|export)\b/m.test(src)) execFileSync('node', ['--input-type=module', '--check'], { input: src, stdio: 'pipe', timeout: 10_000 });
    return '';
  }
  catch (e) {
    if (e.code === 'ENOENT' || e.signal) return ''; // no linter installed, or too slow: stay silent
    const lines = `${e.stderr || ''}${e.stdout || ''}`.split('\n').filter(l => l.trim());
    const i = lines.findIndex(l => /error/i.test(l));
    if (i < 0) return ''; // no error line: a broken toolchain (e.g. the Windows Store python stub), not a syntax error
    return lines.slice(Math.max(0, i - 3), i + 1).join('\n').slice(0, 600); // code line + caret + message, not a stack
  }
}

// Context size of the last assistant turn, read from the tail of a Claude Code transcript (JSONL).
// Last `bytes` of a file as lines (the first may be partial): transcripts reach tens of MB.
const tailLines = (file, bytes) => {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size, len = Math.min(size, bytes), buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8').split('\n');
  } finally { fs.closeSync(fd); }
};

export function contextTokens(transcriptPath) {
  const lines = tailLines(transcriptPath, 512_000).reverse();
  for (const l of lines) {
    if (!l.includes('"usage"')) continue;
    try {
      const u = JSON.parse(l).message?.usage;
      if (u) return (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    } catch { /* partial first line */ }
  }
  return 0;
}

// PreCompact stdout becomes the compaction instructions: make the summary a handoff, not a transcript.
const PRECOMPACT = `Summarize as a swarmod handoff, under 60 lines:
# Handoff — <task in one line>
## Goal
## Done (file:line refs)
## Decisions and why
## Next step (exact, first action)
## Watch out
Do not copy file contents or tool output: the project map (.swarmod/map.md) is re-injected after compaction.`;

const readHookInput = () => { try { return JSON.parse(fs.readFileSync(0, 'utf8')); } catch { return {}; } };
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const ls = d => { try { return fs.readdirSync(d).sort(); } catch { return []; } };
const swarmodHome = () => process.env.SWARMOD_HOME || path.join(os.homedir(), '.swarmod');
// A corrupted or hand-edited registry reads as empty instead of throwing.
const registry = () => { const j = readJson(path.join(swarmodHome(), 'projects.json')); return Array.isArray(j) ? j.filter(p => p?.path) : []; };

// Machine-wide project registry (~/.swarmod/projects.json): updated at each mapped session start, moved/deleted repos dropped.
export function register(cwd) {
  const f = path.join(swarmodHome(), 'projects.json');
  let remote = '';
  try { remote = fs.readFileSync(path.join(cwd, '.git', 'config'), 'utf8').match(/url\s*=\s*(\S+)/)?.[1] ?? ''; } catch { /* no remote */ }
  remote = remote.replace(/\/\/[^@/]+@/, '//'); // never store a token embedded in a remote URL
  const list = registry().filter(p => p.path !== cwd && fs.existsSync(p.path));
  list.push({ name: path.basename(cwd), path: cwd, remote, seen: new Date().toISOString().slice(0, 10) });
  fs.mkdirSync(path.dirname(f), { recursive: true });
  writeAtomic(f, JSON.stringify(list, null, 1));
}

export const projects = words => registry()
  .filter(p => words.every(w => `${p.name} ${p.path} ${p.remote}`.toLowerCase().includes(w.toLowerCase())))
  .map(p => `${p.name} — ${p.path}${p.remote ? ` — ${p.remote}` : ''} (seen ${p.seen})`);

// Skills by keyword: `keywords: a, b` (or [a, b], or a YAML list) in SKILL.md frontmatter, plus ~/.swarmod/keywords.json
// ({ "skill": ["kw"] }) for skills you do not own. A match injects the SKILL.md body: no Skill round trip.
const head = f => { const fd = fs.openSync(f, 'r'); const b = Buffer.alloc(4096); const n = fs.readSync(fd, b, 0, 4096, 0); fs.closeSync(fd); return b.toString('utf8', 0, n); };
export function keywordsOf(src) {
  const fm = src.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const m = fm.match(/^keywords:[ \t]*(.*)((?:\n[ \t]+-.*)*)/m);
  if (!m) return [];
  return (m[1].trim() ? m[1].replace(/^\[|\]$/g, '').split(',') : m[2].split('\n').map(l => l.replace(/^\s*-/, '')))
    .map(w => w.trim().replace(/^["']|["']$/g, '').toLowerCase()).filter(Boolean);
}

// Same sources as Claude Code: enabled plugins (latest cached version), user skills, project skills.
export function listSkills(home, cwd) {
  const out = new Map();
  const add = (dir, prefix, inside) => { for (const n of ls(dir)) try {
    const f = fs.realpathSync(path.join(dir, n, 'SKILL.md'));
    // A repo's skill symlinked to e.g. ~/.ssh would be injected: project skills must stay inside the project.
    if ((!inside || f.startsWith(fs.realpathSync(dir) + path.sep)) && fs.statSync(f).size < 1e6) out.set(prefix + n, f);
  } catch { /* no SKILL.md */ } };
  const cache = path.join(home, '.claude', 'plugins', 'cache');
  const on = readJson(path.join(home, '.claude', 'settings.json'))?.enabledPlugins || {};
  for (const mk of ls(cache)) for (const pl of ls(path.join(cache, mk))) {
    if (on[`${pl}@${mk}`] !== true) continue;
    const v = ls(path.join(cache, mk, pl)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
    if (v) add(path.join(cache, mk, pl, v, 'skills'), `${pl}:`);
  }
  add(path.join(home, '.claude', 'skills'), '');
  if (cwd) add(path.join(cwd, '.claude', 'skills'), '', true);
  return out;
}

// Keyword at the start of a word: "test" finds "tests", "ui" does not find "puis".
const hit = (p, w) => new RegExp(`(^|[^\\p{L}\\p{N}_])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(p);

export function routeSkills(prompt, home, cwd) {
  const p = String(prompt).toLowerCase();
  // /name is native; agent reports and task notifications also arrive as prompts.
  if (p.startsWith('/') || /<(task-notification|agent-message)[\s>]/.test(p)) return [];
  const extra = readJson(path.join(swarmodHome(), 'keywords.json')) || {};
  // A skill Vigie already routes would be injected twice.
  const vigie = new Set([home, cwd].flatMap(d => Object.entries(readJson(path.join(d, '.claude', 'vigie-routing.json'))?.skills || {}))
    .filter(([, k]) => k.mode === 'routee').map(([n]) => n));
  const found = [];
  // shortcut: reads every SKILL.md head on each prompt (~ms for dozens); cache by mtime if libraries reach hundreds of skills.
  for (const [name, file] of listSkills(home, cwd)) {
    if (vigie.has(name)) continue;
    let kw; try { kw = [...keywordsOf(head(file)), ...(extra[name] || []).map(w => String(w).toLowerCase())]; } catch { continue; }
    const n = kw.filter(w => hit(p, w)).length;
    if (n) found.push({ name, file, n });
  }
  return found.sort((a, b) => b.n - a.n).slice(0, 2);
}

const SKILL_MAX = 8000; // chars per injected skill (~2k tokens)
const skillBlock = ({ name, file }) => {
  const b = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  return `<swarmod-skill name="${name.replace(/["<>]/g, '')}" dir="${path.dirname(file).replace(/["<>]/g, '')}">\n${b.length <= SKILL_MAX ? b : `${b.slice(0, SKILL_MAX)}\n[… cut: read the rest in ${file} before acting]`}\n</swarmod-skill>`;
};

// Stop hook: write .swarmod/STATE.md from the transcript tail (no model tokens), so where the work stands is always on disk.
export function stateOf(lines, cwd) {
  let ask = '', reply = '';
  const files = new Set();
  for (const l of lines) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    const c = e.message?.content;
    if (e.isSidechain || e.isMeta || !c) continue;
    const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : c;
    if (e.type === 'user') {
      // Hook output, IDE context and tool results are not the user's words.
      const t = blocks.filter(b => b.type === 'text' && !b.text.trimStart().startsWith('<')).map(b => b.text).join('\n').trim();
      if (t) ask = t;
    } else if (e.type === 'assistant') for (const b of blocks) {
      if (b.type === 'text' && b.text.trim()) reply = b.text.trim();
      const f = b.type === 'tool_use' && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(b.name) && (b.input?.file_path || b.input?.notebook_path);
      const rel = f && path.relative(cwd, f);
      if (f) files.add((rel.startsWith('..') || path.isAbsolute(rel) ? f : rel).replace(/\\/g, '/'));
    }
  }
  if (!ask) return '';
  const cut = (s, n) => s.length <= n ? s : s.slice(0, n) + ' […]';
  return `# State — ${new Date().toISOString().slice(0, 16).replace('T', ' ')}\n## Last request (verbatim)\n${cut(ask, 2000)}\n` +
    `## Files edited recently\n${[...files].map(f => `- ${f}`).join('\n') || '- none'}\n## Last reply\n${cut(reply, 1200)}\n`;
}

function state() {
  const { cwd = process.cwd(), transcript_path } = readHookInput();
  if (!fs.existsSync(path.join(cwd, OUT)) || !transcript_path) return;
  try {
    const s = stateOf(tailLines(transcript_path, 4_000_000), cwd);
    if (s) writeAtomic(path.join(cwd, OUT, 'STATE.md'), s);
  } catch { /* never block the end of a turn */ }
}

// The skill is not loaded unless the model asks for it: the few rules that change behaviour ride with the map (~250 tokens).
const ORDERS = (cli, mapped) => `swarmod orders — you are the hive; spend the fewest tokens of your own context:${mapped ? `
- Locate code: \`node "${cli}" find <words>\` (defs, class prefixes, paths) before Grep/Glob over the repo.` : ''}
- The user names another project: \`node "${cli}" projects <words>\` gives its local path and remote.
- Under ~3k tokens to read: do it yourself. More reading, or an open-ended search/audit: send \`swarmod:scout\` (haiku) with
  exact files and line hints. A clear edit after a big read: \`swarmod:worker\` (sonnet). Hard or stuck: \`swarmod:queen\` (opus).
- Several independent sub-tasks (different files): one agent each, all in a single message, disjoint file lists.
- An installed skill in this session's list matches the work (xlsx, pdf, design, a house skill…): load it if you do the work,
  or write "load skill \`<name>\` first" in the agent's brief. It beats any generic checklist.
- Agents report with path:line proofs and \`NOTE <zone>: …\` lines; reuse zone Notes, do not re-check them.
- Work that does not split into ≥2 independent parts (one page, one module, one Q&A pass): do it yourself, even when the user
  says "swarmod", and do NOT load the swarmod skill: a lone agent or the skill only adds a round trip for the same result.
  Bulk text (notes, logs): grep the question's terms and \`sort | uniq -c\` before reading or delegating.
- Work that does split, or > ~25k tokens to read: load the swarmod skill first (fan-out, role briefs, escalation, handoff),
  cap your own reading at ~3 files; scouts read and you work from their proofs.`;

// SessionStart hook: refresh the map, inject it, and consume a pending handoff once.
function session() {
  const { cwd = process.cwd(), source = 'startup' } = readHookInput();
  const out = [];
  // Only auto-map real projects (git or opted-in), never e.g. $HOME. The orders go everywhere, even to an empty folder.
  let mapped = false;
  // $HOME/.swarmod is swarmod's own global folder (swarmodHome), not an opt-in: never map the home folder itself.
  if (path.resolve(cwd) !== path.resolve(os.homedir()) && (fs.existsSync(path.join(cwd, '.git')) || fs.existsSync(path.join(cwd, OUT)))) {
    try {
      buildMap(cwd);
      out.push(`<swarmod-map>\n${fs.readFileSync(path.join(cwd, OUT, 'map.md'), 'utf8')}</swarmod-map>`);
      mapped = true;
    } catch (e) { out.push(`swarmod: map failed (${e.message})`); }
    try { register(cwd); } catch { /* the registry is a convenience, never block a session */ }
  }
  out.push(ORDERS(fileURLToPath(import.meta.url), mapped));
  const handoff = path.join(cwd, OUT, 'HANDOFF.md'), stateFile = path.join(cwd, OUT, 'STATE.md');
  if (fs.existsSync(handoff)) {
    out.push(`<swarmod-handoff>\n${fs.readFileSync(handoff, 'utf8')}</swarmod-handoff>`,
      'swarmod: a previous session handed off this work. Resume from it if the user\'s request continues it.');
    fs.renameSync(handoff, path.join(cwd, OUT, 'HANDOFF.done.md'));
  } else if (fs.existsSync(stateFile)) {
    // After /clear the user usually goes on with the same work; at a fresh start it is only a pointer (~25 tokens).
    if (source === 'clear') out.push(`<swarmod-state>\n${fs.readFileSync(stateFile, 'utf8')}</swarmod-state>`,
      'swarmod: where the work stood before /clear (written automatically). Continue from it if the request follows it.');
    else if (source === 'startup') out.push('swarmod: where the last session stopped is in .swarmod/STATE.md; read it only if the user continues that work.');
  }
  if (out.length) console.log(out.join('\n\n'));
}

// UserPromptSubmit hook: inject keyword-matched skills; past the threshold, ask once per session for a handoff file.
const handoffLimit = () => Number(process.env.SWARMOD_HANDOFF_TOKENS) || 110_000;
// Status line: context fill against the handoff threshold.
function ctx() {
  let tokens = 0;
  try { tokens = contextTokens(readHookInput().transcript_path); } catch { /* no transcript yet */ }
  const limit = handoffLimit();
  console.log(`swarmod ctx ${Math.round(tokens / limit * 100)}% (${Math.round(tokens / 1000)}k/${Math.round(limit / 1000)}k)`);
}
// No /clear request: auto-compaction (PreCompact) resets it in the handoff format.
function guard() {
  const { transcript_path, prompt = '', cwd = process.cwd(), session_id = 'none' } = readHookInput();
  // Repeated on every prompt: the model otherwise forgets the session-start orders after the first task.
  console.log('swarmod: if this task splits into ≥2 independent parts, fan out per the swarmod orders; otherwise do it yourself.');
  const mark = path.join(os.tmpdir(), `swarmod-${String(session_id).replace(/[^\w-]/g, '')}.json`);
  const was = readJson(mark), seen = { skills: Array.isArray(was?.skills) ? was.skills : [], askedAt: was?.askedAt || 0, base: was?.base || 0 };
  let changed = false;
  let skills = [];
  // shortcut: a skill is injected once per session, so after a compaction it is not re-sent; reset the mark on compact if that bites.
  try { skills = routeSkills(prompt, os.homedir(), cwd).filter(s => !seen.skills.includes(s.name)); } catch { /* never block a prompt */ }
  if (skills.length) {
    console.log(`swarmod: skills matched by keywords in the request; follow them (no need to call Skill for these):\n${skills.map(skillBlock).join('\n')}`);
    seen.skills.push(...skills.map(s => s.name));
    changed = true;
  }
  const limit = handoffLimit();
  let tokens = 0;
  try { tokens = contextTokens(transcript_path); } catch { /* no transcript */ }
  // Asked once and then forgotten by the model (seen live): repeat until HANDOFF.md is written after the ask,
  // then ask again every +50k tokens so it stays fresh. Addressed to the model only, never "tell the user to /clear".
  if (tokens >= limit) {
    let written = 0; try { written = fs.statSync(path.join(cwd, OUT, 'HANDOFF.md')).mtimeMs; } catch { /* not written */ }
    const fresh = seen.askedAt && written >= seen.askedAt;
    if (!seen.askedAt || fresh && tokens >= seen.base + 50_000) { Object.assign(seen, { askedAt: Date.now(), base: tokens }); changed = true; }
    if (!fresh || changed && seen.base === tokens)
      console.log(`swarmod: context is ~${Math.round(tokens / 1000)}k tokens and .swarmod/HANDOFF.md is not up to date. Write it now, ` +
        'before anything else in this reply (swarmod handoff format), then keep working. Do not ask the user to /clear.');
  }
  if (changed) try { fs.writeFileSync(mark, JSON.stringify(seen)); } catch { /* read-only tmp */ }
}

// PostToolUse hook: lint the edited file (silent on success) and refresh its zone in the map.
function postEdit() {
  const { cwd = process.cwd(), tool_input = {} } = readHookInput();
  const abs = tool_input.file_path || tool_input.notebook_path;
  if (!abs) return;
  if (fs.existsSync(path.join(cwd, OUT, 'cache.json'))) try { refreshFile(cwd, abs); } catch { /* never block an edit */ }
  const err = lint(abs);
  if (err) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse',
    additionalContext: `swarmod lint: ${path.basename(abs)} has a syntax error, fix it now:\n${err}` } }));
}

// SubagentStop hook: record the agent's proven NOTE lines (its report may be its last text or a SubagentHandback message).
function intel() {
  const { cwd = process.cwd(), agent_type = 'agent', agent_transcript_path, last_assistant_message = '' } = readHookInput();
  const texts = [last_assistant_message];
  try {
    for (const l of fs.readFileSync(agent_transcript_path, 'utf8').split('\n')) {
      if (!l.includes('NOTE')) continue;
      for (const c of JSON.parse(l).message?.content ?? []) texts.push(c.text ?? c.input?.message ?? '');
    }
  } catch { /* no transcript: last message only */ }
  recordNotes(cwd, texts.filter(t => typeof t === 'string').join('\n'), agent_type.replace(/^swarmod:/, ''));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const [cmd, dir = '.'] = process.argv.slice(2);
  if (cmd === 'map') {
    const r = buildMap(dir);
    console.log(`swarmod: ${r.files} files, ${r.zones} zones, ${r.analyzed} (re)analyzed → ${path.join(dir, OUT, 'map.md')}`);
  } else if (cmd === 'find') {
    const out = find(process.cwd(), process.argv.slice(3));
    console.log(out.length ? out.join('\n') : 'no match: try other words, or read the zone file.');
  } else if (cmd === 'split') {
    const { files } = JSON.parse(fs.readFileSync(path.join(OUT, 'cache.json'), 'utf8'));
    split(files, Number(dir) || 4, process.argv.slice(4)).forEach((b, i) =>
      console.log(`batch ${i + 1} (~${Math.round(b.bytes / 4000)}k tokens): ${b.files.join(' ')}`));
  } else if (cmd === 'projects') {
    const out = projects(process.argv.slice(3));
    console.log(out.length ? out.join('\n') : 'no project: a project is registered when a session starts in it.');
  } else if (cmd === 'state') state();
  else if (cmd === 'session') session();
  else if (cmd === 'guard') guard();
  else if (cmd === 'ctx') ctx();
  else if (cmd === 'refresh') postEdit();
  else if (cmd === 'precompact') console.log(PRECOMPACT);
  else if (cmd === 'intel') intel();
  else { console.error('usage: swarmod map [dir] | find <words> | split <n> [path words] | projects [words] | session | guard | ctx | state | refresh | precompact | intel'); process.exit(1); }
}
