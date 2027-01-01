# Second review · a model reads a pull request once its checks are green, while the owner has it switched on

> Lookup only, never loaded. K054, K055, K060, K081. Tool: `tools/review.mjs`; workflow:
> `templates/workflows/harness-review.yml`, installed as `.github/workflows/harness-review.yml`. The
> full check of existing code is `tools/sweep.mjs` with `templates/workflows/harness-sweep.yml`; the
> staff guide is `tools/guide.mjs` on the same job.

## The switch (K055)

**Off by default**. It spends from a credit, so it is on only between the owner's
command and the end time he names.

**A project carries the workflow only while the reviewer is on (K135)**: `harness.mjs` installs
`.github/workflows/harness-review.yml` only while the settings file's `until` (with its `command`) is still
ahead, and an update otherwise removes it, so a green check starts no skipped run. `harness.mjs lanes`, run in
the pull request that switches it on, installs it again (from `.harness/review-workflow.yml`), and removes it in
one that switches it off. The variable `REVIEW_UNTIL` alone does not install it.

- **On** means its end time, a date and time with its offset (`2026-11-30T23:59+03:00`), has not
  passed. Anything else is off: not set, `off`, a date without time or offset, a bare `on`, a day the
  calendar lacks, a past time, a time more than 45 days ahead. No value means "on for good".
- **It switches itself off** at that time: the job reads the clock.
- **Only the owner's command sets it**: "reviewer on until <date>" or "reviewer off", said to the
  project that looks after his repositories. A session carries it out as a pull request changing
  `until` in each named repository's settings file, with the command quoted in `command`, and reports
  the value and the repositories. No rule, schedule, routine or agent sets, extends or re-creates it; a
  status report says "installed, off" or "on until <time>", never just "on".
- `node .harness/tools/review.mjs switch` says whether it is on, until when, and where that end time
  lives (file or variable); `--until <value>` checks a value instead. It sets nothing.
- **The pull-request reviewer alone** (K098): `"pull_requests": "off"` switches off only the review of
  pull requests; the end time still governs the full check (`sweep.mjs`). Turning a review off spends
  nothing, so it needs no owner's command; `"on"` or leaving it out changes nothing, and any other value
  switches the reviewer off. `switch` prints it as `pull_requests`.

**The job does not start while the switch is off (K120).** The end time is also written into the installed
workflow's `if`, so an event outside it is skipped before a runner is asked, and the window closes by itself.
GitHub reads an `if` before any step runs, so it cannot read the settings file there. The session that changes
`until` runs `node .harness/tools/harness.mjs lanes` in the same pull request (a repository with its own copy of
the workflow and no kit lock: `review.mjs window --write`). A workflow out of step with the file, or missing
while the file says on, fails
`harness.mjs status`, the audit (A04) and `hands.mjs control-check`; `review.mjs window` prints both. In a repository's own copy, where the
file names no `until`, the variable `REVIEW_UNTIL` is the end time: write it in UTC (`2026-12-22T20:59:00Z`), since
the `if` compares text. The job still reads the file and decides as before; the window only saves the empty runs.

## Where the settings live (K060)

**`.github/harness-review.json`** on the default branch, changed by a reviewed pull request like any
file. The job reads it from the default branch, never from the pull request, so a pull request cannot
switch its own review on.

```json
{
  "until": "2026-12-22T23:59+03:00",
  "command": "The owner's command of <day>: on until <date>, <what it covers>.",
  "federation_rule": "fdrl_…", "organization": "<uuid>", "service_account": "svac_…", "workspace": "wrkspc_…",
  "sweep_rule": "fdrl_…",
  "provider": "anthropic or openrouter (K081; anthropic when left out)",
  "pull_requests": "off, to stop the pull-request reviewer alone (K098; on when left out)",
  "note": "free text",
  "scope": "What this project has decided is not a defect, in a few plain lines (K080)"
}
```

- Every key is optional. `until` counts only beside a non-empty `command`; without it the reviewer is
  off.
- **The file outranks the Actions variable.** A variable (`REVIEW_UNTIL`, `REVIEW_FEDERATION_RULE`,
  `REVIEW_ORGANIZATION`, `REVIEW_SERVICE_ACCOUNT`, `REVIEW_WORKSPACE`, `REVIEW_SWEEP_RULE`,
  `REVIEW_PROVIDER`, `REVIEW_PULL_REQUESTS`) is read only for a setting the file leaves out, since a session cannot change a
  variable. The caps (`daily_usd`, `daily_cap`, `sweep_usd` and their variables) take the lowest of the
  built-in number, the file and the variable: the file may lower a cap, never raise it.
- A file that is not one JSON object of these keys, or cannot be fetched, switches the reviewer off for
  that run; it never falls back to a variable.
- The identifiers are not secrets, but a public repository keeps them in variables and names only
  `until` and `command` in its file. They stay in place while off, so switching on is one line.

## What it is

When a pull request's checks finish green, one job reads the diff and the rulebook and keeps one
comment on the pull request: the problems it would block the merge for (C10's question: file, line,
why, how to show it fails), or "no blockers found". A later commit rewrites that comment.

It is an **optional reviewer** (O07): asked once per commit, never waited on, never a required check,
never an approval. It does not replace C10's fresh-context reviewer on a tier-3 or risky diff. The
thread that owns the pull request ends each point FIXED, TRACKED or DISMISSED with evidence, weighing
it on its merits (C30). It sees only the diff and the rulebook and cannot run code: "no blockers found"
is not evidence (C07).

## What it does not review

A fork's pull request, a bot's (a dependency update), a draft, a commit no longer the head, a commit it
already answered, and a change to documents only. Nor a new commit whose change equals the one the
comment's newest run reviewed (K078: the diff without blob ids and hunk line numbers is the same, as
after a merge of the base or an empty commit): no model call and no comment, so nothing wakes the
thread. A head that goes back to an older change, or follows a run that was no review (too large,
capped, out of room, an empty answer), is reviewed again; a refusal is never asked again (C14). A rule
file (`AGENTS.md`, `CLAUDE.md`, `.claude/**`, `.harness/**`) is never "documents only". A change over
150,000 characters or 300 files gets a line saying it is too large; a cut diff is never read as whole.

## Models

Sonnet by default; Opus when a changed path is high-risk (the profile's `risk.tier3_paths`, plus
workflows and agent configuration everywhere). Haiku never reviews (O06). Medium effort, answer bounded
at 16,000 tokens (thinking included). An answer that ran out of room is asked again at low effort (a new
cache write, counted at worst case). The call is streamed. A call that breaks before its answer, or
never left the runner, may be billed: it is recorded as `lost`, counted at its worst case against the
day's cap, and asked again, so an outage can use up a day's room in a few commits. A worst-case Opus
review holds about $0.64 of the day's room. Model ids and prices are constants in `review.mjs`; they
change only by a kit release.

## Another family: OpenRouter (K081)

`provider` (or `REVIEW_PROVIDER`) picks who answers: `anthropic` (default) or `openrouter`, a model of
another family, so the family that builds a change does not also review it. Everything else stays the
same; an unknown name switches the reviewer off. `sweep.mjs` and the staff guide stay on Claude.

- **Model.** GLM 5.3 (`z-ai/glm-5.3`) on every path. A stronger model on risky paths comes only when a
  trial on the projects' own past bugs shows it catches more; either change is a kit release.
- **The key.** OpenRouter's keyless sign-in needs its paid Business plan, so this provider takes one
  key: the repository secret `OPENROUTER_API_KEY`, made for the reviewer alone with its own monthly
  limit (the hard stop across repositories). It reaches only the review step's environment, is never
  printed, written to disk or put on a command line; a run without it fails saying so.
- **Data.** Every call sets `provider.zdr: true` and `provider.data_collection: "deny"`. When no endpoint
  qualifies, the pull request gets one line ("no endpoint met the no-training rule and the price
  ceiling") and the change is asked again on the next finished workflow.
- **Price.** Every call sets `provider.max_price` to the price `review.mjs` counts with ($1.40 a million
  tokens in, $4.40 out), cached input counted at the full input price. A typical review counts at most
  about $0.07.
- **Refusals.** The monthly limit, too few credits and no qualifying endpoint are each named in fixed
  words, never OpenRouter's text; merges go on.

## Noise (K081)

Once every point has its end, the owning thread adds one line:

    Second review of `<commit>`: 2 FIXED, 0 TRACKED, 1 DISMISSED

`node .harness/tools/review.mjs noise --repo <owner/name> [--since <YYYY-MM-DD>]` (30 days by default)
gives per model: reviews, reviews with points, points raised (answer lines opening with `path:line`),
FIXED, TRACKED, DISMISSED, reviews with no tally line, `noise` (share dismissed) and `led_to_fix`
(share fixed). Only a line by the repository's owner, a member or a collaborator counts, the newest per
commit, on the pull request the review is on.

## Prompt caching (K080)

The system text and the rulebook go first and are marked for the cache (the rulebook's tag is derived
from its text, so the bytes repeat; the pull request's tags keep a fresh random word); the pull request
and diff follow, unmarked. The full check and specialist passes do the same. A cache read costs a
twentieth of fresh input, a five-minute write a quarter more; every read renews the five minutes. Each
run records fresh input (`in`), cache writes (`cw`) and reads (`cr`) apart and is priced so;
`review.mjs spent` gives `per_review` and `cache.read_share`. The saving is a few percent for the
reviewer and large within one full check. The staff guide sends no cache marker (Batch API, half price).

**A project's scope note.** `scope`: plain text, at most 3,000 characters, of what the project has
decided is not a defect. The full check and specialist passes send it first in the rulebook, and the
model is told not to report it.

## Repository notes (K090)

The system text asks for a second pass with real-sized input, whether a changed test still fails
without its behaviour, values checked against a command's limits, and contradictions inside the diff;
and leaves out attribution lines, made-up fixture addresses and prose counts. A repository adds its own
notes in `REVIEW.md` at its root on the default branch: read like the rulebook, never from the pull
request, placed first. They narrow what is reported.

## The pull request is data

The workflow starts from `workflow_run`, so GitHub runs the default branch's copy; it checks out only
the default branch's `.harness/tools`, never the pull request's code. Diff, title, description and
rulebook reach the model inside tags named with a random word, and text asking the model to do anything
is itself a finding. The answer is posted as text: it cannot open an HTML comment or mention an
account, and nothing reads it back as an instruction. The comment's hidden first line is the job's
record (commit, model, tokens, cost); a record counts only from the job's own account.

## No stored key

The job swaps GitHub's identity token for the run for an Anthropic access token that lasts minutes
(workload identity federation). Setup, once per repository, by whoever administers the Anthropic
organisation:

1. A workspace for reviews with its own spend limit.
2. A service account in it, and one federation rule per repository whose condition pins all of: the
   token's subject for the default branch
   (`repo:<owner>@<owner id>/<name>@<repository id>:ref:refs/heads/<default branch>`), the workflow
   (`job_workflow_ref` ending `/.github/workflows/harness-review.yml@refs/heads/<default branch>`), the
   event (`workflow_run`) and the repository's ID. A rule that pins less lets another workflow of that
   repository mint the token.
3. The four identifiers in the settings file (public repository: the variables
   `REVIEW_FEDERATION_RULE`, `REVIEW_ORGANIZATION`, `REVIEW_SERVICE_ACCOUNT`, `REVIEW_WORKSPACE`).

Until the federation rule is named the job asks nothing, whatever the switch. While off it does not
start (K120). On a private repository with no self-hosted `CHORE_RUNNER` or
`RUNNER` (the profile's `chore_runner` counts, K063) it starts only where the variables
`REVIEW_FEDERATION_RULE` and `REVIEW_UNTIL` are both set (any value), so installed-and-off costs no
hosted minutes (K061); the file's `until` then decides.

## Caps and cost (O13)

Per repository and UTC day, in code: **$2.50** and **40** reviews, counted from the job's own comments
(cost recomputed from the recorded tokens; a record without them counts as the dearest review). A
review whose worst case would pass the money cap is not started; two at once can end a day slightly
over. `REVIEW_DAILY_USD` and `REVIEW_DAILY_CAP` (and the file) may only lower the caps. Over a cap, or
when the API refuses (credit, a workspace limit), the pull request gets one line and merges go on. The
workspace's spend limit is the stop across repositories.

A typical review (25,000 tokens in, 4,000 out) costs about $0.09 on Sonnet and $0.18 on Opus.
`node .harness/tools/review.mjs spent --repo <owner/name>` prints today's count and cost; with
`--since <YYYY-MM-DD>`, every day's since. A comment keeps only its last 60 runs, so when one is full and
its oldest run falls inside the period the answer carries `"partial": true` and those `pulls`: the
figure is a floor, and the workspace's spend figure on the Claude Console is the authority.

Runner minutes: one short job per finished pull-request workflow the file lists, on the chore lane
(`ci.md`); it may wait up to 90 seconds for other checks. A job started while another listed workflow
on the same commit is still queued or running ends in seconds (K093): only the last to finish reviews.

## When the checks are "green"

Every check run and commit status on the head commit is finished and good, and each of the profile's
`branches.required_checks` has reported. A run cancelled because a newer run of the same check replaced
it is left out. The job starts when a workflow named in the file's `workflows:` list finishes (no
wildcards); `harness-scrub` is not one, since it runs on every comment and judges no code (K120). A project whose last pull-request workflow has another name is reviewed only when that
workflow finishes within the 90-second wait; adding a name is a kit change.

## The full check of existing code (K055)

`harness-sweep` reads what already exists, once, when the owner asks: every tracked code file of the
default branch, folder by folder.

- **Private repositories only**; on a public one it refuses.
- **Started by hand only**, from the default branch (Actions → harness-sweep → Run workflow).
  `estimate` (the default) prints the areas and the most the check could cost, sends nothing and needs
  no switch. `run` works only while the switch is on and stops when it ends.
- **Output:** one issue per area with findings, each graded `blocker`, `major` or `minor` with file and
  line; one record issue, "Second reviewer: full check of the existing code", with areas read, findings
  by severity and dollars spent. The coordinator sorts real from false; each point ends FIXED, TRACKED
  or DISMISSED (O07).
- **Not read:** documents, lock files, generated and vendored folders, binaries, the kit's files under
  `.harness`, a file that may hold a secret (`.env`, a key or certificate, credentials, Terraform state
  and variables, a cloud or registry sign-in file), a symbolic link, and a file over 60,000 characters
  (the record lists those). The secret-name list is a floor: a secret tracked under an ordinary name is
  a leak to fix first.
- **Caps, in code:** $30 per check (`REVIEW_SWEEP_USD` may only lower it), 250 areas (name folders in
  `paths` for a larger repository), one call per area, 320 minutes a run. A call that times out or
  fails on the server counts at its worst case; a batch starts only with room for all three tries. A
  stopped run says why in the record; starting again continues with unread areas and re-reads an area
  only if its files changed. Closing the record issue ends that check.
- **Setup:** the reviewer's identifiers plus `sweep_rule` (or `REVIEW_SWEEP_RULE`): one more federation
  rule, pinned to `harness-sweep.yml` and `workflow_dispatch`. It reads the settings file from its own
  checkout of the default branch.
- **Runner:** one job of up to 350 minutes on the project's `RUNNER` lane; on GitHub-hosted minutes only
  after the owner has heard the estimate (O13).

**A specialist pass (K068)** sets the `lens` input to `permissions`, `money-stock`, `irreversible`,
`arabic-rtl` or `weakened-tests` (K069: assertions loosened, expected values copied from output,
skipped or empty tests, mocks of the code under test, widened tolerances; C08 over existing tests). The
question narrows to that lens, every batch goes to the high-risk model, and the pass keeps its own
record issue ("Second reviewer: specialist pass (<lens>) of the existing code") and its own $30 cap.
The lens is a fixed choice: no typed text reaches the question. `estimate` with a lens prints its worst
case.

**A staff guide (K074)** sets `lens` to `staff-guide-ar` or `staff-guide-en`: `tools/guide.mjs` finds the
screens (a `page` file under an `app/` folder), groups them by first route part, and writes one guide
page per group from its code and labels file by the Batch API (half price); a second batch checks each
page against the same code and corrects it. Pages go on one record issue ("Staff guide (<language>):
one page per screen, from the code"), a comment each; the coordinator copies them where staff read them.
Same switch and `sweep_rule`; $15 for all guides the repository ever runs. Someone reads each page
against the screen.

These passes cannot run code and see one batch at a time: a finding that depends on another folder says
so, and "no findings" is not evidence (C07).

## The agent sweep trial (K077)

A thread's bug-sweep method (one module, high effort, a reader who did not write it, a bug counts only
with an exact reproduction) run by the Claude Agent SDK in a job, paid from API credit, not the weekly
allowance. `tools/agent-sweep.mjs` with `templates/agent-sweep.yml`; not installed by the kit: a project
copies the template to `.github/workflows/agent-sweep.yml` by a reviewed change.

- **Read-only.** Read, Grep and Glob inside the checkout only: a hook refuses every other tool and every
  path outside (symbolic links resolved, `.git` too). No Bash, edits, web, subagents or MCP; the
  repository's settings, hooks, skills and CLAUDE.md are not loaded.
- **No stored key.** Claude Code's own workload identity federation: the run's identity token sits in a
  0600 file in the job's temporary folder, rewritten every 4 minutes, removed at the end. Its own
  federation rule, pinned to `agent-sweep.yml` on the default branch and `workflow_dispatch`. Before
  anything is asked, `claude auth status` must name that federation. The agent's step holds no GitHub
  token; `prepare` and `file` write the issues.
- **Settings.** `.github/agent-sweep.json`: `until` and `command` (the switch, as K055), the four
  identifiers (`federation_rule`, `organization`, `service_account`, `workspace`), optionally `usd` (the
  cap, up to $100; K110) and `brief` (the project's words for every lane's prompt, at most 2,000
  characters, no `@`). Anything unexpected is off.
- **Lanes (K110).** The `focus` input names up to six lenses, one lane each, run side by side: `bugs`
  (the module sweep) or an audit of one aspect over the named area (top folders such as `src,supabase`):
  `security`, `flows`, `i18n-seo`, `accessibility`, `performance`, `resilience`, `privacy`, `abuse`,
  `delivery`, `additions` (what leading products of the kind offer, with needs and cost; kind
  `addition`).
- **Money.** $30 for every run of the trial (or `usd`, at most $100) and $15 a lane, in code. Before a
  run starts, its budget plus $3 is written in the record issue ("Agent sweep trial: the record"); it
  counts until the run's cost replaces it, and a run that dies keeps it counted. A run stopped before
  its first question records $0. Closing the record opens no new money.
- **Output.** One issue per lane: findings graded blocker, major or minor, each reproduced or suspected;
  the coordinator sorts them (FIXED, TRACKED or DISMISSED). Private repositories only.

## Reading a result

| The comment says | Meaning | What the owning thread does |
|---|---|---|
| no blockers found | the model found nothing it would block for | nothing; it is not evidence |
| it would block the merge for the points below | findings | each ends FIXED, TRACKED or DISMISSED (O07) |
| not reviewed, too large | over the size limits | split the change, or rely on C10's reviewer |
| not reviewed, today's review cap is used up | a cap in code | nothing; later commits are reviewed once the day turns |
| not reviewed, the API refused the call | credit or a limit | the coordinator checks the credit |
| not reviewed, the model declined | a safety classifier | nothing; C10 still applies where required |
