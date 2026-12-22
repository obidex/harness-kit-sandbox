#!/usr/bin/env node
// audit — the kit's structural audit of one project (card H2). No dependencies.
//
//   node .harness/tools/audit.mjs [<project root>] [options]
//     --profile <file>   the project profile (default <root>/.harness/profile.json)
//     --repo owner/name  read GitHub state (rulesets, CI runs, labels) through the REST API;
//                        GITHUB_TOKEN or GH_TOKEN is used when set. Without --repo, every rule that
//                        needs GitHub is UNKNOWN.
//     --json <file>      also write the results as JSON (the judgment review reads it)
//     --md <file>        also write the Markdown report
//     --strict           exit 1 when a rule is FAIL that is not FAIL in the baseline (for CI)
//     --baseline <file>  the accepted results (default <root>/.harness/audit-baseline.json, a
//                        project-owned copy of an earlier --json); without one, any FAIL fails
//
// Every rule in the kit gets exactly one result: PASS · FAIL · UNKNOWN · NOT APPLICABLE, each with
// evidence. Missing access, a missing profile or a rule this script cannot decide is UNKNOWN, never
// PASS. Rules whose Verify column is judgment-only are UNKNOWN here with "judgment review" as the
// evidence; `.harness/audit/judgment-review.md` settles them by sampling recent work.

import { retriesIn } from './rounds.mjs';
import { readFileSync, existsSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseYaml, triggers, pathBound, pathBoundText, gh, validateSchema, fileHash, renderLane, unrenderLane, laneIn, LANE_FILE_RE, plainFail } from './lib.mjs';
import { scrub } from './scrub.mjs';
import { glob, windowProblem, SETTINGS as REVIEW_SETTINGS, WORKFLOW_FILE as REVIEW_FILE } from './review.mjs';
import { plan as settingsPlan, validate as settingsValidate, SETTINGS_PATH } from './hands.mjs';
import { loadSet, DEFAULT_BUDGET } from './load.mjs';
import { problems as decisionProblems, load as loadDecisions, folderFor, verifiedMove, recordedEdit, diffParts } from './decisions.mjs';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const VALUED = ['--profile', '--repo', '--json', '--md', '--baseline'];
const root = resolve(argv.find((a, i) => !a.startsWith('--') && !VALUED.includes(argv[i - 1])) || '.');
const kitDir = resolve(dirname(fileURLToPath(import.meta.url)), '..'); // the .harness this script ships in
const repo = opt('--repo');

const PASS = 'PASS', FAIL = 'FAIL', UNKNOWN = 'UNKNOWN', NA = 'NOT APPLICABLE';
const has = (p) => existsSync(join(root, p));
const read = (p) => readFileSync(join(root, p), 'utf8');
const git = (...a) => { try { return execFileSync('git', ['-C', root, ...a], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
const lsFiles = git('ls-files');
const tracked = (lsFiles || '').split('\n').filter(Boolean);
// Rules that scan tracked files or history decide nothing without git: UNKNOWN, never PASS.
const NEEDS_GIT = new Set(['A02', 'A03', 'A06', 'A09', 'A10', 'A12', 'C02', 'C08', 'C09', 'C15', 'C17', 'O09', 'DB01', 'DB02', 'DB03', 'DB05', 'RJ01', 'RJ02', 'RJ04', 'A17', 'A18', 'A19', 'A20', 'A21', 'SD03', 'HI02', 'PI03', 'PW02', 'BL03']);
const short = (s, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// --- the kit's rule list, read from the kit's own layer files ------------------------------------
const layerFiles = ['core.md', 'owner-defaults.md', 'capabilities.md',
  ...readdirSync(join(kitDir, 'presets')).map((f) => `presets/${f}`), ...readdirSync(join(kitDir, 'adapters')).map((f) => `adapters/${f}`)];
const rules = [];
for (const f of layerFiles) for (const m of readFileSync(join(kitDir, f), 'utf8').matchAll(/^- \*\*([A-Z]{1,2}[0-9]{2}) ([^*]+)\*\*/gm)) rules.push({ id: m[1], title: m[2].replace(/\.$/, '') });

// --- the profile ------------------------------------------------------------------------------------
const profilePath = opt('--profile') ? resolve(opt('--profile')) : join(root, '.harness/profile.json');
let profile = null, profileErrors = [];
if (existsSync(profilePath)) {
  try { profile = JSON.parse(readFileSync(profilePath, 'utf8')); } catch (e) { profileErrors = [`not JSON: ${e.message}`]; }
  if (profile) profileErrors = validateSchema(JSON.parse(readFileSync(join(kitDir, 'profile.schema.json'), 'utf8')), profile);
}
if (profile && profileErrors.length) profile = null; // an invalid profile decides nothing (UNKNOWN)
const caps = new Set(profile?.capabilities || []);
const defaultBranch = profile?.branches?.default || (git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD') || '').trim().replace(/^origin\//, '') || 'main';

// --- workflows ----------------------------------------------------------------------------------------
const workflows = tracked.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f)).map((file) => {
  const text = read(file);
  let wf = {};
  try { wf = parseYaml(text) || {}; } catch { wf = {}; }
  return { file, text, wf, on: triggers(wf), jobs: Object.entries(wf.jobs || {}).filter(([, j]) => j && typeof j === 'object') };
});
const wfText = workflows.map((w) => w.text).join('\n');
const settings = (() => { try { return JSON.parse(read('.claude/settings.json')); } catch { return null; } })();
const deny = settings?.permissions?.deny || [];

// --- GitHub ---------------------------------------------------------------------------------------------
const api = {};
async function load() {
  if (!repo) return;
  const [rs, labels, runs, issues, pulls, comments, repoInfo, limits] = await Promise.all([
    gh(`/repos/${repo}/rulesets?includes_parents=true`),
    gh(`/repos/${repo}/labels?per_page=100`),
    gh(`/repos/${repo}/actions/runs?branch=${encodeURIComponent(defaultBranch)}&event=push&per_page=30`),
    gh(`/repos/${repo}/issues?state=open&per_page=100`),
    gh(`/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=30`),
    gh(`/repos/${repo}/issues/comments?sort=updated&direction=desc&per_page=50`),
    gh(`/repos/${repo}`),
    gh(`/repos/${repo}/interaction-limits`),
  ]);
  api.limits = limits;
  // whether the kit templates' `vars.RUNNER` lane is set (A19 on a public repository)
  // (a repository variable, or an organisation's, which the repository endpoint does not list)
  if (repoInfo.status === 200 && repoInfo.data?.private === false) {
    api.runnerVar = await gh(`/repos/${repo}/actions/variables/RUNNER`);
    api.choreVar = await gh(`/repos/${repo}/actions/variables/CHORE_RUNNER`);   // the chore lane (K059)
    if (repoInfo.data?.owner?.type === 'Organization') api.orgVars = await gh(`/repos/${repo}/actions/organization-variables?per_page=30`);
  }
  api.rulesets = rs; api.labels = labels; api.runs = runs; api.issues = issues; api.pulls = pulls; api.comments = comments; api.repo = repoInfo;
  if (rs.status === 200 && Array.isArray(rs.data)) {
    api.rulesetDetails = await Promise.all(rs.data.filter((r) => r.target === 'branch').map((r) => gh(`/repos/${repo}/rulesets/${r.id}`)));
  }
}
const noAccess = (r) => `GitHub API ${r ? `answered ${r.status}` : 'not queried (no --repo)'}; missing access is UNKNOWN`;
const bypassUnknown = (b) => b?.unreadableBypass && [UNKNOWN, `ruleset ${b.names.join(', ')}: its bypass list is not readable with this token (needs ruleset admin read)`];

/** The active branch ruleset(s) covering the default branch, merged into one view. */
function branchRules() {
  if (!api.rulesetDetails) return null;
  if (api.rulesetDetails.some((r) => r.status !== 200)) return null; // a ruleset we cannot read may cover the branch
  const names = (l) => l.includes('~DEFAULT_BRANCH') || l.includes(`refs/heads/${defaultBranch}`) || l.includes('~ALL');
  const covering = api.rulesetDetails.map((r) => r.data).filter((r) => r.enforcement === 'active')
    .filter((r) => names(r.conditions?.ref_name?.include || []) && !(r.conditions?.ref_name?.exclude || []).some((e) => e === '~DEFAULT_BRANCH' || e === `refs/heads/${defaultBranch}`));
  // bypass_actors is returned only to callers who can edit rulesets: absent means unknown, not none
  if (covering.some((r) => !Array.isArray(r.bypass_actors))) return { unreadableBypass: true, names: covering.map((r) => r.name) };
  const rulesOf = (t) => covering.flatMap((r) => r.rules.filter((x) => x.type === t));
  return {
    names: covering.map((r) => r.name),
    pr: rulesOf('pull_request')[0],
    checks: rulesOf('required_status_checks').flatMap((x) => x.parameters.required_status_checks.map((c) => c.context)),
    bypass: covering.flatMap((r) => r.bypass_actors || []),
    nonFF: rulesOf('non_fast_forward').length > 0,
  };
}

// --- checks: id → () => [result, evidence] ----------------------------------------------------------------
const applies = {
  DB: 'database', AU: 'auth', PI: 'public-interface', DP: 'deployments', RJ: 'recurring-jobs', SD: 'sensitive-data', BL: 'bilingual', HI: 'host-infra',
};
function applicability(id) {
  const p = id.replace(/[0-9]+$/, '');
  const gate = applicabilityOf(id, p);
  if (gate && gate[0] === NA) return gate;
  if (lsFiles === null && NEEDS_GIT.has(id)) return [UNKNOWN, 'git ls-files failed (no repository, or not readable): this rule scans tracked files or history'];
  return gate;
}
function applicabilityOf(id, p) {
  if (applies[p]) {
    if (!profile) return [UNKNOWN, 'no valid profile, so capabilities are unknown'];
    return caps.has(applies[p]) ? null : [NA, `capability ${applies[p]} is not enabled in the profile`];
  }
  if (p === 'WA' || p === 'PW') {
    if (!profile) return [UNKNOWN, 'no valid profile, so the preset is unknown'];
    if (p === 'PW' && profile.preset !== 'public-website') return [NA, `preset is ${profile.preset}`];
    if (id === 'WA01' && !['web-app', 'public-website'].includes(profile.preset)) return [NA, `preset is ${profile.preset}`];
    if (id === 'WA02' && (profile.preset !== 'web-app' || !(profile.performance || []).length)) return [NA, 'no web-app speed targets in the profile'];
  }
  if (id === 'A03' && !has('.claude/agents') && !has('.claude/skills')) return [NA, 'no .claude/agents or .claude/skills'];
  if (id === 'A12' && !profile) return [UNKNOWN, 'no valid profile, so tier-3 paths are unknown'];
  return null;
}

const shellFiles = tracked.filter((f) => /\.(sh|bash)$/.test(f) || f.startsWith('.github/workflows/'));
const testFiles = tracked.filter((f) => /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/.test(f));
const scheduled = workflows.filter((w) => w.on.includes('schedule'));
// Every log this audit reads opens each commit's record with U+001E and a nonce drawn for this run: a message or a
// diff can hold U+001E, but not a nonce it could not know, so planted text never opens a record of its own (#105)
const NONCE = randomBytes(12).toString('hex'), REC = `%x1e${NONCE}`;
/** A log's records, one per commit, each opening with that commit's `%H` (or `%h`). */
const records = (log) => (log || '').split(`\x1e${NONCE}`).filter((c) => c.trim());
const commitLog = (n) => git('log', `-${n}`, `--format=${REC}%H%x1f%an%x1f%s%x1f%b`) || '';
// --- the baseline: the project's accepted FAILs (whole rules) and known commit exceptions -------------
// An entry with `commits` (each a SHA of 7+ characters) is a known exception, not an accepted rule: the
// rule skips exactly those commits (history that is never rewritten) and still FAILs on any other. A short entry
// is first resolved to the one commit it names in this clone, and a record is skipped only on its full SHA: a
// commit made to share a listed prefix makes that entry ambiguous, so it skips nothing (kit#166 finding 2).
// Honoured by A10, O09, C17's lost-lines test (K067) and C17's never-edited test (K073).
const basePath = opt('--baseline') ? resolve(opt('--baseline')) : join(root, '.harness/audit-baseline.json');
let baseline = [];
try { baseline = existsSync(basePath) ? JSON.parse(readFileSync(basePath, 'utf8')).results || [] : []; } catch (e) { if (flags.has('--strict')) throw e; }
const fullSha = (k) => (k.length === 40 ? k : (git('rev-parse', '--verify', '--quiet', `${k}^{commit}`) || '').trim());
const knownCommits = (id) => [...new Set(baseline.filter((r) => r.id === id && Array.isArray(r.commits)).flatMap((r) => r.commits)
  .map((c) => String(c).toLowerCase()).filter((c) => /^[0-9a-f]{7,40}$/.test(c)).map(fullSha).filter((c) => /^[0-9a-f]{40}$/.test(c)))];
/** A record's commit: its first field, the full `%H` every log a baseline entry is matched against opens with. */
const shaOf = (c) => c.trim().split(/[\x1f\s]/)[0].toLowerCase();
/** The commits of a log, less the rule's known exceptions; `skipped` is how many were left out. */
const exceptCommits = (id, log) => {
  const known = knownCommits(id), all = records(log);
  const kept = all.filter((c) => !known.includes(shaOf(c)));
  return { kept, skipped: all.length - kept.length, note: all.length - kept.length ? `; ${all.length - kept.length} known exception(s) in the baseline skipped` : '' };
};

// --- the supply-chain floor (K030) -------------------------------------------------------------------------
const SUPPLY = new Set(['A17', 'A18', 'A19', 'A20', 'A21', 'A22']);
const settingsFile = (() => { try { return JSON.parse(read('.github/harness-settings.json')); } catch { return null; } })();
const isPublic = () => (api.repo?.status === 200 ? api.repo.data.private === false : undefined);
/** The `runs-on` of a job as text (a label, a list, or an expression). */
const runsOn = (j) => (Array.isArray(j['runs-on']) ? j['runs-on'].join(',') : typeof j['runs-on'] === 'object' && j['runs-on'] ? JSON.stringify(j['runs-on']) : String(j['runs-on'] ?? ''));
/** Every `uses:` in a workflow: job-level (reusable workflows) and step-level. */
const usesOf = (w) => w.jobs.flatMap(([k, j]) => [...(j.uses ? [{ job: k, uses: String(j.uses) }] : []), ...(Array.isArray(j.steps) ? j.steps : []).filter((s) => s && s.uses).map((s) => ({ job: k, uses: String(s.uses) }))]);
/** True when a permissions value grants no write. */
// (the kit's YAML reader keeps a flow mapping such as `{}` or `{ contents: read }` as text)
const readOnly = (p) => p === 'read-all' || (typeof p === 'string' && /^\{.*\}$/.test(p.trim()) && !/write/.test(p)) || (p && typeof p === 'object' && Object.values(p).every((v) => v === 'read' || v === 'none')) || (p && typeof p === 'object' && !Object.keys(p).length);

const checks = {
  // ---- adapter: loading and settings
  A01() {
    if (!has('CLAUDE.md')) return [FAIL, 'no CLAUDE.md'];
    const t = read('CLAUDE.md');
    const need = ['@.harness/core.md', '@.harness/owner-defaults.md', '@.harness/VERSION'];
    const missing = need.filter((i) => !new RegExp(`^${i.replace(/[.]/g, '\\.')}\\s*$`, 'm').test(t));
    if (missing.length) return [FAIL, `CLAUDE.md does not import ${missing.join(', ')}`];
    const absent = need.map((i) => i.slice(1)).filter((p) => !has(p));
    if (absent.length) return [FAIL, `imported but missing: ${absent.join(', ')}`];
    // the rulebook: a cloud thread loads CLAUDE.md and its imports, never AGENTS.md by itself
    if (has('AGENTS.md') && !/^@(\.\/)?AGENTS\.md\s*$/m.test(t)) return [FAIL, 'AGENTS.md exists but CLAUDE.md does not import it (@AGENTS.md), so no Claude session loads the rulebook'];
    return [PASS, `CLAUDE.md imports core, owner defaults and VERSION${has('AGENTS.md') ? ' and the rulebook (AGENTS.md)' : ''}, and they exist (fresh-session and resume probes: judgment review)`];
  },
  A02() {
    const imports = has('CLAUDE.md') ? [...read('CLAUDE.md').matchAll(/^@(\S+)/gm)].map((m) => m[1]) : [];
    const lookup = imports.filter((p) => /^\.harness\/(catalogue|capabilities|presets|adapters|project-specific|audit|tools)/.test(p));
    if (lookup.length) return [FAIL, `CLAUDE.md imports lookup files: ${lookup.join(', ')}`];
    const ruleFiles = tracked.filter((f) => /^\.claude\/rules\/.+\.md$/.test(f) && !/README\.md$/.test(f));
    const noPaths = ruleFiles.filter((f) => !/^---[\s\S]*?\npaths:/m.test(read(f)));
    if (noPaths.length) return [FAIL, `rule files without paths: frontmatter: ${short(noPaths.join(', '))}`];
    return [PASS, `no lookup file imported; ${ruleFiles.length} path rule file(s), each with paths:`];
  },
  A03() {
    const agents = tracked.filter((f) => /^\.claude\/agents\/[^/]+\.md$/.test(f) && !/README\.md$/.test(f));
    const reviewers = agents.filter((f) => /review/i.test(f) || /^description:.*review/im.test(read(f)));
    if (!reviewers.length) return [NA, 'no review subagents'];
    const bad = [];
    for (const f of reviewers) {
      const fm = (read(f).match(/^---\n([\s\S]*?)\n---/) || [, ''])[1];
      const tools = (fm.match(/^tools:\s*(.*)$/m) || [])[1];
      if (!tools) bad.push(`${f}: no tools: line (inherits every tool)`);
      else if (/\b(Write|Edit|MultiEdit|NotebookEdit)\b/.test(tools)) bad.push(`${f}: has write tools (${tools})`);
      if (!/^model:\s*\S+/m.test(fm)) bad.push(`${f}: no model:`);
    }
    return bad.length ? [FAIL, short(bad.join('; '), 400)] : [PASS, `${reviewers.length} review subagent(s), read-only tools and a pinned model`];
  },
  A04() {
    if (!has('.harness/VERSION')) return [FAIL, 'no .harness/VERSION: the kit is not installed'];
    if (!has('.harness/kit.lock.json')) return [FAIL, '.harness/VERSION exists but no kit.lock.json records what was installed'];
    const lock = JSON.parse(read('.harness/kit.lock.json'));
    const v = read('.harness/VERSION').trim();
    if (lock.version !== v) return [FAIL, `VERSION says ${v}, lock says ${lock.version}`];
    const drift = Object.entries(lock.files).filter(([p, h]) => !has(p) || fileHash(join(root, p)) !== h).map(([p]) => p);
    if (drift.length) return [FAIL, `kit-managed files changed or missing since install: ${short(drift.join(', '))}`];
    // the profile's chore lane is written into the installed kit workflows (K063): they must say the same
    if (profileErrors.length) return [UNKNOWN, `kit ${v}; ${Object.keys(lock.files).length} managed files match the lock; the chore lane is unchecked: the profile is invalid`];
    const lane = profile?.chore_runner ?? null;
    const off = Object.keys(lock.files).filter((p) => LANE_FILE_RE.test(p) && has(p)).filter((p) => { const t = read(p); return renderLane(unrenderLane(t), lane) !== t; });
    if (off.length) return [FAIL, `the profile's chore_runner is ${lane ? `'${lane}'` : 'unset'}, but ${short(off.map((p) => `${p} says ${laneIn(read(p)) ?? 'unset'}`).join(', '))}: run node .harness/tools/harness.mjs lanes`];
    // so is the reviewer's end time (K120): a settings file switched on beside a closed condition would never review
    const out = REVIEW_FILE in lock.files && windowProblem(read(REVIEW_FILE), has(REVIEW_SETTINGS) ? read(REVIEW_SETTINGS) : null);
    if (out) return [FAIL, `${out}: run node .harness/tools/harness.mjs lanes`];
    return [PASS, `kit ${v} at ${lock.commit.slice(0, 12)}; ${Object.keys(lock.files).length} managed files match the lock${lane ? `; chore lane '${lane}' from the profile` : ''}`];
  },
  A05() {
    if (!settings) return [FAIL, 'no readable .claude/settings.json'];
    const selfEdit = deny.some((d) => /^(Edit|Write)\(\.?\/?\.claude\/settings(\.local)?\.json\)$/.test(d));
    const admin = deny.some((d) => /--admin/.test(d));
    const miss = [!selfEdit && 'Edit(.claude/settings.json) not denied', !admin && 'admin merges not denied'].filter(Boolean);
    return miss.length ? [FAIL, miss.join('; ')] : [PASS, 'settings deny self-edits and admin merges'];
  },
  A06() {
    const w = tracked.filter((f) => /(^|\/)wait-for[^/]*\.(sh|mjs|js)$/.test(f));
    if (!w.length) return [FAIL, 'no watcher script (wait-for.*) tracked'];
    const selfTest = w.some((f) => /--self-test|self.?test/i.test(read(f)));
    return selfTest ? [PASS, `watcher ${w.join(', ')} with a self-test`] : [FAIL, `watcher ${w.join(', ')} has no self-test`];
  },
  A09() {
    const hits = [], justified = [];
    for (const f of shellFiles) {
      const ls = read(f).split('\n');
      ls.forEach((l, i) => {
        if (/^\s*#/.test(l)) return;
        // a comment within the 6 lines above that names the trap is a recorded, judged exception
        const why = ls.slice(Math.max(0, i - 6), i).some((x) => /^\s*#.*grep -c/.test(x));
        if (/\|\s*grep\s+(-[a-zA-Z]*c\b|--count)/.test(l)) (why ? justified : hits).push(`${f}:${i + 1} grep -c in a pipeline`);
        if (/\)\s*&&\s*echo\s+["']?OK/.test(l) && !/set -e/.test(l)) hits.push(`${f}:${i + 1} ") && echo OK" without set -e`);
      });
    }
    const note = justified.length ? `; ${justified.length} use(s) justified by an adjacent comment (${short(justified.join(', '), 120)})` : '';
    return hits.length ? [FAIL, short(hits.join('; '), 400) + note] : [PASS, `${shellFiles.length} shell and workflow files scanned; no unjustified trap${note}`];
  },
  A10() {
    const log = commitLog(200);
    if (!log) return [UNKNOWN, 'git history unreadable'];
    const { kept: commits, note } = exceptCommits('A10', log);
    // a Claude co-author trailer, or a commit authored as Claude (a squash adds the trailer for it)
    const bad = commits.filter((c) => /co-authored-by:[^\n]*(claude|anthropic)/i.test(c) || /^claude( code)?(\[bot\])?$/i.test(c.trim().split('\x1f')[1] || '')).map((c) => c.trim().slice(0, 10));
    return bad.length ? [FAIL, `${bad.length} of the last ${commits.length} commits carry a Claude Co-authored-by trailer or Claude as author: ${bad.slice(0, 5).join(', ')}${note}`]
      : [PASS, `none of the last ${commits.length} commits carry a Claude trailer or author${note}`];
  },
  A11() {
    // a check the profile or the live ruleset requires, made only by a workflow that starts for some paths (K120)
    const never = (list) => pathBound(workflows, list).map(pathBoundText);
    const stated = never(profile?.branches?.required_checks);
    if (stated.length) return [FAIL, short(`profile branches.required_checks: ${stated.join('; ')}`, 500)];
    const b = branchRules();
    if (!b) return [UNKNOWN, noAccess(api.rulesets)];
    if (bypassUnknown(b)) return bypassUnknown(b);
    if (!b.names.length) return [FAIL, `no active ruleset covers ${defaultBranch}`];
    const problems = [];
    if (!b.pr) problems.push('no pull_request rule');
    else if (JSON.stringify(b.pr.parameters?.allowed_merge_methods || []) !== '["squash"]') problems.push(`merge methods ${JSON.stringify(b.pr.parameters?.allowed_merge_methods)}`);
    if (!b.checks.length) problems.push('no required status check');
    problems.push(...never(b.checks));
    if (b.bypass.length) problems.push(`${b.bypass.length} bypass actor(s)`);
    const want = profile?.branches?.required_checks || [];
    const missing = want.filter((c) => !b.checks.includes(c));
    if (missing.length) problems.push(`profile's required checks not required: ${missing.join(', ')}`);
    return problems.length ? [FAIL, `ruleset ${b.names.join(', ')}: ${problems.join('; ')}`]
      : [PASS, `ruleset ${b.names.join(', ')}: PR only, squash only, no bypass, requires ${b.checks.join(', ')}`];
  },
  A12() {
    const guard = workflows.filter((w) => /Tier-3:\s*authorized/i.test(w.text));
    if (!guard.length) return [FAIL, 'no workflow checks for the "Tier-3: authorized by card" line'];
    const edited = guard.filter((w) => /types:[^\n]*edited|-\s*edited/.test(w.text));
    return edited.length ? [PASS, `guard in ${edited.map((w) => w.file).join(', ')}, triggered on edited`]
      : [FAIL, `guard in ${guard.map((w) => w.file).join(', ')} but not triggered on edited, so a body fix does not re-run it`];
  },
  A13() {
    const upd = workflows.find((w) => /harness\.mjs\s+update/.test(w.text));
    if (upd) {
      return /secrets\.HARNESS_TOKEN|create-github-app-token/.test(upd.text) ? [PASS, `${upd.file} opens PRs with a GitHub App or the HARNESS_TOKEN secret (an owner-created token); whether either is set: judgment review`]
        : [FAIL, `${upd.file} opens PRs without an App or owner-created token, so its checks may never run`];
    }
    if (!has('.harness/kit.lock.json')) return [NA, 'the kit is not installed here'];
    // updates come from the control repository's hands App (A14): judge the PRs it opened
    if (api.pulls?.status !== 200) return [UNKNOWN, `maintenance comes from the hands App; its PRs were not read (${noAccess(api.pulls)})`];
    const maint = api.pulls.data.filter((p) => /^harness\/kit-/.test(p.head?.ref || ''));
    if (!maint.length) return [UNKNOWN, 'no maintenance PR among the 30 most recent: nothing to judge yet'];
    const last = maint[0];
    // UNKNOWN, not FAIL: the update that brings 0.5.0 may still come from the old per-repo token,
    // and a strict FAIL here would then block every later PR until the App's next update
    if (last.user?.type !== 'Bot') return [UNKNOWN, `the latest maintenance PR #${last.number} was opened by ${last.user?.login}, not the hands App; the next one should be (judgment review)`];
    return last.merged_at ? [PASS, `the latest maintenance PR #${last.number} was opened by ${last.user.login} and merged by auto-merge after its checks`]
      : [UNKNOWN, `the latest maintenance PR #${last.number} (${last.user.login}) is ${last.state} and not merged yet`];
  },
  A14() {
    // not FAIL: a kit update must not turn a project's audit red before it enrols (UNKNOWN is never strict)
    if (!has(SETTINGS_PATH)) return [UNKNOWN, `no ${SETTINGS_PATH}: repository settings, rulesets and labels are not code yet (enrol with hands.mjs export)`];
    let desired;
    try { desired = JSON.parse(read(SETTINGS_PATH)); } catch (e) { return [FAIL, `${SETTINGS_PATH} is not JSON: ${e.message}`]; }
    const errors = settingsValidate(desired, root);
    if (errors.length) return [FAIL, short(errors.join('; '), 400)];
    if (!api.repo || api.repo.status !== 200 || !api.rulesetDetails || api.rulesetDetails.some((r) => r.status !== 200) || api.labels?.status !== 200) {
      return [UNKNOWN, `${SETTINGS_PATH} is valid; whether the live repository matches it was not read (${noAccess(api.repo)})`];
    }
    // bypass lists are returned only to admins: compare them only when this token can read them
    const rulesets = api.rulesetDetails.map((r) => r.data);
    const want = Array.isArray(rulesets[0]?.bypass_actors) || !rulesets.length ? desired
      : { ...desired, rulesets: (desired.rulesets || []).map(({ bypass_actors, ...r }) => r) };
    const all = settingsPlan(repo, want, { repository: api.repo.data, rulesets, labels: api.labels.data });
    // drift is UNKNOWN, not FAIL: the PR that changes the file differs from live until hands-settings
    // applies it after the merge, and a run that cannot apply it alerts on its own (K007)
    return all.length ? [UNKNOWN, short(`the live repository differs from ${SETTINGS_PATH} until hands-settings applies it: ${all.map((s) => s.what).join('; ')}`, 400)]
      : [PASS, `${SETTINGS_PATH} is valid and the live repository matches it`];
  },

  // ---- core
  C02() {
    const tpl = tracked.filter((f) => /^\.github\/ISSUE_TEMPLATE\/.*card/i.test(f));
    if (!tpl.length) return [UNKNOWN, 'no card issue template found; cards may live elsewhere (judgment review)'];
    const t = tpl.map(read).join('\n');
    const need = ['Goal', 'Context', 'Acceptance', 'Done when', 'Blocked'];
    const miss = need.filter((n) => !new RegExp(n, 'i').test(t));
    return miss.length ? [FAIL, `${tpl.join(', ')} lacks ${miss.join(', ')}`] : [PASS, `${tpl.join(', ')} carries ${need.join(', ')}`];
  },
  C08() {
    const only = [], skip = [];
    for (const f of testFiles) {
      if (!/\.[cm]?[jt]sx?$/.test(f)) continue;
      read(f).split('\n').forEach((l, i) => {
        if (/^\s*\/\//.test(l)) return;
        if (/\b(it|test|describe)\.only\s*\(/.test(l)) only.push(`${f}:${i + 1}`);
        if (/\b(it|test|describe)\.skip\s*\(|\bx(it|describe)\s*\(/.test(l)) skip.push(`${f}:${i + 1}`);
      });
    }
    // a flake retried until green (K086): a test runner told to try a failed test again
    const retry = tracked.flatMap((f) => (/(^|\/)((playwright|vitest|jest|cypress)\.config\.[cm]?[jt]s|package\.json)$/.test(f) ? retriesIn(f, read(f)) : []));
    // observe first (K086): a retrying test runner is named, never red, until a later release makes it FAIL
    const retryNote = retry.length ? `; failed tests are retried until green in ${short(retry.join(', '), 200)}: a flake gets its root cause, or the test is deleted with the reason written (K086, observe)` : '';
    if (only.length) return [FAIL, `.only in ${short(only.join(', '))}${retryNote}`];
    if (skip.length) return [FAIL, `${skip.length} skipped test(s): ${short(skip.join(', '), 300)} (each needs a recorded reason; judgment review)${retryNote}`];
    if (retry.length) return [UNKNOWN, retryNote.slice(2)];
    return [PASS, `${testFiles.length} test files: no .only, .skip or x-prefixed test`];
  },
  C09() {
    const g = checks.A12();
    if (g[0] !== PASS) return g;
    const b = branchRules();
    if (!b || b.unreadableBypass) return [UNKNOWN, `guard exists; whether it is required: ${noAccess(api.rulesets)}`];
    const guardWf = workflows.find((w) => /Tier-3:\s*authorized/i.test(w.text));
    const jobNames = guardWf.jobs.flatMap(([k, j]) => [k, j.name].filter(Boolean));
    const required = b.checks.some((c) => jobNames.includes(c) || guardWf.wf.name === c);
    return required ? [PASS, `guard runs in ${guardWf.file}, which produces required check(s) ${b.checks.join(', ')}`]
      : [FAIL, `guard in ${guardWf.file} is not among required checks ${b.checks.join(', ')}`];
  },
  C11() {
    if (!api.labels) return [UNKNOWN, noAccess()];
    if (api.labels.status !== 200) return [UNKNOWN, noAccess(api.labels)];
    const sev = api.labels.data.map((l) => l.name).filter((n) => /blocker|major|minor/i.test(n));
    return sev.length >= 3 ? [PASS, `severity labels exist: ${sev.join(', ')} (use in releases: judgment review)`]
      : [FAIL, `no blocker/major/minor severity labels (found: ${sev.join(', ') || 'none'})`];
  },
  C12() {
    const b = branchRules();
    if (!b) return [UNKNOWN, noAccess(api.rulesets)];
    if (bypassUnknown(b)) return bypassUnknown(b);
    if (!b.names.length) return [FAIL, `no active ruleset covers ${defaultBranch}`];
    const ok = b.pr && b.checks.length && !b.bypass.length;
    return ok ? [PASS, `PR only, required ${b.checks.join(', ')}, no bypass actor (${b.names.join(', ')})`]
      : [FAIL, `ruleset ${b.names.join(', ')}: ${[!b.pr && 'PR not required', !b.checks.length && 'no required check', b.bypass.length && 'bypass actors'].filter(Boolean).join('; ')}`];
  },
  C13() {
    if (!api.runs) return [UNKNOWN, noAccess()];
    if (api.runs.status !== 200) return [UNKNOWN, noAccess(api.runs)];
    const done = api.runs.data.workflow_runs.filter((r) => r.status === 'completed');
    if (!done.length) return [UNKNOWN, `no completed push run on ${defaultBranch} in the last 30`];
    const head = done[0].head_sha;
    const atHead = done.filter((r) => r.head_sha === head);
    const red = atHead.filter((r) => !['success', 'skipped', 'neutral'].includes(r.conclusion));
    if (!red.length) return [PASS, `every completed push run on ${defaultBranch} at ${head.slice(0, 7)} succeeded (${atHead.map((r) => r.name).join(', ')})`];
    const fixIssue = api.issues?.status === 200 && api.issues.data.find((i) => i.labels.some((l) => /^(main|ci|default)-red$/i.test(l.name)) || /\b(main|master|default branch)\b[^\n]{0,20}\bred\b|\bred\b[^\n]{0,10}\b(main|master)\b/i.test(i.title));
    return fixIssue ? [PASS, `${red.map((r) => `${r.name} ${r.conclusion}`).join(', ')} at ${head.slice(0, 7)}; open fix issue #${fixIssue.number}`]
      : [FAIL, `${red.map((r) => `${r.name} ${r.conclusion} (${r.html_url})`).join(', ')} at ${head.slice(0, 7)} and no open fix issue`];
  },
  C15() {
    const s = scheduled.filter((w) => /stale|frozen|quiet/i.test(w.file + (w.wf.name || '')));
    if (!s.length) return [FAIL, 'no scheduled stale-work job'];
    const unbounded = s.filter((w) => w.jobs.some(([, j]) => !j['timeout-minutes'] && !j.uses));
    return unbounded.length ? [FAIL, `${unbounded.map((w) => w.file).join(', ')} has a job without timeout-minutes`] : [PASS, `scheduled ${s.map((w) => w.file).join(', ')} with timeouts`];
  },
  C17() {
    if (!profile) return [UNKNOWN, 'no valid profile, so canon files and caps are unknown'];
    const problems = [];
    let lostNote = '';
    for (const [f, max] of Object.entries(profile.canon.caps || {})) {
      if (!has(f)) { problems.push(`${f} missing`); continue; }
      const n = Buffer.byteLength(read(f));
      if (n > max) problems.push(`${f} ${n} B > cap ${max}`);
    }
    // the whole always-loaded set against its token budget (K034): per-file caps alone let it grow
    const budget = profile.canon.load_budget_tokens || DEFAULT_BUDGET;
    const load = loadSet(root);
    if (!load.files.length) problems.push('no CLAUDE.md, so nothing is loaded (A01)');
    if (load.tokens > budget) problems.push(`always-loaded set about ${load.tokens} tokens > budget ${budget} (${load.files.map((f) => f.path).join(', ')}; node .harness/tools/load.mjs lists it)`);
    const d = profile.canon.decisions;
    if (!has(d)) problems.push(`decisions file ${d} missing`);
    else {
      // a commit the baseline lists for C17 (K067: the closed log's entry moved word for word into its own
      // file, as decisions.md prescribes) is skipped by this test only; so is a commit the audit itself proves is
      // such a move (K079: every line it took out is, word for word, a decision file it added); any other line
      // lost still FAILs
      const diff = git('log', '-50', '-p', `--format=${REC}%H`, '--', d) || '';
      const { kept, note } = exceptCommits('C17', diff);
      // a removed line is read inside a hunk only (diffParts), so a removed Markdown bullet (`-- point`) counts too,
      // never mistaken for a `---` header (kit#166 finding 1)
      const losing = kept.filter((c) => diffParts(c, d, folderFor(d)).removed.length).map(shaOf);
      const moves = losing.filter((sha) => verifiedMove(git('show', '--format=', '-p', sha, '--', d, folderFor(d)) || '', d, folderFor(d)));
      const removing = losing.filter((sha) => !moves.includes(sha)).map((sha) => sha.slice(0, 7));
      const moveNote = moves.length ? `; ${moves.length} verified move(s) out of the closed log (${moves.map((x) => x.slice(0, 7)).join(', ')})` : '';
      if (removing.length) problems.push(`The closed decisions log ${d} lost lines in ${removing.length} recent commit(s) (${removing.slice(0, 5).join(', ')}) that are not a word-for-word move into a decision file; append-only needs judgment${note}${moveNote}`);
      else lostNote = note + moveNote;
    }
    // one file per decision (K052): names, numbers used once, the log closed; a written file is never edited
    {
      const reg = loadDecisions(root, d);
      problems.push(...decisionProblems(reg));
      // "written" means on the default branch: its history, plus what this checkout changes against it as a
      // whole (the merge base to HEAD). A file a pull request adds and corrects in a later commit reaches the
      // default branch as one addition (a squash merge; a project that merges every commit keeps the
      // correction in its history and still fails afterwards), so it is not an edit; without that branch,
      // this checkout's own history
      const names = (out) => (out || '').split('\n').filter(Boolean);
      const idOf = (f) => f.split('/').pop().replace(/\.md$/, '');
      // a commit the baseline lists for C17 (K073: a redaction on the owner's rule, history never rewritten) is
      // skipped here too, by its SHA; so is a past commit a newer decision records by naming it and the decision it
      // changed (K079, `decisions.mjs new --supersedes <ID> --commits <sha>`; only where the default branch resolves, so
      // the checkout's own commits are never excused); any other commit that touches a
      // written decision still FAILs, and this checkout's own change against the default branch always does
      const edits = (...range) => {
        const { kept, skipped } = exceptCommits('C17', git('log', '-200', '--diff-filter=MDR', '--name-only', `--format=${REC}%H`, ...range, '--', reg.folder) || '');
        const open = [], recorded = [];
        for (const c of kept) {
          const [sha, ...files] = names(c);
          if (base && files.length && recordedEdit(sha, [...new Set(files.map(idOf))], reg.files)) recorded.push(sha); else open.push({ sha, files });
        }
        return { open, skipped, recorded };
      };
      const base = [`origin/${defaultBranch}`, defaultBranch].find((r) => git('rev-parse', '--verify', '--quiet', `${r}^{commit}`));
      const hist = base ? edits(base) : edits();
      const own = base ? names(git('diff', '--diff-filter=MDR', '--name-only', `${base}...HEAD`, '--', reg.folder)) : [];
      const touched = [...new Set([...hist.open.flatMap((c) => c.files), ...own])];
      if (touched.length) {
        const by = (f) => hist.open.filter((c) => c.files.includes(f)).map((c) => c.sha.slice(0, 7));
        const say = touched.slice(0, 5).map((f) => `Decision ${idOf(f)} (${f}${by(f).length ? `, commit ${by(f).slice(0, 3).join(', ')}` : ', this change'})`);
        const first = touched[0], firstBy = by(first);
        problems.push(`${say.join('; ')} ${touched.length > 1 ? 'were' : 'was'} changed after it was written. A decision is never edited: write a new one that points to it, \`node .harness/tools/decisions.mjs new --supersedes ${idOf(first)}${firstBy.length ? ` --commits ${firstBy.join(',')}` : ''}\`${own.length ? ', and undo the edit here' : ''}`);
      } else {
        if (hist.skipped) lostNote += `; ${hist.skipped} known edit(s) of a decision file in the baseline skipped`;
        if (hist.recorded.length) lostNote += `; ${hist.recorded.length} past edit(s) of a decision recorded by a newer decision (${hist.recorded.map((x) => x.slice(0, 7)).join(', ')})`;
      }
    }
    for (const g of profile.canon.generated || []) if (!has(g)) problems.push(`generated ${g} missing`);
    // the pull-request audit starts for the paths its workflow lists (K120): what it does not list is read weekly only
    const starts = workflows.find((w) => w.file.endsWith('/harness-audit.yml'))?.wf?.on?.pull_request?.paths;
    const weekly = Array.isArray(starts) ? [...new Set([d, `${folderFor(d)}/X001.md`, ...Object.keys(profile.canon.caps || {})])].filter((f) => !starts.some((g) => glob(g).test(f))) : [];
    if (weekly.length) lostNote += `; read weekly only, not on each pull request (harness-audit's paths do not name them): ${weekly.join(', ')}`;
    const drift = (profile.canon.generated || []).length && /git diff --exit-code|--check|drift/i.test(wfText);
    if ((profile.canon.generated || []).length && !drift) problems.push('no CI drift check for generated references found');
    return problems.length ? [FAIL, short(problems.join('; '), 500)] : [PASS, `caps hold (${Object.keys(profile.canon.caps || {}).length} files); always-loaded set about ${load.tokens} of ${budget} tokens; ${d} only gained lines in its last 50 commits${lostNote}; generated references have a drift check`];
  },

  // ---- owner defaults
  O09() {
    const a = settings?.attribution;
    const off = a && a.commit === '' && a.pr === '';
    const log = commitLog(200);
    const { kept, note: known } = exceptCommits('O09', log);
    const gen = kept.filter((c) => /generated with \[?claude|co-authored-by:[^\n]*claude/i.test(c)).length;
    const problems = [];
    if (!off) problems.push('.claude/settings.json does not blank attribution.commit and attribution.pr');
    if (gen) problems.push(`${gen} of the last 200 commits carry Claude attribution`);
    if (!tracked.includes('.github/workflows/harness-scrub.yml')) problems.push('no harness-scrub.yml removes attribution from posted bodies (K006)');
    // behaviour: recent bodies posted after the scrubber was installed (it does not rewrite history)
    const since = (git('log', '--diff-filter=A', '--format=%cI', '-1', '--', '.github/workflows/harness-scrub.yml') || '').trim();
    // a body the scrubber may still be editing (its run takes seconds) is not judged yet: the audit runs
    // on the same PR event as the scrubber, and judged its own fresh PR body before it was cleaned
    const settled = Date.now() - 10 * 60 * 1000;
    const after = (x) => x.body && since && Date.parse(x.created_at) > Date.parse(since) && Date.parse(x.updated_at || x.created_at) < settled;
    const bodies = [...(api.pulls?.status === 200 ? api.pulls.data : []).filter(after).map((x) => [`PR #${x.number}`, x.body]),
      ...(api.issues?.status === 200 ? api.issues.data : []).filter((x) => after(x) && !x.pull_request).map((x) => [`issue #${x.number}`, x.body]),
      ...(api.comments?.status === 200 ? api.comments.data : []).filter(after).map((x) => [`comment on #${x.issue_url.split('/').pop()}`, x.body])];
    const left = bodies.filter(([, b]) => scrub(b) !== b).map(([w]) => w);
    if (left.length) problems.push(`${left.length} recent bodies still carry attribution: ${left.slice(0, 5).join(', ')}`);
    if (problems.length) return [FAIL, short(problems.join('; '), 400)];
    const allRead = [api.pulls, api.issues, api.comments].every((r) => r?.status === 200);
    if (!allRead) return [UNKNOWN, `settings, the last 200 commits and the scrubber hold; recent PR, issue and comment bodies not read (${noAccess([api.pulls, api.issues, api.comments].find((r) => r?.status !== 200))})`];
    return [PASS, `attribution blanked in settings; none in the last 200 commits${known}; harness-scrub.yml installed; none left in ${bodies.length} PR, issue and comment bodies posted since it was`];
  },

  O10() {
    // one alert standard: every sender goes through notify.mjs, none calls the Telegram API itself (K010)
    if (!tracked.includes('.harness/tools/notify.mjs')) return [FAIL, '.harness/tools/notify.mjs is missing'];
    const direct = tracked.filter((f) => f !== '.harness/tools/notify.mjs' && /\.(ya?ml|sh|mjs|js|cjs|ts|py)$/.test(f) && !f.startsWith('node_modules/'))
      .filter((f) => { try { return /api\.telegram\.org/.test(read(f)); } catch { return false; } });
    // not FAIL: a project's existing sender moves to the standard by its own PR, not by the kit update
    if (direct.length) return [UNKNOWN, short(`notify.mjs installed; sending to Telegram directly, not yet on the standard: ${direct.join(', ')}`, 400)];
    return [PASS, 'notify.mjs installed; no file calls the Telegram API itself (judgment: each problem in the group has a RESOLVED or STILL OPEN reply)'];
  },
  O13() {
    // a schedule more often than daily needs its minute estimate written next to it (O13)
    const crons = workflows.flatMap((w) => { const sc = w.wf?.on?.schedule; return (Array.isArray(sc) ? sc : []).map((c) => [w, String(c?.cron || '')]); });
    if (!crons.length) return [NA, 'no scheduled workflow'];
    const often = crons.filter(([, c]) => { const f = c.trim().split(/\s+/); return f.length === 5 && (!/^\d+$/.test(f[0]) || !/^\d+$/.test(f[1])); });
    const unexplained = often.filter(([w]) => !/O13|min(?:ute)?s?\s*(?:a|per)\s*month|minutes\/month/i.test(w.text)).map(([w, c]) => `${w.file} (${c})`);
    return unexplained.length ? [FAIL, `runs more than daily with no minute estimate: ${unexplained.join(', ')}`] : [PASS, `${crons.length} schedule(s): ${often.length ? `${often.length} more than daily, each with its estimate` : 'none more than daily'} (judgment: the owner was told before each landed)`];
  },
  O14() {
    const problems = [];
    if (!tracked.includes('.github/workflows/harness-inbox.yml')) problems.push('harness-inbox.yml is not installed');
    if (!tracked.includes('.harness/tools/inbox.mjs')) problems.push('.harness/tools/inbox.mjs is missing');
    let label = false;
    try { label = (JSON.parse(read('.github/harness-settings.json')).labels || []).some((l) => String(l.name).toLowerCase() === 'inbox'); } catch { /* no settings file */ }
    if (problems.length) return [FAIL, problems.join('; ')];
    // not FAIL: the kit update that brings the inbox must not turn the audit red before the
    // project's own settings PR declares the label
    if (!label) return [UNKNOWN, 'harness-inbox.yml and inbox.mjs installed; the settings file does not declare the inbox label yet'];
    return [PASS, 'inbox label declared; harness-inbox.yml and inbox.mjs installed (judgment: requests carry a verified cover and end with evidence)'];
  },

  // ---- capabilities
  DB01() {
    const dir = ['supabase/migrations', 'db/migrations', 'migrations', 'prisma/migrations'].find(has);
    if (!dir) return [UNKNOWN, 'no migrations directory found'];
    const edits = records(git('log', '-200', '--diff-filter=MD', '--name-only', `--format=${REC}%h %s`, '--', dir)).filter((c) => c.trim().includes('\n'));
    // a PR workflow that replays migrations itself, or runs a script that does
    const replayScripts = tracked.filter((f) => /\.(sh|mjs|js)$/.test(f) && /migration|replay/i.test(f) && /supabase (start|db reset)|createdb|initdb|pg_ctl|throwaway|replay|from scratch/i.test(read(f)));
    const replay = workflows.filter((w) => w.on.includes('pull_request') && (/replay|from scratch|db reset|supabase start/i.test(w.text) || replayScripts.some((f) => w.text.includes(f))));
    const problems = [];
    if (edits.length) problems.push(`${edits.length} recent commit(s) modified or deleted an existing migration: ${edits.slice(0, 3).map((c) => c.trim().split('\n')[0]).join(' | ')}`);
    if (!replay.length) problems.push('no pull_request workflow replays migrations on a throwaway database');
    return problems.length ? [FAIL, short(problems.join('; '), 400)] : [PASS, `no applied migration edited in recent history; replay in ${replay.map((w) => w.file).join(', ')}`];
  },
  DB02() {
    const gate = tracked.filter((f) => /migration[-_]?(gate|guard|class|consent)|classify[-_]?migration/i.test(f));
    const inCi = gate.filter((g) => wfText.includes(g.split('/').pop()));
    return inCi.length ? [PASS, `${inCi.join(', ')} classifies migrations in CI (applies match approvals: judgment review)`]
      : [FAIL, gate.length ? `${gate.join(', ')} exists but no workflow runs it` : 'no migration classifier script found'];
  },
  DB03() {
    // per job, by step order: the first step that applies migrations must follow a backup step
    const APPLY = /supabase db push|supabase migration up|migrate deploy|psql\b[^\n]*\s(-f|--file)\b/;
    const isApply = (st) => (/^(apply|push)\b|\bdb push\b/i.test(st.name || '') && /psql|supabase|migrate/.test(st.run || '')) || APPLY.test((st.run || '').split('\n').filter((l) => !/^\s*#/.test(l) && !/Bash\(/.test(l)).join('\n'));
    const isBackup = (st) => /pg_dump|backup/i.test(`${st.name || ''}\n${st.run || ''}`);
    const found = [], bad = [];
    for (const w of workflows) for (const [k, j] of w.jobs) {
      const steps = Array.isArray(j.steps) ? j.steps.filter((x) => x && typeof x === 'object') : [];
      const a = steps.findIndex(isApply);
      if (a < 0) continue;
      found.push(`${w.file}#${k}`);
      const b = steps.findIndex(isBackup);
      if (b < 0 || b > a) bad.push(`${w.file}#${k} step "${steps[a].name || a + 1}"`);
    }
    if (!found.length) return [UNKNOWN, 'no workflow step applies migrations; applies may be manual (judgment review)'];
    return bad.length ? [FAIL, `apply without a backup step before it: ${bad.join(', ')}`] : [PASS, `${found.join(', ')}: a backup step precedes the apply`];
  },
  DB05() {
    const gen = profile?.canon?.generated || [];
    if (!gen.length) return [FAIL, 'the profile names no generated schema reference'];
    const ci = workflows.filter((w) => gen.some((g) => w.text.includes(g)) && /git diff|--check|drift/i.test(w.text));
    return ci.length ? [PASS, `drift check on ${gen.join(', ')} in ${ci.map((w) => w.file).join(', ')}`] : [FAIL, `no workflow checks ${gen.join(', ')} against a fresh generation`];
  },
  RJ01() {
    const bad = [];
    for (const w of workflows) {
      for (const [k, j] of w.jobs) if (!j.uses && !j['timeout-minutes']) bad.push(`${w.file}#${k}`);
      if ((w.on.includes('schedule') || w.on.includes('workflow_run')) && !w.wf.concurrency && !w.jobs.every(([, j]) => j.concurrency)) bad.push(`${w.file} (scheduled or chained, no concurrency group)`);
    }
    return bad.length ? [FAIL, `${bad.length} unbounded: ${short(bad.join(', '), 400)}`] : [PASS, `${workflows.length} workflows: every job has timeout-minutes; scheduled and chained ones have concurrency`];
  },
  RJ02() {
    if (!scheduled.length) return [NA, 'no scheduled workflow'];
    const bad = scheduled.filter((w) => !/gh issue|issues\.(create|update)|\/issues/.test(w.text) && !tracked.some((f) => /\.(sh|mjs|js)$/.test(f) && w.text.includes(f) && /gh issue|\/issues/.test(read(f))));
    return bad.length ? [FAIL, `scheduled without a tracking-issue step: ${bad.map((w) => w.file).join(', ')}`] : [PASS, `${scheduled.length} scheduled workflow(s) report to an issue (one issue per job and stop-after-3: judgment review)`];
  },
  RJ04() {
    const bad = [];
    for (const w of workflows) {
      if (!w.wf.permissions && w.jobs.some(([, j]) => !j.permissions)) bad.push(`${w.file}: permissions not declared`);
      if ((w.on.includes('pull_request_target') || w.on.includes('workflow_run')) && /ref:\s*\$\{\{\s*github\.event\.(pull_request\.head|workflow_run\.head)/.test(w.text)) bad.push(`${w.file}: privileged trigger checks out the untrusted head`);
    }
    return bad.length ? [FAIL, short(bad.join('; '), 400)] : [PASS, `${workflows.length} workflows declare permissions; no privileged trigger checks out an untrusted head`];
  },
  A17() {
    const problems = [];
    let dep = null;
    const depFile = ['.github/dependabot.yml', '.github/dependabot.yaml'].find(has);
    if (depFile) { try { dep = parseYaml(read(depFile)); } catch { problems.push(`${depFile} does not parse`); } }
    const updates = Array.isArray(dep?.updates) ? dep.updates : [];
    if (!depFile) problems.push('no .github/dependabot.yml');
    for (const u of updates) {
      const d = Number(u?.cooldown?.['default-days']);
      if (!(d >= 3 && d <= 7)) problems.push(`dependabot ${u?.['package-ecosystem'] || '?'} ${u?.directory || u?.directories || ''}: cooldown default-days ${Number.isFinite(d) ? d : 'missing'} (3 to 7)`);
    }
    // the kit's own pinned package (.harness/tools/agent-sdk, K077) is the kit's to pin, with its lock, not the project's
    // npm use: counting it turned every project's A17 red on the kit update that shipped it (found by the trial, K079)
    const npm = tracked.some((f) => /(^|\/)package\.json$/.test(f) && !f.includes('node_modules/') && !f.startsWith('.harness/'));
    if (npm) {
      const age = has('.npmrc') ? Number((read('.npmrc').match(/^\s*min-release-age\s*=\s*(\d+)/m) || [])[1]) : NaN;
      if (!(age >= 3)) problems.push(`.npmrc: min-release-age ${Number.isFinite(age) ? age : 'not set'} (3 or more)`);
      // a global tool install (npm install -g) is not a project install
      const installs = workflows.filter((w) => w.text.split('\n').some((l) => !/^\s*#/.test(l) && /(^|[\s;&|(])npm (install|i|add)(\s|$)/.test(l) && !/\s(-g|--global)(\s|$)/.test(l))).map((w) => w.file);
      if (installs.length) problems.push(`npm install in ${installs.join(', ')} (use npm ci)`);
    }
    return problems.length ? [FAIL, short(problems.join('; '), 400)] : [PASS, `${updates.length} Dependabot update(s) cool down 3-7 days${npm ? '; .npmrc min-release-age set; CI uses npm ci' : ''}`];
  },
  A18() {
    if (!workflows.length) return [NA, 'no workflows'];
    const lock = has('.github/workflows/actions.lock') && /gh actions-lock --verify/.test(wfText);
    if (lock) return [PASS, '.github/workflows/actions.lock pins every action and CI verifies it'];
    const bad = [];
    for (const w of workflows) for (const u of usesOf(w)) {
      if (u.uses.startsWith('./') || /^docker:\/\/[^@]+@sha256:[0-9a-f]{64}$/.test(u.uses)) continue;
      if (!/@[0-9a-f]{40}$/.test(u.uses)) bad.push(`${w.file}#${u.job}: ${u.uses}`);
    }
    return bad.length ? [FAIL, `${bad.length} action(s) not pinned by commit: ${short(bad.join(', '), 400)}`] : [PASS, `${workflows.length} workflows: every remote action pinned to a full commit SHA`];
  },
  A19() {
    if (!workflows.length) return [NA, 'no workflows'];
    const bad = [];
    for (const w of workflows) {
      if (w.on.includes('pull_request_target')) bad.push(`${w.file}: pull_request_target`);
      if (w.wf.permissions !== undefined && !readOnly(w.wf.permissions)) bad.push(`${w.file}: workflow-level permissions grant writes (${JSON.stringify(w.wf.permissions)})`);
      if (w.wf.permissions === undefined) bad.push(`${w.file}: no workflow-level permissions (GitHub's default may grant writes)`);
    }
    const pub = isPublic();
    // a literal self-hosted label fails; the kit's `vars.RUNNER || 'ubuntu-latest'` lane, and its chore lane
    // `vars.CHORE_RUNNER || …` (K059), fail only when that variable is set (404: not set, so GitHub-hosted)
    let runnerUnknown = false;
    if (pub && profile?.chore_runner) bad.push(`the profile names the chore lane '${profile.chore_runner}' on a public repository (K063)`);
    // the installed workflows themselves, whatever the profile says (an invalid profile decides nothing)
    if (pub) for (const w of workflows) { const l = laneIn(w.text); if (l !== null) bad.push(`${w.file}: installed with the chore lane ${l === undefined ? '(mixed labels)' : `'${l}'`} on a public repository (K063)`); }
    if (pub) for (const w of workflows) for (const [k, j] of w.jobs) {
      const r = runsOn(j);
      if (/self-hosted/.test(r)) bad.push(`${w.file}#${k}: a self-hosted runner on a public repository`);
      else for (const [name, read] of [['RUNNER', api.runnerVar], ['CHORE_RUNNER', api.choreVar]]) {
        if (!new RegExp(`vars\\.${name}\\b`).test(r)) continue;
        const orgSet = api.orgVars?.status === 200 && (api.orgVars.data?.variables || []).some((v) => v.name === name);
        // one page (30, the endpoint's most): a longer list may hide the variable, so it is unread, never clear
        const orgUnread = api.orgVars && (api.orgVars.status !== 200 || (api.orgVars.data?.total_count ?? 0) > (api.orgVars.data?.variables || []).length);
        if (read?.status === 200 || orgSet) bad.push(`${w.file}#${k}: the ${name} variable is set on a public repository${orgSet ? ' (by its organisation)' : ''}`);
        else if (read?.status !== 404 || orgUnread) runnerUnknown = name;
      }
    }
    if (bad.length) return [FAIL, short(bad.join('; '), 400)];
    if (runnerUnknown) return [UNKNOWN, `public repository; whether the ${runnerUnknown} variable is set: ${noAccess(runnerUnknown === 'RUNNER' ? api.runnerVar : api.choreVar)}`];
    if (pub === undefined) return [UNKNOWN, `${workflows.length} workflows: no pull_request_target, read-only workflow permissions; whether the repository is public: ${noAccess(api.repo)}`];
    return [PASS, `${workflows.length} workflows: no pull_request_target, read-only workflow permissions${pub ? ', no self-hosted runner on this public repository' : ''} (runner hosts: judgment review)`];
  },
  A20() {
    const problems = [];
    if (!has('.github/workflows/harness-guard.yml')) problems.push('harness-guard.yml is not installed');
    const pub = isPublic();
    if (pub) {
      const sa = settingsFile?.repository?.security_and_analysis || {};
      if (sa.secret_scanning?.status !== 'enabled' || sa.secret_scanning_push_protection?.status !== 'enabled') problems.push('public repository: the settings file does not enable secret scanning and push protection');
    }
    if (problems.length) return [FAIL, problems.join('; ')];
    const b = branchRules();
    if (!b || b.unreadableBypass) return [UNKNOWN, `harness-guard.yml installed; whether it is required: ${noAccess(api.rulesets)}`];
    return b.checks.includes('harness-guard') ? [PASS, `harness-guard is required by ${b.names.join(', ')}${pub ? '; secret scanning and push protection declared' : ''}`] : [FAIL, `harness-guard.yml installed, but the ruleset does not require harness-guard (required: ${b.checks.join(', ') || 'none'})`];
  },
  A21() {
    const problems = [];
    if (!has('.github/workflows/harness-guard.yml')) problems.push('harness-guard.yml is not installed');
    if (!profile) return [UNKNOWN, 'no valid profile, so trusted_actors is unknown'];
    if (!(profile.trusted_actors || []).length) problems.push('the profile names no trusted_actors, so the guard only warns');
    return problems.length ? [FAIL, problems.join('; ')] : [PASS, `the guard trusts ${profile.trusted_actors.map((a) => a.login).join(', ')} (sampled PRs: judgment review)`];
  },
  A22() {
    if (!repo) return [UNKNOWN, noAccess(undefined)];
    // GitHub sets interaction limits on public repositories only (a private one answers 405)
    if (isPublic() === false) return [NA, 'a private repository: interaction limits apply only to public ones'];
    if (api.limits?.status !== 200) return [UNKNOWN, `interaction limits: ${noAccess(api.limits)}`];
    const live = api.limits.data && api.limits.data.limit;
    if (!live) return [settingsFile?.interaction_limits ? FAIL : PASS, settingsFile?.interaction_limits ? 'the settings file declares interaction limits but none is live (lapsed; the drift check should have applied it)' : 'no interaction limit is live or declared'];
    return settingsFile?.interaction_limits?.limit === live ? [PASS, `${live} until ${api.limits.data.expires_at}; declared, so the drift check renews it`] : [FAIL, `a live ${live} limit the settings file does not declare: it lapses on ${api.limits.data.expires_at} and nothing renews it`];
  },
  SD03() {
    if (!settings) return [FAIL, 'no readable .claude/settings.json'];
    const envDeny = deny.some((d) => /^Read\(\.?\/?\.env\*?\)/.test(d));
    const envFiles = tracked.filter((f) => /(^|\/)\.env(\.|$)/.test(f) && !/\.example$|\.sample$|\.template$/.test(f));
    const problems = [!envDeny && 'settings do not deny Read(.env*)', envFiles.length && `tracked env files: ${envFiles.join(', ')}`].filter(Boolean);
    return problems.length ? [FAIL, problems.join('; ')] : [PASS, 'Read(.env*) denied; no env file tracked (client bundles: judgment review)'];
  },
  HI02() {
    // Loopback, RFC 1918, documentation ranges and public resolvers are not host details; version
    // strings (a part with a leading zero, or a fifth part) are not addresses.
    const benign = /^(10|127|0)\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.0\.2\.|^198\.51\.100\.|^203\.0\.113\.|^(1\.1\.1\.1|1\.0\.0\.1|8\.8\.8\.8|8\.8\.4\.4|9\.9\.9\.9|255\.255\.255\.\d+)$/;
    const ipAll = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
    const conn = /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s:@/$]+:[^\s@/$]+@/;
    const hits = [], kinds = {};
    for (const f of tracked) {
      if (/\.(png|jpe?g|gif|webp|ico|woff2?|pdf|lock)$|package-lock\.json$/.test(f)) continue;
      let t; try { t = read(f); } catch { continue; }
      if (t.length > 2e6) continue;
      t.split('\n').forEach((l, i) => {
        for (const [a] of l.matchAll(ipAll)) {
          const parts = a.split('.');
          if (benign.test(a) || parts.some((n) => +n > 255 || /^0\d/.test(n)) || /version|pg_?dump|postgres \d/i.test(l)) continue;
          const kind = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a) ? 'CGNAT/tailnet' : 'public';
          kinds[kind] = (kinds[kind] || 0) + 1; hits.push(`${f}:${i + 1}`); break;
        }
        if (conn.test(l)) { kinds['connection string'] = (kinds['connection string'] || 0) + 1; hits.push(`${f}:${i + 1}`); }
      });
    }
    const files = [...new Set(hits.map((h) => h.split(':')[0]))];
    return hits.length ? [FAIL, `${hits.length} host-shaped line(s) (${Object.entries(kinds).map(([k, v]) => `${v} ${k}`).join(', ')}) in ${files.length} file(s), locations only: ${short(files.join(', '), 300)}`] : [PASS, `${tracked.length} tracked files: no public IP or credentialed connection string`];
  },
  PI03() {
    const secret = /(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[bap]-[A-Za-z0-9-]{20,}|[0-9]{8,10}:AA[A-Za-z0-9_-]{30,})/;
    const hits = tracked.filter((f) => { try { return !/\.(png|jpe?g|gif|webp|ico|woff2?|pdf)$/.test(f) && secret.test(read(f)); } catch { return false; } });
    return hits.length ? [FAIL, `secret-shaped strings in ${hits.join(', ')} (rotate; issues and PR bodies: judgment review)`] : [PASS, `${tracked.length} tracked files: nothing secret-shaped (issues and PR bodies: judgment review)`];
  },
  PW02() {
    const v = profile?.commands?.verify;
    if (!v) return [FAIL, 'the profile names no verify command'];
    const ci = workflows.filter((w) => w.on.includes('pull_request') && w.text.includes(v));
    if (!ci.length) return [FAIL, `no pull_request workflow runs ${v}`];
    const b = branchRules();
    if (!b || b.unreadableBypass) return [UNKNOWN, `${ci.map((w) => w.file).join(', ')} runs ${v}; whether it is required: ${noAccess(api.rulesets)}`];
    const names = ci.flatMap((w) => [w.wf.name, ...w.jobs.flatMap(([k, j]) => [k, j.name])]).filter(Boolean);
    return b.checks.some((c) => names.includes(c)) ? [PASS, `${v} runs in ${ci.map((w) => w.file).join(', ')}, part of required ${b.checks.join(', ')}`]
      : [FAIL, `${v} runs in ${ci.map((w) => w.file).join(', ')} but no required check comes from it`];
  },
  BL03() {
    const css = tracked.filter((f) => /\.(css|scss|astro|vue|svelte)$/.test(f));
    const phys = /\b(margin|padding|border)-(left|right)\s*:|\b(left|right)\s*:\s*[0-9]|text-align\s*:\s*(left|right)|float\s*:\s*(left|right)/;
    const hits = [];
    for (const f of css) read(f).split('\n').forEach((l, i) => { if (phys.test(l)) hits.push(`${f}:${i + 1}`); });
    return hits.length ? [FAIL, `${hits.length} physical direction properties: ${short(hits.join(', '), 300)}`] : [PASS, `${css.length} style files: logical properties only`];
  },
};

// --- run ---------------------------------------------------------------------------------------------------
await load();
const results = rules.map(({ id, title }) => {
  const gate = applicability(id);
  if (gate) return { id, title, result: gate[0], evidence: gate[1], how: 'applicability' };
  if (!checks[id]) return { id, title, result: UNKNOWN, evidence: 'judgment-only: settled by the judgment review', how: 'judgment' };
  try {
    const [result, evidence] = checks[id]();
    // the supply-chain floor is adopted by naming trusted_actors (K030); until then a kit update must
    // not turn a project's audit red, so its FAILs read UNKNOWN with what is missing
    if (result === FAIL && SUPPLY.has(id) && !(profile?.trusted_actors || []).length) return { id, title, result: UNKNOWN, evidence: `not adopted yet (K030: name trusted_actors in the profile): ${evidence}`, how: 'script' };
    return { id, title, result, evidence, how: 'script' };
  }
  catch (e) { return { id, title, result: UNKNOWN, evidence: `check could not run: ${e.message}`, how: 'script' }; }
});

const kitVersion = readFileSync(join(kitDir, 'VERSION'), 'utf8').trim();
const head = (git('rev-parse', 'HEAD') || '').trim();
const count = (r) => results.filter((x) => x.result === r).length;
const meta = {
  kit: kitVersion, project: profile?.project?.name || root.split('/').pop(), repo: repo || null, commit: head, when: new Date().toISOString(),
  profile: profile ? (profileErrors.length ? `invalid: ${profileErrors.slice(0, 5).join('; ')}` : 'valid') : 'missing',
  totals: { PASS: count(PASS), FAIL: count(FAIL), UNKNOWN: count(UNKNOWN), 'NOT APPLICABLE': count(NA) },
};
const md = [
  `# Structural audit · ${meta.project}`,
  '',
  `Kit ${meta.kit} · commit ${head.slice(0, 12) || 'unknown'} · ${meta.when} · profile ${meta.profile} · GitHub ${repo ? repo : 'not read'}`,
  '',
  `**${meta.totals.PASS} PASS · ${meta.totals.FAIL} FAIL · ${meta.totals.UNKNOWN} UNKNOWN · ${meta.totals['NOT APPLICABLE']} NOT APPLICABLE**`,
  '',
  '| ID | Rule | Result | Evidence |',
  '|---|---|---|---|',
  ...results.map((r) => `| ${r.id} | ${r.title} | ${r.result} | ${r.evidence.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`),
  '',
].join('\n');

if (opt('--json')) writeFileSync(opt('--json'), JSON.stringify({ meta, results }, null, 2));
if (opt('--md')) writeFileSync(opt('--md'), md);
if (!opt('--json') && !opt('--md')) console.log(md);
console.log(`audit: ${meta.project} · ${Object.entries(meta.totals).map(([k, v]) => `${v} ${k}`).join(' · ')}`);
if (flags.has('--strict')) {
  // an entry with `commits` is a known exception the rule already skipped, never a whole accepted rule
  const accepted = new Set(baseline.filter((r) => r.result === FAIL && !Array.isArray(r.commits)).map((r) => r.id));
  const fresh = results.filter((r) => r.result === FAIL && !accepted.has(r.id));
  if (fresh.length) {
    for (const r of fresh) console.log(`audit: FAIL ${r.id} ${r.title}: ${r.evidence}`);
    // one plain line per failed rule where a status feed reads it (K079): the check run's annotations
    for (const r of fresh) plainFail(`harness-audit ${r.id}`, `${r.title}: ${r.evidence}`);
    process.exit(1);
  }
  if (accepted.size) console.log(`audit: no FAIL beyond the ${accepted.size} accepted in the baseline`);
}
