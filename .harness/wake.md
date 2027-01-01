# Harness Kit · disposable, event-fired coordinators

> Lookup only, never loaded by default. K033: a project's coordinator runs only when an event calls
> for it, one fresh session at a time, under caps nobody resets. Tool: `tools/wake.mjs`; workflow:
> `templates/workflows/harness-wake.yml`. K056: a session that hands work to another project starts
> that project's run itself ("Hand-off between projects").
> K127: a project may start every run from inside instead, with no job and no held thread ("One start path").

Each run is short and fresh: it starts on an event, reads the state, acts, writes the state, and ends.

## How it works

1. **A wake is a label.** Anyone with triage access sets `wake` on an issue or pull request: a person,
   a job, or a run handing work to the next one. Never a comment. A label set with a workflow's own
   `GITHUB_TOKEN` starts no workflow and waits for the backstop; a job that must wake at once uses an
   App token.
2. **The job decides.** `harness-wake` runs `wake.mjs fire` on the event. It starts a run only when no
   run is on and no cap is reached; otherwise the label stays queued and nothing is lost.
3. **One run at a time.** Before firing, the job sets the claim label `coordinator-running` on the
   STATE issue; the run removes it as its very last step. A claim on any open issue counts, so
   replacing the STATE issue never makes room for a second run. The removal is an event: if any issue
   still carries `wake`, the job starts the next run (the first one under its caps). So is the run's
   "Run ended" comment (`wake.mjs ended`, K100), after which the job removes the claim itself. A claim
   older than 6 hours is a run that died; the next decision clears it.
   **A run spends its wake (K111).** When a run ends, the job takes `wake` off the issue that started
   it, with one note, unless the label was set again after the start or the run ended with
   `wake.mjs ended --keep <n>`. A start that never ran (failed or released, a label start no run took, a
   run that died without "Run ended") spends nothing. Setting a label already on gives no event: to
   wake an issue again, remove `wake` and set it. A run that finds its issue waiting on other work
   simply ends; the next run is never started for the same thing.
   A request filed by hand is labelled and started by the receiver's own `harness-inbox` job (`via: inbox`,
   K120, `inbox.md`), which counts as the label, never as a start by hand.
   **Run end names the next item (C32).** A run that leaves work the owner's current plan ranks, and no `wake`
   queued, ends with `wake.mjs ended --repo <repository> --next <n>` (its top planned open
   item; `12,15` names more, in order). That puts `wake` on each named open issue first (a `wake-stopped` one is
   skipped, never the STATE issue), then posts "Run ended" with a `<!-- wake-next [n] -->` mark, and the job
   starts the first named item that is queued and under its caps, ahead of older wakes (`via: next`). Such runs
   neither extend nor end a chain, so continuous work is not paused by the chain stop; it stays bounded by the
   daily cap a repository, the per-issue caps and the stop for good. The usage guard (`budget.mjs`, K118,
   `github-budget.md`) holds it near a limit: when GitHub's hourly budget is low only top items (Now, P0;
   `WAKE_TOP_LABELS`) are named, when it is used up none, and the queue waits for the reset. A run that has the
   status feed adds it (`--feed <status.json>` or `--feed-git <clone>`): its allowances and runners count too.
4. **The receipt.** Before firing, the job posts a receipt comment on the STATE issue; the caps count
   receipts, so no run starts uncounted. Then it fires the project's scheduled task (`/fire`) and posts
   the session link on the STATE issue and the woken issue. A failed fire is marked failed, releases
   the claim, says so on the issue and fails the job.
5. **The STATE issue.** One per repository, opened by the job as `github-actions[bot]` with the label
   `coordinator-state` and the marker `<!-- coordinator-state -->` (runs keep the marker line when they
   rewrite the body). Its body is the coordinator's volatile state (C17): each run reads it first and
   writes it last. Only an issue the job opened counts; closed, it is reopened. It holds no count and no
   lock: if it is lost, the job opens a new one and every cap still holds.
6. **State that cannot go stale (K042).** Everything volatile lives only in the STATE issue: Now, Next,
   what waits with its wake, what needs the owner, the last five results, and one line on the models
   its threads used since the last rewrite (O06, K066: `Models: <thread or card> <model>, …`). It is
   rewritten at the end of every coordinator run, with no PR. The repository's state file
   (`canon.state`, usually `docs/STATE.md`) keeps only slow facts (programme, live flags, endpoints,
   plans): no counts, "last updated" dates, commit SHAs, kit versions or "built since" lists (each is a
   pointer to its generated source or a query); its first line points to the STATE issue. A STATE issue
   opened by hand uses the same label. `stale.mjs report` adds one Ops board row (`state:<owner/name>`)
   when the issue was last written 48 hours or more ago while pull requests merged since, and turns it ✅
   once rewritten. Nothing goes to the owner.
7. **What the note asks of the owner (K082).** Owner asks live in one field, the heading `OWNER ASKS`,
   one item each:
   `- Do: <what he must do> · Why only you: <kind> — <why only he can> · Answer: <https link where he answers>`.
   `<kind>` is one of what the owner keeps (O01, O03): `money`, `sign-in`, `secret`, `account`,
   `his machine`, `setting`, `refused`; `design` and `decision` are still read in older notes but never go to him (K117). With none, the field holds `- None.` (an empty field
   is refused); a line shaped like an ask anywhere else is refused too. Everything else for him (what was
   checked, what an agent holds, what may reach him later) goes under `REMARKS`, which nothing counts.
   Write an item only after the checks before "needs you" (an agent may hold it, he may have approved
   it); a step that blocks no work is an item too. The headings `NEEDS OWNER`, `NEEDS YOU`, `OWNER WAITS`
   and `WAITING FOR YOU` are not used. Before writing the body, run
   `node .harness/tools/state-note.mjs check --file <the new body>` (`STATE-NOTE: OK <n> owner asks`; a
   `FAIL` line names the line and why; a line reporting a merge with no landing fails too, K107: add
   `landed.mjs owner/name#N`'s result or "main CI not checked"). A status page counts only these items
   (`state-note.mjs asks` prints them as JSON).

## Caps, and how everything ends

**Counts.**
- At most 48 runs per repository in any 24 hours, and 12 per issue: a loop-stopper set well above a
  full day of parallel work, never a throttle.
- Counts read the job's own receipt comments (and hand-offs', K056) from the whole repository, 30 days
  back. A cut-off listing fails closed. The job never edits its own comments, so an edited comment
  carrying a wake mark (`<!-- wake-`) counts as a run whatever it now says; comments of other jobs under
  the same bot account carry no wake mark and never count (K094).
- The Actions variable `WAKE_DAILY_CAP` may lower the cap, never raise it.

**Stops that hold until a person lifts them** (labels, so they never age out):

| Label | Set on | When | Lifted by |
| --- | --- | --- | --- |
| `wake-stopped` | an issue | It started 36 runs in 30 days, or 3 backstop runs in a row for the same work changed nothing. The job removes its `wake`, posts "needs a person" and turns one run red. | A person removing the label |
| `wake-paused` | the STATE issue | 3 failed starts in a row (an expired token, an outage); 8 runs in a row started only by hand-offs, with no outside wake between; or 3 backstop runs for a run that keeps dying. One red run. | A run started by hand (Actions → harness-wake → Run workflow) |
| `backstop-off` | the STATE issue | 3 empty backstop days in a row | The next run of any kind |

**Who lifts a stop.** Labels and receipts are protected only by rules: the owner's account, which
agents also act as, can remove a label, edit a comment or start the workflow by hand. No agent does any
of these to lift a stop (C12). Edited receipts still count. While wakes are paused, the backstop counts
empty days and then rests too.

**A capped wake** keeps its label and gets one note; a later run or the backstop picks it up once under
its cap.

**The daily backstop** never starts a run on an empty day, only for work a script can see: an issue
still labelled `wake`; a dead run's claim; C15 stale work other than draft pull requests.

## Hand-off between projects (K056)

News, answers and work the owner has just asked for go by message between the main chats and need no hand-off (K131,
`inbox.md` "Messages first"). What follows is for an `inbox` issue, and for a session whose project cannot send.

**Whoever finishes something another project waits on starts that project's coordinator run in the
same turn**: an inbox request sent, answered or blocked, a blocker closed, an action proven.

1. In the sending session, with the receiving repository attached (push access):
   `node .harness/tools/wake.mjs handoff --repo <receiving owner/name> [--issue <its item>] [--from <own owner/name>]`
   (`--dry` prints what it would do). `inbox.mjs` prints this line, filled in, after `send` and after
   `state --to done` or `blocked`.
2. The tool reads the receiver's claim, receipts and stops and takes the job's decision: one run at a
   time, the same caps, every stop. Obey its last line:
   - `HANDOFF: START <trig id> …`: claim set and receipt written on the receiver's STATE issue. Call
     `fire_trigger` once with that id and no text (a task that starts a new thread per run refuses added
     text; the run reads its queue from the repository). Never twice. If the call is refused or errors,
     run the command again with `--failed "<the error>"` (same `--issue`, within 30 minutes: it releases
     the claim, marks the start failed and leaves `wake` on the item), and try no other way (C14). A call
     that timed out or lost its connection may have started the run: release nothing; a claim with no
     run behind it clears as a dead run's.
   - `HANDOFF: QUEUED …`: no start now (a run is on, a cap, a stop, no task named). `wake` is on the
     item; the running run or the next start takes it.
   - `HANDOFF: NOTHING …`: nothing to start or queue. Go on.
3. The run so started is an ordinary run under the contract below; it removes the claim last.

**What the receiver provides.** `.github/wake.json` on its default branch, `{ "runTask": "trig_…" }`:
its coordinator-run scheduled task (Setup, step 1). Until it has one, the sender may name the task with
`--task <trig id>`; the receiver's file always wins. With neither, a hand-off only queues. A receiver
that starts every run by label (K057) also writes `"start": "label"` (K103): a hand-off then calls no
task, sets no claim and writes no receipt; it removes and sets `wake` again on the item and the
receiver's own job decides (a task the owner saved by hand refuses `fire_trigger`). It answers
`QUEUED`, or `NOTHING` with no open item named. A repository that lowered `WAKE_DAILY_CAP` writes the
same number as `"dailyCap"` (a session cannot read an Actions variable; the file can only lower the
cap). A STATE issue kept by hand is found by the label `coordinator-state`; with no STATE issue the
answer is `NOTHING`. `wake.mjs status` reads the same issue and says which (`stateBy`: `job` or `hand`;
K099).

**Counts and stops.** A hand-off receipt counts as a run in every cap, and its failed start as a failed
start, only when its author may write to the repository, read from GitHub, never from the comment
(K065): the owner counts; an organization member or collaborator counts only when the collaborator
permission endpoint gives write, maintain or admin (read once per author; a failed read stops the
decision, as a cut-off listing does). A hand-off sets no stop and lifts none, `backstop-off` included:
paused, stopped or capped, it queues. It is an outside wake, so it ends a chain of runs that only
started each other. No timer is added.

**Two starts at once (K064; enforced in `wake.mjs`).** A session is outside the job's queue, so after
its receipt the hand-off waits 10 seconds (the 8-second settle time plus 2) and reads the receipts again.
Each receipt names the newest receipt its writer read (`seen`). Between two hand-offs the earlier
receipt keeps the run. A job receipt the hand-off had read never makes it yield. Against one neither had read, the hand-off keeps the run if the job's
receipt came more than the settle time after its own; otherwise it yields: starts nothing, leaves the
claim, prints `QUEUED`. The job applies the same rule after writing its receipt and backs off when a
hand-off keeps the run (no claim touched, nothing started, a note on the STATE issue; the receipt still
counts). `wake.mjs started` judges by the same rule. Every start decision (read-back, back-off,
`--failed`, `started`) reads the STATE issue's own comments, which show a new comment at once (kit#98,
kit#102); the caps still count the whole repository. Reads that fail three times fail closed: the job
marks its receipt failed and starts nothing; the hand-off writes a fail mark naming its own receipt,
queues the item and leaves the claim (the next decision treats it as released while that receipt is
the newest start).

**Where the job's outside call is refused**, a queued label or released claim still starts the job, and
its failed starts add up to `wake-paused`; a hand-off then only queues until a person lifts the pause.

**Not for** events no session causes (a person's tap, a job without AI): those stay with the label.

## One start path (K127): the run task starts itself

**Why.** A GitHub job cannot start an in-project scheduled task; only a session can (`fire_trigger`). Start paths that
needed a long-lived thread holding a wake channel lost every start each time that thread was resolved or cut off, and
a label start needs a trigger the owner saves by hand. A run of an in-project task is itself a session, so it can start
the next run, and a task a session creates can carry its own clock.

**How.** One in-project scheduled task per project, named in `.github/wake.json` `runTask`, a new session at each run:

- **Its own clock:** every 3 hours (cron `m */3 * * *`, any minute). A clock start with nothing to do costs one short
  session (clone, one script, resolve), at most 8 a day.
- **The run before it** chains the next itself (`wake.mjs ended --chain`, below) when work is left.
- **Any other session** starts it by the hand-off (`wake.mjs handoff`, then `fire_trigger` on `runTask`), unchanged.

**The gate, the first step of every run:** `node .harness/tools/wake.mjs gate --repo <owner/name>
[--inbox-repos <owner/name>,…]`. Its last line:

| Line | When | The run |
| --- | --- | --- |
| `WAKE-GATE: START <why>` | an ask no run took yet: a start receipt (the job's, a hand-off's, a chain's) newer than the last run start and under 5 hours old (with no age limit when that run never ended); an open `wake` item (not `wake-stopped`) labelled after the last run start, kept by its end, or left by a run that never ended; a queued `inbox` request 30 minutes old that no run started after | goes on; the gate wrote "Run started" on the STATE issue, which spends the ask (of two gates at once the older record wins) |
| `WAKE-GATE: NOTHING <why>` | a run started under 2 hours ago and wrote no "Run ended" (it reads the queue, and its end chains the next); the daily cap; nothing asked | writes nothing anywhere, resolves its thread, ends |
| `WAKE-GATE: OFF <why>` | `wake-paused` is on | the same as NOTHING |
| `WAKE-GATE: FAILED <why>` (exit 1) | any read failed (a 403, an outage, a cut-off listing): never a quiet NOTHING | tells the coordinator in one line, resolves, ends |

A run start is the gate's "Run started" (the mark `started` writes) or the project's own first comment on the STATE
issue, named as `"startMark"` in `.github/wake.json` (the text it starts with); "Run ended" is `wake.mjs ended`'s mark.
Only comments by an account that may write count (K065). The windows fit the 3-hour clock: **live 120 minutes** (under
the clock, so a run that died never hides more than one clock start), **ask 300 minutes** (live plus one clock
period, so an ask written early in a run that hid one clock start is still seen at the next), and no age limit for an ask
written after the start of a run that never ended (it may have hidden a clock start), **inbox 30 minutes**. A `wake` item or a request is state, not
an ask, so it has no age limit: one run takes it, and it asks again only when it is woken again (K111's spent wake). A run
still going after 2 hours no longer counts as on, so a clock start may run beside it: keep runs short.

**The chain, the last step:** `node .harness/tools/wake.mjs ended --repo <owner/name> [--next <n>] [--keep <n>] --chain`
(or `ended` and then `wake.mjs next --repo <owner/name>`). It posts "Run ended" as before, then takes the job's own
decision on "Run ended" (K100, K111, K118) itself, with every cap and stop: the daily and per-issue caps, a stop for good,
the failed-start pause, and the chain stop for queue starts (a named next item neither extends nor ends a chain). The
chain stop counts only links of the last 24 hours after the last outside start: a gate start that no chain receipt
asked for (a clock start, a hand-off, a person's `wake`) marks its "Run started" so and breaks a chain, as an outside
wake does for the job; a `wake` set while a run is on is counted as a link, since it cannot be told from the run's own. It
chains a named next or kept item, a `wake` set while the run was on, or a start some session asked for while the run was
on (a hand-off the run's own gate turned away); a `wake` the run saw at its start and left is spent. A session sets no
stop: where the job would pause or stop an item, the chain only ends and the clock takes the rest. Its last line:

- `WAKE-NEXT: START <trig id> …`: a receipt is written (a hand-off receipt marked `chain`, counted in every cap) and
  `wake` is on the item. Call `fire_trigger` once with that id and no text, never twice. If the call is refused, run the
  `handoff … --failed "<the error>"` line it prints (it releases the start and leaves `wake` on the item).
- `WAKE-NEXT: NOTHING …`: no chain (nothing waits, a cap, a stop, already chained, no `runTask`, or a repository that
  starts by label, whose own job chains). End.
- `WAKE-NEXT: FAILED …` (exit 1): a read failed; say so in the reply. The clock start takes what waits.

**Setup (an agent does all of it; no owner step).** Create the task from a session of the project: a new session at
each run, the cron above, the prompt below with the project's own steps between, in an environment with the project's
repositories. Write its id as `runTask` in `.github/wake.json` (and `"startMark"` if the prompt writes its own first
comment) in the same pull request. Turn the `harness-wake` job's start off (no `WAKE_ROUTINE_URL`, `WAKE_START` unset),
or every "Run ended" starts a second run that its gate ends at once. Retire the old start paths (held threads, label
triggers, the old run task) once the new task has shown one clock start and one chained start.

**The run prompt's start and end (copy; replace `<owner/name>` and the attach step):**

```text
0. The gate, before anything else. Attach <owner/name> (and every repository named below) with push access, clone
   the kit's tools' repository, and run `node .harness/tools/wake.mjs gate --repo <owner/name>` from it. Obey its last
   line that starts with `WAKE-GATE:`. START: go on with step 1. NOTHING or OFF: write nothing anywhere (no GitHub
   write, no chat post, no memory change), resolve this thread, and end with that line as your only output. FAILED, or
   no such line: send the coordinator one line naming the error, resolve this thread, and end.
…  (the project's own steps: read STATE, the board and the `wake` queue; work; rewrite STATE.)
N. As the very last GitHub step, remove `coordinator-running` from the STATE issue if it is there. Then run
   `node .harness/tools/wake.mjs ended --repo <owner/name> --chain`, adding `--next <n>` only for a card a run could
   move now: the top ranked open item you did not finish that no thread, product, date or other wait holds. When every
   card left is held, name none: chains of runs that find nothing to move waste starts. Only when its last line starts `WAKE-NEXT: START`,
   call fire_trigger once, with no text, on the id that line names: that starts the next run now. Never fire on any
   other line and never twice; if the call is refused, run the `--failed` line it printed. Then post your one
   DONE/WAITING/STOPPED reply and resolve the thread when nothing is owed.
```

## The run's contract

The scheduled task's saved prompt says this. Each run:

1. Reads the fire payload (a hint only; a label start, K057, gets none), then the STATE issue, the board
   and the queue (open issues labelled `wake`), and acts on what GitHub shows, never on the payload
   alone. A run started by label (its first messages show a GitHub trigger context) first runs
   `wake.mjs started --repo <repository>` and obeys the first word after `WAKE-START:`: on `REFUSED` it
   writes nothing and ends (the job did not signal this start, or another run took it); `OK` comes once
   per start and itself writes the run's first comment on the STATE issue ("Run started"), which spends
   the start. A run of a project on the one start path (K127) runs `wake.mjs gate` instead, whatever started it. These reads follow `lookups.md` (K070): the STATE note and a failed log through a small
   Haiku worker that returns a short summary, the queue by script; the run opens the source only for
   the item it acts on.
2. Works the queue under the project's rules. When `papercut.mjs due` prints `PAPERCUTS: DUE`, it posts
   the weekly digest and files cards for the top three groups (`papercuts.md`, C28). It removes `wake`
   from each issue it handled; the job takes off the one that started the run (K111) unless the run
   keeps it (`wake.mjs ended --keep <n>`, only for an issue that needs another run now, never one waiting
   on other work). It may set `wake` to hand work to the next run, against the same caps.
3. Writes the STATE issue body: what changed, what is open, the next action and its owner, and the
   models its threads used (§6).
4. Removes `coordinator-running` from the STATE issue as its last GitHub step, then ends. A run that
   cannot finish writes why in STATE and still removes the claim. A run never opens a new issue only to
   get past the per-issue cap. A run whose label removal is refused (or that has no label tool) runs
   `wake.mjs ended --repo <repository>` instead (K100) and obeys `WAKE-END:`: it posts "Run ended" and
   the job (`issue_comment`) takes the claim off and starts the next queued wake. A "Run ended" counts
   only from an account that may write, and only for starts before it; until one is posted the claim
   holds for 6 hours.
   **A run with no thread tools** (no `send_later`, no `subscribe_pr_activity`: a scheduled or event-fired run may
   lack them) sets no reminder and does not look for one again: for each wait it writes the C22 record in STATE,
   named by the event that will start the next run, and ends. It never keeps itself alive with a sleep or a polling
   loop, and never sets `wake` on an item that only waits: that would start the same run again (K122).
   With work the owner's current plan ranks left and nothing queued, it ends with `wake.mjs ended --repo <repository> --next <n>`
   instead of removing the claim, so the next run starts at once on its top planned item (above). On the one start path it
   removes the claim, then ends with `wake.mjs ended … --chain` and fires on `WAKE-NEXT: START` itself (K127).

A run never changes its own scheduled task, the workflow or the caps; never sets `coordinator-running`
on any issue (only the job and `wake.mjs handoff` claim; with the label start, a claim set by anyone
else would start an uncounted run); never removes `wake-stopped`, `wake-paused` or `backstop-off`;
never edits the job's comments; never starts the workflow by hand; never touches a permission or secret.

## Setup in a project (once)

1. **The scheduled task** (an agent can do this). Create it with `create_new_session_on_fire` set, no
   schedule (it fires only through `/fire`), in an environment that has the project's repositories. Its
   prompt is the run's contract above plus the project's own first steps (repositories to attach, where
   the board is).
2. **The token** (owner step: created only in the web UI and shown once). In the task's Edit dialog,
   Trigger row, add **API** and click **Generate token**. Put the URL in the Actions variable
   `WAKE_ROUTINE_URL` and the token in the Actions secret `WAKE_ROUTINE_TOKEN`, in the project's
   repository. The token fires only this task.
3. **Prove it once.** Set `wake` on a test issue: it gets "Coordinator run started: <session link>",
   the run writes the STATE issue, and the claim leaves.

Until the variable is set, every `harness-wake` job is skipped.

## Start by label (K057): no token, no call outside GitHub

Set the Actions variable `WAKE_START` to `label`. The job decides, counts and posts its receipt as
before; its last step is the claim label `coordinator-running` on the STATE issue, and that label is the
start: the scheduled task has a GitHub trigger on it.

1. **The scheduled task** (an agent can do this in the owner's signed-in browser; tools cannot set a
   GitHub trigger). Edit dialog → Trigger → **GitHub event**, the project's repository, event
   **Issue: Labeled**, filtered to the label `coordinator-running` (and the STATE issue where the filter
   allows). Read the saved page back: the trigger line must say "Issue: Labeled". The Claude GitHub App
   must be installed on the repository. Turn the task's notifications off, or every run reaches the
   owner's phone.
2. **The switch.** Set `WAKE_START` to `label`; delete `WAKE_ROUTINE_URL` and `WAKE_ROUTINE_TOKEN`
   (nothing reads them). Add `"start": "label"` to `.github/wake.json` (K103).
3. **Prove it once.** Set `wake` on a test issue: the STATE issue gets the receipt, "Run signalled", then
   the run's own first comment; the run removes the claim last.

What differs from `/fire`:

- **No session link.** The job cannot see the run start; the proof is the run's first comment ("Run
  started").
- **A start that never comes** leaves the claim. A hand-off treats it as a dead run once the start window
  is over (K095): with no "Run started" 16 minutes after the receipt (`started` refuses after 15), it
  clears the claim and starts its own run. The job's own events still wait 6 hours. It is not a failed
  start, so it never brings the failed-start pause; the backstop's dying-run rule still holds (three
  backstop days for the same dead claim pause wakes). When receipts pile up with no "Run started",
  check the trigger. Only a label GitHub refused or did not confirm is a failed start the job sees.
- **A hand-off** (K056) sets the same claim, so it fires the label trigger too, and still starts its
  run with `fire_trigger`: `wake.mjs started` refuses a start whose newest receipt is a hand-off's, so
  the label-begun run ends at once and one hand-off is one working run. A hand-off that yielded to a job
  receipt it had not read started nothing, and a job receipt that backed off (K064) is passed over the
  same way.
- **The run needs GitHub write access** to run `started` (it writes "Run started"): in a cloud session,
  the repository attached with push access. Without it every label start is refused.
- **A label set by the job's own token does start the task**: GitHub starts no workflow for it but
  still tells the installed Apps (measured: 2 to 3 seconds).
- **A claim label is no way around the caps.** The trigger cannot tell who set the label, so any claim
  starts a session, but `wake.mjs started` passes only when the job's newest receipt is a start at most
  15 minutes old, the claim is on the STATE issue, and no run has taken that start (its "Run started";
  of two racing runs the older comment wins; only a comment from an account that may write counts,
  K065). One receipt is one working run, also when the claim is put back within the 15 minutes. A forged
  claim costs one session that ends in seconds and blocks runs like any claim until removed or 6 hours
  pass.
- **Check the trigger's event before believing a failed proof**: a task triggered on "Pull request:
  Opened" never starts on a label.

## Cost (O13)

- **GitHub minutes:** each wake label, claim release and backstop day is one job of a few seconds:
  about one GitHub-hosted minute on a private repository without a self-hosted `RUNNER`, none with one
  or on a public repository.
- **Claude usage:** each run is one Claude Code session on the owner's subscription: usage, never
  money, at most 48 a day per repository. Start by label adds no job and no session.
- **Rate limits:** `/fire` allows 30 fires an hour per task and 100 per account, far above the caps.

## Retiring the old wake channels

A project whose proof (Setup step 3) has held retires its old channel (the draft pull request
`inbox-wake` or `wake-channel`):

1. Senders set `wake` instead of commenting on it (inbox requests do this already, `inbox.md` "Pickup
   by label", K036); any other poster (a project's own jobs) moves to the label first.
2. Close the draft pull request.
3. The coordinator stops subscribing to it.

The inbox keeps its issues and states. A sender may set `wake` on a request beside the `inbox` label.
