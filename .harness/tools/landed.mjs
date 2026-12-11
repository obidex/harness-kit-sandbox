#!/usr/bin/env node
// landed — a merge is not the outcome: did the merge commit's own checks pass on the default branch (C13, K107)?
// No dependencies.
//
//   node .harness/tools/landed.mjs <owner/name#N> [<owner/name#N> …]     reads only; GH_TOKEN
//   node .harness/tools/landed.mjs --repo owner/name --pr N
//   node .harness/tools/landed.mjs --repo owner/name --sha <commit>      a commit pushed to the default branch
//   node .harness/tools/landed.mjs claims (--file <path> | --note "<text>")
//        the lines that say something merged and give no landing: the check `inbox.mjs state --to done` and
//        `state-note.mjs check` run on what a session writes, offline
//
// One line per pull request, then exit 0 only when every one is GREEN:
//   LANDED: GREEN  owner/name#N <sha7> on main: ci-ok success, guard success (<links>)
//   LANDED: RED    … a run on that commit failed, was cancelled or timed out (C13: a red default branch admits only fixes)
//   LANDED: RUNNING … a run on that commit has not finished: read it again when it ends (C25), never "green"
//   LANDED: NONE   … no run on that commit yet (GitHub can start a push run late): read again, never "green"
//   LANDED: NOT MERGED owner/name#N   still open or closed unmerged
//   LANDED: UNKNOWN …  no base branch, or more runs on the commit than one page: read it on GitHub
// Only push runs on the merge commit, on the default branch, count: a pull request's own runs prove the candidate,
// not what landed. A run GitHub skipped or marked neutral counts as passed, as audit.mjs C13 reads it.
// Exit 1 when any line is not GREEN, 2 on usage, 3 when GitHub could not be read.
//
// Why (roadmap#258 stage 4): the rule most often left undone across the projects' threads was C13's "confirm the merge
// commit's CI": cards closed on "merged", with "main CI not checked" owed and never read. This makes the read one
// command, and `claims` refuses a done note or state note that reports a merge with no landing word, so the
// sentence is said with its proof or marked "not checked" on purpose (project instructions: proof, not receipts).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ghClient } from './lib.mjs';

const OK = new Set(['success', 'skipped', 'neutral']);

// A line that says something merged. Not: "not merged", "unmerged", "once/when/after/until/if merged", "auto-merge".
export const MERGED = /\bmerged\b/i;
export const NOT_A_CLAIM = /(?:\b(?:not|never|un|isn't|wasn't|hasn't|haven't|nothing|none|no)|(?:^|\s)0)\s*[- ]?(?:yet\s+|been\s+|PRs?\s+)?merged\b|\b(?:once|when|after|until|before|if|to be|can be|will be|gets?|be)\b[^.;,\n]{0,30}?\bmerged\b|\bauto-merged\b|\bmerged\?|\bmerged[- ](?:PRs?|list)\b|\bmerged\s*(?:PRs?)?\s*:\s*(?:none|0)\b/i;
// The landing, said: this tool's word, a result of the default branch's checks, or "not checked" on purpose.
export const LANDING = /\blanded\s+(?:GREEN|RED|RUNNING|NONE)\b|\bLANDED:|\bnot checked\b|\bunchecked\b|\b(?:main|master|default[- ]branch|merge commit(?:'s)?)\b[^\n]{0,60}?\b(?:green|red|passed|failed|success|failure|running|queued|cancelled)\b|\b(?:green|red|passed|failed|success|failure|running)\b[^\n]{0,40}\b(?:on|at)\s+(?:main|master|the default branch)\b/i;

/** The lines of `text` that report a merge without its landing: `[{ line, text }]` (1-based). */
export function unproven(text) {
  return String(text ?? '').split(/\r?\n/).flatMap((l, i) => {
    if (!MERGED.test(l)) return [];
    // A line is judged part by part (split at ";" and " · "): a part that reports a merge carries its landing, or the
    // next part does when that part reports no merge of its own. A negated or conditional "merged" is no claim.
    const parts = l.split(/;|\s·\s/);
    const claims = (s) => [...s.matchAll(/\bmerged\b/gi)].some((m) => { const from = Math.max(0, m.index - 30); const cut = s.slice(from, m.index).search(/[.,]\s(?!.*[.,]\s)/); return !NOT_A_CLAIM.test(s.slice(cut < 0 ? from : from + cut + 2, m.index + 12)); });
    const bad = parts.some((p, k) => claims(p) && !LANDING.test(p) && !(k + 1 < parts.length && !claims(parts[k + 1]) && LANDING.test(parts[k + 1])));
    return bad ? [{ line: i + 1, text: l.trim().slice(0, 160) }] : [];
  });
}

/** The one plain reason a note is refused, or '' when every merge it reports carries its landing. */
export function claimProblem(text) {
  const u = unproven(text);
  if (!u.length) return '';
  return `${u.length === 1 ? 'a line reports' : `${u.length} lines report`} a merge with no landing (C13: merged is not landed): "${u[0].text}". Add the merge commit's result on the default branch (node .harness/tools/landed.mjs owner/name#N prints it), or write "main CI not checked" on purpose`;
}

/** "owner/name#N" → { repo, pr }. */
export function refOf(s) {
  const m = String(s ?? '').match(/^([\w.-]+\/[\w.-]+)#(\d+)$/);
  return m ? { repo: m[1], pr: Number(m[2]) } : null;
}

/** The verdict for one commit's runs: { word, detail }. `runs` are workflow runs for that head_sha. */
export function verdict(runs, branch, sha) {
  const mine = (runs || []).filter((r) => r.event === 'push' && (!branch || r.head_branch === branch) && (!sha || r.head_sha === sha));
  if (!mine.length) return { word: 'NONE', detail: 'no push run on that commit yet' };
  // a workflow re-run keeps its id; the newest attempt of each workflow is what counts
  const latest = new Map();
  for (const r of mine) { const k = r.workflow_id ?? r.name; const had = latest.get(k); if (!had || Date.parse(r.created_at || 0) > Date.parse(had.created_at || 0) || (Date.parse(r.created_at || 0) === Date.parse(had.created_at || 0) && Number(r.id || 0) > Number(had.id || 0))) latest.set(k, r); }
  const list = [...latest.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const say = (r) => `${r.name} ${r.status === 'completed' ? r.conclusion : r.status}${r.html_url ? ` (${r.html_url})` : ''}`;
  const open = list.filter((r) => r.status !== 'completed');
  const red = list.filter((r) => r.status === 'completed' && !OK.has(r.conclusion));
  if (red.length) return { word: 'RED', detail: red.map(say).join(', ') };
  if (open.length) return { word: 'RUNNING', detail: open.map(say).join(', ') };
  return { word: 'GREEN', detail: list.map(say).join(', ') };
}

/** Read one pull request (or commit) and its landing: { word, line }. `call(method, path)` is a GitHub client. */
export async function landing(call, { repo, pr, sha }) {
  let branch, label = repo;
  if (pr) {
    const p = await call('GET', `/repos/${repo}/pulls/${pr}`);
    label = `${repo}#${pr}`;
    if (!p?.merged_at || !p.merge_commit_sha) return { word: 'NOT MERGED', line: `LANDED: NOT MERGED ${label} (${p?.state || 'unknown'})` };
    sha = p.merge_commit_sha;
    branch = p.base?.ref;
    if (!branch) return { word: 'UNKNOWN', line: `LANDED: UNKNOWN ${label}: GitHub gave no base branch` };
  } else {
    branch = (await call('GET', `/repos/${repo}`))?.default_branch;
    sha = (await call('GET', `/repos/${repo}/commits/${encodeURIComponent(sha)}`))?.sha || sha;   // the full id: the run filter matches it whole
  }
  const page = await call('GET', `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`);
  const runs = page?.workflow_runs || [];
  if (Number(page?.total_count || 0) > runs.length) return { word: 'UNKNOWN', line: `LANDED: UNKNOWN ${label}: ${page.total_count} runs on that commit, more than one page read` };
  const v = verdict(runs, branch, sha);
  return { word: v.word, line: `LANDED: ${v.word} ${label} ${String(sha).slice(0, 7)} on ${branch || 'the default branch'}: ${v.detail}` };
}

async function main(argv) {
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv[0] === 'claims') {
    const text = opt('--note') ?? (opt('--file') ? readFileSync(opt('--file') === '-' ? 0 : opt('--file'), 'utf8') : null);
    if (text === null) { console.error('usage: landed.mjs claims (--file <path> | --note "<text>")'); return 2; }
    const u = unproven(text);
    for (const x of u) console.log(`LANDED: CLAIM line ${x.line}: ${x.text}`);
    if (u.length) { console.log(claimProblem(text)); return 1; }
    console.log('LANDED: every merge reported carries its landing');
    return 0;
  }
  const asks = [];
  if (opt('--repo')) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(opt('--repo')) || !(opt('--pr') ? /^\d+$/.test(opt('--pr')) : /^[0-9a-f]{7,40}$/i.test(opt('--sha') || ''))) { console.error('usage: landed.mjs --repo owner/name (--pr N | --sha <commit>)'); return 2; }
    asks.push({ repo: opt('--repo'), pr: opt('--pr') ? Number(opt('--pr')) : null, sha: opt('--sha') });
  } else {
    for (const a of argv) { const r = refOf(a); if (!r) { console.error(`usage: landed.mjs <owner/name#N> … (not a reference: ${a})`); return 2; } asks.push(r); }
  }
  if (!asks.length) { console.error('usage: landed.mjs <owner/name#N> … | --repo owner/name (--pr N | --sha <commit>) | claims …'); return 2; }
  const call = ghClient('harness-landed');
  let all = true;
  for (const a of asks) {
    let r;
    try { r = await landing(call, a); } catch (e) { console.log(`LANDED: UNKNOWN ${a.repo}${a.pr ? `#${a.pr}` : ''}: GitHub could not be read (${String(e.message).slice(0, 200)})`); return 3; }
    console.log(r.line);
    if (r.word !== 'GREEN') all = false;
  }
  return all ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`landed: ${e.message}`); process.exit(2); });
}
