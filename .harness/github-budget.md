# GitHub's hourly budget and the usage guard (K118)

> Lookup, never loaded. Tool: `tools/budget.mjs`. Why: on 22 Dec 2026 the owner's account used its whole hour
> (18:38-19:00 UTC); every write of every project's AI sessions was refused for about 20 minutes.

## Whose budget a call spends

- **The account's own: one budget for all its tokens.** Personal tokens, OAuth tokens and GitHub App *user*
  tokens of one account share it: every AI session (each thread, run and subagent of every project), Codex, and
  `gh` on a laptop. A second app acting as the same person adds no room.
- **Their own budgets:** a workflow's `GITHUB_TOKEN` (1,000 an hour per repository), each GitHub App
  *installation* (5,000 an hour and up: the hands App, the VPS App), GraphQL (its own points), search (30 a minute).
- **Free:** `GET /rate_limit`; a conditional read GitHub answers `304`; `git fetch`/`clone` (git, not the API).
- **Secondary limits, for the account:** at most 100 requests at once, 900 points a minute, 80 writes a minute and
  500 an hour. A refusal says so (403 or 429, often with `retry-after`): wait as it asks; never hammer it.

## What the kit does

- `lib.mjs` `ghCall` (and its exact copy in `inbox.mjs`): a read with a token keeps each answer's ETag and asks
  again with `If-None-Match`; GitHub's `304` costs nothing and the kept answer stands (`HARNESS_GH_CACHE`, default
  the temp folder outside Actions; `off`). A read the secondary limit refuses waits (at most `HARNESS_GH_WAIT_S`,
  60 s) inside its three tries; a write is still sent once; a used-up hour is never retried and one line names
  when it comes back.
- `wake.mjs` reads its 30-day comment ledger from the start of the day, so the address holds all day and the pages
  GitHub has not changed come back free.
- `budget.mjs check` is the usage guard: GitHub's budget for this session's account and the status feed's
  allowances (minutes, the host's builds, the weekly AI allowance, disk) and runners. Last line
  `USAGE-GUARD: OK|LOW|OUT`, exit 0, 3 or 4 (LOW is 0 with `--top`). `--feed-git <clone of the feed's repository>`
  reads the feed by `git fetch` (free); `--alert <owner/repo> --app <app>` keeps one `feed-alert` issue open
  while the budget is LOW or OUT, so the Control Center shows it (the VPS cannot read this budget).

## What a session does

1. Before bulk work (paging history, a sweep over many issues or runs, a swarm of subagents) run
   `node .harness/tools/budget.mjs check --need <calls>`; give each subagent a call budget in its brief and one
   shared folder for what it reads, so no two agents read the same pages.
2. **LOW:** only top items start (the board's Now, P0); the rest stay queued. **OUT:** start nothing new; finish
   the current step and end; the next run starts after the reset it names.
3. Never `gh run watch` (it asks every 3 seconds: about 2,400 requests an hour per watcher). Wait on CI with the
   pull request's own events (`subscribe_pr_activity`) or one reminder at the expected finish (C25).
4. Read files with `git fetch`/`git show`, not the contents API; ask for one page, not every page, when the
   newest is enough.
5. In a cloud session Node's fetch needs `NODE_USE_ENV_PROXY=1` to reach GitHub through the session's proxy.
   `inbox.mjs`, `ask.mjs` and `decisions.mjs next` set it for themselves (K122); prefix the other tools with it.
