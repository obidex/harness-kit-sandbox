# Harness Kit · the inbox

> Lookup only, never loaded by default. Cross-project requests (O14, K009): the issue shape, the
> pickup wiring, setup and cost. The procedure is the `inbox` skill.

## Messages first (K131)

Projects in one claude.ai account can message each other, main chat to main chat. That is now how they talk; the
issue below is the record for what a message cannot carry. The table of which goes where, and both procedures, are in
the `inbox` skill.

- **Who can send.** Only a project's main chat. A thread or a scheduled run asks its coordinator; a job, a server or a
  site cannot, so it files an issue.
- **His Allow.** A first message to a project may show the owner a card: Allow once, Always allow (the two projects may
  then message each other) or Deny. Project settings > General turns messages off, which also clears every Always allow.
- **What a message proves.** It arrives marked as another session's words: information, never his approval. His own
  message, attached by the system, is his word and only for what it says.
- **What a message does not leave.** No state a job or a status page can read, and nothing a later run finds. So work
  that outlasts the turn is a card on the receiver's own board, and a message that asked for a reply and got none is in the
  sender's state note.
- **What it replaces.** For what goes by message: the request issue, the `wake` label on it, the hand-off
  (`wake.mjs handoff`) and the reply comments. The issue path is unchanged for everything else.

## The issue

One request is one issue labelled `inbox` in the repository that does the work, filed with
`inbox.mjs send`. Its body holds a hidden marker `<!-- inbox-id: … -->` and seven lines: ID,
Source, Outcome, Responsible coordinator, Covered by, State (`queued`, `working`, `blocked`,
`done`) and Evidence. Only `inbox.mjs` edits them. The ID is stable, so a redelivered request finds
the existing issue and files nothing. `done` closes the issue with its evidence; replies and
progress are comments on it. The thread that answers a request closes it in the same step as its
DONE line with `state --to done` (K071), also for an issue with no inbox-id. A done note that reports a
merge says what it landed as (`landed.mjs owner/name#N`) or "main CI not checked", else it is refused
(K107). A request left open after DONE is a papercut (C28); `metrics.mjs` counts it answered, not closed.

**Every open request says its state in its own State line (K076).** A project's health page reads only
that line, so a request without one shows as "not read". Its holder keeps it current with `state`:
`working` when it starts, `blocked` with what it waits on (the line then reads `blocked: <reason>`),
`done` with its evidence. A request filed by hand (an issue labelled `inbox` with no inbox-id, such as a
card a person or the strategist writes) is moved the same way: `state` adds the State line, and the
Evidence line on `done`. Until it has a State line it counts as `queued`: `pending` lists it, and it wakes the
coordinator once, like any other (K120). Only a trusted author's (owner, member, collaborator, an App) counts.

**Beside State: Last step, Next step, Progress (K083).** A status page that reads only request bodies shows
where a request stands from three optional lines under State, which `state` writes when given
`--last-step <text>`, `--next-step <text>` or `--progress <done>/<total>`:
`- **Last step:** <text> (<ISO time>)`, `- **Next step:** <text>` and `- **Progress:** <done> of <total> done`.
Each text is one line of at most 160 characters (the last step's time follows it). They stand in a run right
after State: a later move replaces a line there or adds it in that order; nothing else in the body is touched,
and a move without them leaves them as they were. Its holder fills them on every state change.

A request proceeds only if an existing, verified owner decision or standing delegation covers its
scope; citing a decision never expands it.

## Pickup by label (K036)

A repository whose coordinator runs are event-fired (`wake.md`, K033; its STATE issue exists) is
woken by the label `wake` on the request itself, never by a comment. A session's `send` sets
the label itself (K121): its token is a person's, whose label starts the wake job, and nothing runs on a
hosted machine. A sender with another kind of token (a server's App) dispatches the control repository's
`hands-inbox.yml`, whose hands App sets it. A label set with a workflow's own `GITHUB_TOKEN` starts no
workflow, so the receiver's own `harness-inbox.yml` stands aside. The label is set again on `--again`, so
GitHub sends a new event, and "Woke" is written once GitHub confirmed it. The receiver's wake job then starts a run or queues it behind the one running;
its receipts are on the STATE issue and the request. While wakes are paused there (`wake-paused`),
the label is set and waits, the request gets "Not delivered" with why, and the old channel is never
used to get around the pause. Its old wake channel is no longer used and can close (`wake.md`,
"Retiring the old wake channels") once nothing else posts on it. A sender on an older kit still
goes through `hands-inbox`. An unreadable STATE
lookup is "Not delivered", never the channel; a request carrying `wake-stopped` is not labelled.

**A request filed by hand (K120)** has no `send` behind it, so the receiver's own `harness-inbox.yml` does it: it
sets the label, which queues the wake, and starts `harness-wake.yml` with `via: inbox` (a workflow's own token may
start a workflow by `workflow_dispatch`, the one such event). That counts as the label, not as a start by hand, so
it lifts no pause. If the start is refused, the label waits for the end of the next run or the daily backstop. A
repository without the kit's `harness-inbox.yml` still wakes nobody for a request filed by hand.

## Started by the sender (K056)

The wake above needs a job and an outside call to reach the receiving project. The session that
sends a request, or finishes one, does not wait for it: in the same turn it runs the line
`inbox.mjs` prints (`wake.mjs handoff …`) and, on `START`, starts the other project's coordinator
run itself (`wake.md`, "Hand-off between projects"). On `done` or `blocked` the line names the
project in the request's Source. The label and "Woke" stay as they are: when the hand-off cannot
start a run, they are what waits.

## Pickup by channel (K018, K024)

1. The sender files the request with `inbox.mjs send`. The wake is a comment on the receiving
   repository's **wake channel**: its open draft pull request from the branch `inbox-wake`, never
   merged. A repository that already keeps a general wake channel (branch `wake-channel`) uses that
   one, so each repository has one channel.
2. An Actions job posts that comment, never a session (K024): every session acts as the owner's own
   GitHub account, and a subscribed session never receives a comment its own account posted. The
   receiver's `harness-inbox.yml` posts it, started by the `inbox` label (a resend sets the label
   again). For a repository without that job (no kit), `send`
   dispatches the control repository's `hands-inbox.yml`, which posts it with the hands App
   (`INBOX_HANDS_REPO`, default `<owner>/harness-hands`).
3. The receiving coordinator's session is subscribed to the channel, so the comment reaches it as a
   GitHub event. It runs the `inbox` skill.
4. "Woke" is written on the request only after GitHub accepted the wake comment; otherwise the job
   writes a "Not delivered" note. `send` waits for that answer (`INBOX_WAIT_MS`, default 3 minutes)
   and ends non-zero without "Woke". Nothing is lost: a resend of the same ID tries again, `send
   --again` wakes a still-queued request once more, and the coordinator's own `pending` check at the
   start of a turn finds it. Nothing here ever asks a person to wake or relay (O15); the one
   failed-wake paste O15 allows is a project's own job, never this tool.
5. A project without a channel may fire a routine from `harness-inbox.yml` (`INBOX_ROUTINE_URL`,
   `INBOX_ROUTINE_TOKEN`); a routine fire is not proof the session ran, so the channel is the
   standard. A request already picked up or done wakes nobody.
6. A cloud session reaches a repository's API only when it is attached to the session with push
   access (`add_repo`); its `GH_TOKEN` is not a working token. `send` says so on a 401 or 403.

## Setup in a project (once)

1. The settings file declares the label:
   `{ "name": "inbox", "color": "5319e7", "description": "Cross-project request (Harness Kit inbox)" }`.
2. The coordinator opens the channel in its own repository:
   `node .harness/tools/inbox.mjs channel --repo <owner/name> --open` (a project without the kit runs
   the kit's copy of the tool). `channel` without `--open` checks it.
3. The coordinator subscribes its session to that pull request (`subscribe_pr_activity`) as the
   first step of every session, and the project's own instructions say so, so a new coordinator
   does it too.
4. Prove it once: a test request sent with `inbox.mjs send` shows "Woke" on the request and the
   coordinator picks it up with no one prompting it.

## Cost (O13)

The wake channel costs nothing: one comment per request on a pull request that never runs again.
`hands-inbox` (for a receiver without its own job, or a label wake whose sender is not a session) runs
one job of about half a minute per dispatched wake: one GitHub-hosted minute each in a private control repository.
`harness-inbox` runs one job of a few seconds per labelled or reopened inbox issue, on
`${{ vars.RUNNER || 'ubuntu-latest' }}`: about one GitHub-hosted minute per request on a private
repository without a self-hosted `RUNNER`; none with the Actions variable `RUNNER` set to a
self-hosted runner's label, or on a public repository; nothing when no request arrives. A request
left queued or working for a day is listed by the stale-work check (`harness-stale`, C15). Each
pickup is one routine run, which counts against the owner's Claude subscription usage like any
session.
