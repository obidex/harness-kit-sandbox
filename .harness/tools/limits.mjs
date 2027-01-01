#!/usr/bin/env node
// limits — a warning at 70% of any limit a full check works under, before it breaks (K137, limits.md). Plain code,
// no AI, no dependencies. The checks that already run record; one step on the default branch reads and keeps cards.
//
// Record (inside a check job; each prints one `LIMIT: {…}` line in the job's log):
//   node limits.mjs run --name build-memory -- npm run build     the heap its Node processes hold, against their limit;
//                                                                exits with the command's own code
//   node limits.mjs size --name app-size --limit-mb 250 --path .next/server [--path …]    what is on disk
//   node limits.mjs note --name db-size --used 410 --limit 500 --unit MB                  a project's own number
// Judge (one step on the default branch; GH_TOKEN with actions read, issues write):
//   node limits.mjs check --repo owner/name [--config .github/limits.json] [--root .] [--post]
//       without a settings file it says so and ends 0: a project switches this on by adding one
//
// Job minutes need no record: every job of the workflow is measured against its `timeout-minutes` (360 without one).
// The settings file:
//   { "app": "erp",                       the name the status feed knows the repository by
//     "workflow": "ci.yml",               the full check
//     "logs": ["checks"],                 jobs whose logs hold LIMIT lines
//     "measure": ["build-memory"],        the limits those lines must give; one with no reading is "not measured"
//     "timeouts": { "replay": 35 },       optional: the minutes of a job whose timeout-minutes is an expression
//     "labels": ["wake"], "runs": 20 }    optional: more labels for a card; runs read (at most 50)
//
// A card is one issue per limit, ever, labelled `feed-alert` (the Control Center shows one line while it is open and
// one when it is closed). Opened or reopened when one of the newest 3 readings is at 70% or more; closed when all
// of them are under. No reading never closes it. Limits with no reading share one card, "not measured".
// Last line `LIMITS: OK | OVER | NOT-MEASURED | FAILED`. Exit 0, 1 FAILED (GitHub unreadable or a card not
// written), 2 usage or a settings file that does not hold.

import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghClient, parseYaml, plainFail } from './lib.mjs';

export const CONFIG = '.github/limits.json';
export const LABEL = 'feed-alert';
export const WARN = 70, SERIOUS = 90;
export const NEWEST = 3, TREND = 6;
export const BUDGET_MS = 90_000; // reading stops here
export const UNMEASURED = 'unmeasured';
const NAME = /^[a-z0-9][a-z0-9-]{0,32}$/;
const PROBE = fileURLToPath(new URL('./limits-probe.cjs', import.meta.url));
const MB = 1024 * 1024;

// --- recording ----------------------------------------------------------------------------------------

export const record = (r) => `LIMIT: ${JSON.stringify(r)}`;
const round = (n) => Math.round(n * 10) / 10;

/** The highest share of its own limit any process reached. Pure. in: [{ used, limit }] in bytes. */
export function worst(seen) {
  let best = null;
  for (const s of seen) if (s && s.used > 0 && s.limit > 0 && (!best || s.used / s.limit > best.used / best.limit)) best = s;
  return best;
}

/** Run a command with the probe in every Node process under it: { code, reading }. */
export async function runMeasured(name, cmd, { env = process.env, stdio = 'inherit' } = {}) {
  let dir = null;
  try { dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'limits-')); } catch { /* not measured */ }
  const probe = /\s/.test(PROBE) ? `"${PROBE}"` : PROBE;
  const child = spawn(cmd[0], cmd.slice(1), { stdio, shell: process.platform === 'win32', env: dir ? { ...env, HARNESS_LIMITS_DIR: dir, NODE_OPTIONS: `${env.NODE_OPTIONS || ''} --require=${probe}`.trim() } : env });
  const pass = (sig) => () => child.kill(sig);
  const hooks = ['SIGINT', 'SIGTERM'].map((s) => [s, pass(s)]);
  for (const [s, f] of hooks) process.on(s, f);
  const code = await new Promise((done) => {
    child.on('error', (e) => { console.error(`limits: ${cmd[0]} did not start (${e.message})`); done(127); });
    child.on('close', (c, sig) => done(c ?? 128 + (constants.signals[sig] || 0)));
  });
  for (const [s, f] of hooks) process.off(s, f);
  const seen = [];
  try {
    for (const f of readdirSync(dir)) { try { seen.push(JSON.parse(readFileSync(join(dir, f), 'utf8'))); } catch { /* cut short */ } }
    rmSync(dir, { recursive: true, force: true });
  } catch { /* nothing seen */ }
  const w = worst(seen);
  return { code, reading: w ? { name, used: round(w.used / MB), limit: round(w.limit / MB), unit: 'MB' } : { name, used: null, unit: 'MB', why: 'no Node process reported' } };
}

/** Bytes on disk under a path; links are not followed. null when it is not there. */
export function sizeOf(path) {
  let st;
  try { st = lstatSync(path); } catch { return null; }
  if (!st.isDirectory()) return st.size;
  return readdirSync(path).reduce((n, f) => n + (sizeOf(join(path, f)) || 0), 0);
}

/** A file of the repository: from the checkout, else, for a job that checks out only the tools, the default
 *  branch's through the API. null when it is not there. */
export const reader = ({ gh, repo, root }) => async (path) => {
  if (existsSync(join(root, path))) return readFileSync(join(root, path), 'utf8');
  if (existsSync(join(root, '.github/workflows'))) return null; // the checkout holds .github: not there is not there
  try {
    const got = await gh('GET', `/repos/${repo}/contents/${path}`);
    return Buffer.from(String(got?.content || ''), 'base64').toString('utf8');
  } catch (e) { if (e.status === 404) return null; throw e; }
};

// --- judging ------------------------------------------------------------------------------------------

/** What is wrong with a settings file; [] when it holds. Pure. */
export function problems(c) {
  const out = [];
  if (!c || typeof c !== 'object' || Array.isArray(c)) return ['it is not a JSON object'];
  const list = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x);
  if (!/^[a-z0-9-]+$/.test(c.app || '')) out.push('`app` is the name the status feed knows the repository by, small letters');
  if (!/^[\w.-]+\.ya?ml$/.test(c.workflow || '')) out.push('`workflow` is the full check\'s file name in .github/workflows');
  for (const k of ['logs', 'measure', 'labels']) if (c[k] !== undefined && !list(c[k])) out.push(`\`${k}\` is a list of names`);
  for (const n of list(c.measure) ? c.measure : []) if (!NAME.test(n) || n === UNMEASURED || n.endsWith('-minutes')) out.push(`\`measure\`: "${n}" is not a limit's name (small letters, digits and hyphens, at most 33; not ending in -minutes)`);
  if ((c.measure?.length || 0) > 0 && !(c.logs?.length > 0)) out.push('`logs` names the jobs whose logs hold the `measure` lines');
  for (const [j, v] of Object.entries(c.timeouts || {})) if (!(Number(v) > 0)) out.push(`\`timeouts\`: ${j} is not a number of minutes`);
  if (c.runs !== undefined && !(Number.isInteger(c.runs) && c.runs >= 1 && c.runs <= 50)) out.push('`runs` is a whole number from 1 to 50');
  return out;
}

/** The limit's name for a job's minutes. Pure. */
export const minutesName = (id) => `${String(id).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+/, '').slice(0, 25)}-minutes`;

/** The workflow's jobs: [{ id, re, limit }], re matching the job's name in the API; limit null when unreadable. Pure. */
export function jobsOf(wfText, timeouts = {}) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return Object.entries(parseYaml(wfText).jobs || {}).filter(([, j]) => j && !j.uses).map(([id, j]) => {
    const name = String(j.name || id);
    const re = new RegExp(`^${name.split(/\$\{\{.*?\}\}/).map(esc).join('.*')}( \\(.*\\))?$`);
    const own = j['timeout-minutes'];
    const limit = Number(timeouts[id] ?? (own === undefined ? 360 : own));
    return { id, re, limit: limit > 0 ? limit : null };
  });
}

/** The LIMIT lines of one job's log that the settings ask for. Pure. A line is a record, never an instruction:
 *  only a named limit and finite numbers are taken. */
export function parseLog(text, names) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = /(?:^|Z )LIMIT: (\{[^{}]{1,300}\})\s*$/.exec(line.replace(/\r$/, ''));
    if (!m) continue;
    let r;
    try { r = JSON.parse(m[1]); } catch { continue; }
    if (!names.includes(r.name) || !Number.isFinite(r.used) || !(r.used >= 0) || !Number.isFinite(r.limit) || !(r.limit > 0)) continue;
    out.push({ name: r.name, used: r.used, limit: r.limit, unit: /^[A-Za-z]{1,8}$/.test(r.unit || '') ? r.unit : '' });
  }
  return out;
}

const pct = (r) => Math.floor((r.used * 100) / r.limit);

/** Add one run's readings: the highest share per limit, newest run first. */
function add(readings, run, found) {
  const top = new Map();
  for (const r of found) if (!top.has(r.name) || pct(r) > pct(top.get(r.name))) top.set(r.name, r);
  for (const r of top.values()) {
    const l = readings.get(r.name) || [];
    if (l.length < TREND) readings.set(r.name, [...l, { ...r, pct: pct(r), at: String(run.created_at || '').slice(0, 10), url: run.html_url || '' }]);
  }
}

/** Read the newest completed runs of the workflow: { readings: Map name -> newest first, unmeasured: [{name, why}] }. */
export async function collect({ gh, repo, config, wfText, until = Date.now() + BUDGET_MS }) {
  const jobs = jobsOf(wfText, config.timeouts || {});
  const names = config.measure || [], logs = new Set(config.logs || []);
  const readings = new Map(), unread = new Map();
  const got = await gh('GET', `/repos/${repo}/actions/workflows/${config.workflow}/runs?status=completed&per_page=${config.runs || 20}`);
  if (!Array.isArray(got?.workflow_runs)) throw new Error('GitHub listed no runs');
  for (const run of got.workflow_runs) {
    if (Date.now() > until) break; // the job is short: judge what was read
    if (run.head_repository?.full_name !== repo) continue; // a fork's log is its author's text
    const list = (await gh('GET', `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`))?.jobs;
    if (!Array.isArray(list)) continue;
    const found = [];
    for (const j of list) {
      if (j.conclusion === 'skipped' || !j.started_at || !j.completed_at) continue;
      const job = jobs.find((x) => x.re.test(j.name));
      if (!job) continue;
      const min = (Date.parse(j.completed_at) - Date.parse(j.started_at)) / 60000;
      const name = minutesName(job.id);
      if (job.limit === null) unread.set(name, `the timeout of job "${job.id}" is not a plain number: name it in \`timeouts\``);
      else if (min >= 0) {
        const r = { name, used: round(min), limit: job.limit, unit: 'min' };
        // a job that stopped early says nothing about how long it takes; one at the line counts however it ended
        if (j.conclusion === 'success' || pct(r) >= WARN) found.push(r);
      }
      if (logs.has(job.id) && names.some((n) => (readings.get(n)?.length || 0) < NEWEST)) {
        try { found.push(...parseLog(await gh('GET', `/repos/${repo}/actions/jobs/${j.id}/logs`, null, { raw: true }), names)); }
        catch (e) { console.error(`limits: the log of job ${j.id} could not be read (${String(e.message).slice(0, 120)})`); }
      }
    }
    add(readings, run, found);
  }
  for (const n of names) if (!readings.has(n)) unread.set(n, 'no reading in the runs read');
  return { readings, unmeasured: [...unread].filter(([n]) => !readings.has(n)).map(([name, why]) => ({ name, why })) };
}

const kindOf = (name) => `limit-${name}`;
export const head = (app, kind, level) => `<!-- ${LABEL} ${JSON.stringify({ id: `${app}/${kind}`, app, kind, level })} -->`;
const WHAT = { MB: 'MB', min: 'minutes' };

/** A limit's card. Pure. rs: its readings, newest first. */
export function card(app, name, rs) {
  const max = rs.slice(0, NEWEST).reduce((a, b) => (b.pct > a.pct ? b : a));
  const unit = WHAT[max.unit] || max.unit;
  return {
    kind: kindOf(name),
    title: `${name[0].toUpperCase()}${name.slice(1).replaceAll('-', ' ')} at ${max.pct}% of its limit`,
    body: [
      head(app, kindOf(name), max.pct >= SERIOUS ? 'serious' : 'watch'),
      `**Repair card.** \`${name}\` used **${max.used} of ${max.limit} ${unit} (${max.pct}%)**. The warning line is ${WARN}%.`,
      '', 'Recent readings, newest first:', '', '| Day | Used | Share | Run |', '|---|---|---|---|',
      ...rs.map((r) => `| ${r.at} | ${r.used} ${WHAT[r.unit] || r.unit} | ${r.pct}% | ${r.url} |`),
      '', `Bring the use down, or raise the limit in a reviewed change that says why. This card closes by itself when the newest ${NEWEST} readings are under ${WARN}%, and reopens if the limit is reached again.`,
    ].join('\n'),
  };
}

const unmeasuredCard = (app, list) => ({
  kind: `limit-${UNMEASURED}`,
  title: `${list.length} limit${list.length === 1 ? '' : 's'} not measured`,
  body: [head(app, `limit-${UNMEASURED}`, 'watch'), 'These limits could not be read, so they are not counted as fine:', '',
    ...list.map((u) => `- \`${u.name}\`: ${u.why}`), '', 'This card closes by itself when all of them are read.'].join('\n'),
});

/** The id on an issue's first line, or ''. Pure. */
const idOf = (issue) => /^<!-- feed-alert .*?"id":"([a-z0-9/-]+)"/.exec(String(issue.body || '').split('\n')[0])?.[1] || '';

/** What to write. Pure. in: the collected readings and the repository's feed-alert issues (open and closed).
 *  out: [{ act: open|update|reopen|close, number?, title, body }] */
export function plan({ app, readings, unmeasured, issues }) {
  const acts = [];
  const mine = (kind) => issues.filter((i) => !i.pull_request && idOf(i) === `${app}/${kind}`).sort((a, b) => (a.state === 'open' ? 0 : 1) - (b.state === 'open' ? 0 : 1) || b.number - a.number)[0];
  const over = (c) => {
    const i = mine(c.kind);
    if (!i) acts.push({ act: 'open', title: c.title, body: c.body });
    else if (i.state !== 'open') acts.push({ act: 'reopen', number: i.number, title: c.title, body: c.body });
    else if (String(i.body).replace(/\r/g, '') !== c.body) acts.push({ act: 'update', number: i.number, title: c.title, body: c.body });
  };
  const under = (kind) => { const i = mine(kind); if (i?.state === 'open') acts.push({ act: 'close', number: i.number, title: i.title, body: i.body }); };
  for (const [name, rs] of readings) {
    if (rs.slice(0, NEWEST).some((r) => r.pct >= WARN)) over(card(app, name, rs));
    else under(kindOf(name));
  }
  if (unmeasured.length) over(unmeasuredCard(app, unmeasured)); else under(`limit-${UNMEASURED}`);
  return acts;
}

/** The cards: read this repository's feed-alert issues, then write what plan() says. */
export async function keep({ gh, repo, app, readings, unmeasured, labels = [], post }) {
  const issues = [];
  for (let page = 1; page <= 10; page++) {
    const got = await gh('GET', `/repos/${repo}/issues?state=all&labels=${LABEL}&per_page=100&page=${page}`);
    if (!Array.isArray(got)) throw new Error('GitHub listed no issues');
    issues.push(...got);
    if (got.length < 100) break;
  }
  // only a card this tool or the owner wrote is ours: anyone may open an issue whose first line looks like one
  const owner = repo.split('/')[0].toLowerCase();
  const ours = issues.filter((i) => ['github-actions[bot]', owner].includes(String(i.user?.login).toLowerCase()));
  const acts = plan({ app, readings, unmeasured, issues: ours });
  const all = [...new Set([LABEL, ...labels])];
  if (post) for (const a of acts) {
    if (a.act === 'open') await gh('POST', `/repos/${repo}/issues`, { title: a.title, body: a.body, labels: all });
    else if (a.act === 'close') await gh('PATCH', `/repos/${repo}/issues/${a.number}`, { state: 'closed', state_reason: 'completed' });
    else await gh('PATCH', `/repos/${repo}/issues/${a.number}`, { title: a.title, body: a.body, ...(a.act === 'reopen' ? { state: 'open' } : {}) });
    if (a.act === 'reopen' && labels.length) await gh('POST', `/repos/${repo}/issues/${a.number}/labels`, { labels: all });
  }
  return acts;
}

/** The table and the last line. Pure. */
export function report({ readings, unmeasured }) {
  const rows = [...readings].map(([name, rs]) => ({ name, max: Math.max(...rs.slice(0, NEWEST).map((r) => r.pct)), r: rs[0] })).sort((a, b) => b.max - a.max);
  const level = rows.some((r) => r.max >= WARN) ? 'OVER' : unmeasured.length ? 'NOT-MEASURED' : 'OK';
  return { level, text: ['| Limit | Newest | Share (highest of 3) |', '|---|---|---|',
    ...rows.map((x) => `| ${x.name} | ${x.r.used} of ${x.r.limit} ${WHAT[x.r.unit] || x.r.unit} | ${x.max}% |`),
    ...unmeasured.map((u) => `| ${u.name} | not measured: ${u.why} | |`)].join('\n') };
}

// --- command line -------------------------------------------------------------------------------------

const usage = (why) => { console.error(`limits: ${why}\nusage: limits.mjs run --name <limit> -- <command…> | size --name <limit> --limit-mb <n> --path <p>… | note --name <limit> --used <n> --limit <n> [--unit MB] | check --repo <owner/name> [--config ${CONFIG}] [--root .] [--post]`); process.exitCode = 2; };

async function main(argv) {
  const cut = argv.indexOf('--');
  const own = cut < 0 ? argv : argv.slice(0, cut);
  const opt = (n) => { const i = own.indexOf(n); return i >= 0 ? own[i + 1] : undefined; };
  const [verb] = own;
  if (verb === 'run' || verb === 'size' || verb === 'note') {
    const name = opt('--name');
    if (verb === 'run') {
      if (cut < 0 || !argv[cut + 1]) return usage('run needs a command after --');
      if (!NAME.test(name || '')) return usage('run needs --name');
      const { code, reading } = await runMeasured(name, argv.slice(cut + 1));
      console.log(`\n${record(reading)}`);
      process.exitCode = code;
      return;
    }
    if (!NAME.test(name || '')) return usage(`${verb} needs --name`);
    if (verb === 'size') {
      const paths = own.flatMap((a, i) => (a === '--path' ? [own[i + 1]] : [])), limit = Number(opt('--limit-mb'));
      if (!paths.length || !(limit > 0)) return usage('size needs --limit-mb and --path');
      const sizes = paths.map((p) => sizeOf(p));
      const missing = paths.filter((_, i) => sizes[i] === null);
      console.log(record(missing.length ? { name, used: null, unit: 'MB', why: `not there: ${missing.join(', ').slice(0, 120)}` } : { name, used: round(sizes.reduce((a, b) => a + b, 0) / MB), limit, unit: 'MB' }));
      return;
    }
    const used = Number(opt('--used') ?? NaN), limit = Number(opt('--limit') ?? NaN);
    console.log(record(Number.isFinite(used) && opt('--used') !== '' && limit > 0 ? { name, used, limit, unit: opt('--unit') || '' } : { name, used: null, unit: opt('--unit') || '', why: 'the number could not be read' }));
    return;
  }
  if (verb !== 'check') return usage('name a command');
  const repo = opt('--repo'), root = resolve(opt('--root') || '.'), post = own.includes('--post');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) return usage('check needs --repo owner/name');
  const gh = ghClient('harness-limits');
  const file = opt('--config') || CONFIG;
  let config, wfText;
  try {
    const read = reader({ gh, repo, root });
    const text = await read(file);
    if (text === null) { console.log(`limits: no ${file}: not switched on here\nLIMITS: OK`); return; }
    config = JSON.parse(text);
    const bad = problems(config);
    if (bad.length) throw Object.assign(new Error(bad.join('; ')), { usage: true });
    wfText = await read(`.github/workflows/${config.workflow}`);
    if (wfText === null) throw Object.assign(new Error(`.github/workflows/${config.workflow} is not there`), { usage: true });
  } catch (e) {
    console.error(`limits: ${plainFail('limits', e.message)}`);
    process.exitCode = e.status ? 1 : 2; // GitHub unreadable is 1; a settings file that does not hold is 2
    return;
  }
  try {
    const got = await collect({ gh, repo, config, wfText });
    const { level, text } = report(got);
    const acts = await keep({ gh, repo, app: config.app, ...got, labels: config.labels || [], post });
    console.log(text);
    for (const a of acts) console.log(`limits: card ${post ? a.act : `would ${a.act}`}${a.number ? ` #${a.number}` : ''}: ${a.title}`);
    if (process.env.GITHUB_STEP_SUMMARY && existsSync(process.env.GITHUB_STEP_SUMMARY)) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Limits\n\n${text}\n`);
    console.log(`LIMITS: ${level}`);
  } catch (e) {
    console.error(`limits: ${String(e.message).slice(0, 300)}`);
    console.log('LIMITS: FAILED');
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main(process.argv.slice(2));
