#!/usr/bin/env node
// opened — the rule and doc files that no thread opened in a window (K125). Plain code: no model, no
// key, no network; it reads the same session records as usage.mjs (K072).
//
//   node .harness/tools/opened.mjs next --from <ISO> [--to <ISO>] [--threads 20] [--pages 40] [--max 12] [--dir <path>]
//        the next list_events calls to make (assistant events only), one JSON line each, then DONE
//   node .harness/tools/opened.mjs list --from <ISO> [--to <ISO>] [--threads 20] [--pages 40] --repo <clone> …
//        [--dir <path>] [--local <dir> …] [--previous <list.json> …] [--md | --json]
//        every Markdown file of the clones that no thread read touched, largest first
//
// Threads. The `--threads` most recently active threads of the window (from a list_threads result),
// read back to the window's start or their own start, at most `--pages` pages each. Their events come
// from list_events results kept in this session's transcripts (`--dir`, default ~/.claude/projects),
// subagents included. `--local <dir>` adds Claude Code transcripts of a machine (a laptop, the VPS),
// read directly. The thread that runs `list` is not a thread of the window when `--to` ends before it
// started (the monthly run lists the month before).
//
// Opened. A file is opened when a tool call in the window names it: Read, Edit, Write, MultiEdit, a Grep
// whose path is the file, the GitHub connector's get_file_contents, a shell command that names it
// (cat, sed, head, grep, git show <ref>:<path>, gh api …/contents/…; a glob opens every file it matches), or a
// Skill (its SKILL.md). A path under a clone named like a repository (or a GitHub file link) counts for that
// repository; a relative path for every clone that holds it. A path that fits no clone in its place (a worktree,
// `$ROOT/…`, another machine's checkout) counts for every clone file it ends with: the list errs toward
// "opened", since it names prune candidates. A search over a directory (Grep, grep -r) opens nothing: only the
// assistant's calls are read, not what came back. An event with no time counts as in the window.
// A kit-managed file (a project's `.harness/kit.lock.json`, or the kit's own `.harness/`) is one text in
// every copy: opening any copy opens it, and it is listed once, under `kit`.
//
// Not listed. The always-loaded set of each clone (load.mjs: every thread has it), and decision records
// kept one file each (`decisions/K123.md`): those are counted as opened of all, never listed.
// `docs/project-instructions.md` too: no thread opens it by design (its coordinator saves it, the trial reads it, K123).
//
// Exit 0 = printed; 2 = usage; 3 = no thread records found.

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readRecords, jsonAt, sessionKey, walk, resultText } from './usage.mjs';
import { loadSet } from './load.mjs';

export const DEFAULTS = { threads: 20, pages: 40, max: 12 };
export const KIT = 'kit';
const DECISION_RECORD = /(^|\/)decisions\/[A-Z]{1,3}\d+\.md$/;
const INSTRUCTIONS = 'docs/project-instructions.md';
const EDITS = /^(Read|Edit|Write|MultiEdit|NotebookEdit)$/;

// ---------- the records ----------

/** Every list_events call in the transcripts under `dirs`, with its cursor and its page.
 *  → Map(session key → [{ before, first_id, has_more, events }]) */
export function eventPages(dirs) {
  const out = new Map();
  for (const file of dirs.flatMap((d) => walk(d))) {
    const uses = new Map();
    let lines; try { lines = readFileSync(file, 'utf8').split('\n'); } catch { continue; }
    for (const line of lines) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      const content = o?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        if (c?.type === 'tool_use' && /list_events$/.test(c.name || '')) uses.set(c.id, c);
        if (c?.type !== 'tool_result' || !uses.has(c.tool_use_id)) continue;
        const use = uses.get(c.tool_use_id);
        const j = jsonAt(resultText(c.content), '{"ccr"');
        if (!j?.ccr) continue;
        const key = sessionKey(use.input?.session_id);
        if (!out.has(key)) out.set(key, []);
        out.get(key).push({ before: use.input?.before_id || '', first_id: j.ccr.first_id, has_more: !!j.ccr.has_more, events: j.ccr.data || [] });
      }
    }
  }
  return out;
}

/** The threads of the window: the `n` most recently active, newest first. */
export function chosen(threads, { from, to, n = DEFAULTS.threads }) {
  const all = [...threads].filter(([, t]) => !(t.last_activity_at && t.last_activity_at < from) && !(to && t.created_at && t.created_at > to));
  all.sort((a, b) => (a[1].last_activity_at < b[1].last_activity_at ? 1 : a[1].last_activity_at > b[1].last_activity_at ? -1 : 0));
  return { picked: all.slice(0, n), active: all.length };
}

const timeOf = (e) => e?.created_at || '';

/** Follow one thread's pages from the newest back. → { next: call | null, state: 'complete' | 'capped' | 'open', pages } */
export function chain(key, pages = [], { from, cap = DEFAULTS.pages }) {
  const byBefore = new Map();
  for (const p of pages) if (!byBefore.has(p.before)) byBefore.set(p.before, p);
  let p = byBefore.get('');
  if (!p) return { next: { session_id: key, limit: 100, kinds: ['assistant'] }, state: 'open', pages: 0 };
  let n = 1;
  for (;;) {
    if (!p.has_more) return { next: null, state: 'complete', pages: n };
    const times = p.events.map(timeOf).filter(Boolean).sort();
    if (times.length && times[0] < from) return { next: null, state: 'complete', pages: n };
    if (n >= cap) return { next: null, state: 'capped', pages: n };
    const older = byBefore.get(p.first_id);
    if (!older) return { next: { session_id: key, limit: 100, before_id: p.first_id, kinds: ['assistant'] }, state: 'open', pages: n };
    p = older; n++;
  }
}

/** The calls still needed, at most `max`. */
export function plan(threads, pages, { from, to, n, cap, max = DEFAULTS.max }) {
  const calls = [];
  for (const [key] of chosen(threads, { from, to, n }).picked) {
    const c = chain(key, pages.get(key), { from, cap }).next;
    if (c) calls.push(c);
  }
  return calls.slice(0, max);
}

// ---------- what a tool call names ----------

// the look-behind starts a match only where a token starts, so one long token is read once, not once per character
const MD_IN_TEXT = /(?<![\w~.@:+\-/*?])[\w~.@:+\-/*?]*[\w\-*?]\.md\b/g;
// `git show HEAD:docs/a.md`, `origin/main:README.md`: the path is after the ref
const unref = (t) => (/^[a-z]+:\/\//i.test(t) ? t : t.replace(/^[^:]*:/, ''));

/** The paths (and skills) one tool call names. → [{ path } | { skill }] */
export function named(use) {
  const name = String(use?.name || '');
  const i = use?.input || {};
  const out = [];
  if (EDITS.test(name) && i.file_path) out.push({ path: String(i.file_path) });
  else if (name === 'Grep' && i.path) out.push({ path: String(i.path) });
  else if (name === 'Skill' && (i.skill || i.command)) out.push({ skill: String(i.skill || i.command).replace(/^\//, '') });
  else if (/get_file_contents$/.test(name) && i.path) out.push({ path: `${i.repo ? `/${i.repo}/` : ''}${String(i.path).replace(/^\/+/, '')}` });
  else if (name === 'Bash' && i.command) {
    // a relative path is read from the directory the command moved to (`cd <dir> && cat README.md`)
    let cwd = '';
    for (const part of String(i.command).split(/&&|\|\||[;|\n]/)) {
      const cd = part.match(/^\s*cd\s+(['"]?)([^\s'"]+)\1\s*$/);
      if (cd) { cwd = cd[2].startsWith('/') ? cd[2] : cwd ? `${cwd}/${cd[2]}` : cd[2]; continue; }
      const seg = part.replace(/repos\/[\w.-]+\/([\w.-]+)\/contents\//g, '/$1/');
      for (const m of seg.matchAll(MD_IN_TEXT)) {
        const t = unref(m[0]);
        out.push({ path: cwd && !/^[/~]/.test(t) ? `${cwd}/${t}` : t });
      }
    }
  }
  return out;
}

const clean = (p) => String(p).replace(/\\/g, '/').replace(/^['"]+|['"]+$/g, '').replace(/^\.\//, '')
  .replace(/^https?:\/\/github\.com\/[\w.-]+\/([\w.-]+)\/(?:blob|raw|tree)\/[^/]+\//, '/$1/');

// ---------- the clones ----------

function mdFiles(root) {
  const git = spawnSync('git', ['-C', root, 'ls-files', '-z', '--', '*.md'], { encoding: 'utf8' });
  if (git.status === 0) return git.stdout.split('\0').filter(Boolean);
  return walkMd(root, root);
}
function walkMd(root, dir, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (n === '.git' || n === 'node_modules') continue;
    const p = join(dir, n);
    let st; try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walkMd(root, p, out); else if (n.endsWith('.md')) out.push(p.slice(root.length + 1));
  }
  return out;
}

/** One clone: its name, files with sizes, kit-managed set and always-loaded set. */
export function clone(root) {
  root = resolve(root);
  const files = new Map();
  for (const rel of mdFiles(root)) { try { files.set(rel, statSync(join(root, rel)).size); } catch { /* listed, not checked out */ } }
  const isKit = existsSync(join(root, 'tools/check-kit.mjs')) && existsSync(join(root, '.harness/core.md'));
  const kit = new Set();
  if (isKit) for (const rel of files.keys()) { if (rel.startsWith('.harness/')) kit.add(rel); }
  else {
    try { for (const rel of Object.keys(JSON.parse(readFileSync(join(root, '.harness/kit.lock.json'), 'utf8')).files || {})) if (files.has(rel)) kit.add(rel); } catch { /* pins no kit */ }
  }
  let always = [];
  try { always = loadSet(root).files.map((f) => f.path); } catch { /* no CLAUDE.md */ }
  return { name: basename(root), root, files, kit, always: new Set(always), isKit };
}

/** Which (clone, file) pairs a named path or skill opens. */
export function hits(item, clones) {
  if (item.skill) {
    const [scope, name] = item.skill.includes(':') ? item.skill.split(':') : ['', item.skill];
    const out = [];
    for (const c of clones) {
      if (scope && c.name !== scope && clones.some((x) => x.name === scope)) continue;
      for (const rel of [`.claude/skills/${name}/SKILL.md`, `.harness/templates/skills/${name}/SKILL.md`]) if (c.files.has(rel)) out.push([c, rel]);
    }
    return out;
  }
  const p = clean(item.path);
  const glob = /[*?]/.test(p);
  const out = [];
  // every clone, every place its name appears in the path: /home/user/site/docs/infra/x.md is site's file
  for (const c of clones) {
    const rels = [];
    for (let at = p.indexOf(`/${c.name}/`); at >= 0; at = p.indexOf(`/${c.name}/`, at + 1)) rels.push(p.slice(at + c.name.length + 2));
    if (p.startsWith(`${c.name}/`)) rels.push(p.slice(c.name.length + 1));
    for (const rel of rels) for (const f of matching(c, rel, glob)) out.push([c, f]);
  }
  if (out.length) return out;
  // no exact place: any clone file the path ends with (a worktree, `$ROOT/docs/a.md`, a path we cannot place).
  // This errs toward "opened", the safe side for a list of prune candidates.
  for (const c of clones) for (const f of c.files.keys()) if (endsWith(p, f, glob)) out.push([c, f]);
  return out;
}

function matching(c, rel, glob) {
  if (!glob) return c.files.has(rel) ? [rel] : [];
  const re = globRe(rel);
  return [...c.files.keys()].filter((f) => re.test(f));
}
const globRe = (g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '(?:.*/)?')}$`);
function endsWith(p, f, glob) {
  if (!glob) return p === f || p.endsWith(`/${f}`);
  const tails = [p, ...[...p.matchAll(/\//g)].map((m) => p.slice(m.index + 1))];
  return tails.some((t) => globRe(t).test(f));
}

// ---------- the list ----------

/** Every touch of a thread's events in the window. → [{ thread, item }] */
export function touches(key, pages = [], { from, to }) {
  const seen = new Set(), out = [];
  for (const p of pages) for (const e of p.events) {
    const a = e?.assistant?.internal_anthropic_catchall;
    if (!a) continue;
    const t = timeOf(e);
    if (t && (t < from || (to && t > to))) continue;   // an undated event counts (the safe side)
    for (const c of a.message?.content || []) {
      if (c?.type !== 'tool_use' || seen.has(c.id)) continue;
      seen.add(c.id);
      for (const item of named(c)) out.push({ thread: key, item });
    }
  }
  return out;
}

/** Tool calls in Claude Code transcripts read directly (a laptop, a server). */
export function localTouches(dirs, { from, to }) {
  const out = [];
  for (const file of dirs.flatMap((d) => walk(d))) {
    let lines; try { lines = readFileSync(file, 'utf8').split('\n'); } catch { continue; }
    const seen = new Set();
    for (const line of lines) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      const t = String(o?.timestamp || '');
      if (o?.type !== 'assistant' || (t && (t < from || (to && t > to)))) continue;
      for (const c of o?.message?.content || []) {
        if (c?.type !== 'tool_use' || seen.has(c.id)) continue;
        seen.add(c.id);
        for (const item of named(c)) out.push({ thread: `local:${basename(file, '.jsonl')}`, item });
      }
    }
  }
  return out;
}

/** The list: groups (each clone's own files, then `kit`), with opened and not opened. */
export function list({ clones, touchList, threadsRead = [], active = 0, from, to, previous = [] }) {
  const groupOf = (c, rel) => (c.kit.has(rel) ? KIT : c.name);
  const always = new Set(), sizes = new Map(), groups = new Map();
  for (const c of clones) for (const rel of c.always) always.add(`${groupOf(c, rel)}|${rel}`);
  for (const c of clones) for (const [rel, bytes] of c.files) {
    const g = groupOf(c, rel), k = `${g}|${rel}`;
    if (always.has(k) || rel === INSTRUCTIONS) continue;
    if (!groups.has(g)) groups.set(g, { files: new Set(), records: new Set() });
    (DECISION_RECORD.test(rel) ? groups.get(g).records : groups.get(g).files).add(rel);
    sizes.set(k, Math.max(sizes.get(k) || 0, bytes));
  }
  const reads = new Map();   // group|rel -> { threads: Set, reads: n }
  for (const { thread, item } of touchList) {
    for (const [c, rel] of hits(item, clones)) {
      const k = `${groupOf(c, rel)}|${rel}`;
      if (!reads.has(k)) reads.set(k, { threads: new Set(), reads: 0 });
      reads.get(k).threads.add(thread); reads.get(k).reads++;
    }
  }
  const before = previous.map((p) => new Set((p.unopened || []).map((u) => `${u.group}|${u.path}`)));
  const order = [...groups.keys()].sort((a, b) => (a === KIT) - (b === KIT) || a.localeCompare(b));
  const out = { from, to: to || null, threads: threadsRead, active, groups: [], unopened: [], records: [], top: [] };
  for (const g of order) {
    const { files, records } = groups.get(g);
    const not = [...files].filter((rel) => !reads.has(`${g}|${rel}`))
      .map((rel) => ({ group: g, path: rel, bytes: sizes.get(`${g}|${rel}`), lists: 1 + countRun(before, `${g}|${rel}`) }))
      .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
    out.groups.push({ group: g, files: files.size, opened: files.size - not.length, unopened: not.length, bytes: not.reduce((s, x) => s + x.bytes, 0) });
    out.unopened.push(...not);
    if (records.size) out.records.push({ group: g, records: records.size, opened: [...records].filter((rel) => reads.has(`${g}|${rel}`)).length });
  }
  out.top = [...reads].filter(([k]) => !always.has(k)).map(([k, v]) => ({ file: k.replace('|', ': '), threads: v.threads.size, reads: v.reads }))
    .sort((a, b) => b.threads - a.threads || b.reads - a.reads || a.file.localeCompare(b.file)).slice(0, 10);
  return out;
}

/** In how many of the previous lists, newest first and without a gap, the file was not opened either. */
function countRun(before, k) { let n = 0; for (const s of before) { if (!s.has(k)) break; n++; } return n; }

const kb = (b) => (b / 1024).toFixed(1);

export function markdown(l) {
  const full = l.threads.filter((t) => t.state === 'complete').length;
  const capped = l.threads.filter((t) => t.state === 'capped');
  const open = l.threads.filter((t) => t.state === 'open');
  const runs = l.unopened.some((u) => u.lists > 1);
  const lines = [
    `## Files no thread opened, ${l.from} to ${l.to || 'now'}`,
    '',
    `Read: ${l.threads.length} thread(s) of ${l.active} active in the window; ${full} read back to the window's start or their own${capped.length ? `; ${capped.length} stopped at the page cap (${capped.map((t) => t.title).join('; ')})` : ''}${open.length ? `; ${open.length} NOT fully paged (${open.map((t) => t.title).join('; ')})` : ''}. Plain code, no model.`,
    'Not listed: each clone\'s always-loaded files (every thread has them), its `docs/project-instructions.md` (K123) and decision records kept one file each (counted below).',
    '',
    '| Group | Files | Opened | Not opened | KB not opened |',
    '|---|---|---|---|---|',
    ...l.groups.map((g) => `| ${g.group} | ${g.files} | ${g.opened} | ${g.unopened} | ${kb(g.bytes)} |`),
  ];
  for (const g of l.groups) {
    const not = l.unopened.filter((u) => u.group === g.group);
    if (!not.length) continue;
    lines.push('', `### ${g.group}: not opened, largest first`, '', runs ? '| File | KB | Lists in a row |' : '| File | KB |', runs ? '|---|---|---|' : '|---|---|');
    for (const u of not) lines.push(runs ? `| \`${u.path}\` | ${kb(u.bytes)} | ${u.lists} |` : `| \`${u.path}\` | ${kb(u.bytes)} |`);
  }
  if (l.records.length) lines.push('', `Decision records opened: ${l.records.map((r) => `${r.group} ${r.opened} of ${r.records}`).join('; ')}.`);
  if (l.top.length) lines.push('', '**Opened most** (threads · reads): ' + l.top.map((t) => `\`${t.file}\` ${t.threads} · ${t.reads}`).join('; ') + '.');
  return lines.join('\n');
}

// ---------- command line ----------

function args(argv) {
  const o = { _: [], repo: [], local: [], previous: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const k = a.slice(2);
    if (k === 'md' || k === 'json') { o[k] = true; continue; }
    const v = argv[++i];
    if (v === undefined) { o.bad = a; continue; }
    if (Array.isArray(o[k])) o[k].push(v); else o[k] = v;
  }
  return o;
}

const whole = (v, d) => (v === undefined ? d : /^\d+$/.test(v) && Number(v) > 0 ? Number(v) : NaN);

export function main(argv) {
  const o = args(argv);
  const cmd = o._[0];
  const n = whole(o.threads, DEFAULTS.threads), cap = whole(o.pages, DEFAULTS.pages), max = whole(o.max, DEFAULTS.max);
  if (!['next', 'list'].includes(cmd) || !o.from || o.bad || [n, cap, max].some(Number.isNaN)) {
    console.error('usage: opened.mjs next|list --from <ISO> [--to <ISO>] [--threads N] [--pages N] [--max N] [--dir <path>] [--repo <clone> …] [--local <dir> …] [--previous <list.json> …] [--md | --json]');
    return 2;
  }
  const dirs = o.dir ? [resolve(o.dir)] : [join(homedir(), '.claude', 'projects')];
  const { threads } = readRecords(dirs);
  const pages = eventPages(dirs);
  if (cmd === 'next') {
    if (!threads.size) { console.error('no list_threads (or list_thread_sessions) result found: call it (since --from) first'); return 3; }
    const calls = plan(threads, pages, { from: o.from, to: o.to, n, cap, max });
    for (const c of calls) console.log(JSON.stringify(c));
    console.log(calls.length ? `MORE: ${calls.length} call(s) above` : 'DONE');
    return 0;
  }
  if (!o.repo.length) { console.error('usage: list needs at least one --repo <clone>'); return 2; }
  const { picked, active } = chosen(threads, { from: o.from, to: o.to, n });
  const threadsRead = [], touchList = [];
  for (const [key, t] of picked) {
    const ps = pages.get(key);
    if (!ps?.length) continue;
    threadsRead.push({ key, title: t.title || key, state: chain(key, ps, { from: o.from, cap }).state });
    touchList.push(...touches(key, ps, { from: o.from, to: o.to }));
  }
  const local = localTouches(o.local.map((d) => resolve(d)), { from: o.from, to: o.to });
  for (const k of new Set(local.map((x) => x.thread))) threadsRead.push({ key: k, title: k, state: 'complete' });
  touchList.push(...local);
  if (!threadsRead.length) { console.error('no thread records in the window: run `next` and make its calls first'); return 3; }
  const previous = o.previous.map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const l = list({ clones: o.repo.map((r) => clone(r)), touchList, threadsRead, active: active + new Set(local.map((x) => x.thread)).size, from: o.from, to: o.to, previous });
  console.log(o.json ? JSON.stringify(l) : markdown(l));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
