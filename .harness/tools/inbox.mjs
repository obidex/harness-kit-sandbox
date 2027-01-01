#!/usr/bin/env node
// inbox — cross-project requests as issues (O14, K009). No dependencies.
//
//   node .harness/tools/inbox.mjs send --repo owner/name --id <stable id> --title <t> --outcome <text>
//        --source <link> --coordinator <who> --covered-by <owner decision or delegation>
//                                         file one request in the repository that does the work; the
//                                         same id twice never makes a second open issue (prints the
//                                         first; a copy filed in a race closes as its duplicate), then
//        [--again]                        start that repository's wake (below) and wait for its answer;
//                                         a resend of a queued request not yet woken tries again, and
//                                         --again wakes a queued request once more after an earlier wake
//   node .harness/tools/inbox.mjs pending --repo owner/name     the queued requests (JSON); a request
//                                         filed by hand (the label, no inbox-id) is queued until it
//                                         has a State line that says otherwise (K120)
//   node .harness/tools/inbox.mjs state --repo owner/name --issue <n>|--id <id> --to working|blocked|done
//        [--note <text>]                  move a request; `done` needs --note with the evidence and
//                                         closes the issue, `blocked` needs --note with the reason,
//                                         which the State line carries too ("blocked: <reason>"). A
//                                         request filed by hand (`inbox`, no State line) gets one (K076)
//        [--last-step <text>] [--next-step <text>] [--progress <done>/<total>]
//                                         also write `- **Last step:** <text> (<ISO time>)`,
//                                         `- **Next step:** <text>` and `- **Progress:** <done> of <total>
//                                         done` in the run of lines right after State: each replaced
//                                         there, or added in that order; the rest of the body, even a
//                                         line of the same name elsewhere, is untouched (K083)
//   node .harness/tools/inbox.mjs wake --repo owner/name --issue <n>
//                                         in Actions only (harness-inbox.yml, or hands-inbox.yml in the
//                                         control repository): if that issue is a queued request not
//                                         yet woken, wake the receiving coordinator
//   node .harness/tools/inbox.mjs channel --repo owner/name [--open]
//                                         is the wake channel open; --open opens it (the receiving
//                                         coordinator, once, in its own repository)
//
// The wake by label (K036): a repository whose coordinator runs are event-fired (kit K033, wake.md:
// its STATE issue exists, opened by github-actions[bot]) is woken by the label `wake` on the request
// itself, never by a comment. A session's `send` sets it itself (K121): its token is a person's, whose
// label starts the wake job, and no hosted job runs. Any other sender's token dispatches the control
// repository's hands-inbox job, which sets it with the hands App. A label set with a workflow's own
// GITHUB_TOKEN starts no workflow, so the receiver's own harness-inbox job (INBOX_OWN_TOKEN) stands aside.
// The one exception (K120): a request filed by hand (the label, no inbox-id) had no `send`, so nobody set
// `wake` for it. There the own job sets the label, which queues the wake, and starts harness-wake.yml
// itself: workflow_dispatch is the event GitHub lets a GITHUB_TOKEN start.
// "Woke" is written once GitHub accepted the label; that repository's wake job then starts a run or
// queues it behind the one running. Its open wake channel, if any, is no longer used.
//
// The wake (K018, K024): a comment on the repository's open wake-channel pull request (head branch
// `inbox-wake`, or `wake-channel` where the repository already keeps one; a draft never merged), which
// the receiving coordinator's session subscribes to, so it arrives as a GitHub event. The comment is
// posted by an Actions job, never by a session: every session acts as the owner's own GitHub account,
// and a subscribed session never receives a comment its own account posted (K024). The receiver's
// harness-inbox job posts it, started by the `inbox` label; for a repository without that job (no kit,
// or a kit older than 0.22.0) the control repository's hands-inbox job posts it with the hands App
// (INBOX_HANDS_REPO, default <owner>/harness-hands). "Woke" is written on the request only after GitHub
// accepted that comment; otherwise one "Not delivered" note, a non-zero exit, and a resend or the
// receiver's own `pending` check picks it up. The job rule is enforced, not trusted: `wake` refuses to
// run outside GitHub Actions, and `deliver` refuses a token that is a person's account. With no channel, the job fires a routine
// (INBOX_ROUTINE_URL, INBOX_ROUTINE_TOKEN) if the project has one. Nothing ever asks a person.
//
// A request is an issue labelled `inbox`. Its body carries one hidden marker `<!-- inbox-id: … -->`
// and these lines, which only this tool edits: ID, Source, Outcome, Responsible coordinator,
// Covered by, State, Evidence, and beside State the optional Last step, Next step and Progress (K083),
// which a status page reads from the body alone. Replies and progress are comments on the issue; the sender reads the
// result there. GH_TOKEN (or the session's own GitHub access) reads and writes the issues.

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The done note's merge check (C13, K107): an exact copy of landed.mjs's, which test-inbox compares, since a host
// may fetch this file alone.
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

export const LABEL = 'inbox';
export const STATES = ['queued', 'working', 'blocked', 'done'];
const FIELDS = ['ID', 'Source', 'Outcome', 'Responsible coordinator', 'Covered by', 'State', 'Evidence', 'Last step', 'Next step', 'Progress'];
/** The lines kept beside State (K083), in the order they stand after it. */
export const STEP_FIELDS = ['Last step', 'Next step', 'Progress'];

/** The issue body for a new request. */
export function body(r) {
  for (const k of ['id', 'source', 'outcome', 'coordinator', 'coveredBy']) if (!r[k] || !String(r[k]).trim()) throw new Error(`--${k === 'coveredBy' ? 'covered-by' : k} is required`);
  if (!/^[\w.-]+(\/[\w.-]+)*$/.test(r.id)) throw new Error(`id "${r.id}" must be letters, digits, . _ - and / only`);
  const one = (s) => String(s).replace(/\s*\n\s*/g, ' ').trim();
  return [`<!-- inbox-id: ${r.id} -->`, 'A cross-project request (Harness Kit inbox, O14). Replies and progress go on this issue.', '',
    `- **ID:** ${r.id}`, `- **Source:** ${one(r.source)}`, `- **Outcome:** ${one(r.outcome)}`, `- **Responsible coordinator:** ${one(r.coordinator)}`,
    `- **Covered by:** ${one(r.coveredBy)}`, '- **State:** queued', '- **Evidence:** none yet', ''].join('\n');
}

/** The fields of a request body; null when the body is not one. */
export function parse(text) {
  const id = String(text || '').match(/<!-- inbox-id: ([^\s]+) -->/);
  if (!id) return null;
  const out = { id: id[1] };
  for (const f of FIELDS) {
    const m = text.match(new RegExp(`^- \\*\\*${f}:\\*\\* ?(.*)$`, 'm'));
    out[f] = m ? m[1].trim() : null;
  }
  return out;
}

/** The body with its State line set (K076): replaced, or added at the end of a request filed by hand. */
export function withState(text, value) {
  const b = String(text || '');
  const v = String(value).replace(/\s*\n\s*/g, ' ').trim();
  return /^- \*\*State:\*\*.*$/m.test(b) ? setField(b, 'State', v) : `${b.replace(/\s+$/, '')}\n\n- **State:** ${v}\n`;
}
/** What a request's State line says for a move: the word, and for blocked its reason (the owner's status page
 *  shows what a request waits on from this line), cut to one line of at most 160 characters. */
export const stateText = (to, note) => (to === 'blocked' && note ? `blocked: ${String(note).replace(/\s*\n\s*/g, ' ').trim().slice(0, 160)}` : to);

/** The step lines a `state` move writes (K083), from its options: { 'Last step', 'Next step', 'Progress' }, each only
 *  when given. Text is cut to one line of at most 160 characters (the last step's time comes after); the last step carries the time it was written;
 *  progress is "<done>/<total>", whole numbers with 0 <= done <= total and total >= 1. A given option that is
 *  empty, or that is the next flag (its value left out), is refused. */
export function stepLines({ lastStep, nextStep, progress } = {}, now = new Date()) {
  const line = (flag, v) => {
    const t = String(v ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim();
    if (!t || /^--[a-z]/.test(t)) throw new Error(`${flag} needs a value (one line)`);
    return Array.from(t).slice(0, 160).join('');   // by character, so an emoji is never split
  };
  const out = {};
  if (lastStep !== undefined) out['Last step'] = `${line('--last-step', lastStep)} (${now.toISOString().replace(/\.\d{3}Z$/, 'Z')})`;
  if (nextStep !== undefined) out['Next step'] = line('--next-step', nextStep);
  if (progress !== undefined) {
    const m = /^\s*(\d{1,6})\s*\/\s*(\d{1,6})\s*$/.exec(String(progress ?? ''));
    if (!m || Number(m[2]) < 1 || Number(m[1]) > Number(m[2])) throw new Error(`--progress must be <done>/<total>, whole numbers, done no more than total and total at least 1 (got "${progress ?? ''}")`);
    out.Progress = `${Number(m[1])} of ${Number(m[2])} done`;
  }
  return out;
}
/** The body with its step lines set (K083). Only the run of step lines standing directly after the State line is
 *  theirs: a line there is replaced in place, a missing one is added to that run in STEP_FIELDS order. A line of the
 *  same name anywhere else in the body (a card's own prose, a quoted example) is never touched. */
export function withSteps(text, steps) {
  const b = String(text || '');
  const st = /^- \*\*State:\*\*.*$/m.exec(b);
  if (!st) throw new Error('the request has no "State" line');
  const start = st.index + st[0].length, rest = b.slice(start);
  const run = /^(?:\r?\n- \*\*(?:Last step|Next step|Progress):\*\*[^\r\n]*)*/.exec(rest)[0];
  const lines = [...run.matchAll(/(\r?\n)- \*\*(Last step|Next step|Progress):\*\*[^\r\n]*/g)].map((m) => ({ eol: m[1], f: m[2], text: m[0] }));
  const eol = rest.startsWith('\r\n') ? '\r\n' : '\n';
  for (const f of STEP_FIELDS) {
    if (!(f in steps)) continue;
    const v = String(steps[f]).replace(/\s*[\r\n]+\s*/g, ' ').trim();
    const i = lines.findIndex((l) => l.f === f);
    // string concatenation, never a replacement pattern, so a "$" in the value is kept as written
    const line = { eol: i >= 0 ? lines[i].eol : eol, f };
    line.text = `${line.eol}- **${f}:** ${v}`;
    if (i >= 0) { lines[i] = line; continue; }
    let at = 0;
    lines.forEach((l, k) => { if (STEP_FIELDS.indexOf(l.f) < STEP_FIELDS.indexOf(f)) at = k + 1; });
    lines.splice(at, 0, line);
  }
  return b.slice(0, start) + lines.map((l) => l.text).join('') + rest.slice(run.length);
}

/** The body with one field replaced. */
export function setField(text, field, value) {
  const re = new RegExp(`^(- \\*\\*${field}:\\*\\*).*$`, 'm');
  if (!re.test(text)) throw new Error(`the request has no "${field}" line`);
  // a function, so a "$" in the value (a price, "$1") is kept as written, never read as a replacement pattern
  const v = String(value).replace(/\s*\n\s*/g, ' ').trim();
  return text.replace(re, (_, head) => `${head} ${v}`);
}

// --- GitHub ---------------------------------------------------------------------------------------
// A host fetches this file, ask.mjs and explain.mjs alone (by pin), without lib.mjs: these three are an
// exact copy of lib.mjs's GitHub client (test-inbox checks it), for this file and the two that import it.

/** One call. Never throws on an HTTP answer: `{ status, data, text }`, data the parsed JSON (null when
 *  the answer is empty, the text when it is not JSON, always the text with `raw`). No token, no header.
 *  A read (GET, HEAD) that meets GitHub's own hiccup, a 500, 502, 503 or 504 or no answer at all, is
 *  tried again: three tries in all, 2 s then 4 s apart (HARNESS_GH_RETRY_MS sets the step; the tests use
 *  0), each retry one line on stderr; the last answer stands, and no answer at the last try throws as
 *  before (K075). A write is sent once: a 502 does not say it did not land, and a second comment, label
 *  or merge is worse than a red run that the next run repeats.
 *  K118, GitHub's hourly limit: every account's tokens share one budget, so a read costs nothing when it can.
 *  A GET with a token keeps each answer's ETag (HARNESS_GH_CACHE, a folder; default one per user in the system's
 *  temp folder, only if that user owns it, outside Actions; none inside; `off` for none) and asks again with If-None-Match: GitHub's 304 costs none of
 *  the limit and the kept answer stands. A read refused by the secondary limit (403 or 429 that says so, or
 *  with retry-after) waits as GitHub asks, at most HARNESS_GH_WAIT_S (60) s, inside the same three tries. A
 *  used-up hourly limit is never tried again: one line names when it comes back. */
export async function ghCall(method, path, data, { agent = 'harness-kit', token, accept = 'application/vnd.github+json', raw = false } = {}) {
  const tries = method === 'GET' || method === 'HEAD' ? 3 : 1;
  const step = Number(process.env.HARNESS_GH_RETRY_MS ?? 2000);
  const url = `${process.env.GITHUB_API_URL || 'https://api.github.com'}${path}`;
  const fs = await import('node:fs');
  const os = await import('node:os');
  const dir = method === 'GET' && token && !path.startsWith('/rate_limit') ? (process.env.HARNESS_GH_CACHE ?? (process.env.GITHUB_ACTIONS ? 'off' : `${os.tmpdir()}/harness-gh-cache-${os.userInfo().uid}`)) : 'off';
  let kept = null, file = '';
  // a folder another user made, or anyone may write, is never trusted with an answer: read nothing from it, keep nothing in it
  const ours = (d) => { try { const o = fs.statSync(d); return typeof process.getuid !== 'function' || (o.uid === process.getuid() && !(o.mode & 0o022)); } catch { return true; } };
  if (dir && dir !== 'off' && ours(dir)) {
    file = `${dir}/${(await import('node:crypto')).createHash('sha256').update(`${token}\n${accept}\n${url}`).digest('hex')}.json`;
    try { kept = JSON.parse(fs.readFileSync(file, 'utf8')); if (!kept?.etag || !Number.isInteger(kept.status) || typeof kept.text !== 'string') kept = null; } catch { kept = null; }
  }
  for (let n = 1; ; n++) {
    let status, text, h = null;
    try {
      const r = await fetch(url, {
        method,
        headers: { accept, 'x-github-api-version': '2022-11-28', 'user-agent': agent,
          ...(token ? { authorization: `Bearer ${token}` } : {}), ...(data ? { 'content-type': 'application/json' } : {}),
          ...(kept?.etag ? { 'if-none-match': kept.etag } : {}) },
        body: data ? JSON.stringify(data) : undefined,
      });
      status = r.status;
      text = await r.text();
      h = r.headers;
    } catch (e) {
      if (n >= tries) throw e;
      status = `got no answer (${String(e.cause?.code || e.message).slice(0, 80)})`;
    }
    if (status === 304 && kept) { status = kept.status; text = kept.text; }
    else if (file && status === 200 && h?.get('etag')) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!ours(dir)) throw new Error('not ours');
        fs.writeFileSync(file, JSON.stringify({ etag: h.get('etag'), status, text }), { mode: 0o600 });
      } catch { /* a cache that cannot be written only costs a read */ }
    }
    const limited = (status === 403 || status === 429) && h && (h.get('retry-after') != null || /rate limit/i.test(text || ''));
    const usedUp = limited && h.get('x-ratelimit-remaining') === '0' && h.get('retry-after') == null;
    if (usedUp) {
      const back = new Date(Number(h.get('x-ratelimit-reset')) * 1000);
      console.error(`${agent}: ${method} ${path.split('?')[0]}: GitHub's hourly request limit for this account is used up until ${Number.isFinite(back.getTime()) ? back.toISOString().slice(11, 16) : 'its reset'} UTC; not tried again (K118)`);
    }
    if (typeof status === 'number' && (n >= tries || usedUp || !(limited || [500, 502, 503, 504].includes(status)))) {
      let json = text;
      if (!raw) { try { json = text ? JSON.parse(text) : null; } catch { /* not JSON: the text */ } }
      return { status, data: json, text };
    }
    const wait = Number(process.env.HARNESS_GH_WAIT_S ?? 60);
    const ms = limited ? Math.min(Number(h.get('retry-after')) || 60, Number.isFinite(wait) && wait >= 0 ? wait : 60) * 1000
      : (Number.isFinite(step) && step >= 0 ? step : 2000) * n;
    console.error(`${agent}: ${method} ${path.split('?')[0]} ${typeof status === 'number' ? `answered ${status}` : status}, ${limited ? 'GitHub\'s secondary rate limit' : 'a GitHub hiccup'}; trying again in ${ms / 1000} s (try ${n + 1} of ${tries})`);
    await new Promise((done) => setTimeout(done, ms));
  }
}

/** A tool's client, `(method, path, data, { accept, raw })`: the data of a 2xx answer. Any other answer
 *  throws an Error with `status` that names the method, the path without its query and the status, with
 *  the answer's first 300 characters and the tool's `hint(status, path)`. The token is read at each call. */
export const ghClient = (agent, { token = () => process.env.GH_TOKEN, hint = () => '' } = {}) => async (method, path, data, opts = {}) => {
  const r = await ghCall(method, path, data, { ...opts, agent, token: token() });
  if (r.status < 200 || r.status > 299) {
    const e = new Error(`${method} ${path.split('?')[0]} answered ${r.status}: ${r.text.slice(0, 300)}${hint(r.status, path)}`);
    e.status = r.status;
    throw e;
  }
  return r.data;
};

/** Every item of a listing, 100 a page, at most `max` pages: `{ items, cut }`, cut when the last page read
 *  was full (there may be more). `key` names the list inside an object answer. An answer that is not a
 *  list throws: a check never passes on a page it could not read. */
export async function ghPages(call, path, { max = 10, key } = {}) {
  const items = [];
  for (let page = 1; page <= max; page++) {
    const got = await call('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const l = key ? got?.[key] : got;
    if (!Array.isArray(l)) throw new Error(`GET ${path.split('?')[0]} answered no list${key ? ` in "${key}"` : ''}`);
    items.push(...l);
    if (l.length < 100) return { items, cut: false };
  }
  return { items, cut: true };
}

const api = ghClient('harness-inbox', { hint: (status, path) => (status === 401 || status === 403 ? accessHint(path) : '') });

/** What to do when GitHub refuses the token: in a cloud session the proxy lends credentials only for
 *  repositories attached to the session, and GH_TOKEN there is not a working token. */
export function accessHint(path) {
  const repo = (String(path).match(/^\/repos\/([\w.-]+\/[\w.-]+)/) || [])[1] || 'the repository';
  return `. The session's GitHub access does not reach ${repo}: in a cloud session attach it first (add_repo ${repo} with access "push"), then run the same command again; elsewhere set GH_TOKEN to a token that can write its issues`;
}

/** Who may file a request: a person with write access or an App, never a stranger on a public
 *  repository (roadmap #125 A5). An issue form can set the `inbox` label for anyone. */
export const TRUSTED = ['OWNER', 'MEMBER', 'COLLABORATOR'];
export const trusted = (i) => TRUSTED.includes(i?.author_association) || i?.user?.type === 'Bot';

/** K120: the fields of a request filed by hand (the `inbox` label, no inbox-id): its State line, or
 *  `queued` when it has none, and a name made of its number, so nothing is ever its duplicate. */
export function handFields(i) {
  const line = (n) => (String(i.body || '').match(new RegExp(`^- \\*\\*${n}:\\*\\* *(.*?)\\r?$`, 'm')) || [])[1]?.trim();
  return { id: `#${i.number} (filed by hand)`, State: line('State') || 'queued', Outcome: line('Outcome') || String(i.title || ''), 'Responsible coordinator': line('Responsible coordinator') };
}

/** The request an issue is, as { number, state, url, fields, hand }, or null: an `inbox` issue by a trusted author. */
export function requestOf(i) {
  if (i.pull_request || !trusted(i) || !(i.labels || []).some((l) => (l.name ?? l) === LABEL)) return null;
  const f = parse(i.body);
  return { number: i.number, state: i.state, url: i.html_url, fields: f || handFields(i), hand: !f };
}

/** Every inbox request of the repository, open and closed, filed by a trusted author (requestOf). */
export async function requests(repo) {
  const { items } = await ghPages(api, `/repos/${repo}/issues?labels=${LABEL}&state=all`, { max: 50 });
  return items.map(requestOf).filter(Boolean);
}

/** The first issue filed for each ID; later ones for the same ID are duplicates and never count. */
export function canonical(list) {
  const first = new Map();
  for (const r of [...list].sort((a, b) => a.number - b.number)) if (!first.has(r.fields.id)) first.set(r.fields.id, r);
  return [...first.values()];
}

export const WAKE_BRANCH = 'inbox-wake';
export const WAKE_BRANCHES = [WAKE_BRANCH, 'wake-channel'];   // the second: a repository's existing general wake channel
export const WOKE_MARK = '<!-- inbox-woke -->';
export const UNDELIVERED_MARK = '<!-- inbox-wake-undelivered -->';
export const REWAKE_MARK = '<!-- inbox-rewake -->';   // `send --again`: the request may be woken once more
export const RECEIVER_WAKES = '0.22.0';               // the first kit whose harness-inbox job posts the wake
export const WAKE_LABEL = 'wake';                      // K033/K036: the wake for an event-fired coordinator
export const STATE_LABEL = 'coordinator-state';        // wake.md: the STATE issue the wake job opened
export const STATE_MARK = '<!-- coordinator-state -->';
export const PAUSED_LABEL = 'wake-paused';

/** Does the repository wake its coordinator by label (kit K033)? Yes when its STATE issue exists:
 *  labelled coordinator-state, carrying the marker, opened by github-actions[bot] (an issue a person
 *  opened never counts). Returns null, or { state, paused }. A failed lookup throws. */
export async function labelWakes(call, repo) {
  const l = await call('GET', `/repos/${repo}/issues?labels=${STATE_LABEL}&state=all&per_page=20`);
  const st = (l || []).find((i) => !i.pull_request && i.user?.login === 'github-actions[bot]' && i.user?.type === 'Bot' && String(i.body || '').includes(STATE_MARK));
  return st ? { state: st.number, paused: (st.labels || []).some((x) => (x.name ?? x) === PAUSED_LABEL) } : null;
}

/** Where the request's wake stands, from its comments (oldest first): woken since the last --again? */
export function wakeState(notes) {
  const last = (m) => notes.reduce((at, b, i) => (String(b).startsWith(m) ? i : at), -1);
  const again = last(REWAKE_MARK);
  return { woken: last(WOKE_MARK) > again, undelivered: last(UNDELIVERED_MARK) > again };
}

async function comments(call, repo, n) {
  return (await ghPages(call, `/repos/${repo}/issues/${n}/comments`, { max: 50 })).items.map((c) => String(c.body));
}

/** Wake the receiving coordinator for one queued request, through the wake-channel pull request.
 *  Returns { delivered, where | why, already }. `call` is the GitHub API (injected by the tests). */
export async function deliver(call, repo, r) {
  const notes = await comments(call, repo, r.number);
  const st = wakeState(notes);
  if (st.woken) return { delivered: true, already: true };
  let lw = null, why, pr = null;
  // fails closed: an unreadable STATE lookup never falls back to the channel (it could route around a pause)
  try { lw = await labelWakes(call, repo); } catch (e) { why = `could not read whether ${repo} wakes by label (${e.message.slice(0, 120)})`; }
  if (lw) return deliverByLabel(call, repo, r, lw);
  if (why) {
    await call('POST', `/repos/${repo}/issues/${r.number}/comments`, { body: `${UNDELIVERED_MARK}\nNot delivered to the receiving coordinator: ${why}. Nothing is lost: the request stays queued, and the next send or the coordinator's own inbox check picks it up.` }).catch(() => {});
    return { delivered: false, why };
  }
  try { pr = await findChannel(call, repo); } catch (e) { why = `could not look for the wake channel (${e.message.slice(0, 120)})`; }
  if (!pr && !why) why = `no open ${WAKE_BRANCH} pull request in ${repo}`;
  // K024: a wake posted as a person's account never reaches that person's subscribed sessions. Actions
  // and App tokens cannot read /user (403); a token that can and is a User is refused before posting,
  // and so is one whose owner cannot be confirmed (fails closed).
  const me = pr ? await tokenOwner(call) : null;
  if (me?.user) { why = `this token is ${me.user}'s own account, whose wake no session receives; only the wake job (harness-inbox or hands-inbox) posts it`; pr = null; }
  else if (me && !me.app) { why = `could not confirm the token is an App's or Actions' (${me.why}), so no wake is posted under a person's account`; pr = null; }
  if (pr) {
    let c = null;
    try { c = await call('POST', `/repos/${repo}/issues/${pr.number}/comments`, { body: `Inbox wake (O14) for the ${r.fields['Responsible coordinator'] || 'receiving coordinator'}: request ${r.fields.id} is queued: ${r.url}\nRun the inbox skill (pick up queued requests); this comment needs no reply.` }); }
    catch (e) { why = `the wake comment was refused (${e.message.slice(0, 120)})`; }
    if (c && !c.id) why = 'GitHub did not return the wake comment';
    if (c?.id) {
      // delivered: the record below is best effort, and its failure never turns a delivery into a resend
      await call('POST', `/repos/${repo}/issues/${r.number}/comments`, { body: `${WOKE_MARK}\nWoke the receiving coordinator (delivered on #${pr.number}).` }).catch(() => {});
      return { delivered: true, where: `#${pr.number}` };
    }
  }
  {
    // one answer per wake attempt: the sender waits for it on the request (best effort)
    await call('POST', `/repos/${repo}/issues/${r.number}/comments`, { body: `${UNDELIVERED_MARK}\nNot delivered to the receiving coordinator: ${why}. Nothing is lost: the request stays queued, and the next send or the coordinator's own inbox check picks it up.` }).catch(() => {});
  }
  return { delivered: false, why };
}

/** K036: wake an event-fired coordinator by setting `wake` on the request itself. Set again (removed
 *  first) when it is already there, so GitHub sends a new labeled event. `session` (K121): `send` runs
 *  with a person's token, whose label starts the wake job as the hands App's does; the wake job's own
 *  `wake` command still refuses one. */
async function deliverByLabel(call, repo, r, lw, { session } = {}) {
  let why = null;
  // the receiver's own job (its GITHUB_TOKEN) never sets the label, whatever path reaches here: that
  // label would start no workflow, and its "Woke" would stop hands-inbox from setting one that does
  // (K120: except for a request filed by hand, where no `send` set the label: see below)
  const own = process.env.INBOX_OWN_TOKEN === 'true';
  if (own && !r.hand) return { delivered: false, why: `${repo} wakes its coordinator by label; only \`send\` or the control repository's hands-inbox job sets it` };
  const me = session ? { app: true } : await tokenOwner(call);
  if (me.user) why = `this token is ${me.user}'s own account; only \`send\` or the wake job (hands-inbox) sets the wake label`;
  else if (!me.app) why = `could not confirm the token is an App's or Actions' (${me.why}), so no wake label is set under a person's account`;
  if (!why) {
    try {
      const i = await call('GET', `/repos/${repo}/issues/${r.number}`);
      if ((i.labels || []).some((x) => (x.name ?? x) === 'wake-stopped')) throw new Error(`#${r.number} carries wake-stopped, which only a person lifts`);
      if ((i.labels || []).some((x) => (x.name ?? x) === WAKE_LABEL)) await call('DELETE', `/repos/${repo}/issues/${r.number}/labels/${WAKE_LABEL}`);
      const got = await call('POST', `/repos/${repo}/issues/${r.number}/labels`, { labels: [WAKE_LABEL] });
      if (!(got || []).some((x) => (x.name ?? x) === WAKE_LABEL)) why = 'GitHub did not confirm the wake label';
    } catch (e) { why = /wake-stopped/.test(e.message) ? e.message : `the wake label was refused (${e.message.slice(0, 120)})`; }
  }
  // K120: the label is on, so the wake is queued whatever happens next; this starts the job that reads it.
  // `via: inbox` makes that job treat it as the label event, never as a start by hand, which lifts a pause.
  if (!why && own && !lw.paused) {
    try {
      const { default_branch: ref } = await call('GET', `/repos/${repo}`);
      await call('POST', `/repos/${repo}/actions/workflows/harness-wake.yml/dispatches`, { ref, inputs: { issue: String(r.number), via: 'inbox' } });
    } catch (e) { why = `the \`${WAKE_LABEL}\` label is set, but harness-wake.yml could not be started (${e.message.slice(0, 120)}); the end of the next run, or the daily backstop, reads the label`; }
  }
  if (!why && lw.paused) why = `wakes are paused in ${repo} (${PAUSED_LABEL} on #${lw.state}); the wake label is set and waits until a person starts a run by hand`;
  if (!why) {
    await call('POST', `/repos/${repo}/issues/${r.number}/comments`, { body: `${WOKE_MARK}\nWoke the receiving coordinator (label \`${WAKE_LABEL}\` set on this request; the wake job starts a run, or queues it behind the one running; receipts on #${lw.state}).` }).catch(() => {});
    return { delivered: true, where: `the \`${WAKE_LABEL}\` label on #${r.number}` };
  }
  await call('POST', `/repos/${repo}/issues/${r.number}/comments`, { body: `${UNDELIVERED_MARK}\nNot delivered to the receiving coordinator: ${why}. Nothing is lost: the request stays queued, and the next send or the coordinator's own inbox check picks it up.` }).catch(() => {});
  return { delivered: false, why };
}

/** Whose token is this? A person's token reads its own account on GET /user; an App installation
 *  token (the hands App, or Actions' GITHUB_TOKEN) is refused there as an integration.
 *  Returns { app: true } or { user: login } or { why }. */
export async function tokenOwner(call) {
  try {
    const u = await call('GET', '/user');
    if (u?.type === 'Bot') return { app: true };
    return u?.login ? { user: u.login } : { why: 'GET /user named no account' };
  } catch (e) {
    if (/answered 403/.test(e.message) && /integration/i.test(e.message)) return { app: true };
    return { why: e.message.slice(0, 120) };
  }
}

/** The open wake-channel pull request of the repository, or null. */
export async function findChannel(call, repo) {
  const [owner] = repo.split('/');
  for (const b of WAKE_BRANCHES) {
    const prs = await call('GET', `/repos/${repo}/pulls?state=open&head=${owner}:${b}&per_page=1`);
    if (prs.length) return prs[0];
  }
  return null;
}

const queued = (r) => r.state === 'open' && r.fields.State === 'queued';
const pause = (ms) => new Promise((d) => setTimeout(d, ms));

/** Open the wake channel: branch `inbox-wake` off the default branch with one note, and a draft pull
 *  request from it that is never merged. Its only use is to carry wake comments. */
export async function openChannel(call, repo) {
  const r = await call('GET', `/repos/${repo}`);
  const base = r.default_branch;
  const head = await call('GET', `/repos/${repo}/git/ref/heads/${base}`);
  try { await call('POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${WAKE_BRANCH}`, sha: head.object.sha }); }
  catch (e) {
    if (/ 422:/.test(e.message)) { /* the branch is already there */ }
    else throw new Error(`could not make the ${WAKE_BRANCH} branch through the API (${e.message.slice(0, 80)}); report that refused call in Found (C14); if it was a proxy refusal, not a bad token or a missing repo, push it with git instead (git push origin ${base}:refs/heads/${WAKE_BRANCH}), then run channel --open again`);
  }
  const path = '.github/INBOX_WAKE.md';
  const note = '# Inbox wake channel\n\nThis branch and its draft pull request are never merged. Each comment on the pull request\nwakes this repository\'s coordinator for a queued inbox request (Harness Kit inbox, O14, K018).\nThe coordinator subscribes to the pull request at the start of every session.\n';
  let have = null;
  try { have = await call('GET', `/repos/${repo}/contents/${path}?ref=${WAKE_BRANCH}`); } catch { /* not there yet */ }
  if (!have) await call('PUT', `/repos/${repo}/contents/${path}`, { message: 'Inbox wake channel (never merged) [skip ci]', content: Buffer.from(note).toString('base64'), branch: WAKE_BRANCH });
  return call('POST', `/repos/${repo}/pulls`, { title: 'Inbox wake channel (never merge)', head: WAKE_BRANCH, base, draft: true,
    body: 'Never merge this pull request. A comment on it wakes this repository\'s coordinator for a queued inbox request (Harness Kit inbox, O14, K018); the coordinator subscribes to it at the start of every session. It carries one note and no code.' });
}

const newer = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return true; };

/** Does the receiving repository's own harness-inbox job post the wake (kit 0.22.0 or later)? */
export async function receiverWakes(call, repo) {
  try {
    const v = await call('GET', `/repos/${repo}/contents/.harness/VERSION`);
    return newer(Buffer.from(String(v.content || ''), 'base64').toString().trim() || '0', RECEIVER_WAKES);
  } catch { return false; }
}

/** Start the wake job for one request: the receiver's own job through the `inbox` label (a label set
 *  again is a new event), or the control repository's hands-inbox job (always, for a receiver that
 *  wakes by label). Returns where it started. */
export async function startWake(call, repo, n, { fresh } = {}) {
  // K036: a label set with the receiver's own GITHUB_TOKEN starts no workflow, so an event-fired
  // receiver is always woken through the hands App, whatever its kit
  const byLabel = await labelWakes(call, repo).catch(() => null);
  if (!byLabel && await receiverWakes(call, repo)) {
    if (!fresh) {
      await call('DELETE', `/repos/${repo}/issues/${n}/labels/${LABEL}`).catch(() => {});
      await call('POST', `/repos/${repo}/issues/${n}/labels`, { labels: [LABEL] });
    }
    return `${repo} harness-inbox`;
  }
  const hands = process.env.INBOX_HANDS_REPO || `${repo.split('/')[0]}/harness-hands`;
  await call('POST', `/repos/${hands}/actions/workflows/hands-inbox.yml/dispatches`, { ref: 'main', inputs: { repo, issue: String(n) } });
  return `${hands} hands-inbox`;
}

/** Wait for the wake job's answer on the request ("Woke" or "Not delivered"). */
async function awaitWake(call, repo, n, job, from) {
  const wait = Number(process.env.INBOX_WAIT_MS ?? 180000), step = Number(process.env.INBOX_POLL_MS ?? 10000);
  for (let t = 0; ; t += step) {
    const notes = (await comments(call, repo, n)).slice(from);   // only the answer to this attempt
    const st = wakeState(notes);
    if (st.woken) return { delivered: true, where: `${notes.findLast((x) => x.startsWith(WOKE_MARK)).includes(`label \`${WAKE_LABEL}\``) ? `the \`${WAKE_LABEL}\` label` : 'the wake channel'}, by ${job}` };
    if (st.undelivered) return { delivered: false, why: ((notes.findLast((b) => b.startsWith(UNDELIVERED_MARK)) || '').match(/coordinator: (.*)\. Nothing is lost/s) || [])[1] || 'the wake job could not deliver' };
    if (t >= wait) return { delivered: false, why: `${job} has not answered on the request after ${Math.round(wait / 1000)} s; it may still run: read the request for "Woke", and resend to try again` };
    await pause(step);
  }
}

/** File-side wake for `send`: mark --again, start the job, wait for its answer. */
async function wakeFromSend(repo, r, { fresh, again }) {
  const before = await comments(api, repo, r.number);
  if (!again && wakeState(before).woken) return { delivered: true, already: true };
  if (again) await api('POST', `/repos/${repo}/issues/${r.number}/comments`, { body: `${REWAKE_MARK}\nWaking the receiving coordinator again: the request is still queued.` });
  // K121: a receiver that wakes by label needs no hosted job when this token is a person's (a session's).
  // Anything unclear (an unreadable STATE, another kind of token) goes the old way, whose job decides.
  const lw = await labelWakes(api, repo).catch(() => null);
  if (lw && (await tokenOwner(api)).user) return deliverByLabel(api, repo, r, lw, { session: true });
  let job;
  try { job = await startWake(api, repo, r.number, { fresh }); }
  catch (e) { return { delivered: false, why: `the wake job could not start (${e.message.slice(0, 160)})` }; }
  return awaitWake(api, repo, r.number, job, fresh ? 0 : before.length);   // a new issue: a fast job may answer first
}

// --- commands -------------------------------------------------------------------------------------
/** Print a wake result; an undelivered wake ends the command non-zero (the request itself is safe). */
function report(w) {
  if (w.already) console.log('inbox: the receiving coordinator was already woken for this request');
  else if (w.delivered) console.log(`inbox: woke the receiving coordinator (delivered on ${w.where})`);
  else { console.log(`inbox: NOT delivered: ${w.why}`); process.exitCode = 3; }
}

/** K056: the line that follows a hand-over. The session that just sent or finished a request runs it in
 *  the same turn, so the project that now has work (or its answer) starts without anyone relaying. */
export const handoffLine = (to, issue, from) => `inbox: next, in this same turn (K056, wake.md "Hand-off between projects"): node .harness/tools/wake.mjs handoff --repo ${to}${issue ? ` --issue ${issue}` : ''}${from ? ` --from ${from}` : ''}`;
/** The repository and item a request came from, out of its Source line: where its answer is waited on. */
export function sourceOf(source) {
  const m = /github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)/.exec(String(source || ''));
  return m ? { repo: m[1], issue: Number(m[2]) } : null;
}

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

/** Node's fetch ignores HTTPS_PROXY unless NODE_USE_ENV_PROXY is set when Node starts, so in a session behind a
 *  proxy every call would miss it (a 401 or an unauthenticated limit). A command that finds a proxy and not the
 *  switch starts itself again with it, same arguments, and ends with that run's exit code (K122). Not in Actions. */
export function viaProxy(env = process.env) {
  if (env.NODE_USE_ENV_PROXY || env.GITHUB_ACTIONS || !(env.HTTPS_PROXY || env.https_proxy) || Number(process.versions.node.split('.')[0]) < 22) return;
  const r = spawnSync(process.execPath, ['--disable-warning=UNDICI-EHPA', ...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...env, NODE_USE_ENV_PROXY: '1' } });
  process.exit(r.status ?? 1);
}

async function main() {
  const [cmd] = argv;
  const repo = opt('--repo');
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('--repo owner/name is required');
  if (cmd === 'send') {
    const r = { id: opt('--id'), source: opt('--source'), outcome: opt('--outcome'), coordinator: opt('--coordinator'), coveredBy: opt('--covered-by') };
    const text = body(r); // validates before any read
    const have = canonical(await requests(repo)).find((x) => x.fields.id === r.id);
    if (have) {
      console.log(`inbox: ${r.id} is already ${have.url} (${have.state}, ${have.fields.State}); nothing filed`);
      if (queued(have)) { report(await wakeFromSend(repo, have, { again: argv.includes('--again') })); console.log(handoffLine(repo, have.number)); }
      return;
    }
    const i = await api('POST', `/repos/${repo}/issues`, { title: opt('--title') || r.outcome.slice(0, 80), body: text, labels: [LABEL] });
    // GitHub's label listing lags a new issue by seconds, so two quick sends can both file. Look again
    // after filing: if an earlier issue carries the same ID, this one closes as its duplicate.
    for (let t = 0; t < 3; t++) {
      await pause(Number(process.env.INBOX_RECHECK_MS ?? 3000));
      const first = canonical(await requests(repo)).find((x) => x.fields.id === r.id);
      if (first && first.number < i.number) {
        await api('POST', `/repos/${repo}/issues/${i.number}/comments`, { body: `Duplicate of #${first.number} (same inbox ID ${r.id}).` });
        await api('PATCH', `/repos/${repo}/issues/${i.number}`, { state: 'closed', state_reason: 'duplicate' });
        console.log(`inbox: ${r.id} is already ${first.url}; the copy just filed (#${i.number}) is closed as its duplicate`);
        return;
      }
      if (first) break;
    }
    console.log(`inbox: filed ${r.id} as ${i.html_url}`);
    report(await wakeFromSend(repo, { number: i.number, url: i.html_url, fields: parse(text) }, { fresh: true }));
    console.log(handoffLine(repo, i.number));
    return;
  }
  if (cmd === 'pending') {
    console.log(JSON.stringify(canonical(await requests(repo)).filter(queued).map((x) => ({ number: x.number, url: x.url, id: x.fields.id, outcome: x.fields.Outcome }))));
    return;
  }
  if (cmd === 'state') {
    const to = opt('--to'), note = opt('--note'), id = opt('--id');
    let n = Number(opt('--issue'));
    if (!STATES.includes(to) || to === 'queued') throw new Error(`--to must be working, blocked or done`);
    if ((to === 'done' || to === 'blocked') && !note) throw new Error(`--to ${to} needs --note (${to === 'done' ? 'the completion evidence' : 'the reason'})`);
    // K107: a done note that reports a merge says what landed, or says it was not checked
    if (to === 'done' && claimProblem(note)) throw new Error(`--note: ${claimProblem(note)}`);
    // K083: validated before any read, so a bad option writes nothing
    const given = (flag) => (argv.includes(flag) ? (opt(flag) ?? '') : undefined);
    const steps = stepLines({ lastStep: given('--last-step'), nextStep: given('--next-step'), progress: given('--progress') });
    // K122: --id names the request too; alone it finds the issue, beside --issue the two must agree
    if (argv.includes('--id')) {
      const named = canonical(await requests(repo)).find((x) => x.fields.id === id);
      if (!named) throw new Error(`no request with the ID ${id} in ${repo}; nothing written`);
      if (argv.includes('--issue') && named.number !== n) throw new Error(`--id ${id} is #${named.number}, not #${n}; nothing written`);
      n = named.number;
    }
    if (!Number.isInteger(n) || n < 1) throw new Error('--issue <n> or --id <id> names the request');
    const i = await api('GET', `/repos/${repo}/issues/${n}`);
    // a request filed by hand (the label, no inbox-id) is a request too: its State line is added (K076)
    const hand = !i.pull_request && (i.labels || []).some((l) => (l.name ?? l) === LABEL) && trusted(i);
    const f = parse(i.body) || (hand ? { id: 'the request filed by hand', Source: null } : null);
    if (!f) throw new Error(`#${n} is not an inbox request (no inbox-id, and no \`${LABEL}\` label from a trusted author)`);
    let text = withSteps(withState(i.body, stateText(to, note)), steps);
    if (to === 'done') text = /^- \*\*Evidence:\*\*/m.test(text) ? setField(text, 'Evidence', note) : `${text.replace(/\s+$/, '')}\n- **Evidence:** ${String(note).replace(/\s*\n\s*/g, ' ').trim()}\n`;
    await api('PATCH', `/repos/${repo}/issues/${n}`, { body: text, ...(to === 'done' ? { state: 'closed', state_reason: 'completed' } : {}) });
    const stepText = Object.entries(steps).map(([k, v]) => `\n- ${k}: ${v}`).join('');
    await api('POST', `/repos/${repo}/issues/${n}/comments`, { body: `**${to}**${note ? `: ${note}` : ''}${stepText}` });
    console.log(`inbox: ${f.id} (#${n}) is ${to}`);
    // the sender waits on a finished or blocked request: its project starts now, not at its next morning
    const src = to === 'working' ? null : sourceOf(f.Source);
    if (src && src.repo.toLowerCase() !== repo.toLowerCase()) console.log(handoffLine(src.repo, src.issue, repo));
    return;
  }
  if (cmd === 'wake') {
    // Only a job posts a wake (K024): run anywhere else, its comment would carry the session's own
    // account, which no subscribed session ever receives.
    if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('wake runs only in GitHub Actions (harness-inbox.yml, or hands-inbox.yml in the control repository); from a session, use `send`, which starts that job');
    const n = Number(opt('--issue'));
    // The issue itself, read directly: the label listing lags a new issue by seconds, and this job
    // starts the moment the issue is filed. The listing only says whether an earlier issue has its ID.
    const i = await api('GET', `/repos/${repo}/issues/${n}`);
    // K120: a request filed by hand (no inbox-id) counts too; it has no ID, so it is nobody's duplicate
    const mine = requestOf(i);
    const first = mine && !mine.hand && canonical(await requests(repo)).find((x) => x.fields.id === mine.fields.id);
    // only a queued request wakes anyone: a request already picked up or done never re-runs the AI
    if (!mine || !queued(mine) || (first && first.number < n)) { console.log(`inbox: #${n} is not a queued request; nobody woken`); return; }
    // K036: an event-fired receiver is woken by the `wake` label, which a session's `send` (K121) or the
    // hands App sets; the receiver's own job (its GITHUB_TOKEN) stands aside, since a label it set would
    // start nothing, unless the request was filed by hand, with no `send` behind it (K120).
    let lw = null;
    try { lw = await labelWakes(api, repo); } catch { report(await deliver(api, repo, mine)); return; }   // deliver fails closed and says why
    if (lw && !mine.hand && process.env.INBOX_OWN_TOKEN === 'true') { console.log(`inbox: ${repo} wakes its coordinator by label; \`send\` or the control repository's hands-inbox job sets it (a label this job's own token set would start nothing)`); return; }
    if (lw) { report(await deliver(api, repo, mine)); return; }
    // This job posts the wake: its author is a bot, which a subscribed session receives (K024).
    // A lookup this token may not make counts as no channel.
    const channel = await findChannel(api, repo).catch(() => null);
    if (channel || !process.env.INBOX_ROUTINE_URL) { report(await deliver(api, repo, mine)); return; }
    const url = process.env.INBOX_ROUTINE_URL, token = process.env.INBOX_ROUTINE_TOKEN;
    if (!url || !token) throw new Error('pickup is not wired: open the inbox-wake channel, or set the INBOX_ROUTINE_URL and INBOX_ROUTINE_TOKEN secrets (.harness/inbox.md)');
    const base = (process.env.INBOX_FIRE_BASE || 'https://api.anthropic.com').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!new RegExp(`^${base}/v1/claude_code/routines/trig_[A-Za-z0-9]+/fire$`).test(url)) throw new Error('INBOX_ROUTINE_URL is not a routine fire URL');
    const r = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ text: `Inbox request ${mine.fields.id} is queued: ${mine.url}` }),
    });
    if (!r.ok) throw new Error(`the routine did not start: ${r.status}`);
    console.log(`inbox: fired the receiving coordinator's routine for ${mine.fields.id} (#${n}); a routine fire does not confirm the session ran`);
    return;
  }
  if (cmd === 'channel') {
    let prs = [await findChannel(api, repo)].filter(Boolean);
    if (!prs.length && argv.includes('--open')) prs = [await openChannel(api, repo)];
    if (!prs.length) { console.log(`inbox: no open ${WAKE_BRANCHES.join(' or ')} pull request in ${repo}: nobody can be woken (.harness/inbox.md "Pickup")`); process.exitCode = 3; return; }
    console.log(`inbox: the wake channel is ${prs[0].html_url}${prs[0].draft ? '' : ' (not a draft: make it one, it must never merge)'}; the coordinator subscribes to it at the start of every session`);
    return;
  }
  throw new Error('usage: inbox.mjs send|pending|state|wake|channel  (see the header of this file)');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  viaProxy();
  main().catch((e) => { console.error(`inbox: ${e.message}`); process.exit(1); });
}
