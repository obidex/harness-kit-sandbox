#!/usr/bin/env node
// rounds — three fix rounds, then stop and hand over (K086, core C24; roadmap#244 stage 3). No dependencies.
//
//   node .harness/tools/rounds.mjs     in Actions (harness-rerun.yml, job harness-rounds), on the workflow_run
//                                      event of a finished pull-request workflow that failed (any attempt)
//
// A round is one head of the pull request: a push. For each job that failed in this run, it counts the
// pull request's commits on which that same check's newest run failed. At three, the builder stops: the
// pull request is handed to the project's coordinator, and, if its coordinator cannot clear it in its own
// three rounds, to Platform by an inbox card. A fourth try by the same hands is the loop this stops. The heads
// are read from the branch's pull-request runs, so a force-push hides no round; a pass in between, or the newest
// push still running, holds the hand-over.
//
// The gate is `rounds` in the base branch's profile `gates` (K084): off, observe (the default: a warning and
// a job-summary line saying it would hand over) or enforce (one hand-over comment on the pull request, once
// per check, and the label `wake`, which the project's next coordinator run picks up (harness-wake; a label set
// by GITHUB_TOKEN starts no workflow at once). It never
// re-runs anything: harness-rerun's one re-run of a non-required check is unchanged, and a check that passes
// on that re-run with no change is a flake: root cause it, or delete the test with the reason written (C08).
//
// Safe on untrusted input: the event and the pull request are data; nothing of the pull request is checked
// out or run. Reads: the base profile (contents API, default branch), the pull request, the branch's runs and
// each head's check runs, its comments. Writes, in enforce only: one comment and one label.

import { readFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ghClient, ghPages } from './lib.mjs';
import { FAILED } from './rerun.mjs';

export const ROUNDS = 3;
const MODES = ['off', 'observe', 'enforce'];
export const roundsMode = (profile) => (MODES.includes(profile?.gates?.rounds) ? profile.gates.rounds : 'observe');
/** A check name from the pull request's own workflow, safe for one log line (no control characters, no `::`). */
export const plain = (name) => String(name ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/::/g, ': :').slice(0, 120);
export const marker = (check) => `<!-- harness-rounds:${String(check).replace(/[^\w .:/-]/g, '_').slice(0, 100)} -->`;

/** The newest run of one check on a commit: 'failed' | 'passed' | 'running' | null (never ran there, or it was
 *  cancelled, skipped or neutral: no round, and no pass either). */
export function stateOn(checkRuns, name) {
  let newest = null;
  for (const c of checkRuns || []) if (c?.name === name && (!newest || Number(c.id) > Number(newest.id))) newest = c;
  if (!newest || ['cancelled', 'skipped', 'neutral'].includes(newest.conclusion)) return null;
  if (newest.status !== 'completed') return 'running';
  return FAILED.has(newest.conclusion) ? 'failed' : 'passed';
}

/**
 * The failed rounds of one check: `heads` is the pull request's commits oldest first, each { sha, runs }.
 * A cancelled run is no round (a newer push cancelled it). → { failed: [sha…], streak } where `streak` is the
 * failed rounds since the check last passed: only a failure that the builder has not yet fixed counts.
 */
export function roundsOf(heads, name) {
  const failed = [];
  let streak = 0, running = false;
  for (const h of heads || []) {
    const s = stateOn(h.runs, name);
    running = s === 'running';
    if (s === 'failed') { failed.push(h.sha); streak++; }
    else if (s === 'passed') streak = 0;
  }
  // `running`: the newest pushed head's check is still running, so a fix is in flight
  return { failed, streak, running };
}

/** The pushed heads, oldest first: the distinct head shas of the branch's pull-request runs since `opened` (ms). */
export function headsOf(runs, opened = 0) {
  const first = new Map();
  for (const r of runs || []) {
    if (!String(r?.event || '').startsWith('pull_request') || !r.head_sha) continue;
    const t = Date.parse(r.created_at || 0) || 0;
    if (t < opened) continue;
    if (!first.has(r.head_sha) || t < first.get(r.head_sha)) first.set(r.head_sha, t);
  }
  return [...first].sort((a, b) => a[1] - b[1]).map(([sha]) => ({ sha, runs: [] }));
}

/** What to do for one check: { handOver, line }. */
export function decide({ name, heads, mode, pr }) {
  const { failed, streak, running } = roundsOf(heads, name);
  name = plain(name);
  const shas = (streak ? failed.slice(-streak) : []).map((s) => s.slice(0, 7)).join(', ');
  if (streak >= ROUNDS && running) return { handOver: false, line: `${name}: ${streak} failed round(s) in a row on #${pr} (${shas}), and the newest push is still running: no hand-over while a fix is in flight` };
  if (streak < ROUNDS) return { handOver: false, line: `${name}: ${streak} failed round(s) in a row on #${pr} (${shas || 'none'}); the hand-over comes at ${ROUNDS}` };
  return { handOver: true, line: `${name} failed on ${streak} pushes in a row on #${pr} (${shas}): stop fixing it here and hand it over (C24)${mode === 'enforce' ? '' : ' — observe: would hand over'}` };
}

/** The hand-over comment (enforce). */
export function handOverText({ name, line, pr }) {
  name = plain(name);
  return `${marker(name)}
**Stopped after ${ROUNDS} fix rounds (core C24, K086):** ${line}.

What happens now:
1. The builder stops pushing fixes for \`${name}\`. Its note opens \`STOPPED —\` with what it tried in each round and what it learned.
2. The project's coordinator takes it (this comment sets \`wake\`; a label set by the workflow's own token starts no run at once, so the coordinator's next run picks it up): a fresh look, another approach, or the card back to planning.
3. If the coordinator's own three rounds do not clear it, it goes to Platform as an inbox card naming this pull request (#${pr}).

A check that passed on a re-run with no change is a flake: find its root cause, or delete the test with the reason written (C08). It is never retried until green.`;
}

/** Where a test runner is told to try a failed test again: `file:line` for each (audit C08, K086). Counted: in a
 *  Playwright, Vitest, Jest or Cypress config, a `retries`/`retry` key whose value is not 0 (Cypress's object form
 *  when any mode is above 0); in a package.json, a script that calls a test runner with `--retries`/`--retry` above
 *  0. Comments are left out; another tool's retry (curl, wait-on, a dev server's hmr) is not a test retry. */
export function retriesIn(path, text) {
  const cfg = /(^|\/)(playwright|vitest|jest|cypress)\.config\.[cm]?[jt]s$/.test(path);
  const pkg = /(^|\/)package\.json$/.test(path);
  if (!cfg && !pkg) return [];
  // blank out comments, keeping line numbers: /* … */ (also across lines), then // … to the line's end
  const src = String(text || '').replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const lines = src.split('\n').map((l) => (pkg ? l : l.replace(/(^|[^:"'`])\/\/.*$/, '$1')));
  const out = [];
  lines.forEach((l, i) => {
    if (pkg) {
      // the flag must sit in the same command as the runner: `jest && wait-on --retry 5` is not a test retry
      if (l.split(/&&|\|\||;|\|/).some((seg) => /\b(jest|vitest|playwright|cypress|mocha)\b/.test(seg) && /--(retries|retry)[= ]+[1-9]/.test(seg))) out.push(`${path}:${i + 1}`);
      return;
    }
    const m = l.match(/(^|[\s{,])(retries|retry)\s*:\s*(.*)$/);
    if (!m || /\bhmr\b/.test(l.slice(0, m.index))) return;
    let v = m[3].trim();
    if (v.startsWith('{')) {
      // the object form ({ runMode: 2, openMode: 0 }), possibly across lines: read up to its closing brace
      let j = i, body = v;
      while (!body.includes('}') && j + 1 < lines.length) body += ` ${lines[++j]}`;
      if (/\b[1-9]\d*\b/.test(body.slice(0, body.indexOf('}') + 1))) out.push(`${path}:${i + 1}`);
      return;
    }
    v = v.replace(/[,;]\s*$/, '').replace(/\s*}.*$/, '').trim();
    if (v && v !== '0') out.push(`${path}:${i + 1}`);
  });
  return out;
}

const api = ghClient('harness-rounds', { token: () => process.env.GITHUB_TOKEN });

async function profileOf(repo, ref) {
  try {
    const f = await api('GET', `/repos/${repo}/contents/.harness/profile.json?ref=${encodeURIComponent(ref)}`);
    return JSON.parse(Buffer.from(String(f?.content || ''), 'base64').toString('utf8'));
  } catch { return null; }
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const run = ev.workflow_run;
  if (!repo || !run) throw new Error('not a workflow_run event in Actions (GITHUB_REPOSITORY, GITHUB_EVENT_PATH)');
  const label = `${run.name} run ${run.id}`;
  if (run.conclusion !== 'failure' || !String(run.event || '').startsWith('pull_request') || run.head_repository?.full_name !== repo) { console.log(`rounds: ${label}: not a failed run of this repository's pull request`); return; }
  const profile = await profileOf(repo, ev.repository?.default_branch || 'main');
  const mode = roundsMode(profile);
  if (mode === 'off') { console.log('rounds: the gate is off in the profile'); return; }
  let pr = run.pull_requests?.[0]?.number;
  if (!pr) {
    const [owner] = repo.split('/');
    pr = (await api('GET', `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${run.head_branch}`)}&per_page=1`))[0]?.number;
  }
  if (!pr) { console.log(`rounds: ${label}: no open pull request for ${run.head_branch}`); return; }
  const { items: jobs } = await ghPages(api, `/repos/${repo}/actions/runs/${run.id}/jobs?filter=latest`, { key: 'jobs', max: 3 });
  const names = [...new Set(jobs.filter((j) => FAILED.has(j.conclusion) && j.conclusion !== 'cancelled').map((j) => j.name))];
  if (!names.length) { console.log(`rounds: ${label}: no job failed (only cancelled)`); return; }
  // a round is a head that was pushed: every head the branch's pull-request runs ran on since the pull request
  // opened, so a force-push or a rebase hides no round (commits pushed together are one head)
  const opened = Date.parse((await api('GET', `/repos/${repo}/pulls/${pr}`))?.created_at || 0) || 0;
  const { items: runs } = await ghPages(api, `/repos/${repo}/actions/runs?branch=${encodeURIComponent(run.head_branch)}`, { key: 'workflow_runs', max: 3 });
  const heads = headsOf(runs, opened).slice(-30);
  for (const h of heads) h.runs = (await ghPages(api, `/repos/${repo}/commits/${h.sha}/check-runs`, { key: 'check_runs', max: 3 })).items;
  const summary = [];
  let comments = null;
  for (const name of names) {
    const d = decide({ name, heads, mode, pr });
    console.log(`rounds: ${d.line}`);
    if (!d.handOver) continue;
    console.log(`guard-gate: ${JSON.stringify({ gate: 'rounds', mode, repo, pr, sha: String(run.head_sha).slice(0, 12), why: d.line })}`);
    if (mode !== 'enforce') { console.log(`::warning title=harness-rounds (observe)::would hand over: ${d.line}`); summary.push(`- rounds (observe, would hand over): ${d.line}`); continue; }
    comments ??= (await ghPages(api, `/repos/${repo}/issues/${pr}/comments`, { max: 20 })).items;
    // only the workflow's own comment counts: anyone else pasting the marker cannot silence the hand-over
    if (comments.some((c) => c?.user?.login === 'github-actions[bot]' && String(c.body || '').includes(marker(name)))) { console.log(`rounds: the hand-over for ${name} is already on #${pr}`); continue; }
    await api('POST', `/repos/${repo}/issues/${pr}/comments`, { body: handOverText({ name, line: d.line, pr }) });
    await api('POST', `/repos/${repo}/issues/${pr}/labels`, { labels: ['wake'] });
    console.log(`::warning title=harness-rounds::handed over: ${d.line}`);
    summary.push(`- rounds (enforce, handed over): ${d.line}`);
  }
  if (summary.length && process.env.GITHUB_STEP_SUMMARY) {
    try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Fix rounds (K086)\n${summary.join('\n')}\n`); } catch { /* the log lines above say it */ }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(`rounds: ${e.message}`); process.exit(1); });
}
