# Harness Kit · the hands App in operation

> Lookup only, never loaded by default. How settings as code runs day to day (A14, K007, K008), the
> emergency stop, kit update PRs against a project's PR guards, and what each kit workflow costs in
> GitHub-hosted minutes (O13).

## When settings are applied

`hands-settings` in the control repository applies a project's `.github/harness-settings.json`:

1. **After a settings PR merges.** The session that merged it dispatches `hands-settings` on the
   control repository's `main` with `repo` set to the project (`workflow_dispatch`). This is the
   authorized trigger: only someone with write access to the control repository can start it, it
   runs the reviewed workflow at the pinned kit, and the key never leaves the `hands` environment.
   The session then reads the run's summary: `applied …` lines, then `read back, live settings
   match the file`.
2. **Once a day, a drift check.** One read-only job compares every enrolled repository with its
   file. A repository that matches gets no job; one that differs gets one apply job, which writes,
   reads the settings back and fails unless they match. A click in GitHub's settings is therefore
   undone within a day, and the hands log records it.

A settings PR that merges and is never dispatched is still applied by the next daily check.

## Before a settings change merges

Run `hands.mjs plan --repo <owner/name> --file .github/harness-settings.json` with a token that can
read the repository's administration settings, and quote its lines in the PR. A first enrollment
(a mirror) must plan nothing, or only the changes the PR names. Pruning (`prune`) stays off unless
the PR is about deleting: with it off, rulesets and labels the file does not name are never
touched, and a ruleset's bypass list the file leaves out is kept as it is.

A bypass actor must be one GitHub accepts on that repository. On a repository a personal account
owns, GitHub refuses the GitHub Actions integration (`Integration` 15368) with 422 "must be part of
the ruleset source or owner organization", and a refused write stops the rest of that repository's
apply (the writes after it wait for the next one). An apply that fails is an alert for that
repository alone; only its own green apply, or a check that finds it matching its file, closes it (K062).

## Environments (K108)

A file may name GitHub environments: `"environments": [{ "name": "main-secrets", "branches": ["main"] }]`.
Each one then exists, deploys from selected branches only, and holds exactly the branch policies it lists:
a policy added by hand is drift, removed by the next apply. A secret kept in such an environment reaches only
jobs that name it and run on a listed branch, never a pull request's or another branch's. The file never names
secrets: their values go in by the owner's own hand (O04). Reviewers and wait timers are left as they are.

## Emergency: pause, repair, agree, resume

Use this when the file is wrong and a live setting must change before a PR can merge (for example
a ruleset blocks every merge, including the fix).

1. **Pause.** In the control repository, set the Actions variable `HANDS_PAUSED` to the project
   (`owner/name`; several separated by commas; `*` for all): Settings → Secrets and variables →
   Actions → Variables. From then on the drift check skips it and an apply refuses it.
2. **Repair** the live setting by hand in the project's GitHub settings.
3. **Bring the file into agreement.** Export the live settings
   (`hands.mjs export --repo owner/name`), open a PR that makes `.github/harness-settings.json`
   match them, and merge it on its gates. `plan` must now say `matches its settings file`.
4. **Resume.** Remove the project from `HANDS_PAUSED`, dispatch `hands-settings` for it, and check
   the summary says it matches. Record the incident in the hands log issue.

Never resume before step 3: the next run would restore the broken setting.

## Kit update PRs and a project's own PR guards

A project whose CI requires a body line on PRs that touch `.github/**` or `.claude/**` (for example
`Tier-3: authorized by card #12`) would block every unattended kit update. It names the standing
authorization lines in its profile, `kit_updates.pr_body_lines` (at most 10, each at most 200
characters of letters, digits, space and `. , : ; # ( ) / _ ' -`, no leading space, no closing
keyword such as `closes #1`). `hands-update` reads `.harness/profile.json` from the project's
default branch before changing anything, with its own inline reader (so the lines work whatever kit
version the control repository pins), drops any line that fails with a warning in the run summary,
and appends the rest, each on its own line at column 1, to the update or rollback PR's body. If a
PR for that version is already open without them, it edits that PR's body, so the guard re-runs. The line is the project's standing
authorization: record the decision that grants it in the project, not in the kit.

## The control repository's own update

The control repository pins a kit version (`HANDS_KIT_VERSION`) and runs byte copies of that kit's
`templates/hands/` workflows. `hands-update` moves both in one PR (K053): the pinned kit's
`hands.mjs control-update` copies the target release's templates into `.github/workflows/`, removes
one that release dropped, and lists exactly what the PR stages; any other workflow there is the
repository's own and is never touched. Until 0.47.0 only the pin moved and the copies went stale
until a session copied them by hand. `hands-check` (`control-check`) now fails a copy that differs
from the pinned kit's template or is missing, so a control workflow changes only in the kit. A
Dependabot PR against a copy therefore fails its check by design: the pin moves in the kit's
templates, and the next update carries it.

## Kit update PRs keep themselves current

Under a strict required-checks rule a PR falls "behind" whenever its base branch moves, and GitHub's
auto-merge then waits forever. `hands-keep` (K012) brings every open kit update PR of the App's that
is behind up to date with GitHub's update-branch, through the App, so the project's checks run again
and auto-merge goes on; no session updates such a PR by hand. `hands-update` turns `hands-keep` on and
runs it once whenever it opens or finds a kit update PR; it then runs hourly and turns itself off
once none is open. A PR open longer than `HANDS_KEEP_HOURS` (the control repository's Actions
variable, default 72) is left to the stale-work check. Each update is a line in the hands log; a
refused update fails the run, one problem under the alert standard. A conflicted or draft PR is never
touched. The newest `hands-keep` run replaces an older one (`cancel-in-progress`), so a run stuck
before it starts never holds the later ones back. When `hands-update` opens a kit PR it closes every
other open kit PR of the App's in that repository as superseded, with a comment naming the new one,
and deletes its branch: one kit PR is open per project. It does so, and then turns auto-merge on,
whether it opened the PR now or found it open. A project whose settings file sets
`allow_auto_merge` to `false` chose that its threads merge kit PRs on their gates (O11): the run
passes and says so (K023). Once such a PR, or any kit PR auto-merge is not on for, passes every
required check (GitHub's "clean" or "unstable"), `hands-keep` files one inbox request in its repository
(ID `kit-update/merge-pr-<n>`) and wakes its coordinator (by label or the wake channel, as `inbox.mjs`
does), who merges it on its gates (K075): a kit update never waits a night for a person or a morning run.
Its token may write issues for that alone. One request per PR, never a second; the stale-work check still
lists the PR if it waits. A refusal in any
other case (the setting absent or `true`) fails the run naming that setting. `stale.mjs schedules` counts only runs that
finished and were not cancelled, so runs created and cancelled behind a stuck one still raise
"Scheduled run missed".

## A project's auto-merge PRs, kept the same way (K098)

A project opts in with `"keep": { "auto_merge": true }` in its `.github/harness-settings.json` (a reviewed
change; apply writes nothing for it). `hands-keep` then also looks at its open pull requests with auto-merge
on, oldest first, and brings **one** up to date at a time: while one is up to date with its required checks
running, or green with nothing else holding it (auto-merge is about to merge it), the others wait, since each
merge sends the rest behind again and every update reruns the checks. Then the oldest behind one is updated
through the App (`update-branch`, pinned to the head it saw), and the App's push starts its checks. Left
alone, and never holding the queue: a draft, a fork's PR, a Dependabot PR (its own bot rebases it, and an
update spoils that), a kit update PR (kept as above), a conflicted one and one whose required checks failed
(the base branch's required contexts; every check when none is required). The strict up-to-date rule stays.

**Failed only because it was behind (K109).** A project whose checks fail a branch for being behind (a gate that
skips the build on a stale head) would leave every PR whose checks ran while it was behind red, and so never kept
again. A red PR that is behind is read as stale when every failed required check began after its base gained a
commit the PR lacks (one more read, only for such a PR): it is kept like a green one, oldest first. A check that
failed on a head that was current at the time stays a real failure, its owner's to fix, so no PR is updated over and
over for a real failure: once updated, a new failure on the current head holds it. The base's commit times stand for when it moved only
under squash or rebase merges (the audit's squash-only rule); with merge commits a real failure can read as stale once
per such merge, and a base more than 250 commits ahead is never read as stale.
`HANDS_PAUSED` leaves a repository's PRs alone too. A head's check results are read with a token of their own
(`Checks: read` and `Commit statuses: read` on the App; the step may fail alone), so an App installation without
them fails only this part, with a line naming both permissions, and kit update PRs are kept as before.

**Kit first (K106).** In such a repository a kit update PR with auto-merge on goes before every other auto-merge
PR: in a run that updates it, or while it is in flight by the rule above (its required checks running, GitHub
still working out its state, or green with nothing else holding it), no other is updated, so no product PR merges
ahead of it and sends it behind again. A kit PR whose required checks failed, a green one something else holds (a
review), a conflicted or draft one, or one without auto-merge (its coordinator merges it, K075) holds nothing. A project that keeps its auto-merge PRs with a keeper of its own (one that moves on
its own merges, which GitHub's dropped schedules never stop) picks a kit update PR first and holds the others
while it runs; that keeper is the fallback when `hands-keep`'s hourly run does not come.

While any repository opts in, `hands-keep` stays on and runs hourly (only `hands-update` turns it on, so the
session that lands a repository's opt-in turns it on once: `PUT .../actions/workflows/hands-keep.yml/enable` on the
control repository, then a dispatch; a project opts in only once it pins this kit or later, since an older tool
refuses the key); a dispatch with the input `repo`
(owner/name) keeps that repository at once, which a project's merge keeper or a session sends after a merge
so the next PR moves within minutes. **The schedule is not the clock (K109).** GitHub ran the hourly schedule
of the control repository's jobs only once or twice a day for weeks (measured 26 Nov to 12 Dec 2026), and a
product's own GITHUB_TOKEN cannot start a workflow in another repository, so a keeper that waited on it held every
green PR for hours. The clock is a host's: a machine that already holds a login allowed to start the control
repository's workflows (it needs no new key) reads each opted-in repository's default branch every few minutes and,
when it moved and an auto-merge PR is open, dispatches `hands-keep` with `repo` for it, and once an hour while
any is open; the schedule stays as the backstop. A run for one repository never turns the workflow off. A routine
auto-merge update is a line in the job's log, not a report of its own; a refused one fails the run.

## Starting a listed workflow as the App (K105)

A repository can let a workflow run only when the hands App started it (its job checks `github.event.sender`), for a
step that must never start from the owner's account, which agents also act through. `hands-start` is that start: the
control repository's own `hands-start.json` (beside `HANDS_KIT_VERSION`, changed only by a reviewed pull request there)
lists each such workflow as an entry, `{"<entry>": {"repo": "<owner>/<name>", "workflow": "<file>.yml", "ref":
"<branch>", "inputs": {"<input>": "^<pattern>$"}}}`. A caller dispatches `hands-start` on main with the entry's name,
its input values as one JSON object and an id of its own, which the run's name carries (`hands-start <entry> <id>`), so
the caller finds its run and reads how it ended; what the started workflow then did is read where it ran. The token is
minted for the entry's one repository with Actions write only; an unknown entry, an input the entry does not name or a
value its pattern does not match whole starts nothing (`tools/start.mjs`). `hands-check` checks the list on every pull
request (`hands.mjs control-check`). Who may dispatch `hands-start` is who may write Actions in the control repository:
the binding to a person's intent (a press) lives with the caller, which names it in its own log. The App needs the
`Actions: write` permission for this; without it the token step fails and nothing starts.

## GitHub-hosted minutes (O13)

GitHub bills a private repository's hosted-runner jobs, each rounded up to a whole minute. Public
repositories and self-hosted runners are not metered. Every kit workflow installed in a project
(`harness-*`) runs on `${{ vars.RUNNER || 'ubuntu-latest' }}`, the convention projects already use
for their own CI: with the project's Actions variable `RUNNER` set to a self-hosted runner's label,
these jobs use **no** GitHub-hosted minutes; without it they run on `ubuntu-latest` and cost what
the table says. Every such job stays safe on a self-hosted runner: the privileged ones check out
only the default branch's `.harness/tools`, never PR code, with `persist-credentials: false`, and
`harness-audit`, which runs a PR's own code, takes the self-hosted lane only for a PR from the same
repository (a fork's PR, or one whose fork was deleted, runs on `ubuntu-latest`). On a public
repository anyone can queue `harness-scrub` jobs on a self-hosted runner by posting comments, so a
public project never sets `RUNNER` (A19; the audit fails it); hosted minutes are free there. The short
jobs (`harness-scrub`, `-guard`, `-audit`, `-inbox`, `-review`, `-rerun`, `-stale`, `-wake`) take the chore lane
first: `${{ vars.CHORE_RUNNER || vars.RUNNER || 'ubuntu-latest' }}`, so a job of seconds never waits
behind a test of minutes (K059, `ci.md`); the profile's `chore_runner` is written into that lane when
the kit installs its workflows, with the variable overriding it (K063); a public project sets none (A19). The control
repository's `hands-*` jobs stay on GitHub-hosted runners (the App key never moves to a general
worker, K008). Estimates per month without a self-hosted `RUNNER`, with N enrolled settings
repositories and K repositories that pin the kit:

| Workflow | Where | Trigger | Jobs per run | Estimate |
|---|---|---|---|---|
| `hands-settings` | control repo | daily drift check (which also ticks the alerts and records on the Ops board any scheduled workflow here more than 36 h overdue); dispatch after a settings merge | 1, plus 2 when something drifts | ~30, plus ~3 per settings change |
| `hands-update` | control repo | weekly; dispatch | 2 + K | ~4.3 × (2 + K) |
| `hands-keep` | control repo | hourly, only while a kit update PR is open or a repository keeps its auto-merge PRs (K098); dispatch, for one repository or all | 1, plus 1 when it updates a kit PR, asks, fails or turns off | ~2-4 per kit update; at most ~75 for a PR left open 3 days; ~720 while a repository opts in, plus ~1 per dispatch |
| `hands-report` | control repo | called by the three above | (counted above) | 0 extra |
| `hands-alerts` | control repo | dispatch; hourly 08:00-22:00 Damascus only with `ALERTS_TICK=on` | 1 | ~1 per dispatch; ~450 with the tick on |
| `hands-answer` | control repo | dispatch by the panel host, one per owner answer | 1 | ~1 per answer, plus the card's own scrub runs for the answer and wake comments |
| `hands-explain` | control repo | dispatch by the panel host, one per Explain press; at most 3 requests a day per wake channel | 1 | ~1 per press, at most ~90 |
| `hands-start` | control repo | dispatch by a caller allowed to start it (a host's own login), one per start of a workflow listed in `hands-start.json` (K105) | 1 | ~1 per start |
| `hands-check` | control repo | each PR push there; each merge to main | 1 | ~1 per PR push, ~1 per merge |
| `harness-audit` | each project | PR opened, pushed, reopened or edited; weekly | 1 | ~1 per PR event + 4 (a fork's PR always hosted) |
| `harness-inbox` | each project | an issue labelled `inbox` or reopened | 1, only for a queued request | ~1 per request; 0 with a self-hosted `RUNNER` |
| `harness-scrub` | each project | every issue, PR, comment and review posted or edited | 1 | at most one running and one waiting per repository (K059): a burst of events costs one or two runs, each sweeping every body since the last green run; before 0.53.0 it was ~1 per event (~700+ a month on one measured project); 0 with a self-hosted lane |
| `harness-rerun` | each project | a listed pull-request workflow failed on its first attempt (K075) | 1, only then; none for a run that passed | ~1 per such failure, a few a month; 0 with a self-hosted lane |
| `harness-guard` | each project | PR opened, pushed, reopened or edited (a title or body edit re-runs it) | 1 | ~1 per PR push or edit (about 20 s); 0 with a self-hosted `RUNNER` |
| `harness-stale` | each project | daily; dispatch | 1 | ~30 (one short job a day); 0 with a self-hosted `RUNNER` |
| `harness-review` | each project | a listed pull-request workflow finished green; on a private repository without a self-hosted runner, skipped unless the variables `REVIEW_FEDERATION_RULE` and `REVIEW_UNTIL` are set (K060) | 1 | ~1 per finished workflow (up to 3 while it waits for other checks); 0 with a self-hosted `RUNNER`. The API calls are paid from the API credit (`review.md`) |

Before 0.6.0, `hands-settings` ran hourly with one job per enrolled repository:
24 × 30 × (2 + N) minutes, which is 2,880 with N = 2 and 4,320 with N = 4.
