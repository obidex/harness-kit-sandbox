# Harness Kit · the hands App in operation

> Lookup only, never loaded by default. How settings as code runs day to day (A14, K007, K008), the
> emergency stop, kit update PRs against a project's PR guards, and what each kit workflow costs in
> GitHub-hosted minutes (O13).

## When settings are applied

`hands-settings` in the control repository applies a project's `.github/harness-settings.json`:

1. **After a settings PR merges.** The session that merged it dispatches `hands-settings` on the
   control repository's `main` with `repo` set to the project (`workflow_dispatch`): only someone with
   write access to the control repository can start it, it runs the reviewed workflow at the pinned
   kit, and the key never leaves the `hands` environment. The session then reads the run's summary:
   `applied …` lines, then `read back, live settings match the file`.
2. **Once a day, a drift check.** One read-only job compares every enrolled repository with its file;
   one that differs gets an apply job, which writes, reads back and fails unless they match. A click in
   GitHub's settings is undone within a day and recorded in the hands log. A settings PR never
   dispatched is applied by the next daily check.

## Before a settings change merges

Run `hands.mjs plan --repo <owner/name> --file .github/harness-settings.json` with a token that can read
the repository's administration settings, and quote its lines in the PR. A first enrollment (a mirror)
must plan nothing, or only the changes the PR names. `prune` stays off unless the PR is about deleting:
off, rulesets and labels the file does not name are never touched, and a ruleset's bypass list the file
leaves out is kept.

A bypass actor must be one GitHub accepts on that repository: on a personally owned repository GitHub
refuses the GitHub Actions integration (`Integration` 15368) with 422 "must be part of the ruleset
source or owner organization", and a refused write stops the rest of that repository's apply until the
next one. A failed apply is an alert for that repository alone; only its own green apply, or a check
that finds it matching its file, closes it (K062).

## Environments (K108)

A file may name GitHub environments: `"environments": [{ "name": "main-secrets", "branches": ["main"] }]`.
Each then exists, deploys from selected branches only, and holds exactly the branch policies it lists (a
policy added by hand is drift, removed by the next apply). A secret in such an environment reaches only
jobs that name it and run on a listed branch. The file never names secrets: their values go in by the
owner's own hand (O04). Reviewers and wait timers are left as they are.

## Emergency: pause, repair, agree, resume

When the file is wrong and a live setting must change before a PR can merge (a ruleset blocks every
merge, including the fix):

1. **Pause.** In the control repository set the Actions variable `HANDS_PAUSED` to the project
   (`owner/name`; several separated by commas; `*` for all). The drift check then skips it and an apply
   refuses it.
2. **Repair** the live setting by hand in the project's GitHub settings.
3. **Bring the file into agreement.** `hands.mjs export --repo owner/name`, open a PR that makes
   `.github/harness-settings.json` match, merge it on its gates. `plan` must now say `matches its
   settings file`.
4. **Resume.** Remove the project from `HANDS_PAUSED`, dispatch `hands-settings` for it, check the
   summary says it matches, and record the incident in the hands log issue.

Never resume before step 3: the next run would restore the broken setting.

## Kit update PRs and a project's own PR guards

A project whose CI requires a body line on PRs touching `.github/**` or `.claude/**` (such as
`Tier-3: authorized by card #12`) names its standing authorization lines in its profile,
`kit_updates.pr_body_lines`: at most 10, each at most 200 characters of letters, digits, space and
`. , : ; # ( ) / _ ' -`, no leading space, no closing keyword such as `closes #1`. `hands-update` reads
`.harness/profile.json` from the project's default branch with its own inline reader (so it works at any
pinned kit version), drops any failing line with a warning in the run summary, and appends the rest,
each on its own line at column 1, to the update or rollback PR's body; an already open PR for that
version without them gets its body edited, so the guard re-runs. Record the decision that grants the
line in the project, not in the kit.

## The control repository's own update

The control repository pins a kit version (`HANDS_KIT_VERSION`) and runs byte copies of that kit's
`templates/hands/` workflows. `hands-update` moves both in one PR (K053): the pinned kit's
`hands.mjs control-update` copies the target release's templates into `.github/workflows/`, removes one
that release dropped, and lists exactly what the PR stages; any other workflow there is the
repository's own and never touched. `hands-check` (`control-check`) fails a copy that differs from the
pinned template or is missing, so a control workflow changes only in the kit; a Dependabot PR against a
copy fails by design.

## Kit update PRs keep themselves current

Under a strict required-checks rule a PR falls behind whenever its base moves, and auto-merge then waits
forever. `hands-keep` (K012) brings every open kit update PR of the App's that is behind up to date
through the App (GitHub's update-branch), so checks run again and auto-merge goes on; no session updates
such a PR by hand. `hands-update` turns `hands-keep` on whenever it opens or finds a kit
update PR, and runs it once for one it finds already open (a new one is current, K121); it then runs every 6 hours, beside a host clock's dispatches, and turns itself off once none is open. A PR open longer than
`HANDS_KEEP_HOURS` (control repository variable, default 72) is left to the stale-work check. A
conflicted or draft PR is never touched. Each update is a line in the hands log; a refused update fails
the run, one problem under the alert standard. The newest `hands-keep` run replaces an older one
(`cancel-in-progress`).

When `hands-update` opens or finds a kit PR, it closes every other open kit PR of the App's in that
repository as superseded (comment naming the new one, branch deleted), then turns auto-merge on. A
project whose settings file sets `allow_auto_merge` to `false` merges kit PRs on its gates (O11): the
run passes and says so (K023). Once such a PR, or any kit PR without auto-merge, passes every required
check (GitHub's "clean" or "unstable"), `hands-keep` files one inbox request in its repository (ID
`kit-update/merge-pr-<n>`) and wakes its coordinator (by label or wake channel, as `inbox.mjs` does), who
merges it on its gates (K075); one request per PR, never a second, and the stale-work check still lists
a PR that waits. Its token may write issues for that alone. Any other auto-merge refusal (the setting
absent or `true`) fails the run naming that setting. `stale.mjs schedules` counts only finished,
uncancelled runs, so runs cancelled behind a stuck one still raise "Scheduled run missed".

## A project's auto-merge PRs, kept the same way (K098)

A project opts in with `"keep": { "auto_merge": true }` in its `.github/harness-settings.json` (a reviewed
change; apply writes nothing for it). `hands-keep` then also looks at its open PRs with auto-merge on,
oldest first, and brings **one** up to date at a time: while one is current with its required checks
running, or green with nothing else holding it, the others wait (each update reruns checks). Then the
oldest one an up-to-date rule holds behind (GitHub's `behind`), or one that failed for being behind
(K109), is updated through the App (`update-branch`, pinned to the head it saw). A PR that only lags
its base is left alone: it merges as it is, and updating it would test the same change again (K133,
`ci.md` §6). Left alone, never holding the queue: a draft, a fork's PR, a Dependabot PR
(its own bot rebases it), a kit update PR (kept as above), a conflicted one, and one whose required
checks failed (the base's required contexts; every check when none is required). `HANDS_PAUSED` leaves
a repository's PRs alone too.

**Failed only because it was behind (K109).** A red PR that is behind is read as stale, and kept like a
green one, when every failed required check began after its base gained a commit the PR lacks. A check
that failed on a head current at the time stays a real failure for its owner; once updated, a new
failure on the current head holds it. The base's commit times stand for when it moved only under squash
or rebase merges; with merge commits a real failure can read as stale once per such merge, and a base
more than 250 commits ahead is never read as stale. Check results are read with a token of their own
(`Checks: read` and `Commit statuses: read` on the App); an installation without them fails only this
part, with a line naming both permissions, and kit update PRs are kept as before.

**Kit first (K106).** In such a repository a kit update PR with auto-merge on goes before every other
auto-merge PR: in a run that updates it, or while it is in flight (required checks running, GitHub still
working out its state, or green with nothing else holding it), no other is updated. A kit PR that
failed, is held by something else (a review), is conflicted or draft, or lacks auto-merge (its
coordinator merges it, K075) holds nothing. A project with its own keeper picks a kit update PR first
and holds the others while it runs; that keeper is the fallback when `hands-keep`'s own run does not
come.

While any repository opts in, `hands-keep` stays on and runs every 6 hours. Only `hands-update` turns it on, so
the session that lands an opt-in turns it on once (`PUT .../actions/workflows/hands-keep.yml/enable` on
the control repository, then a dispatch); a project opts in only once it pins this kit or later. A
dispatch with the input `repo` (owner/name) keeps that repository at once; a project's merge keeper or a
session sends it after a merge so the next PR moves within minutes. A run for one repository never turns
the workflow off. A routine update is a line in the job's log; a refused one fails the run.

**The schedule is not the clock (K109).** GitHub may run the control repository's schedules only
once or twice a day, and a product's own `GITHUB_TOKEN` cannot start a workflow in another repository.
The clock is a host's: a machine that already holds a login allowed to start the control repository's
workflows (no new key) reads each opted-in repository's default branch every few minutes and, when it
moved and an auto-merge PR is open, dispatches `hands-keep` with `repo`, and once an hour while any is
open. The schedule stays as the backstop.

## Starting a listed workflow as the App (K105)

A repository can let a workflow run only when the hands App started it (its job checks
`github.event.sender`), for a step that must never start from the owner's account, which agents also act
through. `hands-start` is that start. The control repository's own `hands-start.json` (beside
`HANDS_KIT_VERSION`, changed only by a reviewed PR there) lists each workflow as an entry:
`{"<entry>": {"repo": "<owner>/<name>", "workflow": "<file>.yml", "ref": "<branch>", "inputs": {"<input>": "^<pattern>$"}}}`.
A caller dispatches `hands-start` on main with the entry's name, its input values as one JSON object and
an id of its own, which the run's name carries (`hands-start <entry> <id>`), so the caller finds its run;
what the started workflow did is read where it ran. The token is minted for the entry's one repository
with Actions write only; an unknown entry, an input the entry does not name, or a value its pattern does
not match whole starts nothing (`tools/start.mjs`). `hands-check` checks the list on every PR
(`hands.mjs control-check`). Who may dispatch is who may write Actions in the control repository; the
binding to a person's intent lives with the caller, in its own log. The App needs `Actions: write`;
without it the token step fails and nothing starts.

## Batched landing (K128)

**The rule.** In a project that enrolls, a pull request that is green and reviewed (A06's auto-merge point: only the
checks remain) gets the label `land` instead of auto-merge. Urgent fixes keep auto-merge and no label: a security
fix, an outage, a red default branch, data loss. A pull request with a database migration (K132) gets no `land`
label either: it lands on its own, on its own gates. `land.mjs` leaves one out if it is labelled anyway (label
`land-migration`, one comment). Everything else waits for the next landing window and goes to the
default branch with the others in one batch: one merge, one CI run on the default branch, one deployment. The label
is a deliberate act of whoever owns the pull request, at its review point: `land.mjs` takes any labelled one, a bot's
(Dependabot's) included, and labels one itself only where the project opts in (next).

**Finished work nobody labelled (K129).** With `"adopt_reviewed": true` beside `batches`, a pass first labels `land`
on each open pull request that is green, opened by one of the profile's `trusted_actors`, reviewed at the commit it is
at now (`Review: <head sha> PASS` at the start of a body line) and untouched for 2 hours. A draft, a fork's, one with
auto-merge, or one labelled `hold`, `wip`, `land-blocked` or `land-conflict` is never taken. A push after the review
makes the line stale, so it waits for a new review. Put `hold` on one that waits for the owner's tap (O19) or that a
person took out of a batch.

**Enrolling.** A reviewed change to the project's `.harness/profile.json`: `"landing": { "batches": true }`, with
`pr_body_lines` when its pull-request checks require a body line (each batch body carries them). A project whose
checks read something a batch cannot carry (a review line naming the head commit) makes them accept a batch first,
or every batch goes red and splits down to single pull requests. `land.mjs` does nothing where the profile on the
default branch does not enroll.

**Screens (K134).** A batch that changes a screen gets one look, on the batch: whoever lands takes the pictures,
puts the `Look:` line in the batch's description, and takes a held change out of it (`screen-look.md`).

**A window.** `hands-land` in the control repository, dispatched by a host's clock at the project's windows (no
schedule, K109), or by a session that wants a batch now (`repo` input); every dispatch shares one concurrency group,
so two passes never overlap. One `land.mjs run` per enrolled repository:

1. A merged batch: each pull request it lists that is still at the commit the batch took gets "Landed in #B",
   loses `land` and is closed. One pushed after it was taken stays open and labelled; the next batch takes the rest.
   One a person reopened after the batch merged, still at that commit, is left alone and goes in no batch.
2. An open batch: running, it waits (`LAND: STUCK` and a failed run after `LAND_STUCK_HOURS`, default 6); green, it
   is left to auto-merge or its coordinator, and is STUCK too once green that long; conflicted with the default branch, it is closed and the same group
   goes again; red, it is closed with the failed checks named and split in halves, each half batched alone in the
   following windows (the queue rides in the batch body's `land-next` marker). A pull request red alone is labelled
   `land-blocked` and loses `land`: its owner fixes it and labels it again.
3. No open batch: the labelled pull requests (not drafts, not a fork's, based on the default branch) whose head's
   checks all passed, oldest first, at most 20, are merged into `land/<UTC yyyymmdd-hhmm>` cut from the default
   branch; a conflict is labelled `land-conflict` (one comment, recording the two commits; edited when it conflicts
   again) and left out. While neither its head nor the default branch has moved since, it waits without a try, so a
   window with nothing landable makes no branch. Then the batch pull request `Land: #a #b …` with auto-merge (squash).
   Every branch the tool named (`land/<yyyymmdd-hhmm>`) that heads no open pull request is deleted; a person's
   `land/…` branch is never touched.

A listed pull request is closed, not merged, so a closing keyword in its own body ("Closes #5") closes nothing: its
card closes the issue. Each listed title, quoted in the batch body and its commit messages, has a closing keyword
before a reference defused (`Fixes (ref) …`), so the batch closes nothing either. `land.mjs status --repo <r>` shows the queue, the open batch and the blocked; `run --dry`
prints a pass without writing. The App needs Contents, Pull requests, Issues and Workflows write and Checks and
Commit statuses read on the project; without them the token step fails and nothing is written. Its alert and log
are hands-report's, as for the other hands jobs.

## GitHub-hosted minutes (O13)

GitHub bills a private repository's hosted-runner jobs, each rounded up to a whole minute; public
repositories and self-hosted runners are not metered. Every kit workflow installed in a project
(`harness-*`) runs on `${{ vars.RUNNER || 'ubuntu-latest' }}`; with `RUNNER` set to a self-hosted
runner's label they use **no** hosted minutes. They stay safe on a self-hosted runner: privileged ones
check out only the default branch's `.harness/tools`, never PR code, with `persist-credentials: false`,
and `harness-audit`, which runs a PR's code, takes the self-hosted lane only for a PR from the same
repository (a fork's PR runs on `ubuntu-latest`). A public project never sets `RUNNER` (anyone could
queue `harness-scrub` jobs by commenting; A19, the audit fails it); hosted minutes are free there. The
short jobs (`harness-scrub`, `-guard`, `-audit`, `-inbox`, `-review`, `-rerun`, `-stale`, `-wake`) take the
chore lane first, `${{ vars.CHORE_RUNNER || vars.RUNNER || 'ubuntu-latest' }}`, with the profile's
`chore_runner` written in (K059, K063, `ci.md`). The control repository's `hands-*` jobs stay on
GitHub-hosted runners (the App key never moves to a general worker, K008). Estimates per month without a
self-hosted `RUNNER`, with N enrolled settings repositories and K repositories that pin the kit:

| Workflow | Where | Trigger | Jobs per run | Estimate |
|---|---|---|---|---|
| `hands-settings` | control repo | daily drift check (which also ticks the alerts and records on the Ops board any scheduled workflow here more than 36 h overdue); dispatch after a settings merge | 1, plus 2 when something drifts | ~30, plus ~3 per settings change |
| `hands-update` | control repo | weekly; dispatch | 2 + K | ~4.3 × (2 + K) |
| `hands-keep` | control repo | every 6 hours, only while a kit update PR is open or a repository keeps its auto-merge PRs (K098); dispatch, for one repository or all | 1, plus 1 when it updates a kit PR, asks, fails or turns off | ~2-4 per kit update; at most ~75 for a PR left open 3 days; ~120 while a repository opts in, plus ~1 per dispatch |
| `hands-report` | control repo | called by the three above | (counted above) | 0 extra |
| `hands-alerts` | control repo | dispatch only (no schedule, K124) | 1 | ~1 per dispatch |
| `hands-answer` | control repo | dispatch by the panel host, one per owner answer | 1 | ~1 per answer, plus the card's own scrub runs |
| `hands-explain` | control repo | dispatch by the panel host, one per Explain press; at most 3 requests a day per wake channel | 1 | ~1 per press, at most ~90 |
| `hands-land` | control repo | dispatch by a host's clock at landing windows (no schedule, K128), or by a session for one repository | 1 for every enrolled repository together, plus 1 when it writes or fails | ~1-2 per window: ~90-180 a month at three windows a day |
| `hands-start` | control repo | dispatch by an allowed caller, one per start of a workflow in `hands-start.json` (K105) | 1 | ~1 per start |
| `hands-check` | control repo | each PR push there; each merge to main | 1 | ~1 per PR push, ~1 per merge |
| `harness-audit` | each project | PR opened, pushed or reopened that touches the kit's, agents', workflow, decision or state files (K120); weekly | 1 | ~1 per such push + 4 (a fork's PR always hosted) |
| `harness-inbox` | each project | an issue labelled `inbox` or reopened | 1, only for a queued request | ~1 per request; 0 with a self-hosted lane |
| `harness-scrub` | each project | an issue, PR, comment or review posted or edited whose text may hold something to clean (K120) | 1, else skipped at no cost | one running and one waiting per repository (K059): a burst costs one or two runs; 0 with a self-hosted lane |
| `harness-rerun` | each project | a listed pull-request workflow failed on its first attempt (K075) | 1, only then | ~1 per such failure, a few a month; 0 with a self-hosted lane |
| `harness-guard` | each project | PR opened, pushed, reopened or edited | 1 | ~1 per PR push or edit (about 20 s); 0 with a self-hosted lane |
| `harness-stale` | each project | daily; dispatch | 1 | ~30; 0 with a self-hosted lane |
| `harness-review` | each project, installed only while switched on (K135) | a listed pull-request workflow finished green before the switch's end time (K120); on a private repository without a self-hosted runner, skipped unless `REVIEW_FEDERATION_RULE` and `REVIEW_UNTIL` are set (K060) | 1 | ~1 per finished workflow; 0 with a self-hosted lane. API calls are paid from the API credit (`review.md`) |
