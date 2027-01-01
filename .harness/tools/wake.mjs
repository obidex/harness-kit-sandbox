#!/usr/bin/env node
// wake — disposable, event-fired coordinator runs (K033, .harness/wake.md). No dependencies.
//
//   node .harness/tools/wake.mjs fire --repo owner/name --event <labeled|unlabeled|schedule|workflow_dispatch>
//        [--issue <n>] [--label <name>]
//                                         in Actions only (harness-wake.yml): decide whether this event
//                                         starts a fresh coordinator run, and if so fire the project's
//                                         scheduled task (WAKE_ROUTINE_URL, WAKE_ROUTINE_TOKEN) and post
//                                         the run's session link as the receipt; with WAKE_START=label
//                                         (K057) it calls nothing outside GitHub: the claim label it
//                                         sets is the start, and the task listens for that label
//   node .harness/tools/wake.mjs started --repo owner/name
//                                         for a run that a label started (K057): prints `WAKE-START: OK`
//                                         only when the job itself signalled this start (its receipt, the
//                                         claim on the STATE issue) and no run took it yet; OK writes one
//                                         "Run started" comment that spends the start (needs a token that
//                                         may comment); else `WAKE-START: REFUSED` and exit 4
//   node .harness/tools/wake.mjs status --repo owner/name
//                                         the state the next decision reads (JSON; reads only)
//   node .harness/tools/wake.mjs handoff --repo owner/name [--issue <n>] [--from owner/name] [--task <trig id>] [--dry]
//                                         in a session (K056, wake.md "Hand-off between projects"): the
//                                         sender finished something that repository's project waits on.
//                                         The same decision as the job's, read from that repository; its
//                                         last line is what the session obeys:
//                                           HANDOFF: START <trig id> …   the claim and the receipt are
//                                             written: call fire_trigger once with that id
//                                           HANDOFF: QUEUED …            no start now (a run is on, a cap, a
//                                             stop): the `wake` label is on the issue and waits
//                                         --task names the receiver's run task only while that repository
//                                         names none itself (.github/wake.json); its own file always wins
//                                           HANDOFF: NOTHING …           nothing there to start or to queue
//                                           HANDOFF: DRY …               --dry: what it would do; start nothing
//   node .harness/tools/wake.mjs handoff --repo owner/name [--issue <n>] --failed <why>
//                                         the fire_trigger call after a START failed (same --issue, within
//                                         30 minutes of that START): releases the claim,
//                                         marks the start failed and leaves the `wake` label on the issue
//   node .harness/tools/wake.mjs ended --repo owner/name [--keep <n>] [--next <n>[,<m>]] [--feed <file> | --feed-git <clone>] [--chain]
//                                         the run's last step (K100): posts "Run ended" on the STATE issue;
//                                         the job (issue_comment) then releases the claim itself and starts
//                                         the next queued wake. For a run whose own label removal is refused.
//                                         K111: the wake that started this run is spent: the job takes
//                                         `wake` off that issue unless it was set again after the start, or
//                                         --keep names it (the run asks for one more run on the same issue)
//                                         --next (run end names the next item): the run puts `wake` on its
//                                         next ranked item(s) first, and the job starts that one next
//                                         (K118: the usage guard holds it near a limit; --feed or --feed-git adds
//                                         the status feed's allowances and runners to GitHub's budget)
//                                           WAKE-END: OK …       recorded;  WAKE-END: REFUSED …  not recorded
//                                         --chain (K127): then the chain below, in the same call; WAKE-NEXT is the last line
//   node .harness/tools/wake.mjs gate --repo owner/name [--inbox-repos owner/name[,…]] [--dry]
//                                         K127, one start path: the first step of every run of a project whose run task
//                                         has its own clock. Its last line is what the run obeys:
//                                           WAKE-GATE: START …    go on as the run (it wrote "Run started", which spends the ask)
//                                           WAKE-GATE: NOTHING …  a run is on, the cap is reached, or nothing asked: write nothing, end
//                                           WAKE-GATE: OFF …      wakes are paused (`wake-paused`): write nothing, end
//                                           WAKE-GATE: FAILED …   a read failed (exit 1): tell the coordinator, end
//                                         --inbox-repos adds repositories whose queued inbox requests count (the --repo always does)
//   node .harness/tools/wake.mjs next --repo owner/name [--dry]
//                                         K127: after the run's "Run ended", the job's own decision on it (decide, `ended`), taken
//                                         by the run itself; on START it writes a hand-off receipt marked `chain`:
//                                           WAKE-NEXT: START <trig id> …  call fire_trigger once with that id and no text
//                                           WAKE-NEXT: NOTHING …          nothing to chain, a cap or a stop: end
//                                           WAKE-NEXT: FAILED …           a read failed (exit 1)
//
// The contract (.harness/wake.md):
// - A wake is the label `wake` on an issue or pull request, never a comment. Anyone with triage on the
//   repository may set it: a person, a job, or a coordinator run that hands work to the next one.
// - One run at a time: the claim label `coordinator-running`. This job sets it on the STATE issue
//   before firing; the run removes it as its last step. A claim on any open issue counts, so replacing
//   the STATE issue never makes room for a second run. Its removal is an event: if issues still carry
//   `wake`, the next run starts. A claim older than CLAIM_TTL_H hours is a run that died, and is cleared;
//   for a hand-off, so is a label start's claim that no run took within START_WINDOW_MIN (K095).
// - The STATE issue: opened by this job (github-actions[bot]) with the label `coordinator-state` and
//   the marker <!-- coordinator-state -->. Its body is the run's state; each run reads it first and
//   writes it last. It holds no count: nothing about it can reset a cap.
// - Caps: every attempt is a receipt comment by github-actions[bot] (or, for a hand-off, K056, by an
//   account that may write to the repository), posted BEFORE the fire and read
//   from the whole repository (LEDGER_DAYS back; a cut-off listing fails closed; a job comment edited
//   later with a wake mark counts as a run whatever it says, K094). DAILY_CAP runs per repository per 24 hours
//   (WAKE_DAILY_CAP may lower it, never raise it), ISSUE_CAP per issue per 24 hours.
// - Stops that hold until a person lifts them (labels, so they never age out):
//   `wake-stopped` on an issue that started ISSUE_TOTAL runs in LEDGER_DAYS, or that STUCK_STOP backstop
//   runs in a row did not move (one red exception each); `wake-paused` on the STATE issue after
//   STUCK_STOP failed starts in a row, CHAIN_STOP hand-off runs in a row, or a run that keeps dying
//   (lifted only by a run started by hand); `backstop-off` on the STATE issue after EMPTY_STOP empty days (lifted by the next run).
//   The daily backstop starts a run only for work a script can see (a queued wake, a dead run's claim,
//   C15 stale work other than drafts). Labels are removed by the owner's account; agents never do (C12).
// - Nothing is lost when a wake is refused (a run already on, a cap): the label stays, and the end of
//   the running run, or the next backstop, picks it up.

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghClient, ghPages } from './lib.mjs';
import { guard, loadFeed } from './budget.mjs';
import { viaProxy } from './inbox.mjs';

export const WAKE = 'wake';
export const CLAIM = 'coordinator-running';
export const STATE = 'coordinator-state';
export const STATE_MARK = '<!-- coordinator-state -->';
export const FIRE_MARK = '<!-- wake-fire ';            // + JSON + ' -->': a receipt, posted BEFORE the fire
export const FAIL_MARK = '<!-- wake-fail -->';         // the fire after the last receipt did not start
export const START_MARK = '<!-- wake-start-label -->';  // K057: the run was signalled by the claim label, not by /fire
export const HANDOFF_MARK = '<!-- wake-handoff ';      // + JSON + ' -->': a receipt a session wrote BEFORE it started a run from inside (K056)
export const HANDOFF_FAIL_MARK = '<!-- wake-handoff-fail -->';   // that start did not happen
export const BACKOFF_MARK = '<!-- wake-backoff -->';   // K064: the job's receipt is no start: a hand-off it had not read keeps the run (a note; no count reads it)
export const HANDOFF_RULE = 'K064';                    // in a hand-off receipt: its sender keeps a start against a late job receipt, and the job backs off
export const RUN_TASK_FILE = '.github/wake.json';     // in the receiving repository: { "runTask": "trig_…", "dailyCap": n, "startMark": "…" }: its coordinator-run scheduled task, its daily cap where lowered, and its runs' own first comment (K127)
export const EMPTY_MARK = '<!-- wake-backstop-empty -->';
export const STUCK_MARK = '<!-- wake-stuck ';          // + JSON + ' -->': the backstop stopped on no progress
export const WAKE_MARKS = '<!-- wake-';               // K094: every mark this job writes starts so; an edited comment counts only with it
export const CAPPED_MARK = '<!-- wake-capped -->';
export const STOPPED = 'wake-stopped';     // on an issue: the job stopped waking for it; only a person removes it
export const PAUSED = 'wake-paused';       // on the STATE issue: no run starts except by hand (failed starts, a chain)
export const BACKSTOP_OFF = 'backstop-off'; // on the STATE issue: the backstop rests; the next run removes it
export const BOT = 'github-actions[bot]';
export const DAILY_CAP = 48;         // runs per repository per 24 h, hard ceiling (8 until K051: a loop-stopper, not a throttle)
export const ISSUE_CAP = 12;         // runs per woken issue per 24 h (3 until K051)
export const ISSUE_TOTAL = 36;       // runs per woken issue in LEDGER_DAYS (three full days of ISSUE_CAP, as before), then the issue is stopped for good
export const CLAIM_TTL_H = 6;        // a claim older than this belongs to a run that died
export const EMPTY_STOP = 3;         // empty backstops in a row, then the backstop stops
export const STUCK_STOP = 3;         // backstop runs in a row for the same work, or failed fires in a row: stop
export const CHAIN_STOP = 8;         // hand-off runs in a row with no outside wake between, then pause
export const USED_MARK = '<!-- wake-start-used -->';   // K057: the run's own "started" comment; it spends the job's receipt
export const ENDED_MARK = '<!-- wake-run-ended -->';   // K100: the run's own "ended" comment; it releases the claim of every start before it
export const NEXT_MARK = '<!-- wake-next ';            // + JSON array of issue numbers + ' -->', inside a "Run ended": the run's named next item(s)
export const KEEP_MARK = '<!-- wake-keep ';            // K111: + JSON array of issue numbers + ' -->', inside a "Run ended": those wakes are not spent
export const SPENT_MARK = '<!-- wake-spent -->';       // K111: the job's note on an issue whose wake a run spent
export const START_WINDOW_MIN = 15;  // K057: a label-started run works only within this long of the job's receipt
export const LEDGER_DAYS = 30;       // how far back the receipts are read
export const CHAIN_VIAS = ['next', 'queue'];   // K127: a hand-off receipt's `chain`: the run that ended started its successor itself, for a named next item or the queue
export const GATE_LIVE_MIN = 120;    // K127: a run that started this recently and wrote no "Run ended" is on: a gate start ends quietly
export const GATE_ASK_MIN = 300;     // K127: a start receipt (job, hand-off, chain) this recent that no run took yet is still owed: live plus one 3-hour clock period, so a
                                     // run that ended late hides no ask; after a run that never ended an ask has no age limit
export const GATE_OUTSIDE_MARK = '<!-- wake-gate-outside -->';   // K127: in a gate's "Run started": no chain receipt started this run, so it breaks a chain
export const CHAIN_WINDOW_H = 24;    // K127: chain links older than this no longer count toward CHAIN_STOP for a run's own chain
export const INBOX_LATE_MIN = 30;    // K127: a queued inbox request this old that no run started after starts a run (R030's 30 minutes)
const HOUR = 3600e3, DAY = 24 * HOUR;

/** The daily cap: WAKE_DAILY_CAP may lower it, never raise it; anything unreadable is the ceiling. */
export function capFrom(v) {
  const n = /^\s*\d+\s*$/.test(String(v ?? '')) ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(n, DAILY_CAP) : DAILY_CAP;
}

const byJob = (c) => c?.user?.login === BOT && c?.user?.type === 'Bot';

/** The STATE issue among issues: one the job opened, carrying the marker. It holds the run's state
 *  only: no cap, no claim and no count depends on which issue it is. */
export const isState = (i) => !i.pull_request && byJob(i) && String(i.body || '').includes(STATE_MARK);

const json = (b, mark) => { try { const j = JSON.parse(b.slice(mark.length, b.indexOf(' -->'))); return j && typeof j === 'object' ? j : {}; } catch { return {}; } };
/** May this comment's author write to the repository? A hand-off receipt counts only then (K056): on a
 *  public repository anyone may comment, and a stranger's comment must neither use a cap up nor count as a failed start.
 *  K065: `author_association` is no write check. OWNER is the repository's owner; MEMBER (any member of the
 *  owning organization) and COLLABORATOR (an outside collaborator, read or triage included) count only when
 *  GitHub's permission endpoint gave them write, maintain or admin (`writers`, a set of logins: writersOf). */
const ASKED = ['MEMBER', 'COLLABORATOR'];   // the associations whose real permission is read (writersOf)
const byWriter = (c, writers) => c?.author_association === 'OWNER' || (ASKED.includes(c?.author_association) && !!writers?.has?.(c?.user?.login));

/** The job's own marker comments, from anywhere in the repository, oldest first:
 *  { kind: fire|fail|empty|stuck, at, issue, via, sig }. A comment a person posted never counts, except a
 *  hand-off's receipt and failed start (K056), and those only from an account that may write here: the
 *  owner, or a login in `writers` (K065; read with writersOf before, so this stays pure). */
export function ledger(comments, { writers = new Set() } = {}) {
  const out = [];
  for (const c of comments) {
    const b = String(c.body || ''), at = Date.parse(c.created_at);
    // a hand-off receipt (K056) is written by a session, under the account the project's sessions act as:
    // it counts when its author may write to the repository, and only then. Edited later, it still counts.
    if (b.startsWith(HANDOFF_MARK)) { if (byWriter(c, writers)) { const j = json(b, HANDOFF_MARK); out.push({ kind: 'fire', at, issue: Number.isInteger(j.issue) ? j.issue : null, via: 'handoff', sig: '', id: c.id ?? null, seen: Number.isInteger(j.seen) ? j.seen : null, rule: j.rule === HANDOFF_RULE ? HANDOFF_RULE : null, ...(CHAIN_VIAS.includes(j.chain) ? { chain: j.chain } : {}) }); } continue; }
    // a failed start names the receipt it released (K064): a released start keeps nothing against the job
    if (b.startsWith(HANDOFF_FAIL_MARK)) { if (byWriter(c, writers)) { const m = b.match(/<!-- released (\{.*?\}) -->/); let rel = null; try { rel = m ? JSON.parse(m[1]).id : null; } catch { /* none */ } out.push({ kind: 'fail', at, via: 'handoff', id: c.id ?? null, released: Number.isInteger(rel) ? rel : null }); } continue; }
    if (!byJob(c)) continue;
    // the job never edits its comments: an edited one with a wake mark is counted as a run, whatever mark it has now.
    // K094: other jobs under the same bot account edit their own comments (the second reviewer); those carry no wake mark
    if (c.updated_at && Math.abs(Date.parse(c.updated_at) - at) > 5000) { if (b.startsWith(WAKE_MARKS)) out.push({ kind: 'fire', at, issue: null, via: 'edited', sig: '' }); continue; }
    if (b.startsWith(FIRE_MARK)) {
      const j = json(b, FIRE_MARK);
      out.push({ kind: 'fire', at, issue: Number.isInteger(j.issue) ? j.issue : null, via: String(j.via || ''), sig: String(j.sig || ''), id: c.id ?? null, seen: Number.isInteger(j.seen) ? j.seen : null });
    } else if (b.startsWith(FAIL_MARK)) out.push({ kind: 'fail', at });
    else if (b.startsWith(EMPTY_MARK)) out.push({ kind: 'empty', at });
    else if (b.startsWith(STUCK_MARK)) out.push({ kind: 'stuck', at, sig: String(json(b, STUCK_MARK).sig || '') });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The work a backstop run would be for, as a stable signature. */
export const signature = (queue, work, dead) => [...queue.map((n) => `w${n}`), ...work.map((w) => `s${w.number}`).sort(), dead ? 'dead' : ''].filter(Boolean).join(',');

/** Fires in a row, newest last, whose start failed (each receipt followed by a fail mark). */
export function failStreak(led) {
  let n = 0;
  for (let i = led.length - 1; i >= 0; i--) {
    if (led[i].kind !== 'fire') continue;
    const next = led.slice(i + 1).find((e) => e.kind === 'fire' || e.kind === 'fail');
    if (next?.kind === 'fail') n++; else break;
  }
  return n;
}

/** Runs in a row, newest last, with no outside wake between: started by a run ending, or by the
 *  backstop for a queued wake. Only a wake label seen while no run was on, or a run by hand, resets it. */
export const chainLength = (fires) => {
  let n = 0;
  for (let i = fires.length - 1; i >= 0; i--) {
    const f = fires[i];
    // K127: a run that chained its successor itself writes a hand-off receipt marked `chain`: from the queue it is a
    // link like the job's `queue` start, for a named next item it is like the job's `next` start
    if (f.chain === 'queue') { n++; continue; }
    if (f.chain === 'next') continue;
    if (f.via === 'queue' || (f.via === 'backstop' && f.issue != null) || f.via === 'edited') n++;
    else if (f.via === 'backstop' || f.via === 'next') continue;   // a stale-work run, or one a run named as its next, neither extends nor ends a chain
    else break;
  }
  return n;
};

/** `ended --next`'s value: issue numbers (12 or 12,15), never the STATE issue. null (no --next) names none.
 *  out: { next: [n] } or { error }. Pure. */
export function nextArgs(raw, stateNumber = null) {
  if (raw == null) return { next: [] };
  const next = String(raw).split(',').map((x) => x.trim()).filter(Boolean).map((x) => (/^#?\d+$/.test(x) ? Number(x.replace('#', '')) : NaN));
  if (!next.length || next.some((n) => !Number.isInteger(n) || n < 1)) return { error: '--next takes issue numbers (12 or 12,15)' };
  if (stateNumber != null && next.includes(stateNumber)) return { error: `--next cannot name the STATE issue #${stateNumber}` };
  return { next: [...new Set(next)] };
}

/** K118, the usage guard on a run's next item: OK names every one; LOW only top items (a label of `top`, default the
 *  board's Now and P0); OUT none (the queue waits for the reset). in: { level, items: [{ number, labels: [name] }], top }
 *  out: { next: [n], held: [n] }. Pure. */
export const TOP_LABELS = ['Now', 'P0', 'priority:top'];
export function guardNext({ level = 'OK', items = [], top = TOP_LABELS }) {
  const ok = (i) => level === 'OK' || (level === 'LOW' && i.labels.some((l) => top.includes(l)));
  return { next: items.filter(ok).map((i) => i.number), held: items.filter((i) => !ok(i)).map((i) => i.number) };
}

/** After a run ended: the first open queued wake the run named as its next (via `next`), else the oldest (via `queue`). */
export function afterRun(open, next = []) {
  const named = next.find((n) => open.includes(n));
  return named != null ? { target: named, why: 'the run that ended named its next item', via: 'next' } : { target: open[0], why: 'queued wake after a run ended', via: 'queue' };
}

/** What this event does. Pure: every input is read before, every effect is done after.
 *  in: { event, label, issue: { number, open, labels, isState } | null, claim, paused, backstopOff,
 *        ledger, queue: [n] (issues stopped for good left out), work: [items], now, cap }
 *  out: { act: fire|release|empty|stuck|pause|stop-item|capped|none, why, target, via, sig, items, clearClaim, last, n } */
export function decide({ event, label, issue = null, claim = false, paused = false, backstopOff = false, ledger: led = [], queue = [], work = [], now = Date.now(), cap = DAILY_CAP, unanswered = false, ended = false, spent = null, next = [], chainFrom = -Infinity }) {
  // K111: a wake the run that just ended spent (spentWake) is no queued wake: it never starts that run again
  if ((event === 'ended' || event === 'unlabeled') && spent != null) queue = queue.filter((n) => n !== spent);
  const fires = led.filter((e) => e.kind === 'fire');
  const lastFire = fires.at(-1);
  const recent = fires.filter((e) => now - e.at < DAY);
  // K095: a label start no run took within its window can never be taken (`started` refuses it), so for a
  // hand-off its claim is a dead run's at once (`unanswered`, from startUnanswered). The job's own events keep
  // CLAIM_TTL_H: a trigger that never fires must not turn every wake into a new start that spends the caps
  // hand-offs share; a hand-off starts its run itself, so it does not repeat that dead start.
  // K100: a run that posted "Run ended" (`ended`, from runEnded) holds no claim, whatever its label says.
  // #102: the newest start is a hand-off released by its own fail mark (a failed fire_trigger, or a read-back that
  // failed after its receipt), and no other start was written that it had not read (`seen`): no run is behind it,
  // so its claim is released too. A start beside it that it never read may keep the run, so that claim stays
  const released = lastFire?.via === 'handoff' && lastFire.id != null && Number.isInteger(lastFire.seen)
    && led.some((e) => e.kind === 'fail' && e.via === 'handoff' && e.released === lastFire.id)
    && !fires.some((e) => e !== lastFire && (e.id == null || e.id > lastFire.seen));
  const dead = claim && (!lastFire || now - lastFire.at > CLAIM_TTL_H * HOUR || (unanswered && event === 'handoff') || ended || released);
  const busy = claim && !dead;
  const total = (n) => fires.filter((e) => e.issue === n).length;
  const issueCapped = (n) => recent.filter((e) => e.issue === n).length >= ISSUE_CAP;
  const open = queue.filter((n) => !issueCapped(n));
  let target = null, why, via, sig = '';
  if (event === 'labeled') {
    if (label !== WAKE || !issue || !issue.open || !issue.labels.includes(WAKE) || issue.isState) return { act: 'none', why: 'not a wake on an open issue' };
    if (issue.labels.includes(STOPPED)) return { act: 'none', why: `#${issue.number} is stopped (${STOPPED}); a person removes that label to wake for it again` };
    target = issue.number; why = 'wake label'; via = 'label';
  } else if (event === 'unlabeled') {
    if (label !== CLAIM) return { act: 'none', why: 'not the end of a run' };
    if (claim) return { act: 'none', why: 'a claim is still on' };
    if (!queue.length) return { act: 'none', why: 'the run ended and nothing is queued' };
    if (!open.length) return { act: 'none', why: 'the run ended; every queued wake is at its daily cap, so the backstop takes them later' };
    ({ target, why, via } = afterRun(open, next));
  } else if (event === 'ended') {
    // K100: the run posted "Run ended" (wake.mjs ended); the job releases its claim and starts what is queued
    if (!ended) return { act: 'none', why: 'no "Run ended" from an account that may write since the newest start' };
    if (!queue.length) return { act: claim ? 'release' : 'none', why: 'the run ended and nothing is queued', clearClaim: claim };
    if (!open.length) return { act: claim ? 'release' : 'none', why: 'the run ended; every queued wake is at its daily cap, so the backstop takes them later', clearClaim: claim };
    ({ target, why, via } = afterRun(open, next));
  } else if (event === 'schedule') {
    const empties = led.filter((e) => e.kind === 'empty' && (!lastFire || e.at > lastFire.at)).length;
    if (backstopOff || empties >= EMPTY_STOP) return { act: 'none', why: 'the backstop rests until the next run re-arms it' };
    if (paused) return { act: 'empty', why: 'backstop: wakes are paused', last: empties + 1 >= EMPTY_STOP, n: empties + 1 };
    if (busy) return { act: 'none', why: 'backstop: a run is on' };
    sig = signature(open, work, dead);
    if (!sig) return { act: 'empty', why: queue.length ? 'backstop: only wakes at their daily cap' : 'backstop: nothing to do', last: empties + 1 >= EMPTY_STOP, n: empties + 1 };
    // no progress: the last STUCK_STOP runs were all backstop runs for this same work
    const tail = fires.slice(-STUCK_STOP);
    if (tail.length === STUCK_STOP && tail.every((e) => e.via === 'backstop' && e.sig === sig)) {
      const items = [...open, ...work.map((w) => w.number)];
      // nothing to label (only a run that keeps dying): pause everything instead
      if (!items.length) return { act: 'pause', why: `${STUCK_STOP} backstop runs in a row died holding the claim`, clearClaim: dead };
      return { act: 'stuck', why: `${STUCK_STOP} backstop runs in a row for the same work changed nothing`, sig, items };
    }
    target = open[0] ?? null; via = 'backstop';
    why = open.length ? 'backstop: a wake still queued' : dead ? 'backstop: a run died holding the claim' : `backstop: stale item(s) ${work.map((w) => `#${w.number}`).join(' ')}`;
  } else if (event === 'workflow_dispatch') {
    if (issue && (!issue.open || issue.isState)) return { act: 'none', why: 'not an open issue to wake for' };
    target = issue ? issue.number : null; why = 'started by hand'; via = 'hand';
  } else if (event === 'handoff') {
    // K056: another project finished something this one waits on. An outside wake, under every cap and stop.
    if (issue && (!issue.open || issue.isState)) return { act: 'none', why: 'not an open issue to hand over' };
    if (issue?.labels.includes(STOPPED)) return { act: 'none', why: `#${issue.number} is stopped (${STOPPED}); a person removes that label to wake for it again` };
    target = issue ? issue.number : null; why = 'hand-off from another project'; via = 'handoff';
  } else return { act: 'none', why: `event ${event} wakes nobody` };
  if (busy) return { act: 'none', why: 'a run is on; it reads the wake queue before it ends, and its end starts the next run', target };
  if (via !== 'hand') {
    if (paused) return { act: 'none', why: `wakes are paused (${PAUSED}); only a run started by hand lifts it`, target };
    const fails = failStreak(led);
    if (fails >= STUCK_STOP) return { act: 'pause', why: `the last ${fails} starts failed`, target };
    if (via === 'queue' && chainLength(fires.filter((f) => f.at > chainFrom)) >= CHAIN_STOP) return { act: 'pause', why: `${CHAIN_STOP} runs in a row were started only by hand-offs between runs`, target };
  }
  if (recent.length >= cap) return { act: 'capped', why: `the daily cap is reached (${recent.length} of ${cap} runs in 24 h)`, target };
  if (target != null && total(target) >= ISSUE_TOTAL) return { act: 'stop-item', why: `#${target} already started ${total(target)} runs in ${LEDGER_DAYS} days`, target, items: [target] };
  if (target != null && issueCapped(target)) return { act: 'capped', why: `#${target} reached its daily cap (${ISSUE_CAP} runs)`, target };
  return { act: 'fire', why, target, via, sig, clearClaim: dead, work: work.map((w) => w.number) };
}

/** K100: did the run that holds the claim say it ended? True when an account that may write posted
 *  ENDED_MARK in a later second than the newest start receipt (GitHub times are whole seconds): that run is over, so its claim is released, even
 *  where its session could not remove the label. A start after that comment is a new run, which it does
 *  not touch. A stranger's comment never counts. Pure: `comments` and `writers` are read before. */
export function runEnded({ ledger: led = [], comments = [], writers = new Set() }) {
  const last = led.filter((e) => e.kind === 'fire').at(-1);
  if (!last) return false;
  return comments.some((c) => writer(c, writers) && String(c.body || '').startsWith(ENDED_MARK) && Date.parse(c.created_at) > last.at);
}

/** K111: the issues the run that ended asked to keep woken: the KEEP_MARK lines of its "Run ended" comments (an
 *  account that may write, after the newest start). Pure. */
export function keptBy({ ledger: led = [], comments = [], writers = new Set() }) {
  const last = led.filter((e) => e.kind === 'fire').at(-1);
  if (!last) return [];
  const out = new Set();
  for (const c of comments) {
    const b = String(c.body || '');
    if (!writer(c, writers) || !b.startsWith(ENDED_MARK) || !(Date.parse(c.created_at) > last.at)) continue;
    const m = b.match(/<!-- wake-keep (\[[^\]]*\]) -->/);
    try { for (const n of (m ? JSON.parse(m[1]) : [])) if (Number.isInteger(n)) out.add(n); } catch { /* a damaged keep keeps nothing */ }
  }
  return [...out];
}

/** Run end names the next item: the issues the run that ended named as its next (NEXT_MARK in its "Run ended"
 *  comments, by an account that may write, after the newest start), in the order named. Pure. */
export function nextBy({ ledger: led = [], comments = [], writers = new Set() }) {
  const last = led.filter((e) => e.kind === 'fire').at(-1);
  if (!last) return [];
  const out = [];
  for (const c of [...comments].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
    const b = String(c.body || '');
    if (!writer(c, writers) || !b.startsWith(ENDED_MARK) || !(Date.parse(c.created_at) > last.at)) continue;
    const m = b.match(/<!-- wake-next (\[[^\]]*\]) -->/);
    try { for (const n of (m ? JSON.parse(m[1]) : [])) if (Number.isInteger(n) && !out.includes(n)) out.push(n); } catch { /* a damaged mark names nothing */ }
  }
  return out;
}

/** K111: the wake a run spent. The newest start was for issue N (by a label, the queue, a hand-off or by hand); that
 *  run has ended; N still carries `wake` (it is in `queue`); the newest `wake` label on N was set before that start's
 *  receipt (`wokenAt`, ms); and the run did not keep it (`kept`). Then N's wake started its run and is used up: left
 *  on, the end of every run would start the same run again (a run that waits on other work, seen 13 Dec 2026).
 *  Returns N, or null. A label time that could not be read (null) spends nothing: the chain stop still holds. Pure. */
export function spentWake({ ledger: led = [], queue = [], wokenAt = null, kept = [], unanswered = false, ended = false, now = Date.now() }) {
  const fires = led.filter((e) => e.kind === 'fire'), last = fires.at(-1);
  if (!last || !Number.isInteger(last.issue) || !queue.includes(last.issue) || kept.includes(last.issue)) return null;
  // only a start a run took is spent: not one marked failed or released (a failed fire, `handoff --failed`), not a
  // label start no run took (K095), not a job receipt that backed off from a hand-off (K064), and not a run that
  // died (its claim past CLAIM_TTL_H, removed by hand) unless it said it ended
  if (led.some((e) => e.kind === 'fail' && (e.at >= last.at || (last.id != null && e.released === last.id)))) return null;
  if (unanswered || (last.via !== 'handoff' && fires.some((h) => jobBacksOff(h, last, led)))) return null;
  if (!ended && now - last.at > CLAIM_TTL_H * HOUR) return null;
  if (!Number.isFinite(wokenAt) || !(wokenAt < last.at)) return null;   // unread, or set again since the start: a new wake
  return last.issue;
}

/** K057: does this project start its run by the claim label alone (no /fire call)? Only that one word. */
export const startByLabel = (v) => String(v ?? '').toLowerCase() === 'label';   // case as the workflow's `==` reads it

/** K057: is a run that a label started one the job itself signalled? Only then may it work: the claim
 *  sits on the STATE issue, the job's newest receipt is a start no older than START_WINDOW_MIN with no
 *  failure after it, and no run has spent that receipt yet (`used`: the USED_MARK comments since it).
 *  A claim label set by anyone else, or set again after a run took the start, has no unspent receipt,
 *  so that run ends at once and the caps hold for work, whoever can set a label. A hand-off's receipt
 *  is no signal either: the session that wrote it starts that run itself; one that yielded to a job
 *  receipt beside it is passed over, so the job's start still works. */
export function startOk({ ledger: led = [], stateClaimed = false, used = 0, now = Date.now() }) {
  if (!stateClaimed) return { ok: false, why: `the STATE issue does not carry \`${CLAIM}\`` };
  const evs = led.filter((e) => e.kind === 'fire' || e.kind === 'fail');
  // a hand-off yielded (keepsStart, K056) to a job receipt it had not read when it decided (`seen`) and
  // that was written by the end of its settle time: it started nothing, so it neither is a start here
  // nor hides the job's. A job receipt it had read did not make it yield: it kept its start. A receipt
  // with no `seen` (a sender before 0.51.0) counts as kept: at worst a start stalls, never two runs.
  const jobs = evs.filter((e) => e.kind === 'fire' && e.via !== 'handoff');
  const hands = evs.filter((e) => e.kind === 'fire' && e.via === 'handoff');
  const yielded = (e) => e.kind === 'fire' && e.via === 'handoff' && e.seen != null
    && jobs.some((j) => j.id != null && j.id > e.seen && j.at <= e.at + HANDOFF_SETTLE_MS);
  // K064: a job receipt that backed off from a hand-off which kept its start is no start either, judged
  // from the receipts alone, so a run that asks before the job's back-off note lands is refused as well
  const backedOff = (e) => e.kind === 'fire' && e.via !== 'handoff' && hands.some((h) => jobBacksOff(h, e, led));
  const last = evs.filter((e) => !yielded(e) && !backedOff(e)).at(-1);
  if (!last || last.kind !== 'fire') return { ok: false, why: 'the job\'s newest receipt is not a start' };
  // a hand-off that kept its start: its claim fires the label trigger too, but it starts its own run (fire_trigger, K056)
  if (last.via === 'handoff') return { ok: false, why: 'the newest start is a hand-off, which starts its own run' };
  const min = Math.floor((now - last.at) / 60000);
  if (now - last.at > START_WINDOW_MIN * 60000) return { ok: false, why: `the job's newest start receipt is ${min} minutes old (more than ${START_WINDOW_MIN})` };
  if (used > 0) return { ok: false, why: 'a run already took the job\'s newest start (one start, one run)' };
  return { ok: true, why: `the job signalled this start ${min} minute(s) ago`, issue: last.issue, at: last.at };
}

/** K095: is the newest start a label start (K057) that no run took, now that its window is over? Then no
 *  run can ever take it (`started` refuses a receipt older than START_WINDOW_MIN), so the claim it left is
 *  a dead run's at once. Only a job receipt with its "Run signalled" note counts; a hand-off's start, a
 *  /fire start and an edited comment never do, so those claims still wait CLAIM_TTL_H. A minute's margin
 *  covers clock skew between the runner and GitHub. Pure: `comments` and `writers` are read before. */
export function startUnanswered({ ledger: led = [], comments = [], writers = new Set(), now = Date.now() }) {
  const last = led.filter((e) => e.kind === 'fire').at(-1);
  if (!last || last.via === 'handoff' || last.via === 'edited') return false;
  if (now - last.at <= (START_WINDOW_MIN + 1) * 60000) return false;
  if (!comments.some((c) => byJob(c) && String(c.body || '').startsWith(START_MARK) && Date.parse(c.created_at) >= last.at)) return false;
  return usedSince(comments, last.at, writers).length === 0;
}

/** May this comment's author write to the repository? An installed App (a Bot), the owner, or a member or
 *  collaborator whose real permission is write, maintain or admin (`writers`, K065). A stranger's comment on
 *  a public repository is not a record, nor is one by a member or collaborator who may only read or triage. */
export const writer = (c, writers) => c?.user?.type === 'Bot' || byWriter(c, writers);

/** The USED_MARK comments made at or after a receipt's time by an account that may write, oldest first.
 *  Such a comment can only refuse a run, and those accounts can pause wakes with a label anyway. */
export const usedSince = (comments, at, writers) => comments.filter((c) => writer(c, writers) && String(c.body || '').startsWith(USED_MARK) && Date.parse(c.created_at) >= at)
  .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);

/** The fire URL must be a scheduled task's /fire endpoint, nothing else. */
export function fireUrlOk(url, base = process.env.WAKE_FIRE_BASE || 'https://api.anthropic.com') {
  const b = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${b}/v1/claude_code/routines/trig_[A-Za-z0-9]+/fire$`).test(String(url || ''));
}

/** The text the run receives (inside its fire-payload block): a hint; the run acts on what GitHub shows. */
export function payload({ repo, why, target, stateIssue, work = [] }) {
  return [`Coordinator wake for ${repo} (${why}).`,
    target != null ? `Woken by #${target}: https://github.com/${repo}/issues/${target}` : 'No single issue: read the queue and the board.',
    ...(work.length ? [`Stale work the backstop saw: ${work.map((n) => `#${n}`).join(' ')} (move each, or record why it waits).`] : []),
    `STATE: https://github.com/${repo}/issues/${stateIssue} (read it first, write it last).`,
    `Handle every open issue labelled \`${WAKE}\` (remove the label once handled), then remove \`${CLAIM}\` from #${stateIssue} as the very last step (if that is refused, run \`node .harness/tools/wake.mjs ended --repo ${repo}\` instead).`,
    `If work the owner's current plan ranks remains and no \`${WAKE}\` is queued, end with \`node .harness/tools/wake.mjs ended --repo ${repo} --next <top planned open item>\` instead, so the next run starts at once.`].join('\n');
}

// --- GitHub -----------------------------------------------------------------------------------------
const gh = ghClient('harness-wake');
const pages = async (path) => (await ghPages(gh, path, { max: 20 })).items;

const names = (i) => (i.labels || []).map((l) => l.name ?? l);

/** May the permission endpoint's answer write (K065)? A built-in `role_name` decides (admin, maintain, write
 *  may; triage, read may not). A custom repository role carries its own name there, so for any other name
 *  (or none) its base role decides: `permission` admin or write, or `user.permissions` push, maintain or admin. Pure. */
export const WRITE_ROLES = ['admin', 'maintain', 'write'];
const BUILT_IN = [...WRITE_ROLES, 'triage', 'read'];
export const mayWrite = (p) => {
  if (BUILT_IN.includes(p?.role_name)) return WRITE_ROLES.includes(p.role_name);
  const u = p?.user?.permissions;
  return ['admin', 'write'].includes(p?.permission) || u?.push === true || u?.maintain === true || u?.admin === true;
};

/** The authors among these comments whose marks would count only with write access (a hand-off's
 *  receipt or failed start, a run's "started" record, by a member or collaborator), asked once each. */
export const askFor = (comments) => [...new Set(comments.filter((c) => ASKED.includes(c?.author_association) && c?.user?.type !== 'Bot' && c?.user?.login
  && [HANDOFF_MARK, HANDOFF_FAIL_MARK, USED_MARK, ENDED_MARK].some((m) => String(c.body || '').startsWith(m))).map((c) => c.user.login))];

/** K065: the logins among these comments' authors that may really write to the repository, read from
 *  GitHub's collaborator permission endpoint once per author (and once per process). 404 (no such
 *  collaborator) is no writer; any other refusal throws, so no decision is made on an unread count. */
const asked = new Map();
export async function writersOf(repo, comments, call = gh) {
  const out = new Set();
  for (const login of askFor(comments)) {
    const key = `${repo}\n${login}`;
    if (!asked.has(key)) {
      let p = null;
      try { p = await call('GET', `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`); }
      catch (e) { if (e.status !== 404) throw new Error(`the write permission of ${login} could not be read (${String(e.message).slice(0, 120)}), so its marks cannot be counted and no decision is made`); }
      asked.set(key, mayWrite(p));
    }
    if (asked.get(key)) out.add(login);
  }
  return out;
}

/** The ledger of these comments, with each member's and collaborator's real permission read first. */
async function ledgerOf(repo, comments) { return ledger(comments, { writers: await writersOf(repo, comments) }); }

/** The job's receipts in the whole repository, LEDGER_DAYS back, so no edit to the STATE issue changes
 *  a count. If the listing is cut off, the decision fails closed: no run starts on an unread count. */
async function receipts(repo, now = Date.now()) { return ledgerOf(repo, await recentComments(repo, now)); }
/** The receipts, whether the newest start went unanswered (K095) and whether its run ended (K100), from one listing. */
async function receiptsWithStart(repo, now = Date.now()) {
  const comments = await recentComments(repo, now), writers = await writersOf(repo, comments);
  const led = ledger(comments, { writers });
  return { led, unanswered: startUnanswered({ ledger: led, comments, writers, now }), ended: runEnded({ ledger: led, comments, writers }), kept: keptBy({ ledger: led, comments, writers }), next: nextBy({ ledger: led, comments, writers }) };
}
/** K111: when the newest `wake` label was set on this issue (ms), from its events; null when unread. */
async function wokenAt(repo, n) {
  try {
    const { items, cut } = await ghPages(gh, `/repos/${repo}/issues/${n}/events`, { max: 10 });
    if (cut) return null;   // the newest events were not read: a label set again may be among them
    const t = items.filter((e) => e?.event === 'labeled' && e?.label?.name === WAKE).map((e) => Date.parse(e.created_at)).filter(Number.isFinite);
    return t.length ? Math.max(...t) : null;
  } catch { return null; }
}
async function recentComments(repo, now = Date.now()) {
  // K118: the listing asks from the start of the day, so its address stays the same all day and each page
  // GitHub has not changed answers 304 (free of the hourly limit); the exact window is cut here instead
  const from = now - LEDGER_DAYS * DAY, since = sinceDay(from);
  const max = 200, { items, cut } = await ghPages(gh, `/repos/${repo}/issues/comments?since=${since}&sort=created&direction=asc`, { max });
  if (cut) throw new Error(`more than ${max * 100} comments in ${LEDGER_DAYS} days: the receipts cannot all be read, so no run starts`);
  return inWindow(items, from);
}
/** K118: the start of the UTC day of `ms`, as GitHub's `since` (a stable address all day). Pure. */
export const sinceDay = (ms) => `${new Date(ms).toISOString().slice(0, 10)}T00:00:00Z`;
/** K118: the comments last updated at or after `from` (ms), as the exact `since` would have listed them. Pure. */
export const inWindow = (items, from) => items.filter((c) => !(Date.parse(c?.updated_at) < from));
/** #98: the STATE issue's own comments from `back` ms before now. Every start's receipt, failed start and "started"
 *  record is written there, and an issue's own listing shows a comment as soon as it exists, while the
 *  repository-wide listing can lag one written seconds ago. So every start decision after a receipt reads this
 *  (the hand-off's read-back, the job's back-off, `--failed`, `started`); the caps still count the whole repository.
 *  A cut-off listing fails closed. */
async function stateComments(repo, n, back = HOUR) {
  const max = 20, { items, cut } = await ghPages(gh, `/repos/${repo}/issues/${n}/comments?since=${new Date(Date.now() - back).toISOString()}`, { max });
  if (cut) throw new Error(`more than ${max * 100} comments on #${n} in ${Math.round(back / 60e3)} minutes: the receipts cannot all be read, so no run starts`);
  return items;
}
/** Read again, up to three times, before giving up (a listing or a permission read that fails once). */
async function reread(fn) {
  let err = null;
  for (let i = 0; i < 3; i++) {
    try { return await fn(); } catch (e) { err = e; if (i < 2) await new Promise((ok) => setTimeout(ok, Number(process.env.WAKE_REREAD_MS ?? 2000))); }
  }
  throw err;
}

/** The STATE issue: the first open one this job opened with the marker; else the first closed one,
 *  reopened; else a new one. */
async function stateIssue(repo, { open = true } = {}) {
  const hit = (await pages(`/repos/${repo}/issues?state=all&creator=${encodeURIComponent(BOT)}&sort=created&direction=asc`)).filter(isState);
  const live = hit.find((i) => i.state === 'open') || hit[0];
  if (live && open && live.state !== 'open') return gh('PATCH', `/repos/${repo}/issues/${live.number}`, { state: 'open', labels: [...new Set([...names(live), STATE])] });
  if (live || !open) return live || null;
  return gh('POST', `/repos/${repo}/issues`, { title: 'Coordinator state', labels: [STATE],
    body: `${STATE_MARK}\nThe coordinator's state (Harness Kit wake, K033). Each run reads this body first and writes it last (keep this first line). The label \`${CLAIM}\` here means a run is on. The comments below are the job's receipts.\n\nState: no run yet.\n` });
}

// Stale kinds a coordinator run can move. A draft (such as a wake channel) waits on purpose.
export const MOVABLE = (w) => w.kind !== 'draft';

/** Everything one decision reads. The claim is the label on any open issue, not only on STATE. */
async function read(repo, { issue, event }) {
  const st = await stateIssue(repo, { open: true });
  const { led, unanswered, ended, kept, next } = await receiptsWithStart(repo);
  const queue = (await pages(`/repos/${repo}/issues?state=open&labels=${WAKE}&sort=created&direction=asc`))
    .filter((i) => i.number !== st.number && !names(i).includes(STOPPED)).map((i) => i.number);
  const labelled = async (l) => (await pages(`/repos/${repo}/issues?state=open&labels=${l}`)).map((i) => i.number);
  const claimed = await labelled(CLAIM), stopped = new Set(await labelled(STOPPED));
  const pausedOn = await labelled(PAUSED), restingOn = await labelled(BACKSTOP_OFF);
  let it = null;
  if (issue) {
    const i = await gh('GET', `/repos/${repo}/issues/${issue}`);
    it = { number: i.number, open: i.state === 'open', labels: names(i), isState: i.number === st.number };
  }
  let work = [];
  if (event === 'schedule') {
    try { work = (await (await import('./stale.mjs')).scan(repo)).filter((w) => MOVABLE(w) && !stopped.has(w.number) && w.number !== st.number); }
    catch (e) { console.log(`wake: the stale scan failed (${e.message.slice(0, 120)}); counted as no stale work`); }
  }
  return { st, led, unanswered, ended, kept, next, queue, it, work, claimed, claim: claimed.length > 0, pausedOn, restingOn, paused: pausedOn.length > 0, backstopOff: restingOn.length > 0 };
}

async function fire(url, token, text) {
  const r = await fetch(url, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ text }) });
  const t = await r.text();
  let j = null;
  try { j = JSON.parse(t); } catch { /* below */ }
  if (!r.ok) throw new Error(`the scheduled task did not start: ${r.status} ${String(t).slice(0, 160)}`);
  if (!j?.claude_code_session_url) throw new Error('the scheduled task answered without a session link');
  return j.claude_code_session_url;
}

const comment = (repo, n, body) => gh('POST', `/repos/${repo}/issues/${n}/comments`, { body });
const unclaim = (repo, n) => gh('DELETE', `/repos/${repo}/issues/${n}/labels/${CLAIM}`).catch(() => {});

async function runFire(repo, { event, issue, label }) {
  if (process.env.GITHUB_ACTIONS !== 'true') throw new Error('fire runs only in GitHub Actions (harness-wake.yml): its receipts must be the job\'s own');
  // K057: with WAKE_START=label the claim label is the start (the project's task has a GitHub trigger on
  // it), so there is no URL, no token and no call outside GitHub; any other value is the /fire call
  const byLabel = startByLabel(process.env.WAKE_START);
  const url = process.env.WAKE_ROUTINE_URL, token = process.env.WAKE_ROUTINE_TOKEN;
  if (!byLabel && !fireUrlOk(url)) throw new Error('WAKE_ROUTINE_URL is not a scheduled task\'s /fire URL (.harness/wake.md "Setup")');
  if (!byLabel && !token) throw new Error('the WAKE_ROUTINE_TOKEN secret is missing (.harness/wake.md "Setup")');
  const s = await read(repo, { issue, event });
  // K111: a run ended (it removed its claim, or said "Run ended"): the wake that started it is spent
  const over = (event === 'unlabeled' && label === CLAIM && !s.claim) || (event === 'ended' && s.ended);
  const lastIssue = s.led.filter((e) => e.kind === 'fire').at(-1)?.issue;
  const spent = over && Number.isInteger(lastIssue) && s.queue.includes(lastIssue)
    ? spentWake({ ledger: s.led, queue: s.queue, wokenAt: await wokenAt(repo, lastIssue), kept: s.kept, unanswered: s.unanswered, ended: s.ended }) : null;
  if (spent != null) {
    const off = await gh('DELETE', `/repos/${repo}/issues/${spent}/labels/${WAKE}`).then(() => true, () => false);
    console.log(`wake: #${spent}'s wake was spent by the run that ended (K111)${off ? '; label taken off' : '; the label could not be taken off'}`);
    if (off) await comment(repo, spent, `${SPENT_MARK}\nThe coordinator run this \`${WAKE}\` started has ended, so the label is off (K111). Set \`${WAKE}\` again when this needs another run.`).catch(() => {});
  }
  const d = decide({ event, label, issue: s.it, claim: s.claim, paused: s.paused, backstopOff: s.backstopOff, ledger: s.led, queue: s.queue, work: s.work, now: Date.now(), cap: capFrom(process.env.WAKE_DAILY_CAP), unanswered: s.unanswered, ended: s.ended, spent, next: s.next });
  console.log(`wake: ${d.act}: ${d.why}`);
  const addLabel = (n, l) => gh('POST', `/repos/${repo}/issues/${n}/labels`, { labels: [l] });
  if (d.act === 'empty') {
    if (d.last) await addLabel(s.st.number, BACKSTOP_OFF);
    await comment(repo, s.st.number, `${EMPTY_MARK}\nBackstop: nothing to do (${d.n} of ${EMPTY_STOP} empty in a row).${d.last ? ` The backstop rests (\`${BACKSTOP_OFF}\`) until the next run re-arms it.` : ''}`);
    return;
  }
  if (d.act === 'stuck' || d.act === 'stop-item') {
    // stopped for good: only a person removing the label wakes for these again
    for (const n of d.items) {
      await addLabel(n, STOPPED);
      await gh('DELETE', `/repos/${repo}/issues/${n}/labels/${WAKE}`).catch(() => {});
      await comment(repo, n, `${CAPPED_MARK}\nNeeds a person: ${d.why}. The coordinator is no longer woken for this (\`${STOPPED}\`); remove that label to allow it again.`).catch(() => {});
    }
    await comment(repo, s.st.number, `${STUCK_MARK}${JSON.stringify({ sig: d.sig || '', items: d.items })} -->\nNeeds a person: ${d.why}. Stopped for good: ${d.items.map((n) => `#${n}`).join(' ')} (\`${STOPPED}\`).`);
    process.exitCode = 3;   // one red run: the exception the owner sees once
    return;
  }
  if (d.act === 'release') {
    // K100: the run ended and nothing is waiting: the job takes its claim off, which starts nothing
    for (const n of s.claimed) await unclaim(repo, n);
    console.log('wake: released the claim of a run that said it ended');
    return;
  }
  if (d.act === 'pause') {
    if (d.clearClaim) for (const n of s.claimed) await unclaim(repo, n);
    await addLabel(s.st.number, PAUSED);
    await comment(repo, s.st.number, `Needs a person: ${d.why}. Wakes are paused (\`${PAUSED}\`): no run starts until one is started by hand (Actions, harness-wake, Run workflow), which lifts the pause.`);
    process.exitCode = 3;
    return;
  }
  if (d.act === 'capped') {
    if (d.target != null && event === 'labeled') await comment(repo, d.target, `${CAPPED_MARK}\nNo coordinator run started: ${d.why}. The \`${WAKE}\` label stays, so a later run or the daily backstop picks this up.`);
    return;
  }
  if (d.act !== 'fire') return;
  if (d.clearClaim) { for (const n of s.claimed) await unclaim(repo, n); console.log('wake: cleared a claim left by a run that died'); }
  // a run re-arms the backstop; a run started by hand also lifts a pause
  for (const n of s.restingOn) await gh('DELETE', `/repos/${repo}/issues/${n}/labels/${BACKSTOP_OFF}`).catch(() => {});
  if (d.via === 'hand') for (const n of s.pausedOn) await gh('DELETE', `/repos/${repo}/issues/${n}/labels/${PAUSED}`).catch(() => {});
  // `seen`: the newest receipt this decision read, so a hand-off written after it is judged by one rule (K064)
  const seen = Math.max(0, ...s.led.filter((e) => e.kind === 'fire' && Number.isInteger(e.id)).map((e) => e.id));
  const receipt = () => comment(repo, s.st.number, `${FIRE_MARK}${JSON.stringify({ issue: d.target, via: d.via, sig: d.sig, seen })} -->\nStarting a run (${d.why}).`);
  // K064: a hand-off this decision did not read may have started its run already (jobBacksOff): then this
  // receipt is no start. The job touches no claim (it is that run's), starts nothing, and the wake waits for that run.
  const backedOff = async (mine) => {
    const me = { kind: 'fire', via: d.via, id: mine?.id ?? null, at: Date.parse(mine?.created_at), seen };
    let keeper = null, all = null, err = null;
    // #98: a hand-off writes its receipt on the STATE issue, so read that issue's own comments (an hour back), which
    // never lag the way the repository-wide listing can; that listing is the fallback when this one fails
    try { all = await reread(async () => ledgerOf(repo, await stateComments(repo, s.st.number))); } catch (e) { err = e; }
    if (!all) {
      try { all = await receipts(repo); } catch (e) { err = e; }
    }
    if (!all) {
      // fail closed: unread receipts may hide a hand-off that already started its run, so nothing starts here.
      // The receipt is marked failed (counted, and `started` refuses a run on it); the claim is left as it is,
      // since it may be that hand-off's run's; at worst a start waits (the wake label stays), never two runs
      const why = `the receipts could not be read back after this receipt (${String(err?.message).slice(0, 120)})`;
      await comment(repo, s.st.number, `${FAIL_MARK}\nNot started: ${why}.`).catch(() => {});
      if (d.target != null) await comment(repo, d.target, `No coordinator run started: ${why}. The \`${WAKE}\` label stays; the run that is on takes it, or, if none is, the next start once the claim is released or counts as dead (${CLAIM_TTL_H} hours).`).catch(() => {});
      throw new Error(why);
    }
    keeper = all.find((e) => jobBacksOff(e, me, all)) || null;
    if (!keeper) return false;
    await comment(repo, s.st.number, `${BACKOFF_MARK}\nNo run started by this receipt: a hand-off from another project${keeper.issue != null ? ` for #${keeper.issue}` : ''}, written before it and not read when this decision was made, keeps the run (K064). That run reads the \`${WAKE}\` queue; this receipt still counts in the caps.`).catch(() => {});
    if (d.target != null) await comment(repo, d.target, `No coordinator run started by this wake: a run another project started is on, and it reads the \`${WAKE}\` queue. The label stays.`).catch(() => {});
    console.log(`wake: backed off: a hand-off's start keeps the run (receipt ${keeper.id})`);
    return true;
  };
  if (byLabel) {
    // the receipt first, as always; then the claim, whose `labeled` event is what starts the task.
    // decide() starts a run only with no claim, or a dead one cleared above.
    if (await backedOff(await receipt())) return;
    // a claim still there would send no event, so it is cleared first; a hand-off that claimed after this
    // decision either yielded to this receipt or kept its start, and then the job backed off above (K064)
    await unclaim(repo, s.st.number);
    // a label refused, lost or not confirmed is a failed start: recorded, counted, and the issue is told
    let failed = null;
    try {
      const got = await gh('POST', `/repos/${repo}/issues/${s.st.number}/labels`, { labels: [CLAIM] });
      if (!(got || []).some((l) => (l?.name ?? l) === CLAIM)) failed = `GitHub did not confirm the \`${CLAIM}\` label on #${s.st.number}`;
    } catch (e) { failed = `the \`${CLAIM}\` label on #${s.st.number} was refused (${String(e.message).slice(0, 120)})`; }
    if (failed) {
      // the failure is recorded BEFORE the claim goes: had GitHub set the label after all, the run it
      // started reads this record and is refused (wake.mjs started), so no run works without a claim
      await comment(repo, s.st.number, `${FAIL_MARK}\nNot started: ${failed}.`).catch(() => {});
      await unclaim(repo, s.st.number);
      if (d.target != null) await comment(repo, d.target, `No coordinator run started: ${failed}. The \`${WAKE}\` label stays; the next event or the daily backstop tries again (after ${STUCK_STOP} failures in a row, only a run started by hand).`).catch(() => {});
      throw new Error(failed);
    }
    const how = `the label \`${CLAIM}\` on #${s.st.number} starts the project's scheduled task (its GitHub trigger "Issue: Labeled"); the run's first comment on #${s.st.number} shows it started`;
    await comment(repo, s.st.number, `${START_MARK}\nRun signalled: ${how}.${d.target != null ? ` Woken by #${d.target}.` : ''}`).catch(() => {});
    if (d.target != null) await comment(repo, d.target, `Coordinator run signalled: ${how}.`).catch(() => {});
    console.log(`wake: signalled by label on #${s.st.number}`);
    return;
  }
  await gh('POST', `/repos/${repo}/issues/${s.st.number}/labels`, { labels: [CLAIM] });   // claim before the run exists
  // the receipt comes BEFORE the fire: every attempt is counted, and a run never starts uncounted
  if (await backedOff(await receipt())) return;   // the claim stays: it is the hand-off's run's
  let link;
  try { link = await fire(url, token, payload({ repo, why: d.why, target: d.target, stateIssue: s.st.number, work: d.work })); }
  catch (e) {
    await unclaim(repo, s.st.number);
    await comment(repo, s.st.number, `${FAIL_MARK}\nNot started: ${e.message}.`).catch(() => {});
    if (d.target != null) await comment(repo, d.target, `No coordinator run started: ${e.message}. The \`${WAKE}\` label stays; the next event or the daily backstop tries again (after ${STUCK_STOP} failures in a row, only a run started by hand).`).catch(() => {});
    throw e;
  }
  await comment(repo, s.st.number, `Run started: ${link}`).catch(() => {});
  if (d.target != null) await comment(repo, d.target, `Coordinator run started: ${link}`).catch(() => {});
  console.log(`wake: fired: ${link}`);
}

/** The receiving repository's coordinator-run task, from RUN_TASK_FILE on its default branch. */
export function runTaskOf(text) {
  let j = null;
  try { j = JSON.parse(text); } catch { return null; }
  return /^trig_[A-Za-z0-9]+$/.test(String(j?.runTask || '')) ? j.runTask : null;
}

/** K103: the receiver starts every run by its claim label (`"start": "label"` in RUN_TASK_FILE). A hand-off
 *  then starts nothing itself and calls no task: it wakes the item again, and the job decides and starts. */
export function labelStartOf(text) {
  try { return JSON.parse(text)?.start === 'label'; } catch { return false; }
}

/** The receiving repository's daily cap as its file states it (`dailyCap`): lower only, as WAKE_DAILY_CAP. */
export function capOf(text) {
  try { return capFrom(JSON.parse(text)?.dailyCap); } catch { return DAILY_CAP; }
}

/** What a hand-off does with the decision. Pure.
 *  out: { say: START|QUEUED|NOTHING, why, claim (set it and write the receipt), label (set `wake` on the issue) } */
export function handoffPlan(d, { task, issue = null, byLabel = false }) {
  const can = !!issue && issue.open && !issue.isState && !issue.labels.includes(STOPPED);   // an issue the label may wait on
  // K103: a receiver that starts by label gets its `wake` label set again (removed, then added): the job's
  // own start, its receipt and its claim. No claim, no receipt and no task call here: nothing to refuse.
  if (d.act === 'fire' && byLabel) return can
    ? { say: 'QUEUED', why: `${RUN_TASK_FILE} says the receiver starts by label: \`${WAKE}\` is set again on #${issue.number}, and its job starts the run`, claim: false, label: false, rewake: true }
    : { say: 'NOTHING', why: `${RUN_TASK_FILE} says the receiver starts by label, and no open issue was named to wake`, claim: false, label: false };
  if (d.act === 'fire') {
    if (task) return { say: 'START', why: d.why, claim: true, label: false };
    return { say: can ? 'QUEUED' : 'NOTHING', why: `the repository names no coordinator-run task (${RUN_TASK_FILE}) and --task gave none`, claim: false, label: can };
  }
  // a stop is a person's to lift and the job's to set: a hand-off sets none and waits behind every one
  if (d.act === 'stop-item') return { say: 'NOTHING', why: d.why, claim: false, label: false };
  if (d.act === 'pause') return { say: can ? 'QUEUED' : 'NOTHING', why: `${d.why}: no start from inside either`, claim: false, label: can };
  return { say: can ? 'QUEUED' : 'NOTHING', why: d.why, claim: false, label: can };
}

export const HANDOFF_SETTLE_MS = 8000;   // the settle time: a job receipt written within this long after a hand-off's makes it yield (K056, K064)
// how long a hand-off waits after its receipt before it reads who else started: longer than the settle time,
// because GitHub gives a comment's time in whole seconds, so a receipt the rule counts inside the settle time
// can be written up to a second after it; the hand-off reads only once every such receipt exists (K064)
export const HANDOFF_READ_MS = HANDOFF_SETTLE_MS + 2000;
export const HANDOFF_RELEASE_MIN = 30;   // --failed releases only a start this recent
// tests shorten the read wait with HANDOFF_READ_MS (#98: the old name, HANDOFF_SETTLE_MS, set this wait, never the settle time)
const readMs = () => Number(process.env.HANDOFF_READ_MS ?? HANDOFF_READ_MS);

/** K064: the one rule for who keeps the start between a hand-off's receipt `h` and a job receipt `j`
 *  that did not read it when the job decided (`j.seen`, the newest receipt id the job read). The hand-off
 *  keeps it, and the job backs off, when the hand-off read the job's receipt itself (it decided after it,
 *  with no claim on yet) or the job's receipt came more than the settle time after the hand-off's (by
 *  then the hand-off has read the receipts and started its run). Otherwise the hand-off yields, as K056
 *  says. Pure, and judged from the receipts alone, so the job, the hand-off and `started` all agree.
 *  Receipts from before K064 (a job receipt without `seen`, a hand-off receipt without the rule) never
 *  back the job off: two such senders behave exactly as before. */
export function jobBacksOff(h, j, led = []) {
  if (h?.kind !== 'fire' || h.via !== 'handoff' || h.rule !== HANDOFF_RULE || h.id == null) return false;
  if (j?.kind !== 'fire' || j.via === 'handoff' || j.seen == null || j.id == null) return false;
  if (h.id <= j.seen) return false;   // the job read this hand-off's receipt: it judged with that start in view
  // a start the hand-off released (`--failed`) before the job's receipt was written keeps nothing: the job starts
  if (led.some((f) => f.kind === 'fail' && f.via === 'handoff' && f.released === h.id && f.id != null && f.id < j.id)) return false;
  return (h.seen != null && j.id <= h.seen) || j.at > h.at + HANDOFF_SETTLE_MS;
}

/** Two starts written at the same moment: who keeps it? Pure. `mine` is this hand-off's receipt id,
 *  `fires` the receipts written since its decision read them. A hand-off yields to a job receipt beside
 *  its own unless that job backs off (jobBacksOff, K064: the job's receipt came after its settle time);
 *  between hand-offs the earliest receipt keeps the start. */
export function keepsStart(mine, fires) {
  const near = fires.filter((f) => f.id !== mine);
  const me = fires.find((f) => f.id === mine);
  if (!me) return false;   // its own receipt cannot be read back: no start on an unread count
  if (near.some((f) => f.via !== 'handoff' && !jobBacksOff(me, f))) return false;
  return !near.some((f) => f.at < me.at || (f.at === me.at && Number(f.id) < Number(mine)));
}

// --- K127: one start path. A project's run task has its own clock; its first step is the gate, its last the chain -----

/** K127: the receiver's own run-start mark (`startMark` in RUN_TASK_FILE): a comment whose body starts with this text,
 *  by an account that may write, is a run's start, beside USED_MARK. Plain text of 3 to 80 characters, else none. */
export function startMarkOf(text) {
  let v = null;
  try { v = JSON.parse(text)?.startMark; } catch { return null; }
  return typeof v === 'string' && v.trim().length >= 3 && v.trim().length <= 80 && !v.includes('\n') ? v.trim() : null;
}

/** K127: when runs started (USED_MARK, or the receiver's own start mark), which of those a gate started with no chain
 *  receipt among its asks (GATE_OUTSIDE_MARK: an outside start, which breaks a chain), and when a run said it ended
 *  (ENDED_MARK), in ms, oldest first; only comments by an account that may write. Pure. */
export function runMarks({ comments = [], writers = new Set(), startMark = null }) {
  const starts = [], ends = [], outside = [];
  for (const c of comments) {
    if (!writer(c, writers)) continue;
    const b = String(c.body || '').trimStart(), at = Date.parse(c.created_at);
    if (!Number.isFinite(at)) continue;
    if (b.startsWith(USED_MARK) || (startMark && b.startsWith(startMark))) { starts.push(at); if (b.startsWith(USED_MARK) && b.includes(GATE_OUTSIDE_MARK)) outside.push(at); }
    else if (b.startsWith(ENDED_MARK)) ends.push(at);
  }
  return { starts: starts.sort((a, b) => a - b), ends: ends.sort((a, b) => a - b), outside: outside.sort((a, b) => a - b) };
}

/** K127: the start receipts that are asks: every receipt (the job's, a hand-off's, a chain's) that was not marked
 *  failed or released, edited ones left out. A job receipt is failed when the job's next mark after it is a fail mark;
 *  a hand-off's or chain's when a fail mark names it released. { at, issue, via, chain, id }, oldest first. Pure. */
export function receiptAsks(led = []) {
  const out = [];
  led.forEach((e, i) => {
    if (e.kind !== 'fire' || e.via === 'edited') return;
    if (e.via === 'handoff') { if (led.some((f) => f.kind === 'fail' && f.via === 'handoff' && e.id != null && f.released === e.id)) return; }
    else if (led.slice(i + 1).find((f) => (f.kind === 'fire' && f.via !== 'handoff') || (f.kind === 'fail' && f.via !== 'handoff'))?.kind === 'fail') return;
    out.push({ at: e.at, issue: e.issue ?? null, via: e.via, chain: e.chain ?? null, id: e.id ?? null });
  });
  return out;
}
const askKey = (a) => `${a.chain ? 'chain' : a.via === 'handoff' ? 'handoff' : 'job'}${a.issue != null ? `:#${a.issue}` : ''}`;

/** K127, the gate: a run's first step, whatever started it (its own clock, the run before it, a hand-off). Pure.
 *  in: { now, starts, ends (runMarks), asks (receiptAsks), queue: [{ number, wokenAt }] (open `wake` items, not stopped,
 *        not STATE; wokenAt null when unread), kept: [n] (the last run's "Run ended" keep), inbox: [{ key, createdAt }]
 *        (queued requests), stopped: [n], paused, fires24h, cap, live, ask, late (minutes) }
 *  out: { act: start|nothing|off, why, keys }
 *  off: wakes are paused (`wake-paused`; a person lifts it). nothing: a run started under `live` minutes ago and has not
 *  ended (it reads the queue, and its end chains the next), or the daily cap is reached. start: an ask no run took yet:
 *  a receipt newer than the last run start and under `ask` minutes old; a `wake` item labelled after the last run start,
 *  kept by its end, or left by a run that never ended; a queued inbox request `late` minutes old that no run started
 *  after. Items are the state itself, so they have no age limit: one run takes them and the next asks again only when
 *  they are woken again. Otherwise nothing. */
export function gateDecide({ now = Date.now(), starts = [], ends = [], asks = [], queue = [], kept = [], inbox = [], stopped = [], paused = false, fires24h = 0, cap = DAILY_CAP, live = GATE_LIVE_MIN, ask = GATE_ASK_MIN, late = INBOX_LATE_MIN }) {
  if (paused) return { act: 'off', why: `wakes are paused (\`${PAUSED}\`); only a person lifts that`, keys: [] };
  const lastRun = starts.length ? Math.max(...starts) : null, lastEnd = ends.length ? Math.max(...ends) : null;
  const ended = lastRun != null && lastEnd != null && lastEnd >= lastRun;
  if (lastRun != null && !ended && now - lastRun < live * 60e3)
    return { act: 'nothing', why: `a run started ${Math.round((now - lastRun) / 60e3)} minutes ago and has not ended: it reads the queue, and its end chains the next run`, keys: [] };
  if (fires24h >= cap) return { act: 'nothing', why: `the daily cap is reached (${fires24h} of ${cap} starts in 24 h)`, keys: [] };
  const keys = [];
  const died = lastRun != null && !ended;
  // a run that never ended took nothing written after its start: such an ask has no age limit (it may have hidden a clock start)
  for (const a of asks) if ((lastRun == null || a.at > lastRun) && (died || now - a.at < ask * 60e3) && !stopped.includes(a.issue)) keys.push(askKey(a));
  for (const q of queue) if (lastRun == null || died || q.wokenAt == null || q.wokenAt > lastRun || kept.includes(q.number)) keys.push(`wake:#${q.number}`);
  for (const r of inbox) if (now - r.createdAt >= late * 60e3 && (lastRun == null || lastRun < r.createdAt + late * 60e3)) keys.push(`inbox:${r.key}`);
  const uniq = [...new Set(keys)];
  if (uniq.length) return { act: 'start', why: `a start was asked for and no run took it yet: ${uniq.join(' ')}${died ? ' (the last run never said it ended)' : ''}`, keys: uniq };
  return { act: 'nothing', why: 'no run is on and nothing asked for one', keys: [] };
}

/** K127, the chain: after a run posted "Run ended", does it start its successor itself? The job's own decision on "Run
 *  ended" (decide, event `ended`), taken by the run, for a project whose runs start from inside (no job, no holder
 *  thread). Pure.
 *  in: { ledger, runStart (ms, this run's start; null when none was recorded), endedAt (ms, its "Run ended" after that
 *        start; null when none), named: [n] (its next items, open and not stopped), kept: [n], queue: [{ number,
 *        wokenAt }] (as gateDecide), during: [n|null] (issues of receipts written while it ran, open and not stopped;
 *        null for one that named none), outside (runMarks: outside starts), paused, cap, now, task (runTask), byLabel }
 *  out: { act: start|nothing, why, target, chain: next|queue }
 *  Every cap and stop of decide holds: the daily and per-issue caps, a stop for good, the failed-start pause and the
 *  chain stop (CHAIN_STOP queue starts in a row since the last outside start and within CHAIN_WINDOW_H; a named next
 *  item neither extends nor ends a chain, K118). A session
 *  sets no stop: where the job would pause or stop an item, the chain only ends and the clock takes the rest. */
export function chainDecide({ ledger: led = [], runStart = null, endedAt = null, named = [], kept = [], queue = [], during = [], outside = [], paused = false, cap = DAILY_CAP, now = Date.now(), task = null, byLabel = false }) {
  const no = (why) => ({ act: 'nothing', why });
  if (endedAt == null) return no(`no "Run ended" after this run's start: post it first (\`wake.mjs ended\`)`);
  if (led.some((e) => e.kind === 'fire' && e.at >= endedAt)) return no('a start was already written after this run ended: one chain per run end, never twice');
  const fresh = queue.filter((q) => runStart == null || q.wokenAt == null || q.wokenAt > runStart).map((q) => q.number);
  const q = [...new Set([...named, ...kept, ...fresh, ...during.filter((n) => n != null)])];
  // the chain stop counts only links after the last outside start (a clock or other gate start no chain receipt asked
  // for: GATE_OUTSIDE_MARK) and within CHAIN_WINDOW_H, so old links never refuse every later chain
  const chainFrom = Math.max(now - CHAIN_WINDOW_H * HOUR, ...outside);
  let d = decide({ event: 'ended', ended: true, claim: false, paused, ledger: led, queue: q, next: named, now, cap, chainFrom });
  if (d.act === 'none' && !q.length && during.includes(null)) {
    d = decide({ event: 'handoff', issue: null, paused, ledger: led, now, cap, chainFrom });
    if (d.act === 'fire') d = { ...d, via: 'queue', why: 'a start asked for while this run was on named no item' };
  }
  if (d.act === 'pause' || d.act === 'stop-item') return no(`${d.why}: the chain ends here and the clock start takes the rest (a session sets no stop)`);
  if (d.act !== 'fire') return no(d.why);
  if (byLabel) return no(`${RUN_TASK_FILE} says this repository starts by label: its own job starts the next run on "Run ended"`);
  if (!task) return no(`${RUN_TASK_FILE} names no runTask: the clock start takes the rest`);
  return { act: 'start', why: d.why, target: d.target ?? null, chain: d.via === 'next' ? 'next' : 'queue' };
}

/** The STATE issue a hand-off reads: the job's own; else, in a repository whose coordinator keeps one by
 *  hand, the oldest open issue labelled so. Never opened, reopened or written to find it. */
async function handoffState(repo) {
  const own = await stateIssue(repo, { open: false });
  if (own && own.state === 'open') return own;
  return (await pages(`/repos/${repo}/issues?state=open&labels=${STATE}&sort=created&direction=asc`)).filter((i) => !i.pull_request)[0] || null;
}

const SLUG = /^[\w.-]+\/[\w.-]+$/;

async function runHandoff(repo, { issue, from, failed, dry, task: given }) {
  const who = SLUG.test(String(from || '')) ? from : 'another project';
  const done = (say, why) => console.log(`HANDOFF: ${say} ${String(why).replace(/\s+/g, ' ').slice(0, 300)}`);
  const st = await handoffState(repo);
  if (!st) return done('NOTHING', `${repo} has no open coordinator state issue (label ${STATE}): nothing to read a claim or a cap from`);
  const { led, unanswered, ended } = await receiptsWithStart(repo);
  let it = null;
  if (issue) {
    const i = await gh('GET', `/repos/${repo}/issues/${issue}`);
    it = { number: i.number, open: i.state === 'open', labels: names(i), isState: i.number === st.number };
  }
  const can = !!it && it.open && !it.isState && !it.labels.includes(STOPPED);
  const queueIt = async () => { if (can && !it.labels.includes(WAKE) && !dry) await gh('POST', `/repos/${repo}/issues/${it.number}/labels`, { labels: [WAKE] }); };
  if (failed !== undefined) {
    // the start being released is the newest hand-off receipt for this item (another sender's receipt, one
    // that yielded, may be newer), recent, not already marked failed, and with no run of the job after it
    // (a job receipt that backed off from this start, K064, is no run: the claim is still this start's).
    // #98: read after the read wait, from the STATE issue's own comments, so a job that claimed just before and
    // whose receipt is still landing is seen: its claim is never taken from it
    let led = [];
    if (!dry) await new Promise((r) => setTimeout(r, readMs()));
    try { led = await reread(async () => ledgerOf(repo, await stateComments(repo, st.number, (HANDOFF_RELEASE_MIN + 5) * 60e3))); }
    catch (e) { return done('NOTHING', `the receipts could not be read (${String(e.message).slice(0, 120)}), so nothing is released; the claim waits for the next decision`); }
    const last = led.filter((e) => e.kind === 'fire' && e.via === 'handoff' && (e.issue ?? null) === (it?.number ?? null)).at(-1);
    if (!last || Date.now() - last.at > HANDOFF_RELEASE_MIN * 60e3 || led.some((e) => e.at >= last.at && ((e.kind === 'fail' && e.via === 'handoff') || (e.kind === 'fire' && e.via !== 'handoff' && !jobBacksOff(last, e, led))))) return done('NOTHING', 'no hand-off start is open here: nothing released');
    if (!dry) {
      await unclaim(repo, st.number);
      await comment(repo, st.number, `${HANDOFF_FAIL_MARK}<!-- released ${JSON.stringify({ id: last.id })} -->\nNot started from inside (hand-off from ${who}): ${String(failed).replace(/\s+/g, ' ').slice(0, 160)}.`);
      await queueIt();
    }
    return done(can ? 'QUEUED' : 'NOTHING', `the start failed and is marked so${can ? `; \`${WAKE}\` stays on #${it.number} for the next start` : ''}`);
  }
  const labelled = async (l) => (await pages(`/repos/${repo}/issues?state=open&labels=${l}`)).map((i) => i.number);
  const claimed = await labelled(CLAIM), paused = (await labelled(PAUSED)).length > 0;
  const queue = (await pages(`/repos/${repo}/issues?state=open&labels=${WAKE}&sort=created&direction=asc`)).filter((i) => i.number !== st.number && !names(i).includes(STOPPED)).map((i) => i.number);
  // the receiver's own file: its run task, and its daily cap where it lowered one (WAKE_DAILY_CAP is an
  // Actions variable no session can read, so a repository that lowers it writes the same number here)
  let file = '';
  try { file = Buffer.from((await gh('GET', `/repos/${repo}/contents/${RUN_TASK_FILE}`)).content || '', 'base64').toString('utf8'); } catch { /* no file */ }
  const d = decide({ event: 'handoff', issue: it, claim: claimed.length > 0, paused, ledger: led, queue, now: Date.now(), cap: Math.min(capOf(file), capFrom(process.env.WAKE_DAILY_CAP)), unanswered, ended });
  let task = null;
  if (d.act === 'fire') {
    task = runTaskOf(file);
    // the sender may name the task only while the receiver names none: the receiver's own word wins
    if (!task) task = runTaskOf(JSON.stringify({ runTask: given }));
  }
  const p = handoffPlan(d, { task, issue: it, byLabel: labelStartOf(file) });
  if (p.rewake) {
    if (dry) return done('DRY', `would wake #${it.number} again; ${p.why}; nothing written`);
    if (d.clearClaim) for (const n of claimed) await unclaim(repo, n);   // K095: a dead label start's claim
    await gh('DELETE', `/repos/${repo}/issues/${it.number}/labels/${WAKE}`).catch(() => {});
    await gh('POST', `/repos/${repo}/issues/${it.number}/labels`, { labels: [WAKE] });
    return done(p.say, p.why);
  }
  if (p.label) await queueIt();
  if (!p.claim) return done(p.say, `${p.why}${p.label ? `; \`${WAKE}\` is on #${it.number}: the run that is on, or the next start, takes it` : ''}`);
  if (!dry) {
    if (d.clearClaim) for (const n of claimed) await unclaim(repo, n);
    await gh('POST', `/repos/${repo}/issues/${st.number}/labels`, { labels: [CLAIM] });   // claim before the run exists
    // the receipt comes BEFORE the start, as the job's does: no run starts uncounted
    const seen = new Set(led.filter((e) => e.kind === 'fire').map((e) => e.id));
    // `seen`: the newest receipt this decision read, so `started` (K057) judges its yield exactly as keepsStart does
    const seenMax = Math.max(0, ...[...seen].filter(Number.isInteger));
    // `rule`: this sender keeps its start against a job receipt that comes after its settle time, and that job backs off (K064)
    const mine = await comment(repo, st.number, `${HANDOFF_MARK}${JSON.stringify({ issue: d.target, via: 'handoff', from: who, seen: seenMax, rule: HANDOFF_RULE })} -->\nStarting a run from inside (hand-off from ${who}${d.target != null ? ` for #${d.target}` : ''}).`);
    // one run at a time, also when two starts are written at the same moment: wait, then read who else
    // wrote a receipt around this one. The loser starts nothing; its receipt stays counted and the claim
    // stays with the start that keeps it.
    await new Promise((r) => setTimeout(r, readMs()));
    // #98: read back from the STATE issue's own comments, which show a receipt written inside the settle time at once
    let near;
    try { near = (await reread(async () => ledgerOf(repo, await stateComments(repo, st.number)))).filter((e) => e.kind === 'fire' && e.id != null && !seen.has(e.id)); }   // every start written since this decision read the receipts
    catch (e) {
      // #102: the read-back failed, so whether another start was written beside this one is unknown. This start is
      // released by a fail mark naming its own receipt: it starts nothing, and the next decision (a wake, the
      // backstop, another hand-off) treats the claim as released while this receipt is still the newest start
      // (decide). The claim itself stays: it may already be another start's, so taking it could give two runs
      const why = `the receipts could not be read back after this receipt (${String(e.message).replace(/\s+/g, ' ').slice(0, 120)})`;
      let marked = !!mine?.id;
      if (marked) await comment(repo, st.number, `${HANDOFF_FAIL_MARK}<!-- released ${JSON.stringify({ id: mine.id })} -->\nNot started from inside (hand-off from ${who}): ${why}.`).catch(() => { marked = false; });
      await queueIt().catch(() => {});
      return done(can ? 'QUEUED' : 'NOTHING', `${why}, so it starts nothing; ${marked ? 'the start is marked failed and the next decision releases its claim' : `the fail mark could not be written either, so the claim waits ${CLAIM_TTL_H} hours`}${can ? `; \`${WAKE}\` is on #${it.number}` : ''}`);
    }
    if (!near.some((e) => e.id === mine?.id)) {
      // its own receipt does not count here (an account that may not write): no start, and no claim left behind
      if (!near.length) await unclaim(repo, st.number);   // the claim is its own only when no other start was written
      await queueIt();
      return done(can ? 'QUEUED' : 'NOTHING', `this account's receipt does not count in ${repo} (it may not write there), so it starts nothing`);
    }
    if (!keepsStart(mine?.id, near)) {
      await queueIt();
      return done(can ? 'QUEUED' : 'NOTHING', `another start was written at the same moment and keeps the run${can ? `; \`${WAKE}\` is on #${it.number} for it` : ''}`);
    }
  }
  if (dry) return done('DRY', `would START ${task} (${repo}${d.target != null ? ` #${d.target}` : ''}); nothing written, start nothing`);
  done('START', `${task} (${repo}${d.target != null ? ` #${d.target}` : ''}): call fire_trigger once with this id and no text (a task that starts a new thread refuses added text; the run reads its queue from the repository); if the call is refused, run handoff again with --failed "<the error>"`);
}

// --- K127: the gate and the chain, read from GitHub ------------------------------------------------------------------
const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, 400);

/** K127: the receiving repository's RUN_TASK_FILE: '' when it has none (404); any other failed read throws. */
async function taskFileOf(repo) {
  try { return Buffer.from((await gh('GET', `/repos/${repo}/contents/${RUN_TASK_FILE}`)).content || '', 'base64').toString('utf8'); }
  catch (e) { if (e.status === 404) return ''; throw e; }
}

/** K127: when the newest `wake` label was set on this issue (ms); null when none is listed or the listing is cut off
 *  (the item then counts as asked: a run too many, never work lost); a failed read throws. */
async function wokenAtOrThrow(repo, n) {
  const { items, cut } = await ghPages(gh, `/repos/${repo}/issues/${n}/events`, { max: 10 });
  if (cut) return null;
  const t = items.filter((e) => e?.event === 'labeled' && e?.label?.name === WAKE).map((e) => Date.parse(e.created_at)).filter(Number.isFinite);
  return t.length ? Math.max(...t) : null;
}

/** K127: the newest "Run ended" by an account that may write, after `after` (ms; null: any), with its keep and next
 *  marks; null when there is none. Pure. */
export function endAfter({ comments = [], writers = new Set(), after = null }) {
  const hit = comments.filter((c) => writer(c, writers) && String(c.body || '').trimStart().startsWith(ENDED_MARK) && (after == null || Date.parse(c.created_at) >= after))
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id ?? 0) - (b.id ?? 0)).at(-1);
  if (!hit) return null;
  const list = (re) => { const m = String(hit.body).match(re); try { return (m ? JSON.parse(m[1]) : []).filter((n) => Number.isInteger(n) && n > 0); } catch { return []; } };
  return { at: Date.parse(hit.created_at), keep: list(/<!-- wake-keep (\[[^\]]*\]) -->/), next: list(/<!-- wake-next (\[[^\]]*\]) -->/) };
}

/** K127: everything the gate and the chain read. The repository's comments (30 days, for the caps) and the STATE
 *  issue's own (a day, which show a comment the moment it exists, #98), one list. Any failed read throws. */
async function readRun(repo) {
  const st = await handoffState(repo);
  if (!st) throw new Error(`${repo} has no open coordinator state issue (label ${STATE})`);
  const file = await taskFileOf(repo);
  const now = Date.now();
  const byId = new Map();
  for (const c of [...await recentComments(repo, now), ...await stateComments(repo, st.number, DAY)]) byId.set(c.id ?? `${c.created_at}\n${c.body}`, c);
  const comments = [...byId.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || (a.id ?? 0) - (b.id ?? 0));
  const writers = await writersOf(repo, comments);
  const led = ledger(comments, { writers });
  const { starts, ends, outside } = runMarks({ comments, writers, startMark: startMarkOf(file) });
  const stopped = (await pages(`/repos/${repo}/issues?state=open&labels=${STOPPED}`)).map((i) => i.number);
  const paused = (await pages(`/repos/${repo}/issues?state=open&labels=${PAUSED}`)).length > 0;
  const queue = [];
  for (const i of await pages(`/repos/${repo}/issues?state=open&labels=${WAKE}&sort=created&direction=asc`)) {
    if (i.number === st.number || names(i).includes(STOPPED)) continue;
    queue.push({ number: i.number, wokenAt: await wokenAtOrThrow(repo, i.number) });
  }
  return { st, file, comments, writers, led, starts, ends, outside, stopped, paused, queue, now, cap: Math.min(capOf(file), capFrom(process.env.WAKE_DAILY_CAP)) };
}

/** K127: the queued inbox requests (inbox.mjs `requestOf`: the `inbox` label, a trusted author, State queued) of these
 *  repositories, as { key, createdAt }. A failed or cut-off read throws. */
async function queuedRequests(repos) {
  const { requestOf } = await import('./inbox.mjs');
  const out = [];
  for (const r of repos) {
    const { items, cut } = await ghPages(gh, `/repos/${r}/issues?labels=inbox&state=open&sort=created&direction=asc`, { max: 10 });
    if (cut) throw new Error(`more than 1000 open inbox requests in ${r}: they cannot all be read`);
    for (const i of items) {
      const q = requestOf(i);
      if (q && q.state === 'open' && /^queued\b/i.test(String(q.fields?.State || ''))) out.push({ key: `${r}#${i.number}`, createdAt: Date.parse(i.created_at) });
    }
  }
  return out;
}

async function runGate(repo, { dry = false, inboxRepos = [repo] } = {}) {
  const say = (w, why) => console.log(`WAKE-GATE: ${w} ${oneLine(why)}`);
  const failed = (why) => { say('FAILED', why); process.exitCode = 1; };
  let s, inbox;
  try { s = await readRun(repo); inbox = await queuedRequests(inboxRepos); }
  catch (e) { return failed(`a read failed, so no decision is made (${String(e.message).slice(0, 200)})`); }
  const lastRun = s.starts.length ? Math.max(...s.starts) : null;
  const end = lastRun == null ? null : endAfter({ comments: s.comments, writers: s.writers, after: lastRun });
  const g = gateDecide({ now: s.now, starts: s.starts, ends: s.ends, asks: receiptAsks(s.led), queue: s.queue, kept: end?.keep ?? [], inbox, stopped: s.stopped,
    paused: s.paused, fires24h: s.led.filter((e) => e.kind === 'fire' && s.now - e.at < DAY).length, cap: s.cap });
  if (g.act === 'off') return say('OFF', g.why);
  if (g.act === 'nothing') return say('NOTHING', g.why);
  if (dry) return say('START', `${g.why} (dry: nothing written)`);
  // the start is spent by one "Run started" record on the STATE issue (the mark `started` writes); of two gates at once
  // the older record wins, and the other takes its own back and ends quietly
  let mine;
  const outside = !g.keys.some((k) => k.startsWith('chain'));
  try { mine = await gh('POST', `/repos/${repo}/issues/${s.st.number}/comments`, { body: `${USED_MARK}\nRun started (gate, K127: ${g.keys.join(' ')}).${outside ? `\n${GATE_OUTSIDE_MARK}` : ''}` }); }
  catch (e) { return failed(`the start could not be recorded on #${s.st.number} (${String(e.message).slice(0, 160)})`); }
  // a record that cannot be taken back would hold every start for the live window: that is a failure, said so
  const takeBack = async () => { if (!mine?.id) return true; return gh('DELETE', `/repos/${repo}/issues/comments/${mine.id}`).then(() => true, () => false); };
  const kept = (ok) => (ok ? 'taken back' : `and could not be taken back (comment ${mine?.id}): remove it, or starts wait ${GATE_LIVE_MIN} minutes`);
  try {
    if (!mine?.id || !writer(mine, await writersOf(repo, [mine]))) return failed(`the start was recorded on #${s.st.number} by an account that may not write there, so it would not count; ${kept(await takeBack())}`);
    let seen = [];
    for (let i = 0; i < 4; i++) {
      const now2 = await stateComments(repo, s.st.number, DAY);
      seen = usedSince(now2, (lastRun ?? 0) + 1, await writersOf(repo, now2));
      if (seen.some((c) => c.id === mine.id)) break;
      await new Promise((ok) => setTimeout(ok, Number(process.env.WAKE_REREAD_MS ?? 1500)));
    }
    const first = [...seen.filter((c) => c.id !== mine.id), mine].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)[0];
    if (first.id !== mine.id) {
      if (!(await takeBack())) return failed(`another run took this start first, and this run's record ${kept(false)}`);
      return say('NOTHING', 'another run took this start first: it reads the queue');
    }
  } catch (e) { return failed(`the start could not be read back (${String(e.message).slice(0, 160)}); its record is ${kept(await takeBack())}`); }
  say('START', g.why);
}

async function runNext(repo, { dry = false } = {}) {
  const say = (w, why) => console.log(`WAKE-NEXT: ${w} ${oneLine(why)}`);
  const failed = (why) => { say('FAILED', why); process.exitCode = 1; };
  let s, d;
  try {
    s = await readRun(repo);
    const runStart = s.starts.length ? Math.max(...s.starts) : null;
    const end = endAfter({ comments: s.comments, writers: s.writers, after: runStart });
    const live = async (n) => { if (n == null) return null; if (n === s.st.number) return undefined; const i = await gh('GET', `/repos/${repo}/issues/${n}`); return i.state === 'open' && !names(i).includes(STOPPED) ? n : undefined; };
    const keepOpen = async (l) => { const out = []; for (const n of l) { const v = await live(n); if (v !== undefined) out.push(v); } return out; };
    const during = end ? await keepOpen(receiptAsks(s.led).filter((a) => (runStart == null || a.at > runStart) && a.at < end.at).map((a) => a.issue)) : [];
    d = chainDecide({ ledger: s.led, runStart, endedAt: end?.at ?? null, named: end ? await keepOpen(end.next) : [], kept: end ? await keepOpen(end.keep) : [], queue: s.queue, during, outside: s.outside,
      paused: s.paused, cap: s.cap, now: Date.now(), task: runTaskOf(s.file), byLabel: labelStartOf(s.file) });
  } catch (e) { return failed(`a read failed, so no chain is decided (${String(e.message).slice(0, 200)})`); }
  if (d.act !== 'start') return say('NOTHING', d.why);
  const task = runTaskOf(s.file), at = d.target != null ? ` #${d.target}` : '';
  if (dry) return say('DRY', `would START ${task} (${repo}${at}): ${d.why}; nothing written`);
  // the receipt comes BEFORE the start, as every start's does: a hand-off receipt marked `chain`, counted in every cap
  const seen = Math.max(0, ...s.led.filter((e) => e.kind === 'fire' && Number.isInteger(e.id)).map((e) => e.id));
  let mine;
  try { mine = await gh('POST', `/repos/${repo}/issues/${s.st.number}/comments`, { body: `${HANDOFF_MARK}${JSON.stringify({ issue: d.target, via: 'handoff', from: repo, seen, rule: HANDOFF_RULE, chain: d.chain })} -->\nChained start (K127): the run ended and work waits${at ? ` (${at.trim()})` : ''}; the run starts its successor itself.` }); }
  catch (e) { return failed(`the chain receipt could not be written on #${s.st.number} (${String(e.message).slice(0, 160)})`); }
  let counts = false;
  const drop = () => (mine?.id ? gh('DELETE', `/repos/${repo}/issues/comments/${mine.id}`).then(() => 'taken back', () => `not taken back (comment ${mine.id})`) : 'none written');
  try { counts = !!mine?.id && writer(mine, await writersOf(repo, [mine])); }
  catch (e) { return failed(`whether this account may write in ${repo} could not be read (${String(e.message).slice(0, 120)}), so nothing starts; the receipt is ${await drop()}`); }
  if (!counts) { const how = await drop(); return how === 'taken back' ? say('NOTHING', `this account's receipt does not count in ${repo} (it may not write there), so nothing starts`) : failed(`this account's receipt does not count in ${repo}, and it is ${how}`); }
  // the item waits as a queued wake too, so the run that starts sees it in its queue
  if (d.target != null) await gh('POST', `/repos/${repo}/issues/${d.target}/labels`, { labels: [WAKE] }).catch(() => {});
  say('START', `${task} (${repo}${at}): ${d.why}. Call fire_trigger once with this id and no text; never twice. If the call is refused, run \`node .harness/tools/wake.mjs handoff --repo ${repo}${d.target != null ? ` --issue ${d.target}` : ''} --failed "<the error>"\``);
}

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

async function main() {
  const [cmd] = argv;
  const repo = opt('--repo');
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('--repo owner/name is required');
  const issue = opt('--issue') ? Number(opt('--issue')) : null;
  if (issue !== null && !Number.isInteger(issue)) throw new Error('--issue must be a number');
  if (cmd === 'fire') return runFire(repo, { event: opt('--event'), issue, label: opt('--label') });
  if (cmd === 'handoff') return runHandoff(repo, { issue, from: opt('--from'), failed: argv.includes('--failed') ? String(opt('--failed') ?? '') : undefined, dry: argv.includes('--dry'), task: opt('--task') });
  if (cmd === 'gate') {
    const also = argv.includes('--inbox-repos') ? String(opt('--inbox-repos') ?? '').split(',').map((x) => x.trim()).filter(Boolean) : [];
    if (also.some((r) => !SLUG.test(r))) throw new Error('--inbox-repos takes owner/name[,owner/name]');
    return runGate(repo, { dry: argv.includes('--dry'), inboxRepos: [...new Set([repo, ...also])] });
  }
  if (cmd === 'next') return runNext(repo, { dry: argv.includes('--dry') });
  if (cmd === 'started') {
    // The run obeys the first word of the line. OK is given once per receipt: this command spends the
    // start with one comment on the STATE issue, and the oldest such comment since the receipt wins.
    const st = await stateIssue(repo, { open: false });
    const refuse = (why) => { console.log(`WAKE-START: REFUSED — ${why}`); process.exitCode = 4; };
    if (!st) return refuse('there is no STATE issue');
    // #98: the STATE issue's own comments, a day back: every receipt and "started" record is written there
    const all = await stateComments(repo, st.number, DAY), writers = await writersOf(repo, all);
    const led = ledger(all, { writers }), stateClaimed = st.state === 'open' && names(st).includes(CLAIM);
    // first which receipt is the start, then whether a run already spent that one
    const r0 = startOk({ ledger: led, stateClaimed });
    const r = r0.ok ? startOk({ ledger: led, stateClaimed, used: usedSince(all, r0.at, writers).length }) : r0;
    if (!r.ok) return refuse(r.why);
    let mine;
    try { mine = await gh('POST', `/repos/${repo}/issues/${st.number}/comments`, { body: `${USED_MARK}\nRun started (label start${r.issue != null ? `, woken by #${r.issue}` : ''}).` }); }
    catch (e) { return refuse(`the start could not be recorded on #${st.number} (${String(e.message).slice(0, 120)})`); }
    let mineWrites = false;
    try { mineWrites = !!mine?.id && writer(mine, await writersOf(repo, [mine])); } catch { /* unread: not a record that counts */ }
    if (!mineWrites) {
      // #102: a refused run's record must not spend the start later, when a permission read that failed once
      // succeeds: it is taken back, so the job's start stays for a run that may work
      let gone = !mine?.id;
      if (mine?.id) await gh('DELETE', `/repos/${repo}/issues/comments/${mine.id}`).then(() => { gone = true; }, () => {});
      return refuse(`the start could not be recorded on #${st.number} by an account that may write${gone ? '' : `; its record could not be taken back either (comment ${mine.id})`}`);
    }
    // two runs racing: the older record wins. A listing that does not show this run's own comment yet
    // is read again; one that never shows it, and shows no other, is no reason to waste the start.
    let seen = [];
    for (let i = 0; i < 4; i++) {
      const now2 = await stateComments(repo, st.number, DAY);
      seen = usedSince(now2, r.at, await writersOf(repo, now2));
      if (seen.some((c) => c.id === mine.id)) break;
      await new Promise((ok) => setTimeout(ok, Number(process.env.WAKE_REREAD_MS ?? 1500)));
    }
    const first = [...seen.filter((c) => c.id !== mine.id), mine].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)[0];
    if (first.id !== mine.id) return refuse('another run took this start first');
    console.log(`WAKE-START: OK — ${r.why}`);
    return;
  }
  if (cmd === 'ended') {
    // K100: the run's last step. One comment on the STATE issue; the job reads it (issue_comment), releases
    // the claim itself and starts the next queued wake. It touches no label: only the job claims and clears.
    const st = await handoffState(repo);
    const refuse = (why) => { console.log(`WAKE-END: REFUSED — ${why}`); process.exitCode = 4; };
    if (!st) return refuse('there is no open STATE issue');
    const keep = argv.includes('--keep') ? String(opt('--keep') ?? '').split(',').map((x) => Number(x.trim())) : [];
    if (keep.some((n) => !Number.isInteger(n) || n < 1)) return refuse('--keep takes issue numbers (12 or 12,15)');
    const asked = nextArgs(argv.includes('--next') ? (opt('--next') ?? '') : null, st.number);
    if (asked.error) return refuse(asked.error);
    // run end names the next item: `wake` goes on first, so the job's "Run ended" decision sees it queued
    const next = [], read = [];
    for (const n of asked.next) {
      let i;
      try { i = await gh('GET', `/repos/${repo}/issues/${n}`); } catch (e) { console.log(`wake: #${n} could not be read (${String(e.message).slice(0, 100)}); not named next`); continue; }
      if (i.state !== 'open') { console.log(`wake: #${n} is closed; not named next`); continue; }
      if (names(i).includes(STOPPED)) { console.log(`wake: #${n} carries ${STOPPED}; skipped (a person lifts that)`); continue; }
      read.push(i);
    }
    // K118: the usage guard (budget.mjs): near a limit only top items are named; at OUT none, the queue waits for the reset
    let level = 'OK';
    if (read.length) {
      let core = null;
      try { core = (await gh('GET', '/rate_limit'))?.resources?.core ?? null; } catch { /* unread counts as LOW */ }
      // the feed's allowances and runners count too when the run has the feed (--feed <status.json> | --feed-git <clone>)
      let feed = null;
      try { feed = loadFeed({ file: argv.includes('--feed') ? opt('--feed') : undefined, git: argv.includes('--feed-git') ? opt('--feed-git') : undefined }); }
      catch (e) { console.log(`wake: the status feed could not be read (${String(e.message).slice(0, 100)}); GitHub's budget alone is counted`); }
      const g = guard({ core, feed });
      level = g.level;
      if (level !== 'OK') console.log(`wake: usage guard ${level}${g.reasons.length ? ` (${g.reasons.join('; ')})` : ''}`);
    }
    const top = (process.env.WAKE_TOP_LABELS || '').split(',').map((x) => x.trim()).filter(Boolean);
    const gn = guardNext({ level, items: read.map((i) => ({ number: i.number, labels: names(i) })), top: top.length ? top : TOP_LABELS });
    if (gn.held.length) console.log(`wake: not named next while the guard is ${level}: ${gn.held.map((n) => `#${n}`).join(' ')} (left for a later run)`);
    for (const n of gn.next) {
      const i = read.find((x) => x.number === n);
      try { if (!names(i).includes(WAKE)) await gh('POST', `/repos/${repo}/issues/${n}/labels`, { labels: [WAKE] }); next.push(n); }
      catch (e) { console.log(`wake: \`${WAKE}\` could not be put on #${n} (${String(e.message).slice(0, 100)}); not named next`); }
    }
    let mine;
    try { mine = await gh('POST', `/repos/${repo}/issues/${st.number}/comments`, { body: `${ENDED_MARK}\nRun ended.${keep.length ? `\n${KEEP_MARK}${JSON.stringify(keep)} -->\nKept woken: ${keep.map((n) => `#${n}`).join(' ')}.` : ''}${next.length ? `\n${NEXT_MARK}${JSON.stringify(next)} -->\nNext: ${next.map((n) => `#${n}`).join(' ')}.` : ''}` }); }
    catch (e) { return refuse(`the end could not be recorded on #${st.number} (${String(e.message).slice(0, 120)})`); }
    let counts = false;
    try { counts = !!mine?.id && writer(mine, await writersOf(repo, [mine])); } catch { /* unread: not a record that counts */ }
    if (!counts) return refuse(`the end was posted on #${st.number} by an account that may not write, so it releases nothing`);
    console.log(`WAKE-END: OK — recorded on #${st.number}; ${argv.includes('--chain') ? 'the chain decides next (K127)' : 'the job releases the claim and starts the next queued wake'}${next.length ? `; next: ${next.map((n) => `#${n}`).join(' ')}` : ''}`);
    // K127: a run whose project starts from inside chains its successor itself; WAKE-NEXT is the last line
    if (argv.includes('--chain')) return runNext(repo);
    return;
  }
  if (cmd === 'status') {
    // kit#112: the state issue the hand-off reads, so a repository whose coordinator keeps it by hand is read too
    const st = await handoffState(repo);
    if (!st) { console.log(JSON.stringify({ state: null })); return; }
    const { led, unanswered, ended } = await receiptsWithStart(repo);
    const now = Date.now(), lastFire = led.filter((e) => e.kind === 'fire').at(-1);
    const claimed = (await pages(`/repos/${repo}/issues?state=open&labels=${CLAIM}`)).map((i) => i.number);
    console.log(JSON.stringify({ state: st.number, stateBy: isState(st) ? 'job' : 'hand', claim: claimed, startUnanswered: unanswered, runEnded: ended, fires24h: led.filter((e) => e.kind === 'fire' && now - e.at < DAY).length,
      cap: capFrom(process.env.WAKE_DAILY_CAP), failStreak: failStreak(led),
      paused: (await pages(`/repos/${repo}/issues?state=open&labels=${PAUSED}`)).length > 0,
      backstopOff: (await pages(`/repos/${repo}/issues?state=open&labels=${BACKSTOP_OFF}`)).length > 0,
      stopped: (await pages(`/repos/${repo}/issues?state=open&labels=${STOPPED}`)).map((i) => i.number), emptyStreak: led.filter((e) => e.kind === 'empty' && (!lastFire || e.at > lastFire.at)).length,
      queue: (await pages(`/repos/${repo}/issues?state=open&labels=${WAKE}`)).filter((i) => i.number !== st.number).map((i) => i.number) }));
    return;
  }
  throw new Error('usage: wake.mjs fire|started|ended|status|handoff|gate|next  (see the header of this file)');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  viaProxy();   // K122, as inbox.mjs: in a session behind a proxy, start again with NODE_USE_ENV_PROXY so fetch uses it
  main().catch((e) => { console.error(`wake: ${e.message}`); process.exit(1); });
}
