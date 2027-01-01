#!/usr/bin/env node
// ci-stats — one small file a day that says how long this repository's check takes and why (K130, ci.md §8), for a
// screen to read. Plain code, no AI, no dependencies. It judges nothing and changes no code: it writes one file,
// `ci-stats.json`, on the branch `data/ci-stats`, which holds nothing else and shares no history with the code.
//
//   node .harness/tools/ci-stats.mjs run --repo owner/name [--config .github/ci-stats.json] [--root .] [--post]
//       reads GitHub (GH_TOKEN) and prints the file; with --post publishes it instead
//   node .harness/tools/ci-stats.mjs check [--config F] [--root .]      the settings file holds; no network
//
// The settings file:
//   { "until": "2027-03-31",     the last day it runs, at most MAX_DAYS ahead (upkeep.mjs)
//     "workflow": "ci.yml",      the check to time: the one a pull request waits for
//     "days": 7,                 how far back, 1 to 14
//     "max_calls": 250 }         the most GitHub requests one run makes (a hiccup's retries aside), 20 to 900. In a workflow they come from that
//                                repository's own hourly 1,000, never the owner's
// The file is schema 1 (ci.md §8). What could not be measured is left out or null, never zero. When the call budget
// ends before the runs do, the newest are the ones read, `partial` is true and `errors` says so.
// The end: after `until` the run reads nothing and switches its own workflow off. Last line
// `CI-STATS: OK | PARTIAL | ENDED | FAILED`. Exit 0; 1 FAILED (nothing is published, so the old file goes stale and
// its reader sees that); 2 usage or a settings file that does not hold.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghClient, plainFail } from './lib.mjs';
import { endOf, MAX_DAYS } from './upkeep.mjs';

export const CONFIG = '.github/ci-stats.json';
export const BRANCH = 'data/ci-stats';
export const FILE = 'ci-stats.json';
const DAY = 864e5;
/** Requests kept back for publishing: the branch, the file, its tree, the commit, the branch again. */
export const KEEP = 5;

export function configProblems(c, now = Date.now()) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return ['the settings are not a JSON object'];
  const out = [];
  for (const k of Object.keys(c)) if (!['until', 'workflow', 'days', 'max_calls', '$comment'].includes(k)) out.push(`unknown key ${k}`);
  const end = endOf(c.until);
  if (end === null) out.push('`until` is not a date (YYYY-MM-DD): no schedule runs without an end');
  else if (end - now > (MAX_DAYS + 1) * DAY) out.push(`\`until\` ${c.until} is more than ${MAX_DAYS} days ahead: name a nearer end and renew it`);
  if (!/^[\w.-]+\.ya?ml$/.test(c.workflow || '')) out.push('`workflow` is not a workflow file name');
  if (!(Number.isInteger(c.days) && c.days >= 1 && c.days <= 14)) out.push('`days` is not a whole number from 1 to 14');
  if (!(Number.isInteger(c.max_calls) && c.max_calls >= 20 && c.max_calls <= 900)) out.push('`max_calls` is not a whole number from 20 to 900');
  return out;
}

// --- the numbers ---------------------------------------------------------------------------------------------------
const one = (x) => Math.round(x * 10) / 10;
const at = (l, p) => { const s = [...l].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };
const spread = (l) => (l.length ? { n: l.length, p50_min: one(at(l, 0.5)), p90_min: one(at(l, 0.9)), max_min: one(Math.max(...l)) } : null);
const span = (a, b) => { const x = Date.parse(b) - Date.parse(a); return Number.isFinite(x) && x >= 0 ? x : null; };
// GitHub's own steps around a job's work
const AROUND = /^(Set up job|Complete job|Set up runner|Complete runner|Post .*)$/;

/** The jobs that really ran: on a machine, finished; one a partial re-run lists again with its old times counts once. */
export function ranJobs(jobs) {
  const seen = new Set();
  return jobs.filter((j) => {
    const k = `${j.name}|${j.started_at}|${j.completed_at}`;
    if (!j.runner_id || span(j.started_at, j.completed_at) === null || seen.has(k)) return false;
    return seen.add(k);
  });
}

/** The file, from the window's runs (newest first; `jobs` on each run whose jobs were read) and merged pull requests. */
export function build({ repo, workflow, days, now, runs, merged, errors = [] }) {
  const full = [], wait = [], steps = new Map(), machines = new Map();
  for (const r of runs) {
    if (!r.jobs) continue;
    const ran = ranJobs(r.jobs);
    for (const j of ran) {
      const w = span(j.created_at, j.started_at);
      if (w !== null) wait.push(w / 6e4);
      const m = machines.get(j.runner_name) || { runner: j.runner_name, labels: new Set(), ms: 0, jobs: 0 };
      for (const l of j.labels || []) m.labels.add(l);
      m.ms += span(j.started_at, j.completed_at); m.jobs++;
      machines.set(j.runner_name, m);
      for (const s of j.steps || []) {
        const t = span(s.started_at, s.completed_at);
        if (s.conclusion !== 'success' || t === null || AROUND.test(s.name)) continue;
        const k = JSON.stringify([j.name, s.name.replace(/@[0-9a-f]{40}$/, '')]);   // an action's pin is no part of its name
        if (!steps.has(k)) steps.set(k, []);
        steps.get(k).push(t / 1000);
      }
    }
    // a pull request's check from the push to green. A run that was started again holds the time a person took to do it
    if (r.event === 'pull_request' && r.conclusion === 'success' && r.run_attempt === 1 && ran.length) {
      const end = ran.map((j) => j.completed_at).sort().at(-1), t = span(r.created_at, end);
      if (t !== null) full.push(t / 6e4);
    }
  }
  const top = [...steps].map(([k, l]) => { const [job, step] = JSON.parse(k); return { job, step, n: l.length, p50_s: Math.round(at(l, 0.5)), p90_s: Math.round(at(l, 0.9)) }; })
    .sort((a, b) => b.p50_s - a.p50_s).slice(0, 12);
  let perMerge = null;
  if (merged) {
    const from = new Date(now - days * DAY).toISOString();   // one opened before the window has runs that were not listed
    const own = merged.filter((p) => p.created >= from).map((p) => runs.filter((r) => r.event === 'pull_request' && r.head_branch === p.branch && r.created_at >= p.created && r.created_at <= p.merged));
    const seen = own.filter((l) => l.length);   // one with no run of this check says nothing about it
    const mean = (f) => (seen.length ? one(seen.reduce((n, l) => n + l.filter(f).length, 0) / seen.length) : null);
    perMerge = { merged_prs: merged.length, runs_per_merged_pr: mean(() => true), cancelled_runs_per_merged_pr: mean((r) => r.conclusion === 'cancelled') };
  }
  const f = spread(full), q = spread(wait), mins = (x) => `${x} ${x === 1 ? 'minute' : 'minutes'}`;
  const headlines = [
    f ? `A pull request waits ${mins(f.p50_min)} for a green check in the usual case and ${mins(f.p90_min)} in a slow one (${f.n} checks in ${days} days).` : `No pull request's check went green at its first try in ${days} days.`,
    top[0] ? `The longest step is "${top[0].step}": ${mins(one(top[0].p50_s / 60))} in the usual case.` : null,
    q ? `A check waits ${mins(q.p50_min)} for a free machine in the usual case and ${mins(q.p90_min)} in a slow one.` : null,
    perMerge?.runs_per_merged_pr ? `A merged pull request took ${perMerge.runs_per_merged_pr} check runs on average.` : null,
  ].filter(Boolean);
  return {
    schema: 1, generated_at: new Date(now).toISOString(), repo, workflow,
    window: { days, from: new Date(now - days * DAY).toISOString(), to: new Date(now).toISOString() },
    partial: errors.length > 0, errors, headlines,
    ci: { runs: runs.length, end_to_end: { full: f }, queue: { ci: q }, per_merge: perMerge, steps: top },
    // the hours this one check held each machine; the machine's other work is not in them, so no busy share is given
    runners: [...machines.values()].map((m) => ({ runner: m.runner, labels: [...m.labels].sort(), busy_hours: one(m.ms / 36e5), jobs: m.jobs })).sort((a, b) => b.busy_hours - a.busy_hours),
  };
}

// --- reading and publishing ----------------------------------------------------------------------------------------
class Spent extends Error {}
/** `call`, at most `max` times; the last `KEEP` only for `keep: true`. */
export function budgeted(call, max) {
  let used = 0;
  const go = async (method, path, data, { keep = false } = {}) => {
    if (used >= max - (keep ? 0 : KEEP)) throw new Spent(`the budget of ${max} requests is spent`);
    used++;
    return call(method, path, data);
  };
  go.used = () => used;
  return go;
}

export async function read(call, { repo, workflow, days, now }) {
  const since = new Date(now - days * DAY).toISOString().slice(0, 19) + 'Z', errors = [], runs = [];
  // the list of runs must be whole or the day is not measured; GitHub gives at most 1,000 for one search
  for (let page = 1; ; page++) {
    const got = await call('GET', `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?created=${encodeURIComponent(`>=${since}`)}&per_page=100&page=${page}`);
    if (!Array.isArray(got?.workflow_runs)) throw new Error(`the runs of ${workflow} came back as no list`);
    runs.push(...got.workflow_runs);
    if (got.workflow_runs.length < 100) break;
    if (page === 10) { errors.push('only the newest 1,000 runs were listed'); break; }
  }
  let merged = [];
  try {
    for (let page = 1; ; page++) {
      const got = await call('GET', `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
      merged.push(...got.filter((p) => p.merged_at && p.merged_at >= since).map((p) => ({ branch: p.head.ref, created: p.created_at, merged: p.merged_at })));
      if (got.length < 100 || got.at(-1).updated_at < since) break;
      if (page === 5) throw new Error('more than 500 closed in the window');
    }
  } catch (e) { merged = null; errors.push(`merged pull requests not counted: ${String(e.message).slice(0, 120)}`); }
  runs.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const done = runs.filter((r) => r.status === 'completed');
  let n = 0, lost = 0, spent = null;
  // four at a time: a week of a busy repository is a few hundred reads. Newest first, so a spent budget drops the oldest
  for (let i = 0; i < done.length && !spent; i += 4) {
    await Promise.all(done.slice(i, i + 4).map(async (r) => {
      try {
        const got = await call('GET', `/repos/${repo}/actions/runs/${r.id}/jobs?filter=all&per_page=100`);
        if (!Array.isArray(got?.jobs) || got.total_count > got.jobs.length) throw new Error('not the whole list');   // half a run would read as a short one
        r.jobs = got.jobs; n++;
      } catch (e) { if (e instanceof Spent) spent = e; else lost++; }
    }));
  }
  if (spent) errors.push(`${spent.message}: only the newest ${n + lost} of ${done.length} finished runs were asked for`);
  if (lost) errors.push(`the jobs of ${lost} runs could not be read`);
  if (done.length && !n) throw new Error('no finished run could be read');
  return { runs, merged, errors };
}

/** One commit on the data branch that holds this file and nothing else; the first has no parent. Never forced. */
export async function publish(call, repo, text, day) {
  const go = (m, p, d) => call(m, `/repos/${repo}/git/${p}`, d, { keep: true });
  let head = null;
  try { head = (await go('GET', `ref/heads/${BRANCH}`)).object.sha; } catch (e) { if (e.status !== 404) throw e; }
  const blob = await go('POST', 'blobs', { content: text, encoding: 'utf-8' });
  const tree = await go('POST', 'trees', { tree: [{ path: FILE, mode: '100644', type: 'blob', sha: blob.sha }] });
  const commit = await go('POST', 'commits', { message: `Check times of ${day}`, tree: tree.sha, parents: head ? [head] : [] });
  if (head) await go('PATCH', `refs/heads/${BRANCH}`, { sha: commit.sha, force: false });
  else await go('POST', 'refs', { ref: `refs/heads/${BRANCH}`, sha: commit.sha });
  return commit.sha;
}

export async function run(config, { call: raw, repo, now = Date.now(), post = false, workflow, log = console.log }) {
  if (now > endOf(config.until)) {
    if (post && workflow) await raw('PUT', `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/disable`);
    log(`CI-STATS: ENDED on ${config.until}: nothing measured${post && workflow ? `; ${workflow} is switched off` : ''}. To go on, move \`until\` in ${CONFIG} by a pull request and switch the workflow on`);
    return 0;
  }
  const call = budgeted(raw, config.max_calls);
  const what = { repo, workflow: config.workflow, days: config.days, now };
  const file = build({ ...what, ...(await read(call, what)) });
  const text = `${JSON.stringify(file, null, 2)}\n`;
  let where = 'printed, not published';
  if (post) where = `published as ${(await publish(call, repo, text, file.generated_at.slice(0, 10))).slice(0, 7)} on ${BRANCH}`;
  else log(text.trimEnd());
  log(`CI-STATS: ${file.partial ? `PARTIAL (${file.errors.join('; ')})` : 'OK'}: ${file.ci.runs} runs of ${config.workflow} in ${config.days} days, ${call.used()} requests of ${config.max_calls}; ${where}`);
  return 0;
}

export async function main(argv, { call = ghClient('harness-ci-stats'), now = Date.now(), log = console.log } = {}) {
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const cmd = argv[0], repo = opt('--repo'), file = opt('--config') || CONFIG;
  if (!['run', 'check'].includes(cmd) || (cmd === 'run' && !/^[\w.-]+\/[\w.-]+$/.test(repo || ''))) { console.error('usage: ci-stats.mjs run --repo owner/name [--config F] [--root D] [--post] | check [--config F] [--root D]'); return 2; }
  let config;
  try { config = JSON.parse(readFileSync(resolve(opt('--root') || '.', file), 'utf8')); } catch { plainFail('ci-stats', `${file} is missing or not JSON`); return 2; }
  const p = configProblems(config, now);
  if (p.length) { plainFail('ci-stats', `${file}: ${p.join('; ')}`); return 2; }
  if (cmd === 'check') { log(`ci-stats: ${file} holds: ${config.workflow}, ${config.days} days, until ${config.until}`); return 0; }
  const workflow = (process.env.GITHUB_WORKFLOW_REF || '').match(/\/\.github\/workflows\/([^/@]+)@/)?.[1];
  try { return await run(config, { call, repo, now, log, post: argv.includes('--post'), workflow }); } catch (e) { plainFail('ci-stats', String(e.message)); log(`CI-STATS: FAILED: ${String(e.message).slice(0, 200)}`); return 1; }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
