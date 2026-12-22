# Harness Kit · alerts

> Lookup only, never loaded by default. The owner's one notification standard (O10, K010, K037): the
> kinds, the group, the rules, each sender's wiring, who runs the clock, setup and cost. Tool:
> `tools/notify.mjs`; every rule below is enforced there and tested (`tools/test-notify.mjs`).

## Kinds: what a sender reports (K037)

Senders name a **kind**, never a channel. The owner's group gets only `needs_you` (after 24 h),
`outage` (at once) and the weekly brief (K048); everything technical goes to the Ops board. `problem`
(below) is the older form, kept until every sender uses a kind.

| Kind | Command | Where | What the owner sees |
|---|---|---|---|
| `needs_you` | `needs_you --key --what --step --where --when [--minutes] [--link]` | "Needs you", loud by day, **after 24 h** (`ALERTS_NEEDS_HOLD_HOURS`, K048) | the owner's five lines (below). Until then it waits for the brief. Several due together go as **one** message, each step numbered; it turns `✅ Sorted: …` when the last is sorted |
| `outage` | `outage --key --system <Website, ERP> [--who]` | "Needs you", always loud | `⚠️ Website is down since 11:05` / `Who: Platform` / `Do: nothing` / `When: now`. Resolve edits the same message to `✅ Website was down 12 min. Fixed.` / `Do: nothing` (silent; never a second message). Also a 🛑 row on the Ops board |
| `good_news` | `good_news --text [--key]` (a host's file store only) | none: kept | `🎉 ERP: the purchase orders screen is live. Staff can use it now.` waits for the brief, never sent alone. One key is kept once |
| `brief` | `brief [--stores] [--dry-run] [--now]` | "Summary", Saturday 10:00 Damascus (`ALERTS_BRIEF_DAY`, `ALERTS_BRIEF_HOUR`) | `🗓 Weekly brief · 14 Nov`, at most 3 `🎉` lines (newest since the last brief), then `Needs you:` with each open step not already sent alone (`1) <what> Do: <step> (<place>)`) or `Nothing needs you.` No status, counts or links. Skipped in a week with nothing to say; needs a file store among `--stores`. Run it on every tick: it acts only in its hour |
| `summary` | | | retired (K048): posts nothing |
| `ops` | `ops --key --text [--link] [--system] [--who]` | the Ops board only | nothing: one comment per problem and per resolve, the board's row ⚠️ then ✅ |

- **The owner's format (K038).** Every owner-facing message is at most five lines, plain words:
  ```
  🛑 <what's wrong, in business words>
  Who: you | Platform | ERP | website
  Do: <the exact action, or "nothing">
  Where: <the exact place, e.g. "ERP chat">
  When: <now | today | this week>
  ```
  An emoji and what happened, then only `Who:`, `Do:`, `Where:`, `When:` in that order, `Do:` always. A
  message whose Who is not him goes to the Ops board, never his group. No repository or issue numbers
  outside a quoted paste, no run ids, no "alert 2 of 3", no thresholds, no instruction meant for an
  agent. `formatProblems` and `plainProblems` enforce it on every kind before sending, and the template
  test runs every template through both. Several alerts at once are one message: at most three steps
  (O02), most urgent then oldest, each place with its own link; the rest follow once those are sorted or
  an hour has passed.
- **Replies to the owner in chat and threads** keep the same five parts, one short line each, **without**
  the labels: start with the topic and end with the status word (DONE, WAITING FOR YOU, WAITING ON,
  STOPPED). Only the bot's messages carry the labels.
- **Stale work is the agents' backlog, never his** (K038). `stale.mjs` keeps its list in the "Stale work"
  issue and, with `ALERTS_OPS_BOARD`, a row per item on the Ops board; it sends nothing to Telegram and
  closes a problem an earlier kit sent with `resolve --quiet`. Missed scheduled runs likewise.
- **The Ops board** is one issue in the repository `ALERTS_OPS_BOARD` names (`github:<owner/name>`, with
  `GH_TOKEN`), titled "Ops board", found by its hidden marker. Its body is the live board (state, since
  when, who is on it), edited at every change; resolved rows go after 7 days. No text on it can
  @mention anyone. `notify.mjs board` opens it and prints its link; `board --open` also pins it. Open it
  once with a bot or App token (`hands-alerts` mode `board`), before any host writes to it, so GitHub
  never subscribes the owner. A failed board call is retried by the next `tick`.
- **Rule C.** `needs_you`, `outage`, `good_news` and `summary` refuse a text with a filesystem path or
  file name, a size, an address or host name, a run or message id, an error code, or "You: nothing"
  (`plainProblems`); a link may carry a path. A refusal is an error in the sender's run, so its fixture
  catches it. `ops` carries technical text freely.
- **Rule D.** No message carries a button (the template test checks the source).
- **The clock.** A kind is never escalated or reminded. On a host, `ops` is held 10 minutes like any
  problem and `needs_you` 24 hours; an outage goes at once and is never capped. A stuck product wake
  (`pickup/<repo>#<n>`) is a `needs_you` with the line to paste as its step.
- **Older senders (K039).** `problem` still works, but the owner keeps three topics only:
  `retire --topics kit,ops,daily` closes the old ones (history stays); a product's own topic (`erp`,
  `website`) closes once its senders use kinds. A problem in a closed topic closes without a reply; one
  still open there, or a new one raised there, moves to the Ops board as an ops row (`retiredTopic`
  names where it was), never escalated or retried. `ops` in a GitHub store with no `ALERTS_OPS_BOARD` is
  recorded as that repository's alert issue, which a host's reader mirrors to the board (`hands-report`
  reports this way). `note --text [--link]` writes one line on the board's log with no row. `digest` is
  retired (posts nothing). `test` sends one silent message in "Summary" and edits it to ✅.

## The group

One bot, one private Telegram group with Topics on. `notify.mjs setup` creates the topics and pins a
config message listing their ids, so a sender needs only the bot token and the chat id. Senders read
the chat's pinned message (newest by sending date), so `setup` unpins any later pin and every pin inside
the topics, and a RESOLVED unpins its problem. Until `setup` has run again after a new topic, its
messages reach the General thread led by the topic's name.

| Topic | Key | Sound | What goes there |
|---|---|---|---|
| Needs you | `needs` | loud | only what needs the owner: an action-required event, a production outage, a problem escalated after 3 hours |
| Good news | `good` | silent | a launch people can use (K037) |
| Summary | `summary` | silent | the weekly brief, and the `test` proof |

The `erp`, `website`, `kit`, `ops` and `daily` topics are retired (K039); technical alerts go to the Ops
board (O10). A new topic is added to `TOPICS` in `notify.mjs` (a kit release), then `setup` is
dispatched again; existing topics are kept.

## The rules

1. **A problem is a key, and it must hold.** `problem --key <k>` opens it and sends one message; while
   open, the same key sends nothing more (in a GitHub store a repeat with `--link` adds a comment).
   Senders may call `problem` on every failure and `resolve` on every pass. In a host's file store a new
   problem is sent only if still open 10 minutes after first seen (`ALERTS_HOLD_MINUTES`), by a later
   `problem` or `tick`; one resolved sooner sends nothing, so a flap never reaches the group. A GitHub
   store and an outage send at once.
2. **Every PROBLEM is closed in its own thread.** `resolve` replies to the problem's message (and its
   escalation) with `✅ Fixed after N min`. An open problem gets a STILL OPEN reply when escalated and
   once a day after.
3. **The format.** A PROBLEM says what is wrong in plain words and ends with one `You:` line (`--you`):
   `nothing`, `<who> is fixing it`, or `Needs you: <exact step>`; any other value is refused. Without
   `--you` it is `nothing` in a silent topic. An escalation ends with the problem's `Needs you:` step, or
   asks the owner to pass it to the coordinator. Messages carry no commands; times are Asia/Damascus.
4. **Escalation.** A silent problem open 3 hours is posted in "Needs you", loud, linking the original;
   in quiet hours it waits for 08:00. A problem acknowledged in the control panel (`panel.mjs`, K025) is
   never escalated or reminded, a muted one not until its mute ends (`hush`); its RESOLVED still goes out.
5. **Quiet hours** are 23:00-08:00 Asia/Damascus: everything is silent except `--outage`.
6. **Caps.** At most 5 new messages per topic per hour (10 in "Needs you"); the rest wait for a later
   tick. An outage is never capped.
7. **Capped problems** (`--max-sends N`, 1-10, K035). For a sender that checks the same thing every day:
   the PROBLEM, then at most one STILL OPEN reply a day (the owner's day) from the sender's own repeat,
   N messages in all (the kit's senders use 3). Never escalated or reminded by `tick`; past N nothing
   until its RESOLVED. Not for an outage or "Needs you".
8. **Stale is never OK.** A check reading an outside source (a job's last run, a report page, an API)
   that finds it older than its threshold says STALE and opens a capped problem; a check that could not
   read the source says so, never "none found" (K035).
9. **Good news only as a kind (K037, K048).** Something people can use went live: a `good_news` line for
   the brief. Routine progress, green runs and technical success go to the Ops board, never the group.
10. **No sender talks to Telegram directly.** Everything goes through `notify.mjs` (audit O10).

## Senders

| Sender | Store (`ALERTS_STORE`) | Topic (older `problem` form) | Runs `tick` |
|---|---|---|---|
| hands workflows (control repo) | `github:<control repo>`: one issue per problem | `kit` | the daily drift check; `hands-alerts` when on |
| a project's workflows | `github:<the project>` | its own (kit-installed ones: the profile's `alerts.topic`) | `hands-alerts` when on, or a host |
| VPS alerts job | `file:/var/lib/harness-alerts/state.json` | `ops` (or `--outage`) | its own cron |
| home server watcher | `file:/var/lib/harness-alerts/state.json` | `ops` | its own cron |

**A project's workflow** (main-branch CI, deploy): the job grants `issues: write`, then

```yaml
      - if: failure() && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
        env:
          GH_TOKEN: ${{ github.token }}
          ALERTS_STORE: github:${{ github.repository }}
          ALERTS_BOT_TOKEN: ${{ secrets.ALERTS_BOT_TOKEN }}
          ALERTS_CHAT_ID: ${{ secrets.ALERTS_CHAT_ID }}
        run: node .harness/tools/notify.mjs problem --key "ci/${{ github.workflow }}" --topic website --title "${{ github.workflow }} failing on main" --text "${{ github.workflow }} failed on main" --link "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}"
      - if: success() && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
        env: # the same four as above
        run: node .harness/tools/notify.mjs resolve --key "ci/${{ github.workflow }}" --text "${{ github.workflow }} green again"
```

Without the two secrets the problem is still recorded (an issue) and the next tick sends it.

**A kit-installed workflow** (`harness-stale`) sends nothing to Telegram (K038): its list is the "Stale
work" issue, plus Ops board rows with the Actions variable `ALERTS_OPS_BOARD`.

**A host** (the VPS, the home server, the laptop): Node 18 or newer, the tool from the release tag the
project pins in `.harness/VERSION` (moved with each kit update), and a state file.

```sh
sudo install -d -m 700 /var/lib/harness-alerts /usr/local/lib/harness
sudo curl -fsSLo /usr/local/lib/harness/notify.mjs https://raw.githubusercontent.com/obidex/harness-kit/v<X.Y.Z>/.harness/tools/notify.mjs
# /etc/harness-alerts.env, mode 600: ALERTS_BOT_TOKEN=…  ALERTS_CHAT_ID=…  ALERTS_STORE=file:/var/lib/harness-alerts/state.json
notify() { ( set -a; . /etc/harness-alerts.env; node /usr/local/lib/harness/notify.mjs "$@" ); }
notify problem --key vps/disk --topic ops --text "VPS disk 93% full" --you nothing   # each failing check
notify problem --key vps/site-down --outage --text "website not answering" # a production outage
notify resolve --key vps/disk --text "disk 71%"                              # each passing check
# crontab: */10 * * * * set -a; . /etc/harness-alerts.env; node /usr/local/lib/harness/notify.mjs tick
```

Keys are stable names per check (`vps/disk`, `server/backup`), never containing a changing time or
number, or deduplication cannot work.

## Ticking: who runs the clock

Escalation, STILL OPEN replies and held messages need a periodic `tick` over each store.

- **Hosts** tick their own file store from cron every 10 minutes: free.
- **The control repository** ticks its own issues once a day in the drift check (no extra job).
- **`hands-alerts`** ticks every enrolled repository hourly, 08:00-22:00 Damascus, only with the Actions
  variable `ALERTS_TICK` set to `on`: about 450 GitHub-hosted minutes a month (O13).
- **Or a host ticks GitHub too**, for free: `tick --stores file:<its state>,github:owner/a,github:owner/b`
  with a fine-grained token (Issues: read and write on those repositories) as `GH_TOKEN`.

Without one of the last two, a GitHub-side problem is escalated at the next daily run, not after 3 hours.

## Setup (once)

1. The owner creates the group, turns on Topics, and adds the bot as an admin that can manage topics
   and pin messages.
2. Dispatch `hands-alerts` with mode `find`: it names the bot behind `TELEGRAM_BOT_TOKEN` (the `hands`
   environment) and the groups it was added to, with their ids. The group's id (starting `-100`) goes in
   the file `ALERTS_CHAT_ID` at the control repository's root, by PR; it is not a secret and wins over
   the older `TELEGRAM_CHAT_ID`. Until then alerts reach that older chat, unthreaded, each led by its
   topic's name.
3. Dispatch `hands-alerts` with mode `setup` (it refuses a group without Topics or a bot without the
   rights), then mode `test`: one silent message in "Summary", edited to ✅.
4. Each host and project gets the token and chat id as above.

## Cost (O13)

| What | Where | Minutes a month |
|---|---|---|
| `hands-report` alerting | control repo, inside the report job that already runs | 0 extra |
| resolve and tick in the drift check | control repo, two steps in the daily job | 0 extra jobs |
| `hands-alerts` dispatches | control repo | ~1 per dispatch |
| `hands-alerts` hourly tick | control repo, only with `ALERTS_TICK=on` | ~450 |
| a project's problem and resolve steps | inside the project's own jobs | 0 extra jobs |
| hosts | the VPS, the home server | none (not GitHub) |

Telegram's Bot API is free. A GitHub store is issues, which are not metered.
