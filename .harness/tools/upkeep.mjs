#!/usr/bin/env node
// upkeep — one light weekly look at what rots quietly: each measure is one number against a target, lower is better
// (K129, upkeep.md). Plain code, no AI, no dependencies. It fixes nothing: it names the next thing worth fixing.
//
//   node .harness/tools/upkeep.mjs run --repo owner/name [--config .github/upkeep.json] [--root .] [--post]
//       measures everything and prints the table; with --post also keeps the one "Weekly upkeep" issue (GH_TOKEN)
//   node .harness/tools/upkeep.mjs check [--config .github/upkeep.json]      the settings file holds; no network
//
// The settings file:
//   { "until": "2027-03-31",            the last day it runs; at most MAX_DAYS ahead, so a person renews it
//     "wake": "wake",                   optional: this label goes on the issue while something is over its target
//     "measures": {
//       "ci-speed":   { "workflow": "ci.yml", "target": 15 },     built in: median minutes a green run works
//       "flaky":      { "workflow": "ci.yml", "target": 0 },      built in: runs that failed, then passed unchanged
//       "stale-docs": { "target": 0, "skip": ["docs/old/**"] },   built in: links and paths in Markdown that lead nowhere
//       "dead-code":  { "target": 0, "paths": ["tools/**"] },     built in: script files no other file names
//       "bundle":     { "run": "npm run size", "target": 350, "unit": "KB" },    a command of the project's own
//       "fuzz":       { "run": "node tools/fuzz.mjs", "target": 0, "minutes": 5 } } }
// A measure with `run` is the project's command, whatever its name: it prints `UPKEEP: <number> [a short note]` as
// its last such line. One that prints none, runs out of time or exits non-zero is "not measured", never zero.
//
// The issue: labelled `upkeep`, written by the workflow's own account, edited in place, one row per measure with its last weeks, and
// one line `Next:`, the first measure over its target in the order the file lists them. It starts no work by itself (C32). A measure
// well under its target four weeks running says TIGHTEN: the item is then to lower the target.
// The end: after `until` the run measures nothing, closes the issue and switches its own workflow off. Last line
// `UPKEEP-RUN: OK | OVER | ENDED | FAILED`. Exit 0, 1 FAILED (GitHub unreadable, the issue not written, a measure
// not measured two weeks running), 2 usage or a settings file that does not hold.

import { existsSync, readFileSync } from 'node:fs';
import { basename, join, posix, resolve } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ghClient, ghPages, plainFail } from './lib.mjs';
import { globRe } from './verify.mjs';

export const CONFIG = '.github/upkeep.json';
export const LABEL = 'upkeep';
export const TITLE = 'Weekly upkeep';
export const MARK = '<!-- upkeep -->';
export const MAX_DAYS = 190;
export const WEEKS = 12;
const DAY = 864e5;
const BUILT_IN = ['ci-speed', 'flaky', 'stale-docs', 'dead-code'];
const KEYS = ['run', 'target', 'unit', 'minutes', 'workflow', 'paths', 'skip'];

// --- the settings ------------------------------------------------------------------------------------------------
export function configProblems(c, now = Date.now()) {
  const out = [];
  if (!c || typeof c !== 'object' || Array.isArray(c)) return ['the settings are not a JSON object'];
  for (const k of Object.keys(c)) if (!['until', 'wake', 'measures', '$comment'].includes(k)) out.push(`unknown key ${k}`);
  const end = endOf(c.until);
  if (end === null) out.push('`until` is not a date (YYYY-MM-DD): no schedule runs without an end');
  else if (end - now > (MAX_DAYS + 1) * DAY) out.push(`\`until\` ${c.until} is more than ${MAX_DAYS} days ahead: name a nearer end and renew it`);
  if (c.wake !== undefined && !/^[a-z0-9][a-z0-9-]{0,49}$/.test(c.wake)) out.push('`wake` is not a label name');
  const m = Object.entries(c.measures && typeof c.measures === 'object' ? c.measures : {});
  if (!m.length) out.push('`measures` names nothing to measure');
  for (const [name, x] of m) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) { out.push(`${name}: not a plain name`); continue; }
    if (!x || typeof x !== 'object') { out.push(`${name}: not an object`); continue; }
    for (const k of Object.keys(x)) if (!KEYS.includes(k)) out.push(`${name}: unknown key ${k}`);
    if (typeof x.target !== 'number' || !(x.target >= 0)) out.push(`${name}: \`target\` is not a number of 0 or more`);
    if (x.run === undefined && !BUILT_IN.includes(name)) out.push(`${name}: not built in (${BUILT_IN.join(', ')}), so it needs \`run\``);
    if (x.run !== undefined && (typeof x.run !== 'string' || !x.run.trim())) out.push(`${name}: \`run\` is not a command`);
    if (x.run === undefined && ['ci-speed', 'flaky'].includes(name) && !/^[\w.-]+\.ya?ml$/.test(x.workflow || '')) out.push(`${name}: \`workflow\` is not a workflow file name`);
    if (x.minutes !== undefined && !(x.minutes > 0 && x.minutes <= 60)) out.push(`${name}: \`minutes\` is not between 0 and 60`);
    for (const k of ['paths', 'skip']) if (x[k] !== undefined && !(Array.isArray(x[k]) && x[k].every((p) => typeof p === 'string' && p))) out.push(`${name}: \`${k}\` is not a list of paths`);
  }
  return out;
}
/** The last moment of a YYYY-MM-DD day (UTC), or null. */
export function endOf(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day))) return null;
  const t = Date.parse(`${day}T23:59:59Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === day ? t : null;
}

// --- the built-in measures: each returns { value, note } or throws with why it could not be measured --------------
const median = (l) => { const s = [...l].sort((a, b) => a - b), k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };
const one = (x) => Math.round(x * 10) / 10;

async function greenRuns(call, repo, workflow, now) {
  const since = new Date(now - 7 * DAY).toISOString().slice(0, 19) + 'Z';
  const { items, cut } = await ghPages(call, `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?status=success&created=${encodeURIComponent(`>=${since}`)}`, { max: 5, key: 'workflow_runs' });
  return { runs: items, cut };
}
/** Median minutes from a run's first job starting to its last job ending, over the newest 30 green runs of 7 days. */
export async function ciSpeed(call, repo, { workflow }, now) {
  const { runs } = await greenRuns(call, repo, workflow, now);
  const work = [], wait = [];
  for (const r of runs.slice(0, 30)) {
    const { items } = await ghPages(call, `/repos/${repo}/actions/runs/${r.id}/jobs?filter=latest`, { max: 2, key: 'jobs' });
    const ran = items.filter((j) => j.conclusion !== 'skipped' && j.runner_id && j.started_at && j.completed_at);
    if (!ran.length) continue;
    const a = Math.min(...ran.map((j) => Date.parse(j.started_at))), b = Math.max(...ran.map((j) => Date.parse(j.completed_at)));
    work.push((b - a) / 6e4);
    wait.push(Math.max(0, (a - Date.parse(r.run_started_at || r.created_at)) / 6e4));
  }
  if (!work.length) throw new Error(`no green run of ${workflow} in 7 days`);
  return { value: one(median(work)), note: `${work.length} runs; waited ${one(median(wait))} min for a runner` };
}
/** Runs of 7 days that passed only when run again, nothing changed: the attempt before the green one had failed. */
export async function flaky(call, repo, { workflow }, now) {
  const { runs, cut } = await greenRuns(call, repo, workflow, now);
  const again = runs.filter((r) => r.run_attempt > 1).slice(0, 40), hit = [];
  for (const r of again) {
    const was = await call('GET', `/repos/${repo}/actions/runs/${r.id}/attempts/${r.run_attempt - 1}`);
    if (['failure', 'timed_out'].includes(was?.conclusion)) hit.push(r.id);
  }
  return { value: hit.length, note: `of ${runs.length}${cut ? '+' : ''} green runs${hit.length ? `; run ${hit.slice(0, 3).join(', ')}` : ''}` };
}

// the kit's own pages, in a project that installs it, speak of files only the kit has: the kit measures those itself
const kitCopy = (files) => (files.includes('.harness/kit.lock.json') ? /^\.harness\// : null);
const HISTORY = [/(^|\/)decisions?(\/|\.md$)/i, /(^|\/)changelog\.md$/i];
/** Links and `paths` in Markdown that lead nowhere. Decision logs and changelogs are history and are left out. */
export function staleDocs(files, read, { paths, skip = [] } = {}) {
  const all = new Set(files), dirs = new Set();
  for (const f of files) for (let d = posix.dirname(f); d !== '.'; d = posix.dirname(d)) dirs.add(d);
  const has = (p) => all.has(p) || dirs.has(p.replace(/\/$/, ''));
  const tops = new Set([...dirs].filter((d) => !d.includes('/')));
  const want = (paths || ['**/*.md']).map(globRe), no = skip.map(globRe);
  // `skip` names a page, or a path that belongs to another repository
  const add = (f, p) => { if (!no.some((r) => r.test(p))) bad.add(`${f}: ${p}`); };
  const bad = new Set(), kit = kitCopy(files);
  for (const f of files.filter((x) => /\.md$/i.test(x) && !kit?.test(x) && want.some((r) => r.test(x)) && !no.some((r) => r.test(x)) && !HISTORY.some((r) => r.test(x)))) {
    const text = read(f).replace(/^(\s*)(```|~~~)[\s\S]*?^\1\2.*$/gm, '');
    const near = (p) => [posix.normalize(posix.join(posix.dirname(f), p)), posix.normalize(p.replace(/^\//, ''))];
    const up = (p) => { const l = [p]; for (let d = posix.dirname(f); d !== '.'; d = posix.dirname(d)) l.push(posix.normalize(posix.join(d, p))); return l; };   // a page says `tools/x` from any folder above it
    for (const m of text.replace(/`[^`\n]*`/g, '').matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)) {
      if (/^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(m[1])) continue;
      let p = m[1].split(/[?#]/)[0];
      try { p = decodeURIComponent(p); } catch { /* as written */ }
      if (p && !near(p).some((x) => x === '.' || has(x))) add(f, p);
    }
    // a code span counts only when it is plainly a file of this repository: a folder here, an extension, no pattern
    for (const m of text.matchAll(/`([\w.@-]+(?:\/[\w.@-]+)+\.[a-z][a-z0-9]{0,4})`/g)) {
      if (tops.has(m[1].split('/')[0]) && !up(m[1]).some(has)) add(f, m[1]);
    }
  }
  return { value: bad.size, note: [...bad].slice(0, 3).join('; '), list: [...bad] };
}
const SCRIPT = /\.(m?js|cjs|ts|tsx|jsx|sh|py)$/;
const FOUND_BY_PATTERN = /(^|\/)(tests?|__tests__|e2e)\/|(^|\/)test-[^/]*$|[.-](test|spec)\.[^/]*$|\.(config|setup)\.[^/]*$|(^|\/)index\.[^/]*$/;
/** Script files no other tracked text names, by file name. Test, *.config and index files, which a tool or a folder import finds, are left out. */
export function deadCode(files, read, { paths, skip = [] } = {}) {
  const want = (paths || ['**']).map(globRe), no = skip.map(globRe);
  const kit = kitCopy(files);
  const cand = files.filter((f) => SCRIPT.test(f) && !FOUND_BY_PATTERN.test(f) && !kit?.test(f) && want.some((r) => r.test(f)) && !no.some((r) => r.test(f)));
  const texts = files.filter((f) => /\.(m?js|cjs|mts|cts|tsx?|jsx|astro|vue|svelte|mdx|css|sql|sh|py|json|ya?ml|md|toml|service|timer|list|txt|html|conf)$/.test(f) && !HISTORY.some((r) => r.test(f))).map((f) => [f, read(f)]);
  const dead = cand.filter((f) => {
    const name = basename(f), stem = name.replace(SCRIPT, '');
    // an import may leave the extension out; a bare word such as "index" proves nothing, so the stem needs a slash before it
    return !texts.some(([g, t]) => g !== f && (t.includes(name) || t.includes(`/${stem}'`) || t.includes(`/${stem}"`)));
  });
  return { value: dead.length, note: dead.slice(0, 3).join('; '), list: dead };
}
/** The project's own command. Its environment carries no token, key or password. */
export async function command({ run, minutes = 10 }, root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/(TOKEN|SECRET|PASSW|CREDENTIAL|_KEY$|^ACTIONS_|^GITHUB_(ENV|PATH|OUTPUT|STATE|STEP_SUMMARY)$)/i.test(k)));
  // not spawnSync: a long command would hold this process still while GitHub closes its idle connections, and the write
  // that follows then fails on a dead one (found by the first real run)
  const r = await new Promise((done) => {
    const c = spawn('bash', ['-c', run], { cwd: root, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stdout: '', stderr: '' };
    for (const k of ['stdout', 'stderr']) c[k]?.setEncoding('utf8').on('data', (d) => { out[k] = (out[k] + d).slice(-1e6); });
    const late = setTimeout(() => { out.late = true; try { process.kill(-c.pid, 'SIGKILL'); } catch { /* its group is gone */ } }, minutes * 6e4);
    c.on('error', (e) => { clearTimeout(late); done({ ...out, error: e }); });
    c.on('close', (status, signal) => { clearTimeout(late); done({ ...out, status: status ?? signal }); });
  });
  if (r.error) throw new Error(String(r.error.message).slice(0, 120));
  if (r.late) throw new Error(`stopped after ${minutes} min`);
  const last = [...String(r.stdout).matchAll(/^UPKEEP: (-?\d+(?:\.\d+)?)(?:[ \t]+(.*))?$/gm)].at(-1);
  if (r.status !== 0) throw new Error(`the command ended ${r.status}: ${`${r.stderr || r.stdout}`.trim().split('\n').pop().slice(0, 120)}`);
  if (!last) throw new Error('the command printed no `UPKEEP: <number>` line');
  return { value: Number(last[1]), note: last[2] || '' };
}

// --- the verdicts and the issue ----------------------------------------------------------------------------------
/** The ISO week a moment is in, "2026-W52": two runs in one week are one entry. */
export function weekOf(t) {
  const d = new Date(t); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  return `${d.getUTCFullYear()}-W${String(Math.ceil(((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY + 1) / 7)).padStart(2, '0')}`;
}
/** The history a body carries: [{ week, values: { name: number|null } }], oldest first; [] when there is none. */
export function historyOf(body) {
  try {
    const h = JSON.parse(String(body || '').match(/<!-- upkeep-history (\[.*?\]) -->/)[1]);
    return h.filter((e) => /^\d{4}-W\d{2}$/.test(e?.week) && e.values && typeof e.values === 'object').slice(-WEEKS);
  } catch { return []; }
}
export function judge(measures, results, history, week) {
  const past = history.filter((h) => h.week !== week);
  const rows = Object.entries(measures).map(([name, m]) => {
    const r = results[name];
    const before = past.map((h) => h.values[name]).filter((v) => v !== undefined);
    if (r.error) return { name, m, value: null, note: r.error, verdict: 'NOT MEASURED', twice: before.at(-1) === null, before, over: false };
    const over = r.value > m.target;
    const four = [...before, r.value].slice(-4);
    const tighten = m.target > 0 && four.length === 4 && four.every((v) => v !== null && v <= 0.8 * m.target);
    return { name, m, value: r.value, note: r.note, verdict: over ? 'OVER' : tighten ? 'TIGHTEN' : 'OK', before, over };
  });
  // the settings file's order is the ranking: minutes, counts and kilobytes do not compare by size
  const next = rows.find((r) => r.over)
    || rows.find((r) => r.twice) || rows.find((r) => r.verdict === 'TIGHTEN') || null;
  return { rows, next, history: [...past, { week, values: Object.fromEntries(rows.map((r) => [r.name, r.value])) }].slice(-WEEKS) };
}
const cell = (s) => String(s ?? '').replace(/[|\r\n<>]/g, ' ').replace(/([@#])(?=\w)/g, '$1\u200b').trim().slice(0, 160);
export function nextLine(n) {
  if (!n) return 'nothing: every measure is inside its target.';
  if (n.verdict === 'NOT MEASURED') return `**${n.name}** could not be measured two weeks running: repair the measure (${cell(n.note)}).`;
  const u = n.m.unit ? ` ${cell(n.m.unit)}` : '';
  if (n.verdict === 'TIGHTEN') return `**${n.name}** has been well under its target of ${n.m.target}${u} for four weeks: lower the target.`;
  return `**${n.name}** is ${n.value}${u} against a target of ${n.m.target}${u}. One card: find the cause, bring the number down, show it before and after.`;
}
export function render({ rows, next, history }, { until, week }) {
  return [MARK, `Week ${week}. Each line is one number; lower is better. The tool only measures: "Next" starts no work by itself: it is taken only if the owner's plan ranks it.`, '',
    `**Next:** ${nextLine(next)}`, '', '| Measure | Now | Target | Last weeks | Verdict | Detail |', '|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.name} | ${r.value ?? '?'}${r.m.unit && r.value !== null ? ` ${cell(r.m.unit)}` : ''} | ${r.m.target} | ${r.before.slice(-5).map((v) => v ?? '?').join(' → ') || 'first week'} | ${r.verdict} | ${cell(r.note)} |`),
    '', `Runs weekly until ${until}, then switches itself off. Settings: \`${CONFIG}\`.`, '', `<!-- upkeep-history ${JSON.stringify(history)} -->`].join('\n');
}

// --- a run ---------------------------------------------------------------------------------------------------------
export async function measure(config, { call, repo, root, now, log = () => {} }) {
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter((f) => f && existsSync(join(root, f)));
  const cache = new Map();
  const read = (f) => { if (!cache.has(f)) { let t = ''; try { t = readFileSync(join(root, f), 'utf8'); } catch { /* a link to a folder */ } cache.set(f, t); } return cache.get(f); };
  const out = {};
  for (const [name, m] of Object.entries(config.measures)) {
    try {
      out[name] = m.run ? await command(m, root)
        : name === 'ci-speed' ? await ciSpeed(call, repo, m, now)
        : name === 'flaky' ? await flaky(call, repo, m, now)
        : name === 'stale-docs' ? staleDocs(files, read, m) : deadCode(files, read, m);
    } catch (e) { out[name] = { error: String(e.message).slice(0, 200) }; }
    log(`upkeep: ${name}: ${out[name].error ? `not measured: ${out[name].error}` : `${out[name].value}${m.unit ? ` ${m.unit}` : ''} (target ${m.target})${out[name].note ? ` · ${out[name].note}` : ''}`}`);
    for (const l of (out[name].list || []).slice(0, 100)) log(`    ${l}`);
  }
  return out;
}
/** The issue this tool keeps: open, its label and marker, and written by the account that runs the workflow. */
async function issueOf(call, repo, author) {
  const { items } = await ghPages(call, `/repos/${repo}/issues?state=open&labels=${LABEL}`, { max: 3 });
  return items.find((i) => !i.pull_request && i.user?.login === author && String(i.body || '').startsWith(MARK)) || null;
}
export async function run(config, { call, repo, root, now = Date.now(), post = false, author = 'github-actions[bot]', workflow, log = console.log }) {
  if (now > endOf(config.until)) {
    if (post) {
      const i = await issueOf(call, repo, author);
      if (i) await call('PATCH', `/repos/${repo}/issues/${i.number}`, { state: 'closed', state_reason: 'completed' });
      if (workflow) await call('PUT', `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/disable`);
    }
    log(`UPKEEP-RUN: ENDED on ${config.until}: nothing measured${post && workflow ? `; ${workflow} is switched off` : ''}. To go on, move \`until\` in ${CONFIG} by a pull request and switch the workflow on`);
    return 0;
  }
  const issue = post ? await issueOf(call, repo, author) : null;   // read first: no history, no write over it
  const week = weekOf(now);
  const j = judge(config.measures, await measure(config, { call, repo, root, now, log }), historyOf(issue?.body), week);
  const body = render(j, { until: config.until, week });
  const act = j.next !== null;
  if (post) {
    let n = issue?.number;
    if (issue) await call('PATCH', `/repos/${repo}/issues/${n}`, { body });
    else n = (await call('POST', `/repos/${repo}/issues`, { title: TITLE, body, labels: [LABEL] })).number;
    if (config.wake) {
      const on = (issue?.labels || []).some((l) => (l.name || l) === config.wake);
      if (act && !on) await call('POST', `/repos/${repo}/issues/${n}/labels`, { labels: [config.wake] });
      if (!act && on) await call('DELETE', `/repos/${repo}/issues/${n}/labels/${encodeURIComponent(config.wake)}`);
    }
    log(`upkeep: wrote issue #${n}`);
  } else log(body);
  const lost = j.rows.filter((r) => r.twice).map((r) => r.name);
  log(lost.length ? `UPKEEP-RUN: FAILED: not measured two weeks running: ${lost.join(', ')}` : `UPKEEP-RUN: ${j.rows.some((r) => r.over) ? 'OVER' : 'OK'}: ${nextLine(j.next).replace(/\*\*/g, '')}`);
  return lost.length ? 1 : 0;
}

export async function main(argv, { call = ghClient('harness-upkeep'), now = Date.now(), log = console.log } = {}) {
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const cmd = argv[0], repo = opt('--repo'), root = resolve(opt('--root') || '.'), file = opt('--config') || CONFIG;
  if (!['run', 'check'].includes(cmd) || (cmd === 'run' && !/^[\w.-]+\/[\w.-]+$/.test(repo || ''))) { console.error('usage: upkeep.mjs run --repo owner/name [--config F] [--root D] [--post] | check [--config F] [--root D]'); return 2; }
  let config;
  try { config = JSON.parse(readFileSync(resolve(root, file), 'utf8')); } catch (e) { plainFail('upkeep', `${file} is missing or not JSON`); return 2; }
  const p = configProblems(config, now);
  if (p.length) { for (const l of p) console.log(`upkeep: ${l}`); plainFail('upkeep', `${file}: ${p.join('; ')}`); return 2; }
  if (cmd === 'check') { log(`upkeep: ${file} holds: ${Object.keys(config.measures).join(', ')}, until ${config.until}`); return 0; }
  const workflow = (process.env.GITHUB_WORKFLOW_REF || '').match(/\/\.github\/workflows\/([^/@]+)@/)?.[1];
  try { return await run(config, { call, repo, root, now, log, post: argv.includes('--post'), workflow }); } catch (e) { plainFail('upkeep', String(e.message)); log(`UPKEEP-RUN: FAILED: ${String(e.message).slice(0, 200)}`); return 1; }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
