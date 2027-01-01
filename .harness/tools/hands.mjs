#!/usr/bin/env node
// hands — repository settings as code, applied by the owner's one GitHub App (K007). No dependencies.
//
//   node .harness/tools/hands.mjs validate [root]           check root/.github/harness-settings.json (a PR check)
//   node .harness/tools/hands.mjs discover                  the App's repositories and what each enrolled
//   node .harness/tools/hands.mjs drift [--only owner/name] the enrolled repositories whose live settings differ
//                                                           from their file (JSON on stdout); read-only. With
//                                                           HANDS_MATCHED_FILE, the ones that match go there, one
//                                                           a line (their apply alert closes, K062)
//   node .harness/tools/hands.mjs plan  --repo owner/name   what applying the repo's settings file would change
//   node .harness/tools/hands.mjs apply --repo owner/name   apply it; every write is printed as one line, then
//                                                           the live settings are read back and must match
//   node .harness/tools/hands.mjs export --repo owner/name  the live settings as a settings file (to enroll)
//   node .harness/tools/hands.mjs control-check [root]      the control repository's workflows keep the App key on main
//                                                           and are byte copies of the pinned kit's templates (K053);
//                                                           its hands-start.json, if any, is a valid list (K105)
//   node .harness/tools/hands.mjs control-update --root <control> --kit <kit checkout at the target version>
//                                 [--was <the kit it pins now>]   move the control repository's pin AND its workflow
//                                                           copies to that kit; prints each path to stage (K053)
//   node .harness/tools/hands.mjs keep [--only owner/name]  bring every open kit update PR that is behind its base up
//                                                           to date (K012); one whose required checks pass but that
//                                                           auto-merge does not merge asks its project's coordinator
//                                                           to merge it, once (K075); in a repository whose settings
//                                                           file says keep.auto_merge, also its oldest behind
//                                                           auto-merge PR, one at a time (K098), and none while
//                                                           a kit update PR there goes first (K106);
//                                                           JSON {watched, updated, asked, kept, opted}
//
// Only the control repository's reviewed workflows on its main branch run discover, plan and apply,
// with a token minted from the App for that job alone (GH_TOKEN). A project changes its settings by
// a pull request to .github/harness-settings.json; once merged, the next run applies it.
//
// HANDS_PAUSED (the control repository's Actions variable) lists repositories, comma or space
// separated, or `*`, whose settings are left alone: drift skips them and apply refuses them. It is the
// emergency stop (README "Emergency"): pause, repair by hand, bring the file back into agreement, unpause.
//
// The file names what it manages. Repository keys are set as given; rulesets are matched by name and
// replaced when they differ; labels are created or updated; a named environment gets exactly the
// deployment branches it lists (K108). Nothing unnamed is touched unless the file's prune says so.

import { readFileSync, existsSync, readdirSync, appendFileSync, writeFileSync, mkdirSync, rmSync, lstatSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateSchema, parseYaml, triggers, pathBound, pathBoundText, plainValueProblems, ghCall, ghClient, ghPages } from './lib.mjs';
import { glob, windowProblem, WORKFLOW_FILE as REVIEW_FILE, SETTINGS as REVIEW_SETTINGS } from './review.mjs';
import { body as inboxBody, parse as inboxParse, trusted as inboxTrusted, deliver as inboxDeliver, LABEL as INBOX_LABEL } from './inbox.mjs';
import { readList as readStartList, LIST as START_LIST } from './start.mjs';

export const SETTINGS_PATH = '.github/harness-settings.json';
/** True when HANDS_PAUSED names the repository or is `*`. */
export const paused = (repo, list = process.env.HANDS_PAUSED || '') => list.split(/[\s,]+/).filter(Boolean).some((x) => x === '*' || x.toLowerCase() === repo.toLowerCase());

const kitDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const schema = () => JSON.parse(readFileSync(join(kitDir, 'settings.schema.json'), 'utf8'));

// --- comparing desired with live ------------------------------------------------------------------
/** True when every value the desired side names equals the live one (live may carry more). */
export function covers(live, want) {
  if (Array.isArray(want)) {
    if (!Array.isArray(live) || live.length !== want.length) return false;
    const key = (x) => (x && typeof x === 'object' ? x.type ?? x.context ?? x.name ?? (x.actor_id !== undefined ? `${x.actor_type}:${x.actor_id}` : JSON.stringify(x)) : JSON.stringify(x));
    const byKey = new Map(live.map((x) => [key(x), x]));
    return want.every((w) => byKey.has(key(w)) && covers(byKey.get(key(w)), w));
  }
  if (want && typeof want === 'object') return !!live && typeof live === 'object' && Object.entries(want).every(([k, v]) => covers(live[k], v));
  return live === want;
}

/** Days before an interaction limit expires when the drift check applies it again (K030). */
export const INTERACTION_RENEW_DAYS = 30;
const EXPIRY_DAYS = { one_day: 1, three_days: 3, one_week: 7, one_month: 30, six_months: 180 };
const RULESET_KEYS = ['name', 'target', 'enforcement', 'conditions', 'rules', 'bypass_actors'];
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const color = (c) => String(c || '').replace(/^#/, '').toLowerCase();

/** An environment's live reviewers, wait timer and admin bypass, as its PUT takes them, so a PUT keeps them (K108). */
export function envProtections(rules = [], canAdminsBypass) {
  const out = {};
  // GitHub's PUT turns admin bypass back on when the body leaves it out
  if (typeof canAdminsBypass === 'boolean') out.can_admins_bypass = canAdminsBypass;
  for (const r of rules || []) {
    if (r.type === 'wait_timer' && Number.isInteger(r.wait_timer)) out.wait_timer = r.wait_timer;
    if (r.type === 'required_reviewers') {
      out.reviewers = (r.reviewers || []).map((x) => ({ type: x.type, id: x.reviewer?.id })).filter((x) => x.type && Number.isInteger(x.id));
      if (typeof r.prevent_self_review === 'boolean') out.prevent_self_review = r.prevent_self_review;
    }
  }
  return out;
}

/**
 * The writes that make live match desired. live = { repository, rulesets: [full ruleset], labels: [label] }.
 * Each step: { what, call: { method, path, body } }.
 */
export function plan(repo, desired, live, now = Date.now()) {
  const steps = [];
  const base = `/repos/${repo}`;
  const repoWant = desired.repository || {};
  // an object value (security_and_analysis) matches when every key it names matches live
  const repoDiff = Object.fromEntries(Object.entries(repoWant).filter(([k, v]) => (v && typeof v === 'object' ? !covers(live.repository?.[k], v) : live.repository?.[k] !== v)));
  if (Object.keys(repoDiff).length) {
    steps.push({ what: `repository: ${Object.entries(repoDiff).map(([k, v]) => `${k} ${JSON.stringify(live.repository?.[k])} → ${JSON.stringify(v)}`).join(', ')}`, call: { method: 'PATCH', path: base, body: repoDiff } });
  }
  if (desired.interaction_limits) {
    // GitHub lifts a limit when it expires, so one close to its end is applied again (K030)
    const want = desired.interaction_limits, have = live.interaction_limits || {};
    const days = want.renew_days ?? INTERACTION_RENEW_DAYS;
    const left = have.expires_at ? (Date.parse(have.expires_at) - now) / 86400000 : -1;
    const why = !have.limit ? 'none is set' : have.limit !== want.limit ? `${have.limit} → ${want.limit}` : left < days ? `${Math.max(0, Math.floor(left))} day(s) left, under ${days}` : '';
    if (why) steps.push({ what: `interaction limits: ${want.limit} for ${want.expiry} (${why})`, call: { method: 'PUT', path: `${base}/interaction-limits`, body: { limit: want.limit, expiry: want.expiry } } });
  }
  if (desired.rulesets) {
    const liveByName = new Map((live.rulesets || []).map((r) => [r.name, r]));
    for (const want of desired.rulesets) {
      const named = pick(want, RULESET_KEYS); // compared as the file states it
      const have = liveByName.get(want.name);
      // a bypass list the file leaves out is kept as it is live; a new ruleset then has none
      const body = { bypass_actors: have?.bypass_actors ?? [], ...named };
      if (!have) steps.push({ what: `ruleset "${want.name}": create`, call: { method: 'POST', path: `${base}/rulesets`, body } });
      else if (!covers(have, named)) steps.push({ what: `ruleset "${want.name}": replace (differs from the file)`, call: { method: 'PUT', path: `${base}/rulesets/${have.id}`, body } });
    }
    if (desired.prune?.rulesets) {
      // only rulesets of a target the file manages (a branch-only file never deletes tag rulesets)
      const named = new Set(desired.rulesets.map((r) => r.name));
      const targets = new Set(desired.rulesets.map((r) => r.target));
      for (const r of live.rulesets || []) if (!named.has(r.name) && targets.has(r.target)) steps.push({ what: `ruleset "${r.name}": delete (not in the file; prune)`, call: { method: 'DELETE', path: `${base}/rulesets/${r.id}` } });
    }
  }
  if (desired.environments) {
    // K108: each named environment exists, only its listed branches may deploy to it, and no other branch
    // policy stays (a secret kept there then reaches no job of another branch or of a pull request)
    const policy = { protected_branches: false, custom_branch_policies: true };
    const liveEnvs = live.environments || {};
    for (const want of desired.environments) {
      const path = `${base}/environments/${encodeURIComponent(want.name)}`;
      const have = liveEnvs[want.name];
      if (!have) steps.push({ what: `environment "${want.name}": create, deployable from ${want.branches.join(', ')} only`, call: { method: 'PUT', path, body: { deployment_branch_policy: policy } } });
      // GitHub's PUT replaces the environment: its reviewers, wait timer and admin bypass are sent again as they are live
      else if (!covers(have.deployment_branch_policy, policy)) steps.push({ what: `environment "${want.name}": deployment branches → selected branches only (was ${JSON.stringify(have.deployment_branch_policy ?? null)})`, call: { method: 'PUT', path, body: { ...envProtections(have.protection_rules, have.can_admins_bypass), deployment_branch_policy: policy } } });
      const livePolicies = have?.branch_policies || [];
      const wanted = new Set(want.branches);
      const present = new Set(livePolicies.filter((p) => (p.type ?? 'branch') === 'branch').map((p) => p.name));
      for (const b of want.branches) if (!present.has(b)) steps.push({ what: `environment "${want.name}": allow branch ${b}`, call: { method: 'POST', path: `${path}/deployment-branch-policies`, body: { name: b, type: 'branch' } } });
      for (const p of livePolicies) if ((p.type ?? 'branch') !== 'branch' || !wanted.has(p.name)) steps.push({ what: `environment "${want.name}": remove ${p.type ?? 'branch'} policy ${p.name} (not in the file)`, call: { method: 'DELETE', path: `${path}/deployment-branch-policies/${p.id}` } });
    }
  }
  if (desired.labels) {
    const liveByName = new Map((live.labels || []).map((l) => [l.name.toLowerCase(), l]));
    for (const want of desired.labels) {
      const have = liveByName.get(want.name.toLowerCase());
      const body = { name: want.name, color: color(want.color), description: want.description ?? '' };
      if (!have) steps.push({ what: `label "${want.name}": create`, call: { method: 'POST', path: `${base}/labels`, body } });
      else if (have.name !== want.name || color(have.color) !== body.color || (have.description || '') !== body.description) {
        steps.push({ what: `label "${want.name}": update`, call: { method: 'PATCH', path: `${base}/labels/${encodeURIComponent(have.name)}`, body: { new_name: want.name, color: body.color, description: body.description } } });
      }
    }
    if (desired.prune?.labels) {
      const named = new Set(desired.labels.map((l) => l.name.toLowerCase()));
      for (const l of live.labels || []) if (!named.has(l.name.toLowerCase())) steps.push({ what: `label "${l.name}": delete (not in the file; prune)`, call: { method: 'DELETE', path: `${base}/labels/${encodeURIComponent(l.name)}` } });
    }
  }
  return steps;
}

// --- checking a settings file before it merges ------------------------------------------------------
/** Errors in a settings file, judged against the repository it sits in (root). */
export function validate(settings, root) {
  const errors = validateSchema(schema(), settings);
  if (errors.length) return errors;
  errors.push(...unsafe(settings));
  // auto-merge squashes with the repository's default body, and only a blank one is sure to carry no
  // trailer (O09, A06, K069). Refused here, on the pull request, not by apply: a file already live stays as it is.
  const repo = settings.repository || {};
  if (repo.allow_auto_merge && repo.allow_squash_merge !== false && repo.squash_merge_commit_message !== 'BLANK') errors.push('allow_auto_merge with a squash default body other than "BLANK": an auto-merged squash could carry a trailer (O09); set squash_merge_commit_message to "BLANK"');
  if (settings.keep?.auto_merge && repo.allow_auto_merge === false) errors.push('keep.auto_merge with allow_auto_merge false: no PR here could have auto-merge on, so there is nothing to keep');
  if (repo.squash_merge_commit_message === 'BLANK' && repo.squash_merge_commit_title !== 'PR_TITLE') errors.push('squash_merge_commit_message "BLANK" needs squash_merge_commit_title "PR_TITLE" in the same file: GitHub takes COMMIT_OR_PR_TITLE only with COMMIT_MESSAGES and refuses the write (422), so nothing in it would land');
  // a required check that no pull_request job produces would block every merge
  const dir = join(root, '.github/workflows');
  const jobs = new Set(), wfs = [];
  for (const f of existsSync(dir) ? readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)) : []) {
    let wf = {};
    try { wf = parseYaml(readFileSync(join(dir, f), 'utf8')) || {}; } catch { continue; }
    if (!triggers(wf).some((t) => t === 'pull_request' || t === 'pull_request_target')) continue;
    wfs.push({ file: f, wf });
    for (const [id, job] of Object.entries(wf.jobs || {})) jobs.add(job?.name && !String(job.name).includes('${{') ? String(job.name) : id);
  }
  for (const rs of settings.rulesets || []) {
    for (const rule of rs.rules) {
      if (rule.type !== 'required_status_checks') continue;
      for (const c of rule.parameters?.required_status_checks || []) {
        if (!jobs.has(c.context)) errors.push(`ruleset "${rs.name}": required check "${c.context}" is not a job any pull_request workflow here runs, so no PR could merge`);
      }
      for (const b of pathBound(wfs, (rule.parameters?.required_status_checks || []).map((c) => c.context))) errors.push(`ruleset "${rs.name}": ${pathBoundText(b)}`);
    }
  }
  errors.push(...strictProblems(settings));
  return errors;
}

/** Can a ruleset's condition reach the default branch? The file cannot know that branch's name offline, so main and
 *  master both stand for it: a name or pattern that reaches either includes it, one that excludes it excludes it. */
const DEFAULT_NAMES = ['refs/heads/main', 'refs/heads/master'];
const reachesDefault = ({ include = [], exclude = [] } = {}) => {
  const hits = (refs) => DEFAULT_NAMES.filter((n) => refs.some((r) => r === '~ALL' || r === '~DEFAULT_BRANCH' || glob(r).test(n)));
  const out = hits(exclude), inc = hits(include);
  return inc.length > 0 && !inc.some((n) => out.includes(n));
};
/** The "must be up to date" rule on the default branch (K126, ci.md §6): every merge sends every other ready pull
 *  request behind and runs its whole suite again on content its own run already passed. Refused like any setting
 *  that makes every merge pay for nothing; required checks stay required, without it. */
export function strictProblems(settings) {
  const errors = [];
  for (const rs of settings.rulesets || []) {
    if (rs.target !== 'branch' || rs.enforcement !== 'active') continue;
    if (!reachesDefault(rs.conditions?.ref_name)) continue;
    for (const rule of rs.rules || []) {
      if (rule.type === 'required_status_checks' && rule.parameters?.strict_required_status_checks_policy === true) errors.push(`ruleset "${rs.name}": strict_required_status_checks_policy true on the default branch makes every merge re-run every other ready pull request's checks on content they already passed (K126, ci.md §6): set it false; the required checks stay required`);
    }
  }
  return errors;
}

/** Settings that would leave a repository unprotected; refused by validate and again by plan/apply. */
export function unsafe(settings) {
  const errors = [];
  const guarded = (settings.rulesets || []).some((r) => r.target === 'branch' && r.enforcement === 'active' && r.rules.some((x) => x.type === 'required_status_checks'));
  if (settings.repository?.allow_auto_merge && !guarded) errors.push('allow_auto_merge without an active branch ruleset requiring checks: auto-merge would merge at once');
  const il = settings.interaction_limits;
  if (il && (il.renew_days ?? INTERACTION_RENEW_DAYS) >= EXPIRY_DAYS[il.expiry]) errors.push(`interaction_limits: renew_days (${il.renew_days ?? INTERACTION_RENEW_DAYS}) must be under the ${il.expiry} expiry (${EXPIRY_DAYS[il.expiry]} days), or every run would apply it again`);
  if (settings.prune?.rulesets && !(settings.rulesets || []).some((r) => r.target === 'branch' && r.enforcement === 'active')) errors.push('prune.rulesets with no active branch ruleset named: it would delete all branch protection');
  return errors;
}

// --- the control repository's own invariants (A14) -------------------------------------------------
/** Problems with control workflows: the App key reachable off main, or from an event others can cause. */
export function controlProblems(files) {
  const problems = [];
  for (const [f, text] of Object.entries(files)) {
    for (const p of plainValueProblems(text)) problems.push(`${f}: ${p}`); // GitHub would reject the file
    let wf = {};
    try { wf = parseYaml(text) || {}; } catch { problems.push(`${f}: unparsable`); continue; }
    const on = triggers(wf);
    const calledOnly = on.length === 1 && on[0] === 'workflow_call';
    const offEvent = on.filter((t) => !['schedule', 'workflow_dispatch', 'workflow_call'].includes(t));
    for (const [id, job] of Object.entries(wf.jobs || {})) {
      const env = typeof job?.environment === 'object' ? job?.environment?.name : job?.environment;
      // a job reaches the key through the environment, or by calling a workflow with the caller's secrets
      const keyed = String(env ?? '').trim() === 'hands' || (typeof job?.uses === 'string' && job.secrets !== undefined);
      if (!keyed) continue;
      if (offEvent.length) problems.push(`${f}: job ${id} can reach the App key on a repository event (${offEvent.join(', ')})`);
      if (!calledOnly && !/github\.ref\s*==\s*'refs\/heads\/main'/.test(String(job.if ?? ''))) problems.push(`${f}: job ${id} reaches the App key without the main-branch guard in its own if:`);
    }
  }
  return problems;
}

// --- the control repository's own workflows travel with its pin (K053) ----------------------------
// A control repository's workflows are byte copies of the kit's templates/hands at HANDS_KIT_VERSION.
// Until 0.47.0 hands-update moved only the pin, so the copies went stale release after release.
const CONTROL_WF = /^hands-[a-z0-9-]+\.yml$/;
const templatesIn = (kit) => {
  const d = join(kit, '.harness/templates/hands');
  return existsSync(d) ? readdirSync(d).filter((f) => CONTROL_WF.test(f)).sort() : [];
};
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
/**
 * Move a control repository to the kit in `kit`: HANDS_KIT_VERSION, and every templates/hands file
 * copied byte for byte into .github/workflows. A template the kit in `was` shipped and the new kit
 * dropped is removed; any other workflow there is the repository's own and is never touched.
 * Returns { version, written, removed, paths } (paths: what the update PR stages).
 */
export function controlUpdate(root, kit, was) {
  const version = readFileSync(join(kit, '.harness/VERSION'), 'utf8').trim();
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error(`${kit} holds no kit version`);
  const names = templatesIn(kit);
  if (!names.length) throw new Error(`kit ${version} ships no control workflows (.harness/templates/hands)`);
  const dir = join(root, '.github/workflows');
  for (const p of [join(root, '.github'), dir, join(root, 'HANDS_KIT_VERSION')]) if (isLink(p)) throw new Error(`refusing to write through a symlink: ${p}`);
  mkdirSync(dir, { recursive: true });
  const written = [], removed = [];
  for (const f of names) {
    const dest = join(dir, f), buf = readFileSync(join(kit, '.harness/templates/hands', f));
    if (isLink(dest)) throw new Error(`refusing to write through a symlink: ${dest}`);
    if (existsSync(dest) && readFileSync(dest).equals(buf)) continue;
    writeFileSync(dest, buf); written.push(f);
  }
  for (const f of was ? templatesIn(was) : []) {
    if (names.includes(f) || !existsSync(join(dir, f))) continue;
    rmSync(join(dir, f)); removed.push(f);
  }
  writeFileSync(join(root, 'HANDS_KIT_VERSION'), `${version}\n`);
  return { version, written, removed, paths: ['HANDS_KIT_VERSION', ...[...names, ...removed].sort().map((f) => `.github/workflows/${f}`)] };
}
/** The control workflows that are not byte copies of the kit's templates (`files`: name → text or Buffer). */
export function controlCopyProblems(files, kit) {
  const problems = [];
  for (const f of templatesIn(kit)) {
    if (!(f in files)) problems.push(`${f}: missing; the pinned kit ships it (.harness/templates/hands): copy it, never write it here`);
    else if (!Buffer.from(files[f]).equals(readFileSync(join(kit, '.harness/templates/hands', f)))) problems.push(`${f}: differs from the pinned kit's template; change it in the kit, and copy it here with the version (hands-update does)`);
  }
  return problems;
}

// --- keeping kit update PRs current (K012) --------------------------------------------------------
// Under a strict required-checks rule a PR goes "behind" when its base branch moves, and GitHub's
// auto-merge then waits forever: it never updates the branch itself. keep does, through the App, so
// the project's checks run again on the new head and auto-merge goes on.
export const KIT_BRANCH = /^harness\/kit-\d+\.\d+\.\d+$/;
/** Hours a kit update PR is kept current (HANDS_KEEP_HOURS, default 72); an older one is left to the stale-work check. */
export function keepHours(env = process.env) {
  const v = String(env.HANDS_KEEP_HOURS ?? '').trim();
  if (!v) return 72;
  if (!/^\d+(\.\d+)?$/.test(v)) throw new Error(`HANDS_KEEP_HOURS must be a number of hours, not "${v}"`);
  return Number(v);
}
/**
 * What keep does with one open PR. Left alone: 'not a kit update' (another branch, or from a fork),
 * 'not the App's' (opened by someone else), 'old' (open longer than `hours`). Watched: 'update' (behind
 * its base), 'wait' (GitHub has not worked out its state yet), 'conflicted', 'draft', 'current'.
 */
export function keepAction(pr, { now = Date.now(), hours = 72, bot } = {}) {
  if (!KIT_BRANCH.test(pr.head?.ref || '') || !pr.head?.repo || pr.head.repo.full_name !== pr.base?.repo?.full_name) return 'not a kit update';
  if (bot ? pr.user?.login !== bot : pr.user?.type !== 'Bot') return "not the App's";
  if ((now - Date.parse(pr.created_at)) / 3600000 > hours) return 'old';
  if (pr.draft) return 'draft';
  const st = pr.mergeable_state;
  if (st === 'behind') return 'update';
  if (st === 'dirty') return 'conflicted';
  if (st === undefined || st === null || st === 'unknown') return 'wait';
  return 'current';
}
export const watched = (action) => !['not a kit update', "not the App's", 'old'].includes(action);

// --- a kit update PR that is ready but that nobody merges (K075) ---------------------------------------
// GitHub's "clean" or "unstable" means every required check and review passes ("unstable": a check that is
// not required failed). With auto-merge on, GitHub merges it; with auto-merge off (the project's settings
// say allow_auto_merge false, K023, or GitHub refused to turn it on) nobody would, and a kit update must
// never wait a night for a person or a morning run. keep then files one inbox request in that repository
// and wakes its coordinator, who merges it on its gates (O11). One request per PR, never a second.
/** Is this kit PR ready, with nothing to merge it? */
export const mergeWaits = (pr) => !pr.draft && !pr.auto_merge && ['clean', 'unstable'].includes(pr.mergeable_state);
/** The inbox ID of the request that asks for one PR's merge. */
export const mergeRequestId = (pr) => `kit-update/merge-pr-${pr.number}`;
/** The request's fields (inbox.mjs body): the PR, why it waits, who merges it. */
export function mergeRequest(repo, pr) {
  const failed = pr.mergeable_state === 'unstable' ? ' (a check that is not required failed; it does not block the merge)' : '';
  return {
    id: mergeRequestId(pr),
    title: `Merge the kit update PR #${pr.number}: its required checks pass`,
    source: pr.html_url || `https://github.com/${repo}/pull/${pr.number}`,
    outcome: `Kit update PR #${pr.number} ("${pr.title || pr.head.ref}") passes every required check${failed}, and auto-merge is not on here, so nothing merges it: merge it on its gates (O11), then mark this request done with the merge commit.`,
    coordinator: `${repo}'s coordinator`,
    coveredBy: 'Harness Kit K075 and K023: a kit update PR merges on its required checks; where auto-merge is off by the project\'s own settings, its coordinator merges it on its gates (O11).',
  };
}

/** File the merge request once and wake the coordinator. Returns a line for the log, or null when an
 *  earlier run already asked (the request exists, open or closed). */
async function askMerge(repo, pr) {
  const r = mergeRequest(repo, pr);
  const { items } = await ghPages(must, `/repos/${repo}/issues?labels=${INBOX_LABEL}&state=all`, { max: 50 });
  const have = items.find((i) => !i.pull_request && inboxTrusted(i) && inboxParse(i.body)?.id === r.id);
  if (have) return null;
  const text = inboxBody(r);
  const i = await must('POST', `/repos/${repo}/issues`, { title: r.title, body: text, labels: [INBOX_LABEL] });
  let w;
  try { w = await inboxDeliver(must, repo, { number: i.number, url: i.html_url, fields: inboxParse(text) }); }
  catch (e) { w = { delivered: false, why: e.message.slice(0, 160) }; }
  return `hands: ${repo}: #${pr.number} (${pr.head.ref}) passes its required checks and auto-merge is not on: asked its coordinator to merge it (${i.html_url}; ${w.delivered ? `woke it on ${w.where || 'the request'}` : `wake not delivered: ${w.why}; the request stays queued for its next run`})`;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
/** One repository: every open kit update PR of the App's, each behind one updated. */
async function keepRepo(repo, opts, log, auto = false) {
  let seen = 0, updated = 0, asked = 0, kept = 0;
  const kits = []; // kit update PRs that may hold the auto-merge queue (K106): { pr, updated }
  const { items: open } = await ghPages(must, `/repos/${repo}/pulls?state=open`, { max: 20 });
  for (const listed of open) {
    if (!watched(keepAction({ ...listed, mergeable_state: 'unknown' }, opts))) continue;
    // the list leaves out mergeable_state; GitHub works it out on the first read of the PR itself
    let pr = await must('GET', `/repos/${repo}/pulls/${listed.number}`);
    for (let i = 0; i < 4 && keepAction(pr, opts) === 'wait'; i++) { await sleep(opts.retryMs ?? 3000); pr = await must('GET', `/repos/${repo}/pulls/${listed.number}`); }
    const action = keepAction(pr, opts);
    if (!watched(action)) continue;
    seen++;
    if (pr.auto_merge && !mergeWaits(pr) && ['update', 'current', 'wait'].includes(action)) kits.push({ pr, updated: action === 'update' });
    if (action === 'current' && mergeWaits(pr)) {
      const line = await askMerge(repo, pr);
      if (line) { asked++; log(line); } else log(`hands: ${repo}: #${pr.number} (${pr.head.ref}) waits for its coordinator to merge it (asked on an earlier run)`);
      continue;
    }
    if (action !== 'update') { log(`hands: ${repo}: #${pr.number} (${pr.head.ref}) is ${action === 'wait' ? 'still being checked by GitHub' : action}; nothing to do`); continue; }
    const r = await api('PUT', `/repos/${repo}/pulls/${pr.number}/update-branch`, { expected_head_sha: pr.head.sha });
    if (r.status !== 202) throw new Error(`${repo}: #${pr.number} is behind ${pr.base.ref}, but update-branch answered ${r.status}: ${JSON.stringify(r.data).slice(0, 200)}`);
    updated++;
    log(`hands: ${repo}: applied update-branch to #${pr.number} (${pr.head.ref}): it was behind ${pr.base.ref}; its checks run again and auto-merge goes on`);
  }
  // after the kit PRs, so a refused auto-merge update never holds a kit update back
  if (auto) { const a = await keepAutoRepo(repo, open, opts, log, kits); seen += a.seen; kept += a.updated; }
  return { seen, updated, asked, kept };
}

// --- keeping auto-merge PRs current (K098) ----------------------------------------------------------
// A repository whose settings file says `keep: { auto_merge: true }` has its other auto-merge PRs kept too.
// Only a PR an up-to-date rule holds ("behind"), or one a check failed for being behind, is updated (K133).
// Under the strict rule every merge sends the rest "behind", and each update reruns the checks, so they go
// one at a time: while one PR is up to date with its checks running (or about to merge), the others wait; then
// the oldest behind one whose required checks did not fail (or failed only while it was already behind, K109) is updated. A conflicted or red PR is its owner's
// to fix; a Dependabot PR is never updated (its own bot rebases it, and an update spoils that).
/** Is this open PR one keep may bring up to date in an opted-in repository? */
export function autoCandidate(pr) {
  if (!pr?.auto_merge || pr.draft) return false;
  if (!pr.head?.repo || pr.head.repo.full_name !== pr.base?.repo?.full_name) return false;
  if (KIT_BRANCH.test(pr.head?.ref || '')) return false;
  if (/^dependabot\//.test(pr.head?.ref || '') || /^dependabot(-preview)?\[bot\]$/.test(pr.user?.login || '')) return false;
  return true;
}
/** Whether the settings file's text opts the repository in (an unreadable file opts nothing in). */
export const keepsAutoMerge = (text) => { try { return JSON.parse(text)?.keep?.auto_merge === true; } catch { return false; } };
const GOOD = new Set(['success', 'neutral', 'skipped']);
/** The state of a commit's required checks: 'green', 'pending' or 'red'. `required` lists the contexts the base
 *  branch's rules require; with none listed every check counts. A required check not yet reported is pending. */
export function checksState(runs = [], statuses = [], required = []) {
  const latest = new Map();
  for (const r of runs) { const was = latest.get(r.name); if (!was || Number(r.id) > Number(was.id)) latest.set(r.name, r); }
  const st = new Map();
  for (const x of statuses) if (!st.has(x.context)) st.set(x.context, x); // the API lists the newest first
  const one = (name) => {
    const r = latest.get(name);
    if (r) return r.status !== 'completed' ? 'pending' : GOOD.has(r.conclusion) ? 'green' : 'red';
    const s = st.get(name);
    if (s) return s.state === 'success' ? 'green' : s.state === 'pending' ? 'pending' : 'red';
    return 'pending';
  };
  const names = required.length ? required : [...new Set([...latest.keys(), ...st.keys()])];
  const all = names.map(one);
  return all.includes('red') ? 'red' : all.includes('pending') ? 'pending' : 'green';
}
/**
 * A red head that was already behind when it failed (K109): every failed required check began after the base
 * gained a commit the head lacks (`moved`: the committer times of those commits). A project whose checks fail a
 * branch for being behind (the website's W485) then reads as stale, not failed, so keep updates it once; a check
 * that failed on a head that was current at the time stays red and is its owner's to fix, so no PR is updated
 * again and again for a real failure. With nothing failed, or no time to compare, it is not stale.
 */
export function staleRed(runs = [], statuses = [], required = [], moved = []) {
  const first = Math.min(...moved.map((d) => Date.parse(d)).filter((t) => Number.isFinite(t)));
  if (!Number.isFinite(first)) return false;
  const latest = new Map();
  for (const r of runs) { const was = latest.get(r.name); if (!was || Number(r.id) > Number(was.id)) latest.set(r.name, r); }
  const st = new Map();
  for (const x of statuses) if (!st.has(x.context)) st.set(x.context, x);
  const names = required.length ? required : [...new Set([...latest.keys(), ...st.keys()])];
  const began = [];
  for (const name of names) {
    const r = latest.get(name);
    if (r) { if (r.status === 'completed' && !GOOD.has(r.conclusion)) began.push(Date.parse(r.started_at || r.completed_at || '')); continue; }
    const s = st.get(name);
    if (s && s.state !== 'success' && s.state !== 'pending') began.push(Date.parse(s.created_at || s.updated_at || ''));
  }
  return began.length > 0 && began.every((t) => Number.isFinite(t) && t >= first);
}
/**
 * What to do in one opted-in repository, from its candidates oldest first, each `{ pr, behind, checks }`
 * (`behind`: commits its base has that it lacks; `checks`: checksState of its head; `stale`: a red head that
 * was already behind when it failed, staleRed, which counts as behind and not red). Returns
 * `{ action: 'wait', pr }` while one is up to date and its checks run, or passed with nothing else holding it
 * (auto-merge is about to merge it), `{ action: 'update', pr }` for the oldest one that GitHub holds as behind (or that
 * is stale) and is not conflicted or red, or `{ action: 'none' }`.
 */
export function autoPick(list) {
  const live = list.filter((x) => x.pr.mergeable_state !== 'dirty' && (x.checks !== 'red' || (x.stale && x.behind > 0)));
  // up to date and moving: its checks run, or they passed and nothing else holds it, so auto-merge merges it now
  const busy = live.find((x) => x.behind === 0 && (x.checks === 'pending' || ['clean', 'unstable', 'has_hooks'].includes(x.pr.mergeable_state)));
  if (busy) return { action: 'wait', pr: busy.pr };
  // GitHub says `behind` only where an up-to-date rule holds the PR; without one a behind PR merges as it is, and an
  // update would only run its checks again (K133). A check that failed it for being behind still gets one update.
  const next = live.find((x) => x.behind > 0 && (x.pr.mergeable_state === 'behind' || x.stale));
  return next ? { action: 'update', pr: next.pr } : { action: 'none' };
}
/** The contexts the base branch's rules require (rulesets, then classic protection); [] when none are found. */
async function requiredOf(repo, branch) {
  const rules = await api('GET', `/repos/${repo}/rules/branches/${encodeURIComponent(branch)}`);
  const out = new Set();
  if (rules.status === 200 && Array.isArray(rules.data)) for (const r of rules.data) if (r.type === 'required_status_checks') for (const c of r.parameters?.required_status_checks || []) out.add(c.context);
  if (!out.size) {
    const p = await api('GET', `/repos/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`);
    if (p.status === 200) for (const c of p.data?.contexts || []) out.add(c);
  }
  return [...out];
}
/**
 * Kit first (K106): in an opted-in repository a kit update PR with auto-merge on goes before every other
 * auto-merge PR. Each `{ pr, updated, checks }`: a kit PR updated this run holds the queue (its checks start
 * again); otherwise K098's rule for the one in flight: it holds while GitHub is still working out its state or
 * its required checks run, or once they passed while nothing else holds it (clean, unstable, has_hooks: auto-merge
 * merges it now). A red kit PR, or a green one something else holds (a review), never stops the others. Returns
 * the holding PR or null.
 */
export function kitHold(kits = []) {
  const moving = (x) => {
    if (x.updated) return true;
    if (x.checks === 'red') return false;
    const st = x.pr.mergeable_state;
    if (st === undefined || st === null || st === 'unknown' || x.checks === 'pending') return true;
    return ['clean', 'unstable', 'has_hooks'].includes(st);
  };
  const k = kits.find(moving);
  return k ? k.pr : null;
}
/** One opted-in repository: its auto-merge PRs, at most one brought up to date; none while a kit update PR goes first. */
async function keepAutoRepo(repo, open, opts, log, kits = []) {
  const listed = open.filter(autoCandidate).sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  if (!listed.length) return { seen: 0, updated: 0 };
  const required = new Map(), list = [];
  for (const k of kits) {
    if (k.updated) continue;
    const base = k.pr.base.ref;
    if (!required.has(base)) required.set(base, await requiredOf(repo, base));
    const [runs, st] = await Promise.all([
      checksRead('GET', `/repos/${repo}/commits/${k.pr.head.sha}/check-runs?per_page=100`),
      checksRead('GET', `/repos/${repo}/commits/${k.pr.head.sha}/status?per_page=100`),
    ]);
    k.checks = checksState(runs?.check_runs, st?.statuses, required.get(base));
    if (k.checks === 'red') log(`hands: ${repo}: kit update #${k.pr.number} (${k.pr.head.ref}) has a failed required check; the auto-merge PRs are not held for it`);
  }
  const hold = kitHold(kits);
  if (hold) { log(`hands: ${repo}: kit update #${hold.number} (${hold.head.ref}) goes first (K106); the ${listed.length} other auto-merge PR(s) wait for it to merge`); return { seen: listed.length, updated: 0 }; }
  for (const l of listed) {
    let pr = await must('GET', `/repos/${repo}/pulls/${l.number}`);
    for (let i = 0; i < 4 && (pr.mergeable_state === undefined || pr.mergeable_state === null || pr.mergeable_state === 'unknown'); i++) { await sleep(opts.retryMs ?? 3000); pr = await must('GET', `/repos/${repo}/pulls/${l.number}`); }
    if (pr.state !== 'open' || !autoCandidate(pr)) continue;
    const base = pr.base.ref;
    if (!required.has(base)) required.set(base, await requiredOf(repo, base));
    const [cmp, runs, st] = await Promise.all([
      must('GET', `/repos/${repo}/compare/${encodeURIComponent(base)}...${pr.head.sha}`),
      checksRead('GET', `/repos/${repo}/commits/${pr.head.sha}/check-runs?per_page=100`),
      checksRead('GET', `/repos/${repo}/commits/${pr.head.sha}/status?per_page=100`),
    ]);
    const item = { pr, behind: Number(cmp?.behind_by ?? 0), checks: checksState(runs?.check_runs, st?.statuses, required.get(base)) };
    if (item.checks === 'red' && item.behind > 0 && pr.mergeable_state !== 'dirty') {
      // K109: when did the base gain the commits this head lacks? (one more read, only for a red, behind PR)
      const back = await api('GET', `/repos/${repo}/compare/${pr.head.sha}...${encodeURIComponent(base)}`);
      if (back.status !== 200) log(`hands: ${repo}: could not read when ${base} moved past auto-merge #${pr.number} (compare answered ${back.status}); its failed check counts as failed`);
      const moved = back.status === 200 ? (back.data?.commits || []).map((c) => c?.commit?.committer?.date) : [];
      item.stale = staleRed(runs?.check_runs, st?.statuses, required.get(base), moved);
    }
    list.push(item);
    if (pr.mergeable_state === 'dirty') log(`hands: ${repo}: auto-merge #${pr.number} (${pr.head.ref}) is conflicted; its owner resolves it`);
    else if (item.stale) log(`hands: ${repo}: auto-merge #${pr.number} (${pr.head.ref}) failed a required check while already behind ${base}; read as stale, not failed (K109)`);
    else if (item.checks === 'red') log(`hands: ${repo}: auto-merge #${pr.number} (${pr.head.ref}) has a failed required check; left alone`);
  }
  const pick = autoPick(list);
  if (pick.action === 'wait') { log(`hands: ${repo}: auto-merge #${pick.pr.number} (${pick.pr.head.ref}) is up to date and its checks run or it merges; the others wait for it`); return { seen: list.length, updated: 0 }; }
  if (pick.action === 'none') { log(`hands: ${repo}: ${list.length} auto-merge PR(s), none to bring up to date`); return { seen: list.length, updated: 0 }; }
  const pr = pick.pr;
  const r = await api('PUT', `/repos/${repo}/pulls/${pr.number}/update-branch`, { expected_head_sha: pr.head.sha });
  if (r.status !== 202) throw new Error(`${repo}: auto-merge #${pr.number} is behind ${pr.base.ref}, but update-branch answered ${r.status}: ${JSON.stringify(r.data).slice(0, 200)}`);
  log(`hands: ${repo}: applied update-branch to auto-merge #${pr.number} (${pr.head.ref}), the oldest behind ${pr.base.ref}; its checks run again and auto-merge goes on`);
  return { seen: list.length, updated: 1 };
}

// --- GitHub ---------------------------------------------------------------------------------------
// the drift check holds a token that could write; the tool refuses to (K008)
const writable = (method, path) => { if (process.env.HANDS_READ_ONLY && method !== 'GET') throw new Error(`refused ${method} ${path}: HANDS_READ_ONLY is set`); };
/** One call that never throws on an HTTP answer: `{ status, data }`. */
export async function api(method, path, body) {
  writable(method, path);
  const { status, data } = await ghCall(method, path, body, { agent: 'harness-hands', token: process.env.GH_TOKEN });
  return { status, data };
}
const client = ghClient('harness-hands');
/** One call that must succeed: its data, or it throws. */
const must = async (method, path, body) => { writable(method, path); return client(method, path, body); };
// A head's check runs and commit statuses need the App's Checks and Commit statuses read, which the keep
// workflow asks for in a token of its own (GH_CHECKS_TOKEN), so an App without them never stops the rest.
const checksClient = ghClient('harness-hands', {
  token: () => process.env.GH_CHECKS_TOKEN || process.env.GH_TOKEN,
  hint: (status) => status === 403 ? (process.env.GH_CHECKS_TOKEN
    ? ' (the hands App cannot read this repository\'s check results: its installation needs "Checks: read" and "Commit statuses: read")'
    : ' (no GH_CHECKS_TOKEN: the keep workflow could not mint a token that reads check results; the hands App needs "Checks: read" and "Commit statuses: read")') : '',
});
const checksRead = async (method, path) => checksClient(method, path);

async function liveState(repo, { interaction = true, environments = [] } = {}) {
  const repository = await must('GET', `/repos/${repo}`);
  const list = await must('GET', `/repos/${repo}/rulesets?per_page=100`);
  const rulesets = await Promise.all(list.filter((r) => r.source_type !== 'Organization').map((r) => must('GET', `/repos/${repo}/rulesets/${r.id}`)));
  const { items: labels } = await ghPages(must, `/repos/${repo}/labels`, { max: 20 });
  // read only when the file names them, so a repository without them needs no extra access;
  // GitHub answers {} (or 204) when no limit is set
  let interaction_limits = {};
  if (interaction) {
    const il = await api('GET', `/repos/${repo}/interaction-limits`);
    // a private repository has no interaction limits and answers 405: an export leaves the field out and
    // says so; a plan whose file names them still fails, since it could not apply them
    if (il.status === 405 && interaction === 'if-any') note(`hands: ${repo}: interaction limits cannot be read here (405, a private repository has none): left out`);
    else if (il.status !== 200 && il.status !== 204) throw new Error(`GET /repos/${repo}/interaction-limits answered ${il.status}`);
    if (il.status === 200 && il.data && typeof il.data === 'object') interaction_limits = il.data;
  }
  // only the environments the file names (K108); a missing one reads as absent
  const envs = {};
  for (const name of environments) {
    const path = `/repos/${repo}/environments/${encodeURIComponent(name)}`;
    const e = await api('GET', path);
    if (e.status === 404) continue;
    if (e.status !== 200) throw new Error(`GET ${path} answered ${e.status}`);
    const { items: branch_policies } = e.data?.deployment_branch_policy?.custom_branch_policies
      ? await ghPages(must, `${path}/deployment-branch-policies`, { max: 10, key: 'branch_policies' })
      : { items: [] };
    envs[name] = { deployment_branch_policy: e.data?.deployment_branch_policy ?? null, protection_rules: e.data?.protection_rules ?? [], can_admins_bypass: e.data?.can_admins_bypass, branch_policies };
  }
  return { repository, rulesets, labels, interaction_limits, environments: envs };
}

async function fileOnDefault(repo, path) {
  const r = await api('GET', `/repos/${repo}/contents/${path}`);
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error(`GET ${path} in ${repo} answered ${r.status}`);
  return Buffer.from(r.data.content, 'base64').toString('utf8');
}

/** The writes a settings file needs against the live repository; refuses an invalid or unsafe file. */
async function planRepo(repo, text) {
  if (text === null) throw new Error(`${repo}: no ${SETTINGS_PATH} on its default branch`);
  const desired = JSON.parse(text);
  const errors = validateSchema(schema(), desired);
  if (!errors.length) errors.push(...unsafe(desired));
  if (errors.length) throw new Error(`${repo}: ${SETTINGS_PATH} is invalid: ${errors.join('; ')}`);
  return plan(repo, desired, await liveState(repo, { interaction: !!desired.interaction_limits, environments: (desired.environments || []).map((e) => e.name) }));
}

/** The App's repositories that carry a settings file or a kit lock. */
async function discover() {
  const { items: repos } = await ghPages(must, '/installation/repositories', { max: 50, key: 'repositories' });
  const out = [];
  for (const r of repos.filter((x) => !x.archived)) {
    const [settings, kit] = await Promise.all([api('GET', `/repos/${r.full_name}/contents/${SETTINGS_PATH}`), api('GET', `/repos/${r.full_name}/contents/.harness/kit.lock.json`)]);
    const text = settings.status === 200 && typeof settings.data?.content === 'string' ? Buffer.from(settings.data.content, 'base64').toString('utf8') : null;
    if (settings.status === 200 || kit.status === 200) out.push({ repo: r.full_name, settings: settings.status === 200, kit: kit.status === 200, ...(text !== null && keepsAutoMerge(text) ? { keep_auto_merge: true } : {}) });
  }
  return out;
}

// --- commands -------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const summary = (line) => { if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`); };
const note = (line) => { console.error(line); summary(`- ${line.replace(/^hands: /, '')}`); };

async function main() {
  const [cmd] = argv;
  if (cmd === 'validate') {
    const root = resolve(argv[1] && !argv[1].startsWith('--') ? argv[1] : '.');
    if (!existsSync(join(root, SETTINGS_PATH))) { console.log(`hands: no ${SETTINGS_PATH}; nothing to check`); return; }
    let settings;
    try { settings = JSON.parse(readFileSync(join(root, SETTINGS_PATH), 'utf8')); } catch (e) { console.log(`hands: FAIL ${SETTINGS_PATH} is not JSON: ${e.message}`); process.exit(1); }
    const errors = validate(settings, root);
    for (const e of errors) console.log(`hands: FAIL ${e}`);
    if (errors.length) process.exit(1);
    console.log(`hands: ${SETTINGS_PATH} is valid (${(settings.rulesets || []).length} rulesets, ${(settings.labels || []).length} labels)`);
    return;
  }
  if (cmd === 'control-check') {
    const dir = join(resolve(argv[1] || '.'), '.github/workflows');
    const files = Object.fromEntries(readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).map((x) => [x, readFileSync(join(dir, x), 'utf8')]));
    const problems = controlProblems(files);
    // the control repository keeps its own copy of the reviewer: its condition carries its settings file's end time (K120)
    const own = resolve(argv[1] || '.'), textOf = (p) => (existsSync(join(own, p)) ? readFileSync(join(own, p), 'utf8') : null);
    const out = windowProblem(textOf(REVIEW_FILE), textOf(REVIEW_SETTINGS));
    if (out) problems.push(`${out}: run node <kit>/.harness/tools/review.mjs window --write`);
    // the copies match the kit this repository pins (K053). Only where that can be judged: this tool
    // runs from a kit checkout (an installed project has no templates) at the pinned version.
    const root = resolve(argv[1] || '.'), kit = resolve(kitDir, '..');
    const pin = existsSync(join(root, 'HANDS_KIT_VERSION')) ? readFileSync(join(root, 'HANDS_KIT_VERSION'), 'utf8').trim() : null;
    const copies = pin !== null && pin === readFileSync(join(kitDir, 'VERSION'), 'utf8').trim() && existsSync(join(kitDir, 'templates/hands'));
    if (copies) problems.push(...controlCopyProblems(Object.fromEntries(readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).map((x) => [x, readFileSync(join(dir, x))])), kit));
    // the list of workflows hands-start may start, when the repository has one (K105)
    const started = readStartList(root);
    problems.push(...started.problems);
    for (const p of problems) console.log(`hands: FAIL ${p}`);
    if (problems.length) process.exit(1);
    console.log(`hands: ${Object.keys(files).length} control workflows keep the App key on main${copies ? `, and each kit workflow is the pinned kit's template (${pin})` : ''}${started.list ? `; ${START_LIST} lists ${Object.keys(started.list).length} workflow(s)` : ''}`);
    return;
  }
  if (cmd === 'control-update') {
    const root = opt('--root'), kit = opt('--kit');
    if (!root || !kit) throw new Error('control-update needs --root <control repository> and --kit <kit checkout at the target version>');
    const r = controlUpdate(resolve(root), resolve(kit), opt('--was') ? resolve(opt('--was')) : null);
    console.error(`hands: control repository at kit ${r.version}: ${r.written.length} workflow(s) copied${r.written.length ? ` (${r.written.join(', ')})` : ''}, ${r.removed.length} removed${r.removed.length ? ` (${r.removed.join(', ')})` : ''}`);
    console.log(r.paths.join('\n'));
    return;
  }
  if (cmd === 'discover') {
    console.log(JSON.stringify(await discover()));
    return;
  }
  if (cmd === 'keep') {
    // the App's own PRs only: SLUG is the App's slug from the token step
    const opts = { hours: keepHours(), bot: process.env.SLUG ? `${process.env.SLUG}[bot]` : undefined, retryMs: Number(process.env.HANDS_KEEP_RETRY_MS || 3000) };
    const only = opt('--only')?.toLowerCase();
    // every enrolled repository and the control repository itself (hands-update moves its pin too)
    const found = await discover();
    const all = found.map((x) => x.repo);
    const auto = new Set(found.filter((x) => x.keep_auto_merge && !paused(x.repo)).map((x) => x.repo.toLowerCase()));
    const self = process.env.GITHUB_REPOSITORY;
    if (self && !all.some((r) => r.toLowerCase() === self.toLowerCase())) all.push(self);
    const repos = all.filter((r) => !only || r.toLowerCase() === only);
    if (only && !repos.length) { note(`hands: FAIL ${opt('--only')}: not a repository the App keeps`); console.log(JSON.stringify({ watched: 1, updated: 0, asked: 0, kept: 0, opted: auto.size })); process.exitCode = 1; return; }
    let total = 0, updated = 0, asked = 0, kept = 0, failed = 0;
    for (const repo of repos) {
      try { const r = await keepRepo(repo, opts, note, auto.has(repo.toLowerCase())); total += r.seen; updated += r.updated; asked += r.asked; kept += r.kept; } catch (e) { failed++; note(`hands: ${repo}: FAIL ${e.message}`); }
    }
    note(`hands: ${total} open PR(s) watched, ${updated} kit update(s) and ${kept} auto-merge PR(s) brought up to date, ${asked} merge(s) asked of a coordinator; ${auto.size} repositor${auto.size === 1 ? 'y keeps' : 'ies keep'} auto-merge PRs`);
    // opted: while any repository opts in, the workflow stays on (an auto-merge PR may open at any time)
    console.log(JSON.stringify({ watched: total + failed, updated, asked, kept, opted: auto.size }));
    if (failed) process.exitCode = 1;
    return;
  }
  if (cmd === 'drift') {
    // read-only: one job checks every enrolled repository, so an unchanged one costs no job of its own
    const only = opt('--only')?.toLowerCase();
    const out = [], matched = [];
    let failed = 0;
    const enrolled = (await discover()).filter((x) => x.settings && (!only || x.repo.toLowerCase() === only));
    // a dispatch for a repository that is not enrolled must not pass as "applied"
    if (only && !enrolled.length) { note(`hands: FAIL ${opt('--only')}: not enrolled (no ${SETTINGS_PATH} on its default branch, or the App is not installed there)`); failed++; }
    for (const r of enrolled) {
      if (paused(r.repo)) { note(`hands: ${r.repo}: paused (HANDS_PAUSED); left alone`); continue; }
      try {
        const steps = await planRepo(r.repo, await fileOnDefault(r.repo, SETTINGS_PATH));
        if (!steps.length) { note(`hands: ${r.repo}: matches its settings file`); matched.push(r.repo); continue; }
        for (const st of steps) note(`hands: ${r.repo}: drift: ${st.what}`);
        out.push(r.repo);
      } catch (e) { failed++; note(`hands: ${r.repo}: FAIL ${e.message}`); }
    }
    console.log(JSON.stringify(out));
    if (process.env.HANDS_MATCHED_FILE) writeFileSync(process.env.HANDS_MATCHED_FILE, matched.map((x) => `${x}\n`).join(''));
    if (failed) process.exitCode = 1;
    return;
  }
  const repo = opt('--repo');
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('--repo owner/name is required');
  if (cmd === 'export') {
    const live = await liveState(repo, { interaction: 'if-any' });
    const keys = Object.keys(schema().properties.repository.properties);
    const repository = pick(live.repository, keys.filter((k) => k !== 'security_and_analysis'));
    const sa = live.repository.security_and_analysis || {};
    const secrets = pick(sa, ['secret_scanning', 'secret_scanning_push_protection']);
    if (Object.keys(secrets).length) repository.security_and_analysis = Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, { status: v.status }]));
    const out = {
      repository,
      rulesets: live.rulesets.filter((r) => r.target === 'branch').map((r) => pick(r, RULESET_KEYS)),
      labels: live.labels.map((l) => ({ name: l.name, color: l.color, ...(l.description ? { description: l.description } : {}) })),
      ...(live.interaction_limits.limit ? { interaction_limits: { limit: live.interaction_limits.limit, expiry: 'six_months' } } : {}),
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === 'plan' || cmd === 'apply') {
    if (cmd === 'apply' && paused(repo)) { console.log(`hands: ${repo}: paused (HANDS_PAUSED); nothing applied`); summary(`- ${repo}: paused`); return; }
    const text = opt('--file') ? readFileSync(opt('--file'), 'utf8') : await fileOnDefault(repo, SETTINGS_PATH);
    if (text === null) { console.log(`hands: ${repo}: not enrolled (no ${SETTINGS_PATH} on its default branch)`); return; }
    const steps = await planRepo(repo, text);
    if (!steps.length) { console.log(`hands: ${repo}: matches its settings file`); summary(`- ${repo}: matches its settings file`); return; }
    for (const s of steps) {
      if (cmd === 'apply') await must(s.call.method, s.call.path, s.call.body);
      console.log(`hands: ${repo}: ${cmd === 'apply' ? 'applied' : 'would apply'} ${s.what}`);
      summary(`- ${repo}: ${cmd === 'apply' ? 'applied' : 'would apply'} ${s.what}`);
    }
    if (cmd === 'apply') {
      // read back: what GitHub now holds must match the file, or the run fails and alerts
      const left = await planRepo(repo, text);
      if (left.length) throw new Error(`${repo}: read back after apply still differs: ${left.map((x) => x.what).join('; ')}`);
      console.log(`hands: ${repo}: read back, live settings match the file`);
      summary(`- ${repo}: read back, live settings match the file`);
    }
    return;
  }
  throw new Error('usage: hands.mjs validate|discover|drift|keep|plan|apply|export|control-check|control-update  (see the header of this file)');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((e) => { console.error(`hands: ${e.message}`); process.exit(1); });
}
