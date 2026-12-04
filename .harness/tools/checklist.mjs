#!/usr/bin/env node
// checklist — the items that fire from the diff (K087, roadmap#244 stage 4). No dependencies, no network.
//
//   node .harness/tools/checklist.mjs fire [--root <dir>] [--base <ref>] [--diff <file>] [--json]
//   node .harness/tools/checklist.mjs check [--root <dir>]          the items are well formed
//   node .harness/tools/checklist.mjs replay --diffs <dir> [--root <dir>] [--json]
//                                    each item against every past diff in <dir> (one file per change): the
//                                    observe log, and the monthly prune's evidence (K091)
//
// A lesson or decision that a diff can show becomes an item instead of a sentence every session loads:
//   { "id": "W261", "paths": ["src/lib/**"], "added": "fetch\\(", "check": "what to look at",
//     "why": "the incident or decision behind it", "second_look": "why a second reviewer must look (optional)" }
// in the project's `.harness/checklist.json` (project-owned; a list, or { "items": [...] }). An item fires when
// this change touched a file its `paths` match and, when it names `added` (a regular expression), a line the
// change adds to such a file matches it; `removed` does the same for removed lines. `fire` names the items that
// fire (usually a handful); review (review.mjs), `precheck --run` and the builder read only those.
// An item may say `"mode": "observe"` (K091): it is checked and replayed, but no reviewer or builder reads it
// until a reviewer who did not write it reads its replay and moves it to `enforce` (the default).
// `--diff` reads a unified diff instead of git (a past pull request's, to replay it); without it the change is
// the commits since the default branch, the index, the working tree and untracked files, as verify.mjs reads it.

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import vm from 'node:vm';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { plainFail } from './lib.mjs';
import { globRe } from './verify.mjs';

export const FILE = '.harness/checklist.json';

/** The items of a checklist file's text, and the problems that stop one being used. */
export function itemsOf(text) {
  let raw;
  try { raw = JSON.parse(text); } catch (e) { return { items: [], problems: [`${FILE} is not JSON: ${e.message}`] }; }
  const list = Array.isArray(raw) ? raw : raw?.items;
  if (!Array.isArray(list)) return { items: [], problems: [`${FILE} holds no list of items`] };
  const items = [], problems = [], seen = new Set();
  for (const it of list) {
    const id = it?.id;
    if (typeof id !== 'string' || !/^[A-Za-z][\w.-]*$/.test(id)) { problems.push(`an item has no plain id (${JSON.stringify(id)})`); continue; }
    if (seen.has(id)) problems.push(`item ${id} is named twice`);
    seen.add(id);
    if (!Array.isArray(it.paths) || !it.paths.length || it.paths.some((p) => typeof p !== 'string' || !p.trim())) { problems.push(`item ${id} names no paths: a trigger must be readable from the diff`); continue; }
    if (typeof it.check !== 'string' || !it.check.trim()) problems.push(`item ${id} has no check (what to look at)`);
    if (typeof it.why !== 'string' || !it.why.trim()) problems.push(`item ${id} names no why (the incident or decision behind it)`);
    if (it.mode !== undefined && it.mode !== 'observe' && it.mode !== 'enforce') problems.push(`item ${id}: mode is observe or enforce (left out: enforce)`);
    const re = {};
    for (const k of ['added', 'removed']) {
      if (it[k] === undefined) continue;
      if (typeof it[k] !== 'string' || !it[k]) { problems.push(`item ${id}: ${k} must be a regular expression written as text`); continue; }
      try { re[k] = new RegExp(String(it[k])); } catch (e) { problems.push(`item ${id}: ${k} is not a regular expression (${e.message})`); }
    }
    items.push({ ...it, res: it.paths.map(globRe), re });
  }
  return { items, problems };
}

/** A path as git prints it: a "quoted" path unquoted (octal bytes as UTF-8), a/ or b/ prefix removed. */
export function unquote(p) {
  let t = String(p || '').replace(/\r$/, '');
  if (t.startsWith('"') && t.endsWith('"')) {
    const bytes = [];
    for (let i = 1; i < t.length - 1; i++) {
      if (t[i] !== '\\') { bytes.push(...Buffer.from(t[i], 'utf8')); continue; }
      const c = t[++i];
      if (/[0-7]/.test(c)) { bytes.push(parseInt(t.slice(i, i + 3), 8)); i += 2; } else bytes.push(({ n: 10, t: 9, '"': 34, '\\': 92 })[c] ?? c.charCodeAt(0));
    }
    t = Buffer.from(bytes).toString('utf8');
  }
  return t.replace(/^[ab]\//, '');
}

/**
 * A unified diff (git's or GitHub's `.diff`) as { path: { added: [lines], removed: [lines], unseen } }. A file
 * comes in from its `diff --git` line and its rename lines, so a pure rename, a binary or a mode-only change
 * still counts (`unseen`: its content is not in the diff). `---`/`+++` are headers only before a file's first
 * `@@`; inside a hunk every line is content, so a line that reads like a header cannot move what follows.
 */
const MAX_LINE = 4000;
export function parseDiff(text) {
  const out = Object.create(null); // a file named toString or __proto__ is a file, not a prototype member
  const file = (p) => (p && p !== '/dev/null' ? (out[p] ??= { added: [], removed: [], unseen: true }) : null);
  let cur = [], inHunk = false;
  const headerPaths = (l) => {
    // diff --git a/X b/Y: split at " b/" when unquoted, else read the two quoted names
    const rest = l.slice('diff --git '.length);
    const q = rest.match(/^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/);
    if (q && (q[1].startsWith('"') || q[2].startsWith('"'))) return [unquote(q[1]), unquote(q[2])];
    const m = rest.match(/^a\/(.*) b\/(.*)$/);
    return m ? [m[1], m[2]] : [];
  };
  for (const raw of String(text || '').split('\n')) {
    const l = raw.replace(/\r$/, '');
    if (l.startsWith('diff --git ')) { cur = [...new Set(headerPaths(l))].map(file).filter(Boolean); inHunk = false; continue; }
    if (!inHunk) {
      if (l.startsWith('@@')) { inHunk = true; for (const f of cur) f.unseen = false; continue; }
      const h = l.match(/^(?:rename|copy) (?:from|to) (.*)$/) || l.match(/^(?:---|\+\+\+) (.*)$/);
      if (h) { const f = file(unquote(h[1].replace(/\t.*$/, ''))); if (f && !cur.includes(f)) cur.push(f); }
      continue;
    }
    if (l.startsWith('@@')) continue;
    // a line longer than an expression is tested on is content the diff does not show: the safe side
    const long = l.length > MAX_LINE + 1;
    if (l.startsWith('+')) for (const f of cur.slice(-1)) { f.added.push(l.slice(1)); if (long) f.unseen = true; }
    else if (l.startsWith('-')) for (const f of cur.slice(-1)) { f.removed.push(l.slice(1)); if (long) f.unseen = true; }
  }
  return out;
}

const BUDGET_MS = 500;
/** Whether an item's expression matches any line, under a time limit: true, false, or 'slow' (it ran out). */
function anyLine(re, lines) {
  if (!re || !lines.length) return false;
  try {
    return vm.runInNewContext('lines.some((l) => re.test(l))', { re: new RegExp(re.source, re.flags.replace('g', '')), lines }, { timeout: BUDGET_MS });
  } catch (e) { return e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'slow' : false; }
}

/**
 * The items a change fires, in file order: `change` is parseDiff's shape. A file whose content the diff does not
 * show (a rename, a binary) fires every item on its path, line trigger or not: the safe side. An expression that
 * runs out of time also fires its item, marked `slow`, and is named so the project fixes it.
 */
export function fire(items, change) {
  const paths = Object.keys(change || {});
  const out = [];
  for (const it of items) {
    const hit = paths.filter((p) => it.res.some((r) => r.test(p)));
    if (!hit.length) continue;
    if ((!it.re.added && !it.re.removed) || hit.some((p) => change[p].unseen)) { out.push(it); continue; }
    let slow = false, fired = false;
    for (const p of hit) {
      for (const [re, lines] of [[it.re.added, change[p].added], [it.re.removed, change[p].removed]]) {
        const m = anyLine(re, lines);
        if (m === 'slow') slow = true; else if (m) fired = true;
        if (fired || slow) break;
      }
      if (fired || slow) break; // a slow item fires anyway: one timeout, not one per file
    }
    if (fired || slow) out.push(slow && !fired ? { ...it, slow: true } : it);
  }
  return out;
}

/** One plain line per fired item. */
export const lineOf = (it) => `- ${it.id}: ${it.check}${it.slow ? ' (its expression ran out of time, so it fires on the path alone: make it simpler)' : ''}${it.second_look ? ` (second look: ${it.second_look})` : ''} (why: ${it.why})`;

/** The checklist items a change fires, as the text a reviewer or builder reads ('' when none fire). An item in
 *  observe mode is never in it (K091): it reaches no one until it is moved to enforce. */
export function firedText(items, change) {
  const read = items.filter((it) => it.mode !== 'observe');
  const f = fire(read, change);
  return f.length ? `The checklist items this change fires (${f.length} of ${read.length}; each names what to look at and why):\n${f.map(lineOf).join('\n')}` : '';
}

/** Each item against past changes ({ name: diffText }): { id: { mode, fired: [names] } }, in the list's order. */
export function replay(items, diffs) {
  const out = Object.fromEntries(items.map((it) => [it.id, { mode: it.mode || 'enforce', fired: [] }]));
  for (const [name, text] of Object.entries(diffs)) for (const it of fire(items, parseDiff(text))) out[it.id].fired.push(name);
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const root = resolve(opt('--root') || '.');
  const fail = (line) => { plainFail('checklist', line); process.exit(1); };
  const git = (args) => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
  const cmd = argv[0];
  if (cmd !== 'fire' && cmd !== 'check' && cmd !== 'replay') fail('usage: checklist.mjs fire|check|replay [--root <dir>] [--base <ref>] [--diff <file>] [--diffs <dir>] [--json]');
  if (!existsSync(join(root, FILE))) {
    if (cmd === 'check') fail(`${FILE} does not exist: write the project's items (id, paths, check, why)`);
    console.log(`checklist: no ${FILE} here: no item fires`);
    process.exit(0);
  }
  const { items, problems } = itemsOf(readFileSync(join(root, FILE), 'utf8'));
  if (problems.length) fail(problems.join('; '));
  if (cmd === 'check') { console.log(`checklist: ${items.length} item(s), each with a trigger from the diff, a check and a why`); process.exit(0); }
  if (cmd === 'replay') {
    const dir = opt('--diffs');
    if (!dir || !existsSync(resolve(dir))) fail('replay needs --diffs <dir>: one past change\'s unified diff per file');
    const names = readdirSync(resolve(dir)).filter((f) => !f.startsWith('.') && statSync(join(resolve(dir), f)).isFile()).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
    if (!names.length) fail(`${dir} holds no diff: an empty replay proves nothing`);
    const res = replay(items, Object.fromEntries(names.map((f) => [f.replace(/\.(diff|patch)$/, ''), readFileSync(join(resolve(dir), f), 'utf8')])));
    if (argv.includes('--json')) { console.log(JSON.stringify({ changes: names.length, items: res })); process.exit(0); }
    console.log(`checklist: ${items.length} item(s) replayed against ${names.length} past change(s)`);
    for (const [id, r] of Object.entries(res)) console.log(`- ${id} (${r.mode}): fired on ${r.fired.length}${r.fired.length ? `: ${r.fired.join(' ')}` : ' (never fired: a prune candidate)'}`);
    process.exit(0);
  }
  let diff;
  if (opt('--diff')) diff = readFileSync(resolve(opt('--diff')), 'utf8');
  else {
    let base = opt('--base');
    if (!base) for (const r of [(git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']) || '').trim(), 'origin/main', 'origin/master'].filter(Boolean)) { const mb = (git(['merge-base', 'HEAD', r]) || '').trim(); if (mb) { base = mb; break; } }
    if (!base || !(git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) || '').trim()) fail(`the starting point ${base || '(no merge-base with the default branch)'} cannot be read in this clone: fetch it, or name one with --base, or pass --diff`);
    diff = git(['-c', 'core.quotepath=off', 'diff', '--no-renames', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '-U0', base]) || '';
    // untracked files count as added in full
    for (const f of (git(['-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard', '-z']) || '').split('\0').filter(Boolean)) {
      let t = null; try { t = readFileSync(join(root, f), 'utf8'); } catch { /* unreadable: no hunk, so the file is unseen and every item on its path fires */ }
      diff += `\ndiff --git a/${f} b/${f}\n--- /dev/null\n+++ b/${f}\n${t === null ? '' : `@@ -0,0 +1 @@\n${t.split('\n').map((l) => `+${l}`).join('\n')}\n`}`;
    }
  }
  const fired = fire(items, parseDiff(diff));
  if (argv.includes('--json')) { console.log(JSON.stringify(fired.map(({ res, re, ...it }) => it))); process.exit(0); }
  const read = items.filter((it) => it.mode !== 'observe').length, watched = items.length - read;
  if (!fired.filter((it) => it.mode !== 'observe').length) console.log(`checklist: none of ${read} item(s) fires for this change${watched ? ` (${watched} more in observe mode, read by no one)` : ''}`);
  else console.log(firedText(items, parseDiff(diff)));
}
