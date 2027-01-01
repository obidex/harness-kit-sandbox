# The 70% warning: every limit of a full check

> Lookup only, never loaded. K137. A limit that is reached breaks a build with no warning. At 70% of one, a
> repair card opens.

**What is measured.** `tools/limits.mjs`, no AI, no new workflow, no hosted minutes.

| Limit | How it is read | Where it is recorded |
|---|---|---|
| job minutes against `timeout-minutes` (360 without one) | GitHub's job times, every job of the workflow | nowhere: nothing to add |
| Node memory against the heap limit of the process that used it (`--max-old-space-size` where set) | `run`: a probe in every Node process and worker the command starts | a step of the full check |
| built app size against the host's limit | `size`: the bytes under the paths | a step of the full check |
| any other number with a ceiling (database size, a plan's quota) | `note`: the project reads both numbers | a step of the full check |

```sh
node <kit>/.harness/tools/limits.mjs run --name build-memory -- npm run build
node <kit>/.harness/tools/limits.mjs run --name typecheck-memory -- npm run typecheck
node <kit>/.harness/tools/limits.mjs size --name app-size --limit-mb 250 --path <built folder>
```

Each prints one `LIMIT: {…}` line in the job's log; `run` ends with the command's own exit code. A project that
does not install the kit fetches a released kit commit in the job, as `templates/upkeep.yml` does.
`run` notes the heap twice a second while a process waits on its work and once as it ends, so a peak that a
synchronous program dropped and collected before ending can read low. It sees Node's own heap only: what a native tool holds (a compiler written in Go or Rust) is not in it, so
measure that with `note` instead of wrapping it.

**Switching it on** (one pull request in the project): add `.github/limits.json`, wrap the steps above, and
`check` once without `--post` to read the table.

```json
{ "app": "erp", "workflow": "ci.yml", "logs": ["checks"], "measure": ["typecheck-memory", "build-memory"],
  "labels": ["wake"] }
```

`app` is the name the status feed knows the repository by; `logs` are the job ids that print the lines; `measure`
are the limits they must give; `timeouts` gives the minutes of a job whose `timeout-minutes` is an expression.
Settings and the rules are at the top of the tool.

**Who judges.** A kit install does it daily in `harness-stale`. A project without that workflow adds the same
step to a daily job of its own on the default branch, with `actions: read` and `issues: write`:
`node <kit>/.harness/tools/limits.mjs check --repo "$GITHUB_REPOSITORY" --post`. Never a pull request's job:
it holds a write token.

**The card.** One issue per limit, ever, labelled `feed-alert`: the number, the limit and the recent readings.
The status feed shows one line while it is open and one when it is closed; nothing goes to Telegram. It opens
when one of the newest 3 readings is at 70% or more (serious at 90%), closes when all of them are under, and
reopens rather than making a second one. A limit that cannot be read is "not measured", never fine: one card
lists them, and no reading ever closes a card. Fix the cause; raise a limit only in a reviewed change that says
why.
