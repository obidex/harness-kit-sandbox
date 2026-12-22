# Decisions · one file each

> Lookup only, never loaded. K052 (owner 20 Nov 2026: "decisions written one file per decision so
> parallel threads stop conflicting"). The tool is `.harness/tools/decisions.mjs`; C17 is unchanged: a
> decision is append-only, superseded and never edited.

## Why

A register kept as one file gains every entry on its last lines, so two threads that each record a
decision always conflict, and every ready card runs at once (`bulk.md`).

## The shape

- **The log is closed.** The project's existing register (profile `canon.decisions`, for example
  `docs/DECISIONS.md`) keeps every entry it has, unchanged, and gains none. Nothing is moved or
  split, so no thread's open work conflicts with the switch.
- **A new decision is a new file**: `decisions/<ID>.md` beside the log (`docs/decisions/I091.md`).
  The ID is the next free number in the project's own series
  (`node .harness/tools/decisions.mjs next`). The file's first line names the ID in the project's
  usual entry shape (`## K051 · 2026-11-20 · STANDING — title`); the rest is the entry as before.
- **Superseding** is a new file that names the one it replaces. A written file is not edited. The tool
  writes it: `node .harness/tools/decisions.mjs new --supersedes <ID>` (K079); to answer an edit already in
  history, add `--commits <sha>,…`, and the audit's C17 reads the new decision as that edit's record.
- **References** stay as they were: other files cite the ID, never the path.

## Two threads, one number

The path is the number, so two threads that take the same number add the same file and git shows
the clash on the later pull request before anything merges. The later thread renames its file to
the next free number and corrects its own references; it never merges two texts. To make this rare,
a thread takes its number late: after its work is built, with the default branch fetched. `next` and `new` also
skip every number an open pull request adds or an open issue or pull request names (K122); where GitHub cannot be
read they say so and give this copy's next number.

## The check

Where the edit is made (K079): `node .harness/tools/precheck.mjs` holds this change in about a second (a
decision edited, the log losing lines, the register, a cap), and `--install` makes it the clone's pre-commit
hook; `harness-audit` runs it on every pull request that touches a decision, a state file or the kit (K120). A laptop session may also run it after each edit of a
decision file (a `PostToolUse` hook on Edit and Write in the project's own `.claude/settings.json`).

`node .harness/tools/decisions.mjs check` fails when a file is not named `<ID>.md`, when its first
line names another ID, when a number is used twice, or when the log gained an entry after the
switch (any log number at or above a file's). The audit's C17 runs the same check and flags a
decision file changed after it was written; the kit runs it on itself in `check-kit`.

## An entry appended to the closed log, and other edits in history

The project's rulebook points to the folder as well as the log. A thread that appends to the closed log
anyway is caught by the check and moves its entry into a file. When that move is word for word, the
audit proves it itself and C17 passes with no baseline line (K079). A move that changed anything on the
way is listed for C17 in the audit baseline (`commits`, with `why`), and C17 skips that commit only
(K067): an entry is matched on the full SHA it names, so a short one that names more than one commit
skips nothing.

A written decision file is never edited; the one exception is a change that only takes out what a rule
keeps out of files (a name, a host). Its commit is listed for C17 the same way, and the "never edited"
test skips that commit only (K073). Any other edit already in history is answered by a new decision
that names it and its commit (`new --supersedes <ID> --commits <sha>`, K079).
