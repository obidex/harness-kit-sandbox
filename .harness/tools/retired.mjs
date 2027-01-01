#!/usr/bin/env node
// retired — nothing that checks or runs still aims at a target that is retired (K135). No dependencies, no network.
//
//   node .harness/tools/retired.mjs check [--root <dir>]     exit 1 on a reference; harness-guard runs it
//
// The project's own `.harness/retired.json` lists what it has retired, one object each, added in the pull
// request that retires it:
//   [ { "pattern": "old\\.example\\.org", "what": "the old site", "since": "2026-12-01", "decision": "D012",
//       "except": ["tests/redirects.test.mjs"] } ]
// `pattern` is a regular expression (case-sensitive); `what` and `decision` say what it was and where that was
// decided; `except` (optional, path globs) names a file that must keep naming it, such as a test that it is gone.
// No file or an empty list: nothing to check.
//
// Read: what decides or runs a check. `.github/**`, the profile, the verify checks, every package.json, test and
// check scripts, and each tracked file one of those names. Never read: documents, `docs/`, decisions, the
// changelog, retired.json itself and the kit-managed files the project cannot edit.

import { readFileSync, existsSync, lstatSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { glob } from './review.mjs';
import { plainFail } from './lib.mjs';

export const LIST = '.harness/retired.json';
const EXEMPT = /\.(md|mdx|rst)$|(^|\/)(docs|decisions)\/|(^|\/)(CHANGELOG|DECISIONS)[^/]*$|^\.harness\/(retired|kit\.lock)\.json$/i;
const CONFIG = /^\.github\/|^\.harness\/profile\.json$|^\.claude\/skills\/verify\/checks\.json$|(^|\/)package\.json$/;
const SCRIPT = /(^|\/)(tests?|__tests__|e2e|checks?)\/|\.(test|spec|verify)\.[cm]?[jt]sx?$|(^|\/)(test|check|smoke|probe)[-_][^/]*\.(mjs|cjs|js|ts|sh|py)$|_test\.(py|go|sh)$/;
const MAX_BYTES = 1 << 20;

/** The list's entries, or the problems that make it unreadable. */
export function entriesOf(text) {
  let list;
  try { list = JSON.parse(text); } catch (e) { return { entries: [], problems: [`${LIST} is not JSON (${e.message})`] }; }
  if (!Array.isArray(list)) return { entries: [], problems: [`${LIST} must be a list of { pattern, what, since, decision }`] };
  const entries = [], problems = [];
  list.forEach((e, i) => {
    const missing = ['pattern', 'what', 'since', 'decision'].filter((k) => typeof e?.[k] !== 'string' || !e[k].trim());
    if (missing.length) { problems.push(`${LIST} entry ${i + 1} is missing ${missing.join(', ')}`); return; }
    let re;
    try { re = new RegExp(e.pattern); } catch { problems.push(`${LIST} entry ${i + 1}: pattern is not a regular expression`); return; }
    if (re.test('')) { problems.push(`${LIST} entry ${i + 1}: pattern matches everything`); return; }
    entries.push({ ...e, re, except: (Array.isArray(e.except) ? e.except : []).map(glob) });
  });
  return { entries, problems };
}

/** The files to read: the configuration, the test and check scripts, and the tracked files any of them names. */
export function scanned(files, read) {
  const live = files.filter((f) => !EXEMPT.test(f));
  const out = new Set(live.filter((f) => CONFIG.test(f) || SCRIPT.test(f)));
  const all = new Set(live);
  for (const f of out) {   // a Set grows while it is walked: a named script's own names are followed too
    for (const word of String(read(f) ?? '').match(/[\w.@/-]+\.(mjs|cjs|js|ts|sh|py|json|ya?ml|txt)\b/g) || []) {
      const named = word.replace(/^(\.\/)+/, '');
      if (all.has(named)) out.add(named);
    }
  }
  return [...out].sort();
}

/** Every line that still names a retired target. */
export function references(entries, files, read) {
  const out = [];
  for (const f of scanned(files, read)) {
    const lines = String(read(f) ?? '').split('\n');
    for (const e of entries) {
      if (e.except.some((r) => r.test(f))) continue;
      lines.forEach((l, i) => { if (e.re.test(l)) out.push({ file: f, line: i + 1, entry: e }); });
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--root');
  const root = resolve((i >= 0 && argv[i + 1]) || '.');
  const fail = (line) => plainFail('retired', line);
  if (argv[0] !== 'check') { fail('usage: retired.mjs check [--root <dir>]'); process.exit(2); }
  if (!existsSync(join(root, LIST))) { console.log(`retired: no ${LIST}, nothing is listed as retired`); process.exit(0); }
  // a link is never followed: a pull request's files are read, not what they point to on this machine
  const read = (f) => { try { const s = lstatSync(join(root, f)); return s.isFile() && s.size <= MAX_BYTES && !lstatSync(dirname(join(root, f))).isSymbolicLink() ? readFileSync(join(root, f), 'utf8') : null; } catch { return null; } };
  const { entries, problems } = entriesOf(read(LIST) ?? '');
  if (problems.length) { for (const p of problems) fail(p); process.exit(1); }
  if (!entries.length) { console.log('retired: the list is empty'); process.exit(0); }
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean);
  let managed = {};
  try { managed = JSON.parse(read('.harness/kit.lock.json') || '{}').files || {}; } catch { /* a broken lock: read everything */ }
  const found = references(entries, files.filter((f) => !(f in managed)), read);
  for (const { file, line, entry } of found.slice(0, 50)) fail(`${file}:${line} still names ${entry.what}, retired ${entry.since} (${entry.decision}): remove the reference, or the check or job that makes it`);
  if (found.length) { if (found.length > 50) fail(`${found.length - 50} more`); process.exit(1); }
  console.log(`retired: nothing that checks or runs names any of the ${entries.length} retired target(s)`);
}
