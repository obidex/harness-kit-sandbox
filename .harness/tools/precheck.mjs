#!/usr/bin/env node
// precheck — the seconds-long check at the point of the edit, for the audit rules that failed twice (K079).
// No dependencies, no network: it reads the checkout and git only.
//
//   node .harness/tools/precheck.mjs [--root <dir>] [--base <ref>] [--text <file>]...   exit 1 on a problem
//   node .harness/tools/precheck.mjs --install [--root <dir>]     a clone's own pre-commit and commit-msg hooks
//   node .harness/tools/precheck.mjs --message <file>             (the commit-msg hook) the message carries no Claude attribution
//   node .harness/tools/precheck.mjs --run [--root <dir>]         before a pull request opens (K084): the checks above, a git
//        identity, then the profile's lint, build and test commands on the committed HEAD; prints `Ran: <sha> ... OK`
//        for the description, which harness-guard's `pre-pr` gate reads; with the profile's `verify` checks, also
//        `verify.mjs run` for what this change touched (K085), and names the checklist items it fires (K087). The
//        commands the profile's `ci_runs` declares CI's required check runs are left to CI (C31, K135)
//
// What it holds, for THIS change only (the working tree, the index and the commits since the default branch;
// --base names another starting point, as the pull request's base in CI):
// - C17, a written decision is never edited: a file in the decisions folder that the change modifies, deletes
//   or renames fails, naming the command that writes the new decision instead (`decisions.mjs new --supersedes`);
// - C17, the closed log only gains lines: lines it loses must be a word-for-word move into decision files the
//   change adds (decisions.md), else it fails;
// - C17, the register's own rules (`decisions.mjs check`), the profile's byte caps and the always-loaded budget,
//   each only when this change touched its files (an old finding never lands on an unrelated change);
// - O09 and A10, no Claude attribution: each --text file (a pull request body or comment before it is posted)
//   and, through the commit-msg hook, each commit message.
// The full audit (`audit.mjs`) still runs in CI; this catches the same mistakes where they are made, in about a
// second, so they never wait for the next pull request that touches the kit (often a kit update) to surface.
// The two rules are the ones the audit failed on twice or more in the projects' pull requests (roadmap #218);
// a rule that fails twice more joins this list.
//
// Every problem is one plain line (what failed and the next step), on GitHub Actions also an error annotation.

import { readFileSync, existsSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { load, folderFor, movedWordForWord, diffParts, problems as registerProblems, logPath } from './decisions.mjs';
import { loadSet, budgetOf } from './load.mjs';
import { footerLines } from './scrub.mjs';
import { plainFail } from './lib.mjs';

export const RULES = ['C17', 'O09'];
const HOOK = (kind) => `#!/bin/sh
# written by .harness/tools/precheck.mjs --install (K079); not committed, one per clone
${kind === 'commit-msg' ? 'exec node .harness/tools/precheck.mjs --message "$1"' : 'exec node .harness/tools/precheck.mjs'}
`;

/** The problems of one change. `git(args)` returns stdout or null; `read(path)` the working-tree text or null. */
export function check({ root, base, git, read, texts = [] }) {
  const out = [];
  // a base git cannot resolve would read as "nothing changed": that is a failure, never an OK
  if (!(git(['rev-parse', '--verify', '--quiet', `${base}^{${/^4b825dc6/.test(base) ? 'tree' : 'commit'}}`]) || '').trim()) return [['C17', `The starting point ${base} is not a commit in this clone, so this change cannot be checked: fetch it (a shallow clone needs \`git fetch --unshallow\`) or name another with --base`]];
  let profile = null;
  try { profile = JSON.parse(read('.harness/profile.json') || 'null'); } catch { out.push(['C17', 'The profile .harness/profile.json is not JSON, so the caps and the decisions log are unknown; fix the file']); }
  const logFile = logPath(root), folder = folderFor(logFile);
  const status = (git(['diff', '--name-status', '-M', base, '--', folder, logFile]) || '').split('\n').filter(Boolean).map((l) => l.split('\t'));
  const untracked = (git(['ls-files', '--others', '--exclude-standard', '--', folder]) || '').split('\n').filter(Boolean);
  // decision files that existed at the base and were changed, deleted or renamed by this change
  const edited = status.filter(([s, f]) => /^[MDR]/.test(s) && f && f.startsWith(`${folder}/`)).map(([, f]) => f);
  for (const f of edited) {
    const id = f.split('/').pop().replace(/\.md$/, '');
    out.push(['C17', `Decision ${id} (${f}) was changed after it was written. Undo the edit and write a new decision that points to it: node .harness/tools/decisions.mjs new --supersedes ${id}`]);
  }
  // the closed log: lines it loses must be, word for word, the files this change adds
  if (status.some(([s, f]) => f === logFile && /^[MD]/.test(s))) {
    // the same hunk reading as the audit's verified move (a removed `- bullet` line counts)
    const { removed } = diffParts(git(['diff', base, '--', logFile]) || '', logFile, folder);
    if (removed.length) {
      const added = {};
      for (const f of [...status.filter(([s]) => /^A/.test(s)).map(([, f]) => f), ...untracked]) if (f.startsWith(`${folder}/`)) added[f] = String(read(f) || '').split('\n');
      if (!movedWordForWord(removed, added)) out.push(['C17', `The closed decisions log ${logFile} lost lines that are not a word-for-word move into a new decision file. Put the lines back; a change is a new decision: node .harness/tools/decisions.mjs new --supersedes <ID>`]);
    }
  }
  // the rest only where this change touched it, so an old finding never lands on an unrelated change
  const changed = new Set([...(git(['diff', '--name-only', base]) || '').split('\n').filter(Boolean), ...(git(['ls-files', '--others', '--exclude-standard']) || '').split('\n').filter(Boolean)]);
  if ([...changed].some((f) => f === logFile || f.startsWith(`${folder}/`))) for (const p of registerProblems(load(root))) out.push(['C17', `Decisions: ${p}`]);
  for (const [f, max] of Object.entries(profile?.canon?.caps || {})) {
    const t = read(f);
    if (changed.has(f) && t !== null && Buffer.byteLength(t) > max) out.push(['C17', `${f} is ${Buffer.byteLength(t)} bytes, over its cap of ${max}: shorten it (only the owner raises a cap)`]);
  }
  const set = loadSet(root), budget = profile?.canon?.load_budget_tokens || budgetOf(root);
  if (set.files.some((f) => changed.has(f.path)) && set.tokens > budget) out.push(['C17', `The always-loaded set is about ${set.tokens} tokens, over its budget of ${budget}: shorten CLAUDE.md or what it imports (node .harness/tools/load.mjs lists it)`]);
  for (const { name, text } of texts) {
    const found = footerLines(text);
    if (found.length) out.push(['O09', `${name} carries Claude attribution (${found[0].slice(0, 80)}): take the line out before it is posted`]);
  }
  return out;
}

/** The profile's commands to run before a pull request opens, in order: lint, build, test; "none…" is skipped. */
export function commandsToRun(profile) {
  const c = profile?.commands || {};
  return ['lint', 'build', 'test'].filter((k) => typeof c[k] === 'string' && c[k].trim() && !/^none\b/i.test(c[k].trim())).map((k) => [k, c[k]]);
}
/** The `commands` keys the project declares CI's required check runs (`ci_runs`, K135): those are left to CI. A
 *  declaration, never read off the workflows, which cannot say what CI certainly runs; nothing declared, nothing left. */
export const leftToCi = (profile) => (Array.isArray(profile?.ci_runs) ? profile.ci_runs : []);
/** The line a description carries once they passed. */
export const ranLine = (sha, names) => `Ran: ${String(sha).slice(0, 7)} ${names.length ? names.join(' ') : 'precheck'} OK`;
/** A git identity GitHub can link: a name, and an email that is not a placeholder. */
export const identityProblem = (name, email) => (!String(name || '').trim() || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email || '').trim())
  ? `git has no usable identity (user.name "${String(name || '').trim()}", user.email "${String(email || '').trim()}"): set both (git config user.name / user.email) before committing; a placeholder becomes a co-author on the squash`
  : null);

/** The starting point of this change: --base, else where it left the default branch, else HEAD. */
function startOf(git, given) {
  if (given) return given;
  const def = (git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']) || '').trim() || 'origin/main';
  for (const r of [def, 'origin/main', 'origin/master']) {
    const mb = (git(['merge-base', 'HEAD', r]) || '').trim();
    if (mb) return mb;
  }
  // a clone's first commit (no HEAD yet) is judged against the empty tree, so the hook never refuses it for that
  return (git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) || '').trim() ? 'HEAD' : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const all = (n) => argv.flatMap((a, i) => (a === n && argv[i + 1] ? [argv[i + 1]] : []));
  const root = resolve(opt('--root') || '.');
  const t0 = Date.now();
  const git = (args) => { try { return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
  const read = (p) => { const f = join(root, p); try { return existsSync(f) ? readFileSync(f, 'utf8') : null; } catch { return null; } };
  if (argv.includes('--install')) {
    const dir = (git(['rev-parse', '--git-path', 'hooks']) || '').trim();
    if (!dir) { console.error('precheck: not a git clone'); process.exit(1); }
    const abs = resolve(root, dir);
    mkdirSync(abs, { recursive: true });
    for (const kind of ['pre-commit', 'commit-msg']) {
      const f = join(abs, kind);
      if (existsSync(f) && !readFileSync(f, 'utf8').includes('precheck.mjs')) { console.error(`precheck: ${f} is another hook; left as it is (call node .harness/tools/precheck.mjs from it)`); continue; }
      writeFileSync(f, HOOK(kind)); chmodSync(f, 0o755);
    }
    console.log(`precheck: hooks installed in ${dir} (this clone only); each commit is checked in about a second`);
    process.exit(0);
  }
  if (opt('--message')) {
    const found = footerLines(readFileSync(opt('--message'), 'utf8'));
    if (found.length) { plainFail('precheck O09', `The commit message carries Claude attribution (${found[0].slice(0, 80)}): take the line out`); process.exit(1); }
    process.exit(0);
  }
  if (argv.includes('--run')) {
    const problems = check({ root, base: startOf(git, opt('--base')), git, read, texts: [] });
    const idp = identityProblem(git(['config', 'user.name']), git(['config', 'user.email']));
    if (idp) problems.push(['K084', idp]);
    if ((git(['status', '--porcelain']) || '').trim()) problems.push(['K084', 'the working tree has uncommitted or untracked changes: commit them (or ignore them) first, so the line names what was tested']);
    for (const [rule, line] of problems) plainFail(`precheck ${rule}`, line);
    if (problems.length) process.exit(1);
    let profile = null;
    try { profile = JSON.parse(read('.harness/profile.json') || 'null'); } catch { /* reported by check() */ }
    const cmds = commandsToRun(profile);
    const ci = leftToCi(profile), ran = [];
    for (const [name, cmd] of cmds) {
      if (ci.includes(name)) { console.log(`precheck: ${name} left to CI, not run here (the profile's ci_runs names it: ${cmd.slice(0, 120)}); run only what tests this change (C31)`); continue; }
      ran.push(name);
      const t = Date.now();
      try { execFileSync('bash', ['-c', cmd], { cwd: root, stdio: 'inherit' }); } catch {
        plainFail('precheck K084', `${name} failed (${cmd.slice(0, 120)}): fix it before the pull request opens`);
        process.exit(1);
      }
      console.log(`precheck: ${name} passed in ${((Date.now() - t) / 1000).toFixed(0)} s`);
    }
    // then the real thing for the kind of change (verify.mjs, K085), when the profile names its checks
    const names = ran;
    if (profile?.verify?.checks?.length) {
      let out = '';
      try { out = execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'verify.mjs'), 'run', '--root', root, ...(opt('--base') ? ['--base', opt('--base')] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 26 }); } catch (e) {
        process.stdout.write(String(e.stdout || ''));
        plainFail('precheck K085', 'verify failed: the change is not verified (node .harness/tools/verify.mjs run shows which check)');
        process.exit(1);
      }
      process.stdout.write(out);
      // the Ran line says verify only when a check actually ran
      if (/^Verified: /m.test(out)) names.push('verify');
    }
    // the checklist items this change fires (K087): what to look at before the pull request opens; it never fails
    if (existsSync(join(root, '.harness/checklist.json'))) {
      try { process.stdout.write(execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'checklist.mjs'), 'fire', '--root', root, ...(opt('--base') ? ['--base', opt('--base')] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26, timeout: 60000 })); }
      catch (e) { console.log(`precheck: the checklist items were not named (${String(e.stderr || e.message).trim().split('\n')[0].slice(0, 300)}); run node .harness/tools/checklist.mjs fire to see why`); }
    }
    console.log(ranLine((git(['rev-parse', 'HEAD']) || '').trim(), names));
    process.exit(0);
  }
  const texts = all('--text').map((f) => ({ name: f, text: readFileSync(f, 'utf8') }));
  const found = check({ root, base: startOf(git, opt('--base')), git, read, texts });
  for (const [rule, line] of found) plainFail(`precheck ${rule}`, line);
  if (found.length) process.exit(1);
  console.log(`precheck: OK · ${RULES.join(', ')} for this change in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

