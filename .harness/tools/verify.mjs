#!/usr/bin/env node
// verify — run the real thing for the kind of change made, before the commit (K085, roadmap#244 stage 2).
// No dependencies, no network.
//
//   node .harness/tools/verify.mjs select [--root <dir>] [--base <ref>]        the checks this change needs
//   node .harness/tools/verify.mjs run [--root <dir>] [--base <ref>] [--all] [--id <id>]… [--repeat N]
//   node .harness/tools/verify.mjs map [--root <dir>]                          the feature map holds its shape
//
// The profile's `verify` names, per project, the checks that start and drive the real thing (a page loaded
// and read, a screen with seeded data, a rehearsal, a fixture that runs the real script), each with the paths
// that call for it:
//   "verify": { "features": "docs/features.md",
//               "checks": [ { "id": "screen", "paths": ["screen/**"], "run": "node tools/test-screen.mjs",
//                             "shows": "every page answers and reads its data" } ] }
// A repository that installs no kit has no profile: it keeps the same object, `{ "features", "checks" }`, in
// `.claude/skills/verify/checks.json` (K129).
// `select` reads what this change touched (the commits since the default branch, the index, the working tree,
// untracked files) and names the checks whose paths match; `run` runs them (`--all` every check, `--id` one),
// each `--repeat` times (default 1): a check that passes and fails across repeats is FLAKY, never green.
// It ends `Verified: <sha> <ids> OK` (with `+dirty` when the tree is not committed), or exits 1.
// A new check is proved by one run, and by failing without the change (C08, C31; K135). `--repeat` is for hunting a
// check suspected of being flaky, never a proof a project owes.
// Each pass prints its line as it ends (`verify: <id> pass <k> of <N> PASS|FAIL in <s> s`), written at once, so
// a run its job's time cap cancels still shows the passes that finished (K096).
//
// The feature map is the user's side of the same thing, and the reviewer's rubric: a Markdown table whose rows
// are `| <path a user takes> | <what they see> | <check id> |`. `map` fails on a row naming no check, a check
// id the profile does not have, or a check no row names.

import { readFileSync, existsSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { plainFail } from './lib.mjs';

/** Where a repository without a profile keeps the profile's `verify` object. */
export const OWN_CHECKS = '.claude/skills/verify/checks.json';
/** A path glob (`*` inside a segment, `**` across segments, a trailing `/` for a folder) as a RegExp. */
export function globRe(glob) {
  let g = String(glob).trim().replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { re += g[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += g[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
/** The profile's checks, each well formed, or the problems that stop them being run. */
export function checksOf(profile) {
  const v = profile?.verify, problems = [], checks = [];
  if (!v || !Array.isArray(v.checks) || !v.checks.length) return { checks, problems: ['the profile names no verify checks (`verify.checks`)'] };
  const seen = new Set();
  for (const c of v.checks) {
    if (!c || typeof c.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(c.id)) { problems.push(`a verify check has no plain id (${JSON.stringify(c?.id)})`); continue; }
    if (seen.has(c.id)) problems.push(`verify check ${c.id} is named twice`);
    seen.add(c.id);
    if (typeof c.run !== 'string' || !c.run.trim()) problems.push(`verify check ${c.id} has no command (run)`);
    if (!Array.isArray(c.paths) || !c.paths.length) problems.push(`verify check ${c.id} names no paths`);
    checks.push({ ...c, res: (c.paths || []).map(globRe) });
  }
  return { checks, problems };
}
/** The checks whose paths match a changed file, in profile order. */
export const select = (checks, files) => checks.filter((c) => files.some((f) => c.res.some((r) => r.test(f))));
/** One check's verdict from its repeat results (true = passed). */
export const verdictOf = (results) => (results.every(Boolean) ? 'PASS' : results.some(Boolean) ? 'FLAKY' : 'FAIL');
/** The feature map's rows: `| path | expected | check id |` lines of its tables, header and rule rows left out. */
export function mapRows(text) {
  const rows = [];
  const lines = String(text || '').split(/\r?\n/);
  const cellsOf = (l) => { const m = l.match(/^\s*\|(.+)\|\s*$/); return m ? m[1].split(/(?<!\\)\|/).map((x) => x.trim().replace(/\\\|/g, '|')) : null; };
  const isRule = (cells) => !!cells && cells.every((c) => /^:?-{2,}:?$/.test(c));
  for (let i = 0; i < lines.length; i++) {
    const cells = cellsOf(lines[i]);
    // a table's header is the row right above its rule row, whatever it says
    if (!cells || cells.length < 3 || isRule(cells) || isRule(cellsOf(lines[i + 1] || ''))) continue;
    rows.push({ path: cells[0], expected: cells[1], check: cells[2].replace(/`/g, '') });
  }
  return rows;
}
/** The map's problems against the checks. */
export function mapProblems(rows, checks) {
  const ids = new Set(checks.map((c) => c.id)), named = new Set();
  const out = [];
  if (!rows.length) out.push('the feature map has no rows (| path | what the user sees | check id |)');
  for (const r of rows) {
    if (!r.path || !r.expected) out.push(`a feature map row is missing its path or what the user sees (${r.path || '?'})`);
    for (const id of r.check.split(/[,\s]+/).filter(Boolean)) { named.add(id); if (!ids.has(id)) out.push(`feature "${r.path}" names check ${id}, which the profile does not have`); }
    if (!r.check) out.push(`feature "${r.path}" names no check`);
  }
  for (const id of ids) if (!named.has(id)) out.push(`check ${id} is in no feature map row: say what a user sees that it proves`);
  return out;
}

/** What this change touched: commits since the base, the index, the working tree, untracked files. */
// a base git cannot read is never "nothing changed" (null, the caller fails); renames count both sides and
// paths come unquoted, so a moved or non-ASCII file still selects its check
function changedFiles(git, base) {
  if (!(git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]) || '').trim()) return null;
  const out = new Set();
  for (const args of [['-c', 'core.quotepath=off', 'diff', '--no-renames', '--name-only', '-z', base], ['-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard', '-z']]) {
    const text = git(args);
    if (text === null) return null;
    for (const f of text.split('\0')) if (f) out.add(f);
  }
  return [...out];
}
function startOf(git, given) {
  if (given) return given;
  for (const r of [(git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']) || '').trim(), 'origin/main', 'origin/master'].filter(Boolean)) {
    const mb = (git(['merge-base', 'HEAD', r]) || '').trim();
    if (mb) return mb;
  }
  return null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const all = (n) => argv.flatMap((a, i) => (a === n && argv[i + 1] && !argv[i + 1].startsWith('--') ? [argv[i + 1]] : []));
  const root = resolve(opt('--root') || '.');
  const git = (args) => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
  const fail = (line) => { plainFail('verify', line); process.exit(1); };
  let profile = null;
  // a repository with no profile (it installs no kit) keeps the same object beside its verify skill (K129)
  const own = existsSync(join(root, '.harness/profile.json')) || !existsSync(join(root, OWN_CHECKS)) ? '.harness/profile.json' : OWN_CHECKS;
  try { profile = JSON.parse(readFileSync(join(root, own), 'utf8')); } catch { fail(own === OWN_CHECKS ? `${OWN_CHECKS} is not JSON` : 'the profile .harness/profile.json is missing or not JSON'); }
  if (own === OWN_CHECKS) profile = { verify: profile };
  const { checks, problems } = checksOf(profile);
  if (problems.length) fail(problems.join('; '));
  const cmd = argv[0];
  if (cmd === 'map') {
    const f = profile.verify.features;
    if (!f || !existsSync(join(root, f))) fail(`the feature map (verify.features) ${f ? `${f} does not exist` : 'is not named'}: write it from the user's side, one row per path a user takes`);
    const p = mapProblems(mapRows(readFileSync(join(root, f), 'utf8')), checks);
    if (p.length) { for (const l of p) console.log(`verify: ${l}`); fail(`${p.length} problem(s) in ${f}`); }
    console.log(`verify: the feature map ${f} names every check, and each row names a check`);
    process.exit(0);
  }
  if (cmd !== 'select' && cmd !== 'run') fail('usage: verify.mjs select|run|map [--root <dir>] [--base <ref>] [--all] [--id <id>]… [--repeat N]');
  const ids = all('--id');
  const unknown = ids.filter((id) => !checks.some((c) => c.id === id));
  if (unknown.length) fail(`no verify check named ${unknown.join(', ')}`);
  if (argv.includes('--id') && !ids.length) fail('--id needs a check id');
  let chosen;
  if (argv.includes('--all')) chosen = checks;
  else if (ids.length) chosen = checks.filter((c) => ids.includes(c.id));
  else {
    const base = startOf(git, opt('--base'));
    const files = base ? changedFiles(git, base) : null;
    // never "nothing changed" on a base this clone cannot read (a shallow clone, a wrong --base): that is a failure
    if (!files) fail(`the starting point ${base || '(no merge-base with the default branch)'} cannot be read in this clone, so what this change touched is unknown: fetch it (a shallow clone needs more history) or name one with --base, or run --all`);
    chosen = select(checks, files);
  }
  if (cmd === 'select') { for (const c of chosen) console.log(`${c.id}\t${c.run}${c.shows ? `\t${c.shows}` : ''}`); if (!chosen.length) console.log('verify: no check matches what this change touched'); process.exit(0); }
  const repeat = Number(opt('--repeat') ?? 1);
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 100) fail('--repeat must be a whole number from 1 to 100');
  // written straight to the descriptor, whatever stdout is (a pipe or file, on any system), so a line printed is
  // out before the next pass starts, and a run killed mid-way (a job's time cap) keeps it
  const say = (line) => writeSync(1, `${line}\n`);
  let bad = 0;
  for (const c of chosen) {
    const results = [];
    const t = Date.now();
    for (let i = 0; i < repeat; i++) {
      const tp = Date.now();
      const r = spawnSync('bash', ['-c', c.run], { cwd: root, encoding: 'utf8', stdio: repeat > 1 ? ['ignore', 'pipe', 'pipe'] : 'inherit', maxBuffer: 1 << 26 });
      results.push(r.status === 0);
      say(`verify: ${c.id} pass ${i + 1} of ${repeat} ${r.status === 0 ? 'PASS' : 'FAIL'} in ${((Date.now() - tp) / 1000).toFixed(0)} s`);
      // in a repeat, the first failing run's output is shown, so a FLAKY or FAIL verdict says what failed
      if (repeat > 1 && r.status !== 0 && results.filter((x) => !x).length === 1) say(`verify: ${c.id} run ${i + 1} failed:\n${`${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').slice(-20).join('\n')}`);
    }
    const v = verdictOf(results);
    say(`verify: ${c.id} ${v}${repeat > 1 ? ` (${results.filter(Boolean).length} of ${repeat} passed)` : ''} in ${((Date.now() - t) / 1000).toFixed(0)} s${c.shows ? ` — ${c.shows}` : ''}`);
    if (v !== 'PASS') bad++;
  }
  if (bad) fail(`${bad} verify check(s) did not pass: the change is not verified (a FLAKY check needs its root cause found and fixed; it is never deleted, skipped or weakened, C08)`);
  const dirty = (git(['status', '--porcelain']) || '').trim() ? '+dirty' : '';
  console.log(chosen.length ? `Verified: ${(git(['rev-parse', 'HEAD']) || '').trim().slice(0, 7)}${dirty} ${chosen.map((c) => c.id).join(' ')}${repeat > 1 ? ` x${repeat}` : ''} OK` : 'verify: no check matches what this change touched (nothing run)');
}
