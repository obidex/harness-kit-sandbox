#!/usr/bin/env node
// stamp — how each merged change was verified (K088, roadmap#244 stage 5). No dependencies.
//
//   node .harness/tools/stamp.mjs list --repo owner/name [--since YYYY-MM-DD] [--all] [--json]
//
// Every pull request says how it was checked in one line of its description, which the `stamp` gate of
// harness-guard asks for (observe first):
//   Verified: <sha> verify|rehearsal|review|none <what was run>
// The merged description is the record. `list` reads the pull requests merged since --since (default 30 days)
// and names those stamped `none` or not stamped at all (`missing`); --all lists every one. A bot's pull request
// (a kit update) is `bot`: it was verified where the kit was released. A stamp naming an older commit than the
// merged head is shown with `(older commit)`.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghClient, ghPages, plainFail } from './lib.mjs';
import { records } from './guard.mjs';

/** The stamp of one pull request (pure): { kind, sha, what, older }. */
export function stampOf(pr) {
  if (pr?.user?.type === 'Bot') return { kind: 'bot', sha: '', what: '', older: false };
  const { verified } = records(pr?.body);
  const head = String(pr?.head?.sha || '').toLowerCase();
  const onHead = verified.filter((v) => head.startsWith(v.sha));
  const last = (onHead.length ? onHead : verified).at(-1);
  if (!last) return { kind: 'missing', sha: '', what: '', older: false };
  return { kind: last.kind, sha: last.sha, what: last.what, older: !onHead.length };
}

/** The merged pull requests since a date, each with its stamp. */
export function stamped(pulls, since) {
  return pulls.filter((p) => p.merged_at && p.merged_at >= since).map((p) => ({ number: p.number, title: String(p.title || '').slice(0, 100), merged_at: p.merged_at, ...stampOf(p) }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const fail = (line) => { plainFail('stamp', line); process.exit(1); };
  const repo = opt('--repo');
  if (argv[0] !== 'list' || !/^[\w.-]+\/[\w.-]+$/.test(repo || '')) fail('usage: stamp.mjs list --repo owner/name [--since YYYY-MM-DD] [--all] [--json]');
  const since = opt('--since') || new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) fail('--since takes a date, YYYY-MM-DD');
  const gh = ghClient('harness-stamp');
  // closed pull requests, most recently updated first: a merge updates the pull request, so the window is covered
  const pulls = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await gh('GET', `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
    if (!Array.isArray(batch)) fail(`GitHub answered ${JSON.stringify(batch).slice(0, 120)} for the pull request list`);
    pulls.push(...batch);
    if (batch.length < 100 || String(batch.at(-1)?.updated_at || '') < since) break;
  }
  const rows = stamped(pulls, since).sort((a, b) => a.merged_at.localeCompare(b.merged_at));
  if (argv.includes('--json')) { console.log(JSON.stringify(rows)); process.exit(0); }
  const count = (k) => rows.filter((r) => r.kind === k).length;
  console.log(`stamp: ${repo}, ${rows.length} merged since ${since}: verify ${count('verify')}, rehearsal ${count('rehearsal')}, review ${count('review')}, none ${count('none')}, missing ${count('missing')}, bot ${count('bot')}`);
  for (const r of rows.filter((x) => argv.includes('--all') || x.kind === 'none' || x.kind === 'missing')) {
    console.log(`- #${r.number} ${r.merged_at.slice(0, 10)} ${r.kind}${r.older ? ' (older commit)' : ''}: ${r.title}${r.what ? ` — ${r.what}` : ''}`);
  }
}
