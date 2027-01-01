#!/usr/bin/env node
// land — batched landing (K128): a project's green, reviewed pull requests wait under the label `land` and go to the
// default branch together, one batch pull request per landing window, so the default branch moves, runs its CI and
// deploys once per batch, not once per pull request. No dependencies; GitHub's REST API (one GraphQL call turns on
// auto-merge), never a clone.
//
//   node .harness/tools/land.mjs run --repo owner/name [--dry]   one pass, safe to run every window; GH_TOKEN (the App's)
//   node .harness/tools/land.mjs status --repo owner/name        reads only: the queue, the open batch, the blocked
//   node .harness/tools/land.mjs enrolled                        reads only: the App's repositories whose profile
//                                                                enrolls (`landing.batches: true`), one per line
//
// A pass, in order (`hands.md` "Batched landing"):
//   1. The project must enroll: `.harness/profile.json` on its default branch says `"landing": { "batches": true }`.
//      Otherwise `LAND: OFF`, nothing read further, nothing written.
//   2. A batch that merged: each pull request it lists that is still open, labelled `land` and still at the commit
//      the batch took gets "Landed in #B (<sha7>)", loses `land` (and `land-conflict`, `land-blocked`) and is closed. One
//      pushed after the batch took it stays open and labelled: the next batch takes its new commits. One a person
//      reopened after the batch merged (an issue event `reopened` later than its merged_at), still at that commit, is
//      left alone and goes in no batch: its commit already landed, and closing it again every pass would fight them.
//   3. An open batch: checks running → `LAND: WAITING`; running longer than LAND_STUCK_HOURS (6) → `LAND: STUCK`,
//      exit 1, nothing written; green but not merged → `LAND: GREEN` (auto-merge is tried again when off), and STUCK,
//      exit 1, once it has been green that long (K129: the queue waits behind it); conflicted
//      with the default branch → closed, the same group goes again; red (a required check failed, or any check when
//      none is required) → closed with a comment naming the failed checks, and split: the next batches take its first
//      half, then its second (each split recorded in the batch body's `land-next` marker, which the next batch carries
//      on). A pull request red alone is labelled `land-blocked`, loses `land`, and gets a comment naming the run.
//   4. Every branch this tool names (`land/<yyyymmdd-hhmm>`, optionally with seconds) that is not the head of an open
//      pull request is deleted; any other `land/…` branch (a person's `land/redesign`) is never touched.
//   5. No open batch. First, where the profile says `"adopt_reviewed": true` (K129), finished work nobody labelled is
//      labelled `land`, so landing needs nobody: see `adoptable`. Then the open pull requests labelled `land` (not drafts, base the default branch, not from a fork),
//      oldest first, whose head's checks all passed (success, skipped or neutral; required ones when the base names
//      some; a head with no check at all waits), at most 20, the queued split group first. One labelled
//      `land-conflict` waits while its head and the default branch's head are both the ones its conflict comment
//      recorded (`<!-- land-conflict: <head> on <base> -->`): nothing changed, so it would conflict again; a push to it,
//      or anything landing on the default branch, lets it try once more. None → `LAND: NOTHING`, and no branch is made.
//      Else: branch `land/<UTC yyyymmdd-hhmm>` at the default branch's head; each head merged into it (REST merges);
//      a conflict labels `land-conflict` with one comment (edited, not repeated, when it conflicts again) and leaves it
//      out; then the batch pull request
//      `Land: #a #b …` (its body lists them, then the markers, then the profile's `landing.pr_body_lines`), and
//      auto-merge (squash) on it. A refused auto-merge is printed and left to the project's coordinator or the next pass.
//      A pull request that carries a database migration (K132, `isMigration`) is never batched: once green it is
//      labelled `land-migration`, loses `land` and gets one comment, and `adopt_reviewed` leaves it alone. It merges
//      on its own gates. One whose file list cannot be read whole waits, labelled.
// Urgent fixes (security, an outage, a red default branch, data loss) never wait for a window: they keep auto-merge
// and carry no `land` label, and this tool never touches them.
//
// Every write prints one line, `land: <repo>: applied <what>` or `opened <what>` (hands-report logs those); `--dry`
// prints `would <what>` and writes nothing. The last line is `LAND: <WORD> …`.
// Exit 0 ok (WAITING, NOTHING, GREEN, OPENED, OFF included), 1 a write failed or a batch is stuck, 2 usage, 3 GitHub
// could not be read.

import { fileURLToPath } from 'node:url';
import { ghClient, ghPages } from './lib.mjs';
import { checksState } from './hands.mjs';

export const LABEL = 'land';
export const CONFLICT = 'land-conflict';
export const BLOCKED = 'land-blocked';
export const MIGRATION = 'land-migration';
export const PREFIX = 'land/';
/** The branch names this tool makes, and the only `land/*` branches it ever deletes: `land/<yyyymmdd>-<hhmm>[ss]`. */
export const OWN = /^land\/\d{8}-\d{4}(\d{2})?$/;
export const CAP = 20;
/** Hours an unlabelled finished pull request must have had no activity before it is taken as nobody's (K129). */
export const IDLE_HOURS = 2;
const GOOD = new Set(['success', 'skipped', 'neutral']);
/** GitHub lists at most this many files of a pull request. */
const FILES_MAX = 3000;

/** Is this path a database migration? A file under a `migrations/`, `migration/` or `migrate/` directory, Alembic's
 *  `versions/`, or Drizzle's `drizzle/*.sql`. Wide on purpose: a false match only means the pull request lands alone. */
export const isMigration = (path) => /(^|\/)(migrations?|migrate)\/|(^|\/)alembic\/versions\/|(^|\/)drizzle\/[^/]+\.sql$/i.test(String(path ?? ''));

// --- the markers a batch body carries -------------------------------------------------------------------------
/** `<!-- land-batch: 12@<sha> 15@<sha> -->` and `<!-- land-next: 18 20; 21 -->` → { prs: [{ number, sha }], next: [[18, 20], [21]] }, or null. */
export function parseBatch(body) {
  const m = String(body ?? '').match(/<!-- land-batch: ([^>]*?) -->/);
  if (!m) return null;
  const prs = m[1].split(/\s+/).filter(Boolean).map((x) => x.match(/^(\d+)@([0-9a-f]{7,40})$/)).filter(Boolean).map((x) => ({ number: Number(x[1]), sha: x[2] }));
  if (!prs.length) return null;
  const n = String(body).match(/<!-- land-next: ([^>]*?) -->/);
  const next = n ? n[1].split(';').map((g) => g.split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number)).filter((g) => g.length) : [];
  return { prs, next };
}
export const markers = (prs, next = []) => `<!-- land-batch: ${prs.map((p) => `${p.number}@${p.sha}`).join(' ')} -->\n<!-- land-next: ${next.map((g) => g.join(' ')).join('; ')} -->`;
/** The body with its land-next marker replaced (added when missing). */
export const withNext = (body, next) => {
  const line = `<!-- land-next: ${next.map((g) => g.join(' ')).join('; ')} -->`;
  return /<!-- land-next: [^>]*? -->/.test(body || '') ? String(body).replace(/<!-- land-next: [^>]*? -->/, line) : `${body || ''}\n${line}`;
};
/** A list in two halves, the first the larger. */
export const halves = (list) => { const k = Math.ceil(list.length / 2); return [list.slice(0, k), list.slice(k)].filter((h) => h.length); };

/** Is this pull request a batch this tool opened? `bot`: the App's login, when known. */
export function isBatch(pr, bot) {
  if (!OWN.test(String(pr?.head?.ref || ''))) return false;
  if (!pr.head?.repo || pr.head.repo.full_name !== pr.base?.repo?.full_name) return false;
  if (bot && pr.user?.login !== bot) return false;
  return parseBatch(pr.body) !== null;
}
const labels = (pr) => (pr?.labels || []).map((l) => (typeof l === 'string' ? l : l.name));
export const labelled = (pr, name = LABEL) => labels(pr).includes(name);

/** Why an open labelled pull request cannot go in a batch, or '' when it may (its checks still to be read). */
export function unfit(pr, base, repo) {
  if (pr.draft) return 'a draft';
  if (pr.base?.ref !== base) return `based on ${pr.base?.ref}, not ${base}`;
  if (!pr.head?.repo || pr.head.repo.full_name?.toLowerCase() !== repo.toLowerCase()) return 'from a fork';
  return '';
}

/**
 * May this unlabelled pull request be labelled `land` for its owner (K129)? All of: fit for a batch, not a batch itself,
 * no auto-merge and no `land*`, `hold` or `wip` label (each says somebody decided), opened by an account the profile's
 * `trusted_actors` names (numeric id), its body carries `Review: <head sha> PASS` for the commit it is at now, and no
 * activity for IDLE_HOURS. Its checks are read by the caller. A push after the review makes the line stale: not taken.
 */
export function adoptable(pr, { base, repo, trusted = [], now }) {
  if (unfit(pr, base, repo) || pr.auto_merge) return false;
  if (labels(pr).some((l) => /^(land(-.*)?|hold|wip)$/i.test(l))) return false;
  if (OWN.test(String(pr.head?.ref || '')) || !trusted.includes(pr.user?.id)) return false;
  const reviewed = [...String(pr.body ?? '').matchAll(/^Review:[ \t]*([0-9a-f]{7,40})[ \t]+PASS\b/gim)].map((m) => m[1].toLowerCase());
  if (!reviewed.length || !pr.head.sha.startsWith(reviewed.at(-1))) return false;
  const h = (now - Date.parse(pr.updated_at)) / 3600e3;
  return Number.isFinite(h) && h >= IDLE_HOURS;
}

/** When a head's checks last finished (ms), or null when none says. */
export function settledAt(runs = [], statuses = []) {
  const t = [...runs.map((r) => Date.parse(r.completed_at)), ...statuses.map((x) => Date.parse(x.updated_at || x.created_at))].filter(Number.isFinite);
  return t.length ? Math.max(...t) : null;
}

/** A head's checks: 'green', 'pending' or 'red' (hands.mjs checksState); a head with no check at all is pending. */
export function headState(runs = [], statuses = [], required = []) {
  if (!required.length && !runs.length && !statuses.length) return 'pending';
  return checksState(runs, statuses, required);
}
/** The failed checks of a head, each "name (url)". */
export function failedChecks(runs = [], statuses = [], required = []) {
  const latest = new Map();
  for (const r of runs) { const was = latest.get(r.name); if (!was || Number(r.id) > Number(was.id)) latest.set(r.name, r); }
  const st = new Map();
  for (const x of statuses) if (!st.has(x.context)) st.set(x.context, x);
  const out = [];
  for (const [name, r] of latest) if ((!required.length || required.includes(name)) && r.status === 'completed' && !GOOD.has(r.conclusion)) out.push(`${name} ${r.conclusion}${r.html_url ? ` (${r.html_url})` : ''}`);
  for (const [name, s] of st) if (!latest.has(name) && (!required.length || required.includes(name)) && !['success', 'pending'].includes(s.state)) out.push(`${name} ${s.state}${s.target_url ? ` (${s.target_url})` : ''}`);
  return out;
}

/** The group the next batch takes: the queued split groups first, in order, then every fit one. `fit` is oldest first. */
export function pick(fit, next = [], cap = CAP) {
  for (let i = 0; i < next.length; i++) {
    const g = fit.filter((p) => next[i].includes(p.number));
    if (g.length) return { take: g.slice(0, cap), rest: next.slice(i + 1) };
  }
  return { take: fit.slice(0, cap), rest: [] };
}

/** The batch title: `Land: #a #b …`, at most about 100 characters. */
export function title(numbers) {
  let t = 'Land:';
  for (let i = 0; i < numbers.length; i++) {
    const more = ` +${numbers.length - i} more`;
    if (`${t} #${numbers[i]}`.length > 100 - (i + 1 < numbers.length ? more.length : 0)) return `${t}${more}`;
    t += ` #${numbers[i]}`;
  }
  return t;
}
/** GitHub's closing keywords followed by any reference it reads (#5, GH-5, owner/repo#5, a URL), case-insensitive. */
const KEYWORD = '\\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b';
const REFERENCE = '[\\s:]*(?:#|gh-\\d|[\\w.-]+\\/[\\w.-]+#|https?:\\/\\/|www\\.|[\\w-]+\\.[\\w.-]+\\/)';
export const CLOSES = new RegExp(`${KEYWORD}${REFERENCE}`, 'i');
/** A title safe in a body or a commit message: no marker; a closing keyword before a reference gets ` (ref)` after it,
 *  so it is no longer a keyword followed by a reference, and `#<digit>` gets a space, so nothing links or closes. */
export const plain = (s) => String(s ?? '').replace(/[<>\r\n]/g, ' ').replace(new RegExp(`${KEYWORD}(?=${REFERENCE})`, 'gi'), '$1 (ref)').replace(/#(?=\d)/g, '# ').slice(0, 120);
/** LAND_STUCK_HOURS as a number of hours above 0; anything else (unset, empty, not a number) is 6. */
export const stuckLimit = (v) => { const h = Number(v); return v !== undefined && String(v).trim() !== '' && Number.isFinite(h) && h > 0 ? h : 6; };

/** The batch body. `lines`: the profile's landing.pr_body_lines, each at column 1. */
export function body(prs, base, next, lines = []) {
  return [
    `Batched landing (K128): these pull requests, each green and reviewed on its own, land on \`${base}\` together as one commit, so it builds and deploys once.`,
    '',
    ...prs.map((p) => `- #${p.number} ${plain(p.title)}`),
    '',
    `Once this merges each is closed with a "Landed in" comment. A red check here closes this batch and splits it; a pull request red alone is labelled \`${BLOCKED}\`.`,
    '',
    markers(prs.map((p) => ({ number: p.number, sha: p.head.sha })), next),
    ...(lines.length ? ['', ...lines] : []),
  ].join('\n');
}

const stamp = (now) => new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
const sha7 = (s) => String(s || '').slice(0, 7);
const hours = (from, now) => (now - Date.parse(from || now)) / 3600e3;

// --- one pass ------------------------------------------------------------------------------------------------
/** A read that failed: the pass ends, exit 3. */
class ReadError extends Error {}
const reader = (call) => async (path) => { try { return await call('GET', path); } catch (e) { const r = new ReadError(e.message); r.status = e.status; throw r; } };

/** The project's landing settings from its profile on the default branch: { batches, lines }. */
async function enrollment(read, repo, ref) {
  let got;
  try { got = await read(`/repos/${repo}/contents/.harness/profile.json${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`); } catch (e) { if (e.status === 404) return { batches: false, lines: [], adopt: false, trusted: [] }; throw e; }
  let p = null;
  try { p = JSON.parse(Buffer.from(got?.content || '', 'base64').toString('utf8')); } catch { p = null; }
  const l = p?.landing;
  const ok = (s) => typeof s === 'string' && s.length <= 200 && /^[A-Za-z0-9.,:;#()/_'-][A-Za-z0-9 .,:;#()/_'-]*$/.test(s) && !CLOSES.test(s);
  return { batches: l?.batches === true, lines: Array.isArray(l?.pr_body_lines) ? l.pr_body_lines.filter(ok).slice(0, 10) : [],
    adopt: l?.adopt_reviewed === true, trusted: (Array.isArray(p?.trusted_actors) ? p.trusted_actors : []).map((a) => a?.id).filter(Number.isInteger) };
}
/** The contexts the base branch's rules require (rulesets, then classic protection); [] when none can be read. */
async function requiredOf(read, repo, branch) {
  const out = new Set();
  try { for (const r of (await read(`/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`)) || []) if (r.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks || []) out.add(c.context); } catch (e) { if (!(e.status >= 400 && e.status < 500)) throw e; }
  if (!out.size) {
    try { for (const c of (await read(`/repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`))?.contexts || []) out.add(c); } catch (e) { if (!(e.status >= 400 && e.status < 500)) throw e; }
  }
  return [...out];
}
async function checksOf(read, repo, sha) {
  const runs = (await read(`/repos/${repo}/commits/${sha}/check-runs?per_page=100`))?.check_runs || [];
  const statuses = (await read(`/repos/${repo}/commits/${sha}/statuses?per_page=100`)) || [];
  return { runs, statuses };
}

const ENABLE = 'mutation($id: ID!, $headline: String, $body: String) { enablePullRequestAutoMerge(input: { pullRequestId: $id, mergeMethod: SQUASH, commitHeadline: $headline, commitBody: $body }) { pullRequest { number } } }';

/**
 * One pass over one repository. `gh`: { call(method, path, data) → data (throws with .status), graphql(query, vars) → data }.
 * Returns { code, word, lines }; every line is also given to `log`.
 */
export async function pass(gh, repo, { dry = false, bot, now = Date.now(), log = console.log, stuckHours = stuckLimit(process.env.LAND_STUCK_HOURS) } = {}) {
  const lines = [];
  const say = (l) => { lines.push(l); log(l); };
  const read = reader(gh.call);
  let failed = false;
  /** One write: `applied <what>` (or `opened`), `would <what>` with --dry; a failure is one line and the pass's exit 1. */
  const write = async (what, method, path, data, { opened = false, expect = [] } = {}) => {
    if (dry) { say(`land: ${repo}: would ${what}`); return { ok: true, dry: true, data: null }; }
    try {
      const d = await gh.call(method, path, data);
      say(`land: ${repo}: ${opened ? 'opened' : 'applied'} ${what}`);
      return { ok: true, data: d };
    } catch (e) {
      if (expect.includes(e.status)) return { ok: false, status: e.status, data: null };
      failed = true;
      say(`land: ${repo}: FAILED ${what}: ${String(e.message).slice(0, 200)}`);
      return { ok: false, status: e.status, error: e };
    }
  };
  const end = (word, text, code) => { say(`LAND: ${word} ${repo}${text ? `: ${text}` : ''}`); return { code: failed ? 1 : code, word, lines }; };
  const unlabel = async (pr, names) => { for (const n of names) if (labelled(pr, n)) await write(`label ${n} off #${pr.number}`, 'DELETE', `/repos/${repo}/issues/${pr.number}/labels/${encodeURIComponent(n)}`); };
  const autoMerge = async (b, headline, text) => {
    if (dry) { say(`land: ${repo}: would turn on auto-merge (squash) on #${b.number}`); return; }
    try {
      await gh.graphql(ENABLE, { id: b.node_id, headline, body: text });
      say(`land: ${repo}: applied auto-merge (squash) on #${b.number}`);
    } catch (e) {
      say(`land: ${repo}: auto-merge not turned on for #${b.number} (${String(e.message).slice(0, 160)}): its coordinator merges it on its gates, or the next pass tries again`);
    }
  };

  const info = await read(`/repos/${repo}`);
  const base = info?.default_branch;
  if (!base) throw new ReadError(`GET /repos/${repo} gave no default branch`);
  const enrolled = await enrollment(read, repo, base);
  if (!enrolled.batches) return end('OFF', `not enrolled (its .harness/profile.json on ${base} has no "landing": { "batches": true }); nothing written`, 0);
  const full = info.full_name || repo;

  const { items: open } = await ghPages((m, p) => read(p), `/repos/${repo}/pulls?state=open&sort=created&direction=asc`, { max: 10 });
  const batches = open.filter((p) => isBatch(p, bot)).sort((a, b) => a.number - b.number);
  const queued = new Map(open.filter((p) => labelled(p) && !isBatch(p, bot)).map((p) => [p.number, p]));
  const closed = ((await read(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=30`)) || []).filter((p) => isBatch(p, bot));

  // 2. merged batches: their pull requests closed, unless pushed since the batch took them
  for (const b of closed.filter((x) => x.merged_at)) {
    for (const { number, sha } of parseBatch(b.body).prs) {
      const p = queued.get(number);
      if (!p) continue;
      if (p.head.sha !== sha) { say(`land: ${repo}: #${number} changed after batch #${b.number} took ${sha7(sha)}: left open and labelled; the next batch takes its new commits`); continue; }
      const { items: events } = await ghPages((m, x) => read(x), `/repos/${repo}/issues/${number}/events`, { max: 3 });
      if (events.some((e) => e.event === 'reopened' && Date.parse(e.created_at) > Date.parse(b.merged_at))) {
        say(`land: ${repo}: #${number} was reopened after batch #${b.number} landed it at ${sha7(sha)}: left alone and in no batch; push new commits to land more, or take its ${LABEL} label off`);
        queued.delete(number);
        continue;
      }
      await write(`comment on #${number}: landed in #${b.number}`, 'POST', `/repos/${repo}/issues/${number}/comments`, { body: `Landed in #${b.number} (${sha7(b.merge_commit_sha)}) on \`${base}\`.` });
      await unlabel(p, [LABEL, CONFLICT, BLOCKED]);
      await write(`close #${number} (landed in #${b.number})`, 'PATCH', `/repos/${repo}/pulls/${number}`, { state: 'closed' });
      queued.delete(number);
    }
  }

  // 3. an open batch
  const live = batches[0];
  const refs = ((await read(`/repos/${repo}/git/matching-refs/heads/${PREFIX}`)) || []).map((r) => r.ref.replace(/^refs\/heads\//, ''));
  const heads = new Set(open.filter((p) => p.head?.repo?.full_name === p.base?.repo?.full_name).map((p) => p.head.ref));
  const tidy = async () => { for (const r of refs) if (OWN.test(r) && !heads.has(r)) await write(`delete branch ${r}`, 'DELETE', `/repos/${repo}/git/refs/heads/${r.split('/').map(encodeURIComponent).join('/')}`, undefined, { expect: [404, 422] }); };
  if (live) {
    const m = parseBatch(live.body);
    const nums = m.prs.map((p) => p.number);
    const pr = await read(`/repos/${repo}/pulls/${live.number}`);
    await tidy();
    if (pr.merged_at) return end('MERGED', `#${live.number} merged; its pull requests are closed on the next pass`, 0);
    const required = await requiredOf(read, repo, base);
    const { runs, statuses } = await checksOf(read, repo, live.head.sha);
    const state = headState(runs, statuses, required);
    const close = async (comment, next) => {
      await write(`comment on batch #${live.number}`, 'POST', `/repos/${repo}/issues/${live.number}/comments`, { body: comment });
      await write(`close batch #${live.number}`, 'PATCH', `/repos/${repo}/pulls/${live.number}`, { state: 'closed', body: withNext(live.body, next) });
      await write(`delete branch ${live.head.ref}`, 'DELETE', `/repos/${repo}/git/refs/heads/${live.head.ref.split('/').map(encodeURIComponent).join('/')}`, undefined, { expect: [404, 422] });
    };
    if (pr.mergeable_state === 'dirty') {
      await close(`This batch conflicts with \`${base}\` (a change landed outside the batch). Closed; the same pull requests go again in the next batch, where the one that conflicts is labelled \`${CONFLICT}\`.`, [nums, ...m.next]);
      return end('CONFLICT', `#${live.number} conflicted with ${base}: closed; ${nums.map((n) => `#${n}`).join(' ')} go again`, 0);
    }
    if (state === 'red') {
      const bad = failedChecks(runs, statuses, required);
      const why = bad.join(', ') || 'a check failed';
      if (nums.length === 1) {
        const [n] = nums;
        await close(`Red: ${why}. #${n} was alone in this batch, so it is labelled \`${BLOCKED}\`.`, m.next);
        const p = queued.get(n);
        if (p) {
          await write(`label ${BLOCKED} on #${n}`, 'POST', `/repos/${repo}/issues/${n}/labels`, { labels: [BLOCKED] });
          await unlabel(p, [LABEL]);
          await write(`comment on #${n}: blocked`, 'POST', `/repos/${repo}/issues/${n}/comments`, { body: `Failed alone in batch #${live.number} on top of \`${base}\`: ${why}. Labelled \`${BLOCKED}\`; fix it, then label it \`${LABEL}\` again.` });
        }
        return end('RED', `#${live.number} (#${n} alone) failed: ${why}; #${n} labelled ${BLOCKED}`, 0);
      }
      const [a, b] = halves(nums);
      await close(`Red: ${why}. Split: the next batch takes ${a.map((x) => `#${x}`).join(' ')}, then ${b.map((x) => `#${x}`).join(' ')}.`, [a, b, ...m.next]);
      return end('RED', `#${live.number} failed: ${why}; split into ${a.map((x) => `#${x}`).join(' ')} | ${b.map((x) => `#${x}`).join(' ')}`, 0);
    }
    if (!pr.auto_merge) await autoMerge(pr, pr.title, null);
    if (state === 'pending') {
      const h = hours(live.created_at, now);
      if (h > stuckHours) return end('STUCK', `#${live.number} has waited ${Math.floor(h)} h for its checks (over ${stuckHours} h): read its checks; close it to start a new batch`, 1);
      return end('WAITING', `#${live.number} (${nums.map((n) => `#${n}`).join(' ')}): checks running`, 0);
    }
    const since = settledAt(runs, statuses) ?? Date.parse(live.created_at);
    const g = (now - since) / 3600e3;
    if (g > stuckHours) return end('STUCK', `#${live.number} has been green ${Math.floor(g)} h and is not merged (over ${stuckHours} h; ${pr.auto_merge ? 'auto-merge is on, so a rule holds it, such as a branch that must be up to date' : 'auto-merge is refused'}): merge it on its gates, or close it to start a new batch`, 1);
    return end('GREEN', `#${live.number} passed and is not merged yet (${pr.auto_merge ? 'auto-merge on: GitHub merges it' : 'auto-merge off: its coordinator merges it on its gates'})`, 0);
  }
  await tidy();

  // 5. a new batch
  const fit = [];
  const skip = (p, why) => say(`land: ${repo}: #${p.number} waits: ${why}`);
  const required = await requiredOf(read, repo, base);
  let baseHead = null;
  const headOf = async () => {
    if (!baseHead) baseHead = (await read(`/repos/${repo}/git/ref/heads/${encodeURIComponent(base)}`))?.object?.sha;
    if (!baseHead) throw new ReadError(`GET the head of ${base} gave no commit`);
    return baseHead;
  };
  const records = new Map();
  /** The tool's latest conflict comment on a pull request: { id, head, base }, or null. */
  const conflictRecord = async (p) => {
    const { items } = await ghPages((m, x) => read(x), `/repos/${repo}/issues/${p.number}/comments`, { max: 3 });
    let got = null;
    for (const c of items) {
      if (bot && c.user?.login !== bot) continue;
      const m = String(c.body || '').match(/<!-- land-conflict: ([0-9a-f]{40}) on ([0-9a-f]{40}) -->/);
      if (m) got = { id: c.id, head: m[1], base: m[2] };
    }
    records.set(p.number, got);
    return got;
  };
  const carried = new Map();
  /** The migration files a pull request adds, changes, removes or moves at `p.head.sha`; null when GitHub cannot list
   *  them all or the head moved while they were read (unknown is never batched). */
  const migrationsOf = async (p) => {
    if (carried.has(p.number)) return carried.get(p.number);
    const { items } = await ghPages((m, x) => read(x), `/repos/${repo}/pulls/${p.number}/files`, { max: FILES_MAX / 100 });
    const now2 = await read(`/repos/${repo}/pulls/${p.number}`);
    const got = items.length >= FILES_MAX || now2?.head?.sha !== p.head.sha ? null : [...new Set(items.flatMap((f) => [f.filename, f.previous_filename]).filter(isMigration))];
    carried.set(p.number, got);
    return got;
  };
  const checked = new Map();
  if (enrolled.adopt) {
    // one a batch already landed at this commit (a person reopened it since) is never taken again
    const landed = new Set(closed.filter((x) => x.merged_at).flatMap((x) => parseBatch(x.body).prs.map((q) => `${q.number}@${q.sha}`)));
    for (const p of open) {
      if (queued.has(p.number) || landed.has(`${p.number}@${p.head.sha}`) || !adoptable(p, { base, repo: full, trusted: enrolled.trusted, now })) continue;
      const c = await checksOf(read, repo, p.head.sha);
      if (headState(c.runs, c.statuses, required) !== 'green') continue;
      const files = await migrationsOf(p);
      if (!files || files.length) { say(`land: ${repo}: #${p.number} not taken in: ${files ? 'it carries a database migration' : 'its files could not all be read'}`); continue; }
      const r = await write(`label ${LABEL} on #${p.number} (green, reviewed at ${sha7(p.head.sha)}, idle ${IDLE_HOURS} h)`, 'POST', `/repos/${repo}/issues/${p.number}/labels`, { labels: [LABEL] });
      if (r.ok) { queued.set(p.number, p); checked.set(p.number, c); }
    }
  }
  const candidates = [...queued.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
  const newest = [...closed, ...batches].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.number - a.number)[0];
  const next = newest ? parseBatch(newest.body).next : [];
  for (const p of candidates) {
    const why = unfit(p, base, full);
    if (why) { skip(p, why); continue; }
    if (labelled(p, CONFLICT)) {
      const rec = await conflictRecord(p);
      if (rec && rec.head === p.head.sha && rec.base === await headOf()) { skip(p, `it conflicted at ${sha7(rec.head)} on ${base} at ${sha7(rec.base)} (labelled ${CONFLICT}) and neither has moved`); continue; }
    }
    const { runs, statuses } = checked.get(p.number) || await checksOf(read, repo, p.head.sha);
    const st = headState(runs, statuses, required);
    if (st !== 'green') { skip(p, st === 'red' ? `its checks failed (${failedChecks(runs, statuses, required).join(', ') || 'red'})` : 'its checks have not all finished'); continue; }
    const files = await migrationsOf(p);
    if (!files) { skip(p, 'its files could not all be read, so a database migration cannot be ruled out: merge it on its own gates'); continue; }
    if (files.length) {
      skip(p, `it carries a database migration (${files[0]}): it merges on its own gates`);
      // the comment first: once `land` is off no pass looks again, so a failed comment must leave it on
      const told = await write(`comment on #${p.number}: carries a migration`, 'POST', `/repos/${repo}/issues/${p.number}/comments`, { body: `Not batched: this pull request carries a database migration (${files.slice(0, 5).map((f) => `\`${f.replace(/[`<>\r\n]/g, '')}\``).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''}). It lands on its own: merge it on its own gates. Labelled \`${MIGRATION}\`, and \`${LABEL}\` is off.` });
      if (!told.ok) continue;
      await write(`label ${MIGRATION} on #${p.number}`, 'POST', `/repos/${repo}/issues/${p.number}/labels`, { labels: [MIGRATION] });
      await unlabel(p, [LABEL, CONFLICT]);
      continue;
    }
    fit.push(p);
  }
  if (!fit.length) return end('NOTHING', candidates.length ? `${candidates.length} labelled ${LABEL}, none ready` : `no pull request labelled ${LABEL}`, 0);
  const { take, rest } = pick(fit, next);
  const head = await headOf();
  let ref = `${PREFIX}${stamp(now)}`;
  if (refs.includes(ref)) ref = `${ref}${new Date(now).toISOString().slice(17, 19)}`;
  const made = await write(`create branch ${ref} at ${sha7(head)} (${base})`, 'POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${ref}`, sha: head });
  if (!made.ok) return end('FAILED', `branch ${ref} not created`, 1);
  const inn = [];
  let moved = false;
  for (const p of take) {
    const r = await write(`merge #${p.number} (${sha7(p.head.sha)}) into ${ref}`, 'POST', `/repos/${repo}/merges`, { base: ref, head: p.head.sha, commit_message: `Land #${p.number}: ${plain(p.title)}` }, { expect: [409] });
    if (r.status === 409) {
      const text = `Left out of the batch on \`${base}\`: it conflicts with \`${base}\` or with ${inn.length ? inn.map((x) => `#${x.number}`).join(' ') : 'nothing before it'} in the batch. Bring it up to date with \`${base}\`; it stays labelled \`${LABEL}\` and goes in a later batch, once it or \`${base}\` has moved.\n\n<!-- land-conflict: ${p.head.sha} on ${head} -->`;
      if (!labelled(p, CONFLICT)) await write(`label ${CONFLICT} on #${p.number}`, 'POST', `/repos/${repo}/issues/${p.number}/labels`, { labels: [CONFLICT] });
      const rec = records.has(p.number) ? records.get(p.number) : labelled(p, CONFLICT) ? await conflictRecord(p) : null;
      if (rec) await write(`edit the conflict comment on #${p.number} (still conflicts)`, 'PATCH', `/repos/${repo}/issues/comments/${rec.id}`, { body: text });
      else await write(`comment on #${p.number}: conflict`, 'POST', `/repos/${repo}/issues/${p.number}/comments`, { body: text });
      continue;
    }
    if (!r.ok) return end('FAILED', `the merge of #${p.number} failed; branch ${ref} is deleted by the next pass`, 1);
    if (r.dry || r.data) moved = true;
    else say(`land: ${repo}: #${p.number} is already on ${base} (nothing to merge)`);
    inn.push(p);
  }
  if (!moved) {
    await write(`delete branch ${ref}`, 'DELETE', `/repos/${repo}/git/refs/heads/${ref.split('/').map(encodeURIComponent).join('/')}`, undefined, { expect: [404, 422] });
    return end('NOTHING', 'no labelled pull request added a commit (each conflicts or is already on the default branch)', 0);
  }
  for (const p of inn) await unlabel(p, [CONFLICT, MIGRATION]);
  const t = title(inn.map((p) => p.number));
  const opened = await write(`batch ${t} (${ref})`, 'POST', `/repos/${repo}/pulls`, { title: t, head: ref, base, body: body(inn, base, rest, enrolled.lines), maintainer_can_modify: false }, { opened: true });
  if (!opened.ok) return end('FAILED', `the batch pull request was not opened; branch ${ref} is deleted by the next pass`, 1);
  const b = opened.data || { number: '?', node_id: null };
  await autoMerge(b, t, inn.map((p) => `#${p.number} ${plain(p.title)}`).join('\n'));
  return end('OPENED', `#${b.number} with ${inn.map((p) => `#${p.number}`).join(' ')} (${ref})${rest.length ? `; queued after it: ${rest.map((g) => g.map((x) => `#${x}`).join(' ')).join(' | ')}` : ''}`, 0);
}

/** A read-only summary of one repository: the labelled pull requests, the open batch, the blocked and conflicted. */
export async function status(gh, repo, { bot, log = console.log } = {}) {
  const read = reader(gh.call);
  const info = await read(`/repos/${repo}`);
  const base = info?.default_branch;
  const enrolled = await enrollment(read, repo, base);
  const { items: open } = await ghPages((m, p) => read(p), `/repos/${repo}/pulls?state=open&sort=created&direction=asc`, { max: 10 });
  const batches = open.filter((p) => isBatch(p, bot));
  const list = (name) => open.filter((p) => labelled(p, name) && !isBatch(p)).map((p) => `#${p.number}`).join(' ') || 'none';
  log(`land: ${repo}: ${enrolled.batches ? 'enrolled' : 'not enrolled (profile landing.batches)'}; default branch ${base}`);
  log(`land: ${repo}: labelled ${LABEL}: ${list(LABEL)}`);
  log(`land: ${repo}: open batch: ${batches.map((b) => `#${b.number} (${parseBatch(b.body).prs.map((p) => `#${p.number}`).join(' ')}; ${b.head.ref})`).join(', ') || 'none'}`);
  const closed = ((await read(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=30`)) || []).filter((p) => isBatch(p, bot));
  const newest = [...closed, ...batches].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.number - a.number)[0];
  const next = newest ? parseBatch(newest.body).next : [];
  log(`land: ${repo}: queued split groups: ${next.map((g) => g.map((x) => `#${x}`).join(' ')).join(' | ') || 'none'}`);
  log(`land: ${repo}: blocked (${BLOCKED}): ${list(BLOCKED)}; conflicted (${CONFLICT}): ${list(CONFLICT)}; own landing (${MIGRATION}): ${list(MIGRATION)}`);
  return { code: 0 };
}

/** The App's repositories whose profile enrolls them. */
export async function enrolledRepos(gh) {
  const read = reader(gh.call);
  const { items } = await ghPages((m, p) => read(p), '/installation/repositories', { max: 50, key: 'repositories' });
  const out = [];
  for (const r of items.filter((x) => !x.archived)) if ((await enrollment(read, r.full_name, null)).batches) out.push(r.full_name);
  return out;
}

/** GitHub's GraphQL endpoint with the same token: data, or it throws with GitHub's message. */
export const graphqlClient = (agent, token = () => process.env.GH_TOKEN) => async (query, variables) => {
  const url = process.env.GITHUB_GRAPHQL_URL || `${process.env.GITHUB_API_URL || 'https://api.github.com'}/graphql`;
  const r = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json', accept: 'application/vnd.github+json', 'user-agent': agent }, body: JSON.stringify({ query, variables }) });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* not JSON */ }
  if (!r.ok || !j || j.errors?.length) throw new Error(`GraphQL answered ${r.status}: ${(j?.errors?.map((e) => e.message).join('; ') || text).slice(0, 300)}`);
  return j.data;
};

export async function main(argv, gh = { call: ghClient('harness-land'), graphql: graphqlClient('harness-land') }) {
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const [cmd] = argv;
  const repo = opt('--repo');
  const bot = process.env.SLUG ? `${process.env.SLUG}[bot]` : undefined;
  const usage = 'usage: land.mjs run --repo owner/name [--dry] | status --repo owner/name | enrolled';
  if (!['run', 'status', 'enrolled'].includes(cmd) || (cmd !== 'enrolled' && !/^[\w.-]+\/[\w.-]+$/.test(repo || ''))) { console.error(usage); return 2; }
  try {
    if (cmd === 'enrolled') { for (const r of await enrolledRepos(gh)) console.log(r); return 0; }
    if (cmd === 'status') return (await status(gh, repo, { bot })).code;
    return (await pass(gh, repo, { dry: argv.includes('--dry'), bot })).code;
  } catch (e) {
    if (e instanceof ReadError) { console.log(`LAND: UNKNOWN ${repo || ''}: GitHub could not be read (${String(e.message).slice(0, 200)})`); return 3; }
    console.log(`LAND: FAILED ${repo || ''}: ${String(e.message).slice(0, 200)}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(`land: ${e.message}`); process.exit(1); });
}
