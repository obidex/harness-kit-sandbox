# Owner pull-ins · count every time the owner is pulled in, and why

<!-- runbook -->

> Lookup only, never loaded. C19, K113. The always-loaded rule is one sentence in C19; this is how it works.
> A pull-in is any moment work needed the owner: a `WAITING FOR YOU`, a question, a paste, a sign-in, a
> question in a chat. Each one is logged the turn it happens, with its cause and the fix that stops the next
> one, so his target (about one a week) is a number a status page can show.

**Where entries go.** One private issue per project, labelled `owner-pulls`, whose body the tool keeps: a count
line (`<!-- owner-pulls-count: week=N prev=M owed=K -->`), the top causes, and the latest entries. The profile's
`owner_pulls` (`owner/name#N`) names it; unset, it is the repository's own open issue labelled `owner-pulls`,
which the first entry opens. A public repository is refused: an entry describes the project's own work. A session
working in a public repository (the kit itself) logs to its project's private log with `--to`. A project that
works in several repositories may log in any of them: the status page adds them up by project.

**What an entry holds.** The date (today, or `--at` for one logged late), the cause, one line of why, the fix,
and the thread. Entries are comments with the marker `<!-- owner-pull -->`; nobody edits them.

## The causes

| Cause | Whose | Means |
|---|---|---|
| `money` | his own | spending: his one decision (O03) |
| `sign-in` | his own | his password or a code (owner-steps.md §3) |
| `secret` | his own | a secret only he holds |
| `account` | his own | a new account |
| `machine` | his own | a physical step on his own machine |
| `design` | avoidable | a design pick put to him; agents take their recommendation (O03, K117) |
| `decision` | avoidable | a call that was not his to make (technical, operational) |
| `confirm` | avoidable | asked to check or confirm what a session could detect (O02) |
| `setting` | avoidable | a setting an agent could have changed, or prepared to his last tap |
| `refused` | avoidable | a safety refusal sent the step to him (C14) |
| `relay` | avoidable | asked to pass something between sessions (O15) |
| `other` | avoidable | none of these: say what in the why |

## The fix

- `<kind> <https link>`, kind `test`, `rule`, `skill`, `tool` or `redesign`: the change that stops the next one,
  as high as is worth it (the `correct` skill's order). The link is its PR, release or file.
- `owed <https link>`: the card that will make it, when it is not made yet. When it lands:
  `node .harness/tools/owner-pulls.mjs fixed --entry <the entry's comment link> --fix "<kind> <link>"`.
- `none`: only for his own causes. An avoidable cause always names a fix or the card that owes one; the tool
  refuses `none` for it.

His own causes still count toward the week: a priced money choice he makes is a pull-in, and a fix that brings it
to him prepared (one tap) or removes it is still worth naming.

## Logging one (any thread, the same turn)

1. Right after the card, the message or the paste goes to him:
   `node .harness/tools/owner-pulls.mjs log --cause <cause> --why "<what he was asked, one line>" --fix "<fix>" --by "<thread or card>"`.
   Check: it prints `owner-pulls: logged <link>`; the log's count line went up by one.
2. When the tool refuses (exit 1) or GitHub does not take it (exit 3), put the printed entry in the closing
   note's `Found:` line instead, where that note is private (never a public issue or PR). Exit 2 is a bad entry or usage: fix it and log again.
   Check: the note's `Found:` line carries the entry.
3. One ask is one entry, however many messages it took. A batch of several steps in one `WAITING FOR YOU`
   (O02) is one entry per step he must take.
   Check: the log's count line went up by the number of steps he was asked for.

| If | Do |
|---|---|
| `REFUSED --fix none is only for his own causes` | Name the fix made, or file the card that will make it and log `owed <its link>`. |
| `NOT LOGGED: … is public` | Log to the project's private log with `--to owner/name#N`. |
| `NOT LOGGED` with a GitHub error | Put the printed entry in the closing note's `Found:` line (a private note only); the next thread logs it with `--at`. |
| An owed fix landed | `owner-pulls.mjs fixed --entry <the entry's comment link> --fix "<kind> <link>"`. |

## The count

`node .harness/tools/owner-pulls.mjs count --repo owner/name [--repo …] [--days 7] [--json]` reads each
repository's log, read only: entries in the last 7 whole days (today included) and the 7 before, avoidable ones,
by cause (top first), fixes made, owed and none, owed over all time. A repository with no log says `no log`,
never zero; one that cannot be read is `?`. It also counts the comments in the window with a line opening
`WAITING FOR YOU`: a cross-check only (a decision card in a chat leaves none on GitHub), so a number far above
the log's says entries are being missed.

A status page runs `count --json` once a day and shows the week against `target_per_week` (1).

## What does not change

What may go to him and how (O01, O02, O17, owner-steps.md), his approvals (O05), spending (O13).
