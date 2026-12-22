#!/usr/bin/env node
// budget — the usage guard (K118): may this session start more work now, and which?
//
//   node .harness/tools/budget.mjs check [--need <n>] [--top] [--feed <status.json> | --feed-git <clone>]
//                                        [--json] [--alert <owner/repo> --app <app>]
//
// What it reads, all free of GitHub's hourly limit:
// - GitHub's hourly request budget of the account this session's token acts for (GET /rate_limit costs none of
//   it). Every token of one account (personal tokens, OAuth and GitHub App user tokens: each AI session, Codex,
//   the gh on a laptop) spends ONE budget; a workflow's GITHUB_TOKEN and an App installation have their own.
// - The status feed's allowances and runners (a status.json file, or `--feed-git <clone>`: `git fetch` of its
//   `control-center-feed` branch, which is git, not the API): the hosting minutes, the host's builds, the weekly
//   AI allowance, disk, the shared runners. Each allowance's own `level` (ok, watch, serious) is the feed's.
//
// The levels it prints, last line `USAGE-GUARD: OK|LOW|OUT …`, exit 0, 3 or 4:
// - OUT (exit 4): GitHub's budget is under 5% (or under --need), or the weekly AI allowance is serious. Start
//   nothing new; each run in flight finishes its current step and ends. It comes back at the reset it names.
// - LOW (exit 3; 0 with --top): GitHub's budget is under 25% after --need, an allowance is serious, or most
//   runners are offline. Only the top items run (the board's Now, P0); the rest stay queued for the next run.
// - OK (exit 0).
// --alert raises the GitHub budget's own alert for the Control Center (the VPS cannot read this budget, the
// feed shows it from here): one open issue labelled `feed-alert` in that repository, first line
// `<!-- feed-alert {"id":"<app>/github-api",…} -->` (infra I235 reads it), raised at LOW or OUT and closed at OK.
// Exit 2 = usage; 1 = the budget could not be read (no decision on an unread budget: treat as LOW).

import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghClient } from './lib.mjs';

export const LOW_PCT = 25, OUT_PCT = 5;
export const FEED_BRANCH = 'control-center-feed';
export const ALERT_LABEL = 'feed-alert';
export const ALERT_KIND = 'github-api';
const HOLD = { OK: 'every ready item may start', LOW: 'only the top items start (Now, P0); the rest stay queued', OUT: 'nothing new starts; runs in flight end after their current step' };

/** The guard's decision. Pure. in: { core: { remaining, limit, reset } | null, need, feed: status.json | null, now }
 *  out: { level: OK|LOW|OUT, reasons: [string], reset: ISO|null, api: { remaining, limit, pct } | null } */
export function guard({ core = null, need = 0, feed = null, now = Date.now() } = {}) {
  const reasons = [];
  let level = 'OK';
  const up = (l) => { if (l === 'OUT' || (l === 'LOW' && level === 'OK')) level = l; };
  let api = null, reset = null;
  if (core && Number.isFinite(core.limit) && core.limit > 0 && Number.isFinite(core.remaining)) {
    const pct = Math.floor((core.remaining * 100) / core.limit);
    api = { remaining: core.remaining, limit: core.limit, pct };
    reset = Number.isFinite(core.reset) ? new Date(core.reset * 1000).toISOString() : null;
    const at = reset ? ` until ${reset.slice(11, 16)} UTC` : '';
    if (core.remaining <= need || pct < OUT_PCT) { up('OUT'); reasons.push(`GitHub requests: ${core.remaining} of ${core.limit} left this hour${need ? ` (this work needs ${need})` : ''}${at}`); }
    else if (((core.remaining - need) * 100) / core.limit < LOW_PCT) { up('LOW'); reasons.push(`GitHub requests: ${core.remaining} of ${core.limit} left this hour (${pct}%)${at}`); }
  } else { up('LOW'); reasons.push('GitHub requests: the budget could not be read, so it counts as low'); }
  if (feed && typeof feed === 'object') {
    const age = (now - Date.parse(feed.written_at)) / 3600e3;
    if (!(age <= 3)) reasons.push(`the feed is ${Number.isFinite(age) ? `${Math.round(age)} h` : 'of unknown age'} old: its allowances may have moved (not counted)`);
    else {
      for (const a of Array.isArray(feed.allowances) ? feed.allowances : []) {
        if (a?.level !== 'serious') continue;
        const share = Number.isFinite(a.used) && Number.isFinite(a.limit) && a.limit > 0 ? `: ${Math.floor((a.used * 100) / a.limit)}% used` : '';
        if (a.id === 'claude-weekly') { up('OUT'); reasons.push(`the weekly AI allowance is at its serious line${share}`); }
        else { up('LOW'); reasons.push(`${a.id} is at its serious line${share}${a.resets_at ? `, resets ${a.resets_at}` : ''}`); }
      }
      const rs = Array.isArray(feed.details?.runners) ? feed.details.runners : [];
      const off = rs.filter((r) => r && r.online === false);
      if (rs.length && off.length * 2 > rs.length) { up('LOW'); reasons.push(`${off.length} of ${rs.length} runners are offline: ${off.map((r) => r.name).join(', ')}`); }
    }
  }
  return { level, reasons, reset, api };
}

/** The exit code of a decision: OK 0; LOW 3, or 0 for top work; OUT 4. Pure. */
export const exitOf = (level, top = false) => (level === 'OUT' ? 4 : level === 'LOW' && !top ? 3 : 0);

/** The guard's last line. Pure. */
export const line = (d, top = false) => `USAGE-GUARD: ${d.level} — ${HOLD[d.level]}${d.level === 'LOW' && top ? ' (this is top work: it may start)' : ''}${d.reasons.length ? `. ${d.reasons.join('; ')}` : ''}`;

/** The first body line of the GitHub budget's alert. Pure. */
export const alertHead = (app, level) => `<!-- ${ALERT_LABEL} ${JSON.stringify({ id: `${app}/${ALERT_KIND}`, app, kind: ALERT_KIND, level })} -->`;

/** What --alert does with the open alerts of this kind: raise, keep, close or nothing. Pure.
 *  in: { level, open: [{ number, body }], app } out: { act: raise|update|close|none, number?, level? } */
export function alertAct({ level, open = [], app }) {
  const mine = open.filter((i) => String(i.body || '').split('\n')[0].includes(`"id":"${app}/${ALERT_KIND}"`));
  if (level === 'OK') return mine.length ? { act: 'close', numbers: mine.map((i) => i.number) } : { act: 'none' };
  const want = level === 'OUT' ? 'serious' : 'watch';
  if (!mine.length) return { act: 'raise', level: want };
  if (!String(mine[0].body || '').startsWith(alertHead(app, want))) return { act: 'update', number: mine[0].number, level: want };
  return { act: 'none' };
}

/** The status feed: a status.json file, or its branch fetched into a clone by git (no API budget). null when neither is given. */
export function loadFeed({ file, git } = {}) {
  if (file) return JSON.parse(readFileSync(file, 'utf8'));
  if (git) {
    if (!existsSync(git)) throw new Error(`--feed-git ${git}: no such clone`);
    execFileSync('git', ['-C', git, 'fetch', '-q', 'origin', FEED_BRANCH], { stdio: ['ignore', 'ignore', 'pipe'] });
    return JSON.parse(execFileSync('git', ['-C', git, 'show', 'FETCH_HEAD:status.json'], { encoding: 'utf8', maxBuffer: 32 << 20 }));
  }
  return null;
}

async function main(argv = process.argv.slice(2)) {
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv[0] !== 'check') { console.error('usage: budget.mjs check [--need <n>] [--top] [--feed <file> | --feed-git <clone>] [--json] [--alert <owner/repo> --app <app>]'); process.exit(2); }
  const need = Number(opt('--need') ?? 0), top = argv.includes('--top');
  if (!Number.isInteger(need) || need < 0) { console.error('budget: --need takes a whole number'); process.exit(2); }
  const gh = ghClient('harness-budget');
  let core = null, feed = null;
  try { core = (await gh('GET', '/rate_limit'))?.resources?.core ?? null; } catch (e) { console.error(`budget: GitHub's budget could not be read (${String(e.message).slice(0, 160)})`); }
  try { feed = loadFeed({ file: argv.includes('--feed') ? opt('--feed') : undefined, git: argv.includes('--feed-git') ? opt('--feed-git') : undefined }); } catch (e) { console.error(`budget: the feed could not be read (${String(e.message).slice(0, 160)})`); }
  const d = guard({ core, need, feed });
  if (argv.includes('--alert')) {
    const repo = opt('--alert'), app = opt('--app');
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '') || !/^[a-z0-9-]+$/.test(app || '')) { console.error('budget: --alert <owner/repo> needs --app <app>'); process.exit(2); }
    try {
      const open = await gh('GET', `/repos/${repo}/issues?state=open&labels=${ALERT_LABEL}&per_page=100`);
      // the alert is GitHub's budget's own: its level comes from that budget alone, never the feed's lines (those the feed raises itself)
      const g = guard({ core, need: 0 });
      const a = core ? alertAct({ level: g.level, open: Array.isArray(open) ? open : [], app }) : { act: 'none' };
      const text = `GitHub's hourly request budget for the owner's account is ${g.level === 'OUT' ? 'used up' : 'low'}: ${g.api ? `${g.api.remaining} of ${g.api.limit} left` : 'unread'}${g.reset ? `, back at ${g.reset.slice(11, 16)} UTC` : ''}. ${HOLD[g.level]}.`;
      if (a.act === 'raise') await gh('POST', `/repos/${repo}/issues`, { title: `GitHub request budget ${a.level === 'serious' ? 'used up' : 'low'}`, labels: [ALERT_LABEL], body: `${alertHead(app, a.level)}\n${text}` });
      if (a.act === 'update') await gh('PATCH', `/repos/${repo}/issues/${a.number}`, { body: `${alertHead(app, a.level)}\n${text}` });
      if (a.act === 'close') for (const n of a.numbers) await gh('PATCH', `/repos/${repo}/issues/${n}`, { state: 'closed', state_reason: 'completed' });
      console.log(`budget: alert ${a.act}${a.number ? ` #${a.number}` : ''}`);
    } catch (e) { console.error(`budget: the alert could not be written (${String(e.message).slice(0, 160)})`); }
  }
  if (argv.includes('--json')) console.log(JSON.stringify(d));
  console.log(line(d, top));
  process.exitCode = core ? exitOf(d.level, top) : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
