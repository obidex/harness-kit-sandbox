# Harness Kit · CI speed: chores apart, one chore run per burst, checks scaled to the change

> Lookup only, never loaded. K059. A chore of seconds never waits behind a test of minutes, a burst of
> comments costs one run, and a change is checked as much as it can matter, with a full run every night
> as the net. Nothing here removes or weakens a required check.

## 1. Two lanes: chores apart from tests

Every short kit job (`harness-scrub`, `-guard`, `-audit`, `-inbox`, `-review`, `-rerun`, `-stale`, `-wake`) runs
on `${{ vars.CHORE_RUNNER || vars.RUNNER || 'ubuntu-latest' }}`. The long `harness-sweep` stays on
`RUNNER`. With no lane set nothing changes.

**Where the lane is set (K063): the profile, a reviewed change.** GitHub picks a job's runner before any
step runs, so the kit writes the setting in when it installs its workflows. `.harness/profile.json`
`"chore_runner": "chores"` installs every chore job as
`${{ (vars.CHORE_RUNNER || 'chores') || vars.RUNNER || 'ubuntu-latest' }}`: the file decides, and the
Actions variable `CHORE_RUNNER`, when set, overrides it. To change it, edit the profile and run
`node .harness/tools/harness.mjs lanes` in the same pull request (it rewrites the kit workflows and the
lock); `harness.mjs status` and the audit (A04) fail while the two disagree, and every kit update or
rollback writes the profile's lane by itself. Before rolling back below 0.56.0 (its schema refuses the
key), remove `chore_runner` and run `lanes` first; that puts the templates back byte for byte. No
settings page and no owner step.

To open the lane on a self-hosted machine (a root step for the machine's own project): register one
more runner process for the repository with **only** the chore label, so it takes nothing else and the
test runners never take a chore:

```sh
./config.sh --url https://github.com/<owner>/<repo> --token <registration token> \
  --name <host>-chores --no-default-labels --labels chores --unattended
```

then set `chore_runner` to `chores` and run `harness.mjs lanes`, in a pull request. Check the machine's
disk first (each job is a sparse checkout and one Node script, but work folders and logs grow). If the
chore runner is offline, chores wait, including the checks of a pull request that removes
`chore_runner`; the quick way back is the variable, set to the test runner's label. A public repository
sets no lane, in the profile or a variable (A19: anyone could queue jobs by commenting); hosted minutes
are free there. A private repository with no self-hosted runner runs chores on hosted minutes; §2 cuts
that count most.

## 2. One chore run per burst

**Only a text that may hold something to clean starts the job (K120).** `harness-scrub`'s `if` looks for the few
words every pattern of `scrub.mjs` needs (`GATE`, made from `HINTS`), in the event's own body; any other event is
skipped before a runner is asked, and a skipped job costs nothing. The gate is wider than the patterns, never
narrower: the tool itself does nothing on a text the gate would skip, so a new pattern outside the gate fails
`test-scrub`. A text left dirty because its run failed is swept by the next run that starts (within a day); the
weekly audit (O09) reports what is left.

`harness-scrub` has one concurrency group for the repository's issues and comments (on the job, so a skipped event never enters it): at most one run
going and one waiting, and GitHub drops the older waiting run when a newer one arrives. A pull request's
own events (opened, edited, a review) keep one group per pull request, so a comment never leaves a
cancelled scrub check on its head. Each run cleans its own event's body, then sweeps every issue, pull
request, comment and review comment updated since the newest earlier green run (less 5 minutes; at most
the last day), and the reviews of the pull requests among them (`scrub.mjs sweep`); a dropped run's body
is cleaned by its replacement. Only a green run of the current workflow file counts, so the first run
after a kit update sweeps the last day. A listing over 3,000 items, or any error but a read-only or
missing body, fails the run so the next sweeps again; GitHub hiccups are tried three times first
(`lib.mjs` `ghCall`, K075). A pull request's own run is that pull request's check: once its own body is
clean, a failing sweep is a warning and the check stays green (such a run never anchors the window); the
next run from an issue or comment fails when its sweep fails. A fork's or Dependabot's pull-request
event has a read-only token, keeps its own group and sweeps nothing. `harness-audit` and `harness-guard`
keep one run per pull request (`cancel-in-progress`).

**`harness-audit` starts only for a change it reads (K120)**: `.harness/**`, `CLAUDE.md`, `AGENTS.md`, `.claude/**`,
`.github/**`, and the decision and state files its `precheck` step holds (`**/decisions/**`, `**/DECISIONS.md`,
`**/STATE.md`); never for an edited title or body, which it does not read. The weekly run reads everything. So it
**must never be a required check**: GitHub reports nothing for a workflow its paths left out, and the pull request
would wait for ever. `hands.mjs validate` and the audit (A11) refuse a ruleset or profile that requires a check
only a path-bound workflow makes.

## 3. Checks scaled to the change, with a full run every night

A project's own CI stays its own; the kit gives the rule (`.harness/tools/scope.mjs`, tested) and this
pattern. The required check is the last job, `ci-ok`, which always runs and passes only when every job
it needs passed, or, on a light run, was skipped. No required check is removed.

- **light**: every changed path is a document (Markdown, or a named notice file such as `LICENSE` or
  `README.txt`; never another `.txt` or `.rst`) outside the paths a build or test may read
  (`ci_scope.full` in the profile; by default `src/`, `app/`, `pages/`, `content/`, `public/`, `lib/`,
  `supabase/`, `packages/`, and every test, fixture and test-data folder). A documentation site found in
  the checkout (MkDocs, Docusaurus, Sphinx, VitePress: `docs/` and `blog/`; Jekyll or mdBook: every
  Markdown file) makes its pages full; an unknown site goes in `ci_scope.full`. Runs the secret scan, the
  guards (the kit's workflows, always) and the project's lint.
- **full**: anything else; every push to the default branch; the nightly run; a run by hand; any doubt
  (an unreadable or empty diff). `tier3=true` when a path is high-risk (C09; the profile's
  `risk.tier3_paths` and agent configuration), which a project uses to start its reviewers.
- The scope tool and the gate run from the base branch, so a pull request cannot make itself light; one
  that changes the profile or a workflow is itself full.
- A workflow with no `schedule` never runs light: the nightly full run is the net, and the scope tool
  reads the calling workflow to make sure it exists.

```yaml
name: ci
on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: '17 1 * * *'        # the nightly full run on the default branch
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
jobs:
  scope:
    runs-on: ${{ vars.RUNNER || 'ubuntu-latest' }}
    timeout-minutes: 3
    outputs:
      level: ${{ steps.s.outputs.level }}
      tier3: ${{ steps.s.outputs.tier3 }}
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - name: The rule comes from the base branch, never from the pull request it judges
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.pull_request.base.sha || github.sha }}
          path: base
          sparse-checkout: .harness/tools
          persist-credentials: false
      - id: s
        run: node base/.harness/tools/scope.mjs decide
  lint:
    needs: scope
    runs-on: ${{ vars.RUNNER || 'ubuntu-latest' }}
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - run: npm ci && npm run lint
  test:
    needs: scope
    if: needs.scope.outputs.level == 'full'
    runs-on: ${{ vars.RUNNER || 'ubuntu-latest' }}
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 22
          cache: npm
      - run: npm ci && npm test -- --shard=${{ matrix.shard }}/3
  ci-ok:
    needs: [scope, lint, test]
    if: always()
    runs-on: ${{ vars.CHORE_RUNNER || vars.RUNNER || 'ubuntu-latest' }}
    timeout-minutes: 3
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.pull_request.base.sha || github.sha }}
          sparse-checkout: .harness/tools
          persist-credentials: false
      - env:
          RESULTS: ${{ toJSON(needs) }}
          LEVEL: ${{ needs.scope.outputs.level }}
        run: node .harness/tools/scope.mjs gate
```

`ci-ok` must need every job of the workflow directly: a job left out of its `needs` could fail unseen.

Make `ci-ok` the required check (in `.github/harness-settings.json`) in the same settings change that
drops the old per-job checks, so the gate is never open in between. A failed nightly run is a red
default branch (C13): only fix PRs until it is green. GitHub stops a public repository's schedules after
60 days without activity; the stale check's missed-run rows (`stale.mjs schedules`) notice it.

## 4. Split the long test job

Split a long test job into parts that run side by side: the runner's own sharding (`--shard=i/n` in
Vitest, Jest and Playwright) or one job per suite (unit, database, browser). Parts run in parallel only
with a free runner process for each; on a single runner they save nothing but a clearer failure. Add
runner processes for the test lane (same labels as its `RUNNER`) where the machine has processors and
memory to spare, checking the machine first.

Keep caches between runs: `setup-node`'s `cache: npm` on GitHub-hosted runners; on a self-hosted runner
the npm cache and Playwright's browsers already stay in the runner user's home, so do not wipe them.

## 5. The finish line (per project, at the level of a bulk-work day)

A chore finishes within 2 minutes of its event; a test run starts within 5 minutes; a documents-only
change is checked in under 3 minutes; the nightly full run is green; no required check was removed; the
month's GitHub-hosted minutes stay inside the plan's allowance (the billing page; O13).

## 6. Repeats and wakes (K078)

Two meters, never added: runner minutes (`metrics.md` §4) and wakes (the allowance: a thread or a
reviewer started). Plain CI spends only the first.

- **An unchanged revision going through the same checks again wakes nobody.** An agent is woken for a
  new failure it can act on, a changed revision that needs review, or a decision; never because the same
  change was tested again (a merge of the base, a re-run, an edited title). The second reviewer keys its
  review to the change, not the commit (`review.md`).
- **Investigate the cause of avoidable hours before copying a fix.** A cancelled run that never got a
  runner costs nothing; a passing repeat of 20 minutes costs a lot. Runs per change is a hint, not a
  trigger.
- **No run of the default branch is cancelled half-way by the next merge.** Cancel in progress only for
  pull requests (`cancel-in-progress: ${{ github.event_name == 'pull_request' }}`): a newer merge waits,
  an overtaken waiting one is dropped before it starts, and the merge commit that runs reports (C13).
- **Without the "must be up to date" rule, do not bring a pull request up to date** except to clear a
  conflict GitHub reports; each merge of the base is a full run of every check.

**The standard: content is tested once (K126).** Four parts, $0, no merge queue (a personal account has none):

1. **No "must be up to date" rule.** Required checks stay required; `strict_required_status_checks_policy` is
   `false`, so a pull request merges on its own green checks. `hands.mjs validate` refuses it `true` on the
   default branch.
2. **The default branch batches.** Its full suite runs in one concurrency group with `cancel-in-progress: false`:
   merges during a run collapse into one waiting run of the newest tree (GitHub keeps only the newest waiting
   run). A merge commit whose own run was dropped is confirmed (C13) by the next run of the default branch that holds
   it. A red default branch gets a fix-forward or a revert.
3. **A superseded pull request run cancels itself**: a group per pull request (or ref), `cancel-in-progress: true`.
   A project may let a run started by an edit wait instead of cancelling.
4. **Unchanged content is never tested again**: the default branch skips a tree its pull request already passed
   green (`ci-repeats` counts such a run as `same`).

Waste (`metrics.md` §4) shows whether it holds: under 15% of runner time a day.

## 7. Records a check compares against (K104)

Some checks compare a file's bytes with a record written beside the code, such as an issue that shows
the reviewed code and its hash. Such a record is written once, when filed.

- **A later change files a new record.** A script builds it from the files themselves (the code block,
  the hash line, nothing else the check reads), and the check runs on it as filed, before any pull
  request names it. A failing record is left; one more may be filed, and a second failure is STOPPED
  (C14). The record never stands in for review: the changed code gets its tier's review again on the new
  head. The old record gets one comment pointing to the new one.
- **The pull request that names the record is replaced, not edited.** A new pull request names the new
  record; the old one is closed with a pointer. The line naming the record is never edited after the PR
  opens.
- **No agent edits the body of a record the check reads**, and no job, bot or tool makes that edit for
  one. A refused edit stays refused (C14); a new record is a new act, not a repeat of it. A refusal on
  this route (filing, commenting) is its own stop, reported, never retried.

## 8. The check times a screen reads (K130)

`tools/ci-stats.mjs` writes one file a day, `ci-stats.json` on the branch `data/ci-stats`: how long the check a pull
request waits for takes, which step is the longest, and how long it waits for a machine. To switch it on, copy
`templates/ci-stats.yml` to `.github/workflows/ci-stats.yml`, put a released kit commit in it, and add
`.github/ci-stats.json`: `{ "until": "2027-03-31", "workflow": "ci.yml", "days": 7, "max_calls": 250 }`. The end date is
at most 190 days ahead; after it the workflow switches itself off. One run costs about one request for each run of the
check in the window. Try it first without `--post`: it prints the file and writes nothing.

| Field (schema 1) | What it is |
|---|---|
| `generated_at`, `window` | when it was made, and the days it covers; a reader calls it stale after 36 hours |
| `partial`, `errors` | true when something could not be read, and what |
| `headlines` | plain sentences, the most useful first |
| `ci.runs` | every run of the check created in the window, cancelled ones too |
| `ci.end_to_end.full` | minutes from a pull request's run being made to its last job ending, green at its first try: `n`, `p50_min`, `p90_min`, `max_min` |
| `ci.queue.ci` | minutes a job waited for a machine, same four |
| `ci.per_merge` | merged pull requests, and the mean check runs and cancelled runs of those opened in the window that had any |
| `ci.steps` | the longest steps that passed, `p50_s` and `p90_s` in seconds |
| `runners` | the machines this check ran on, with its own jobs and hours; no busy share, since a machine does other work too |

What a project does not measure is left out, never written as zero. Waste has its own meter (`metrics.md` §4). A project
that writes its own file keeps these names and may add `tests`, `waste` and `hourly`. **A host that builds every pushed
branch** (a preview service) would build the data branch each day: switch builds off for `data/ci-stats` there first.

## 9. Retiring something, and checks that run nothing (K135)

**The pull request that retires a target** (a site, a host, a service, an app, a data store) **adds its entry to
the project's `.harness/retired.json`** and takes out what still checks or runs against it:

```json
[ { "pattern": "old\\.example\\.org", "what": "the old site", "since": "2026-12-01", "decision": "D012",
    "except": ["tests/redirects.test.mjs"] } ]
```

`tools/retired.mjs check`, a step of `harness-guard`, then fails any pull request whose workflows, CI lists
(`.github/**`), profile, verify checks, `package.json`, test or check scripts, or a file one of those names,
still match the pattern. Documents, `docs/`, decisions and the changelog are never read; `except` names a file
that must keep the name, such as a test that the old address redirects. No entry, no failure.

The daily "Stale work" issue also lists active workflows whose runs of the last 14 days were all skipped, or
that have never run: fix the trigger or condition, or remove the workflow.

**What runs before a pull request** (`precheck.mjs --run`): the profile's lint, build and test commands, and the
`verify` checks the change touches. A project whose CI's required check runs one of those commands whole, on
every pull request, may declare it (`"ci_runs": ["test"]` in the profile): precheck then leaves it to CI and
prints that it did (C31). Nothing declared, everything runs.
