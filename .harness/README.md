# .harness — the kit's shared content

Installed in each project as a pinned copy (K001). Layers, not systems:

| Layer | File | Loaded? |
|---|---|---|
| Core: stages, lifecycle, evidence, scope, handovers, failure, verification | `core.md` | Every session (`@` import in `CLAUDE.md`) |
| Owner defaults: how agents work with the owner | `owner-defaults.md` | Every session |
| Project profile: stack, commands, branches, checks, environments, modules, rules, permissions, capabilities, exceptions | `profile.json` (project-owned), shape in `profile.schema.json` | Read on demand |
| Capabilities: rules per capability | `capabilities.md` | Lookup |
| Presets: named sets of capabilities | `presets/web-app.md`, `presets/public-website.md` | Lookup |
| Platform adapter: Claude Code + GitHub loading, limits, lessons | `adapters/claude-code-github.md` | Lookup |
| Rule catalogue: applies when, outcome, source, verification per ID | `catalogue/` | Lookup |
| Rules left to projects, and conflicts | `project-specific.md` | Lookup |
| The hands App in operation: when settings apply, the emergency stop, kit update PRs, minutes per workflow | `hands.md` | Lookup |
| Models and effort per kind of run (K049) | `models.md` | Lookup |
| Bulk work: a batch's ready cards, subagents, the owner's browser, scarce resources; an agent on a server (C20, HI05, K051) | `bulk.md` | Lookup |
| Owner steps (K058): no-one designs, the ladder, the three stops, secrets, the `Tried:` line (O01, O02, O04, O06, O17) | `owner-steps.md`, `tools/owner-step.mjs` | Lookup; tool run, never loaded |
| Decisions, one file each (C17, K052) | `decisions.md`, `tools/decisions.mjs` | Lookup; tool run, never loaded |
| Standing approvals: the text every project copies into its instructions | `standing-approvals.md` | Lookup |
| One-time permission line (A24) | `permission-line.md` | Lookup |
| Merged is not landed (C13, K107): a merged PR's merge commit on the default branch, GREEN, RED, RUNNING, NONE; a note reporting a merge says what it landed as | `tools/landed.mjs` | Run, never loaded |
| Cross-project requests: the issue shape, pickup, setup, cost | `inbox.md`, `tools/inbox.mjs`, `templates/workflows/harness-inbox.yml` | Lookup |
| Alerts: the one Telegram group, its rules, each sender's wiring, cost (O10) | `alerts.md`, `tools/notify.mjs` | Lookup |
| Control panel: buttons, /status, decisions, the log; file and Telegram adapters (K025) | `tools/panel.mjs` | Run, never loaded |
| Questions for the owner on a card, answered by a panel button and written back by the hands App (K026); a panel with `questionsAt` asks nothing (K089) | `tools/ask.mjs`, `templates/hands/hands-answer.yml` | Run, never loaded |
| Explain this failure: a panel press posted for the coordinator by the hands App (K027, K028) | `tools/explain.mjs`, `templates/hands/hands-explain.yml` | Run, never loaded |
| Batched landing (K128): green, reviewed pull requests labelled `land` go to the default branch together, one batch per window; a red batch splits, one red alone is `land-blocked`; urgent fixes keep auto-merge; a database migration never goes in a batch (K132); finished reviewed work nobody labelled is taken in too, where the project says so (K129) | `tools/land.mjs`, `templates/hands/hands-land.yml`, `hands.md` | Run, never loaded |
| Start a listed workflow as the hands App (K105) | `tools/start.mjs`, `templates/hands/hands-start.yml`, `hands.md` | Run, never loaded |
| Event-fired coordinators (K033): the `wake` label starts one fresh run, one at a time, capped, with a daily backstop; hand-offs between projects (K056), start by label (K057), one rule for job and hand-off (K064, K065); owner asks in the state note (K082, point 7); one start path, the run task's gate and chain (K127) | `wake.md`, `tools/wake.mjs`, `tools/state-note.mjs`, `templates/workflows/harness-wake.yml` | Lookup; tools run, never loaded |
| Stale work (C15, K035, K042): one daily "Stale work" issue (with the workflows that run nothing, K135), thresholds in the profile's `stale`, Ops board rows, a stale STATE issue, missed scheduled runs (36 h overdue) | `tools/stale.mjs`, `templates/workflows/harness-stale.yml` | Run, never loaded |
| Second review (K054, K055, K060): one advisory comment once a pull request is green, off by default, on until the owner's end time (`.github/harness-review.json`); the full check of existing code, specialist passes and the staff guide (K074) | `review.md`, `tools/review.mjs`, `tools/sweep.mjs`, `tools/guide.mjs`, `templates/workflows/harness-review.yml`, `templates/workflows/harness-sweep.yml` | Lookup; tools run, never loaded |
| Agent sweep trial (K077, K110): read-only Agent SDK bug sweep or audit lanes, paid from API credit; a project copies the template | `review.md`, `tools/agent-sweep.mjs`, `tools/agent-sdk/`, `templates/agent-sweep.yml` | Run, never loaded |
| Action groups (K035): every workflow names `auto` or `approval`; `human` (payments, spending, design picks) is never automated | `tools/actions.mjs` | Run, never loaded |
| Supply-chain floor (K030): `harness-guard`, a required PR check running gitleaks and letting only the profile's `trusted_actors` change agent configuration | `tools/guard.mjs`, `templates/workflows/harness-guard.yml`; rules A17-A22 | Run, never loaded |
| Measuring the agents (K034): health-page numbers, the always-loaded token budget (audit C17), the replay set | `metrics.md`, `tools/metrics.mjs`, `tools/load.mjs` | Lookup; tools run, never loaded |
| Repeated CI runs (K078): runner time by cause, avoidable hours, ready to green; an unchanged revision wakes nobody | `metrics.md` §4, `ci.md` §6, `tools/ci-repeats.mjs` | Lookup; tool run, never loaded |
| Weekly upkeep (K129): CI speed, flaky tests, stale docs, dead code, bundle size, fuzzing, each one number against a target on one issue; ends itself on its date | `upkeep.md`, `tools/upkeep.mjs`, `templates/upkeep.yml` | Lookup; tool run, never loaded |
| Check times for a screen (K130): one file a day on the branch `data/ci-stats`, how long the check takes, its longest step, its wait for a machine; ends itself on its date | `ci.md` §8, `tools/ci-stats.mjs`, `templates/ci-stats.yml` | Lookup; tool run, never loaded |
| The 70% warning (K137): a full check records its memory, size and other ceilings, job minutes are read from GitHub, and the daily stale run keeps one repair card per limit at 70% or more | `limits.md`, `tools/limits.mjs`, `tools/limits-probe.cjs` | Lookup; tool run, never loaded |
| The three principle files (K129): one shape for `docs/PRODUCT.md`, `DESIGN.md` and `SECURITY.md` with its threat model | `principles.md`, `tools/principles.mjs` | Lookup; tool run, never loaded |
| Audit: structural script and judgment review | `tools/audit.mjs`, `audit/README.md` | Run, never loaded |
| Caught where it is made (K079): a seconds-long precheck (a clone's hooks, each pull request that touches a decision, a state file or the kit), superseding decisions (`decisions.mjs new --supersedes`), every release tried on a copy of each project (`trial.mjs`), first pass and its causes | `decisions.md`, `metrics.md` §5, `tools/precheck.mjs`, `tools/trial.mjs`, `tools/decisions.mjs` | Lookup; tools run, never loaded |
| Retired targets (K135): a project's `.harness/retired.json`; `harness-guard` fails a workflow, profile command or test that still names one | `ci.md` §9, `tools/retired.mjs` | Lookup; tool run, never loaded |
| Installer and updater | `tools/harness.mjs`, workflows from `templates/workflows/` (on the project's `RUNNER` lane, chore jobs on the chore lane, K063) | Run, never loaded |
| CI speed (K059, K063): the chore lane, one scrub run per burst, checks scaled to the change with a nightly full run, the long test job split | `ci.md`, `tools/scope.mjs` | Lookup; tool run, never loaded |
| GitHub hiccups (K075): reads tried three times; a failed non-blocking check run once more by itself; a ready kit update PR that auto-merge does not merge wakes its coordinator | `ci.md`, `hands.md`, `tools/lib.mjs`, `tools/rerun.mjs`, `templates/workflows/harness-rerun.yml` | Lookup; tools run, never loaded |
| A checklist that fires from the diff (K087, K091): a project's lessons as items in `.harness/checklist.json`, read only when a change fires them; observe mode, `replay` prunes items that never fire | `tools/checklist.mjs`, `tools/review.mjs`, `tools/precheck.mjs` | Lookup; tools run, never loaded |
| An impossible list (K092): what agents tried and failed, in `.harness/impossible.json`; `due --model` names what a new model has not tried | `tools/impossible.mjs` | Lookup; tools run, never loaded |
| Gates with three modes and a stamp (K088): the `Verified:` line (`stamp` gate), observe logs (`guard.mjs log`), a reason logged with a block, the third try passes flagged (never the judge gate), `stamp.mjs list` | `tools/guard.mjs`, `tools/stamp.mjs` | Lookup; tools run, never loaded |
| Three fix rounds, then rethink; six, then hand over (K086, K115); a test runner that retries failed tests is named by audit C08 (observe) | `tools/rounds.mjs`, `templates/workflows/harness-rerun.yml` (job `rounds`), `tools/audit.mjs` | Lookup; tools run, never loaded |
| Screen look (K134, a trial): pictures of every changed screen, a fresh reviewer who sees only them, a `Look:` line, and a count of styles that may not rise | `screen-look.md`, `tools/screen-look.mjs`, guard gates `look` and `styles` | Lookup; tool run, never loaded |
| The test playground (K114): slow-internet mode (`SLOW_NET`, a local proxy) and one fresh test login per staff role | `playground.md`, `tools/slow-net.mjs`, `tools/test-logins.mjs` | Lookup; tools run, never loaded |
| Kit skills: `correct` (C19 prevention ladder), `inbox` (O14 requests) | `templates/skills/<name>/`, installed as `.claude/skills/<name>/` | Loaded when named |
| Papercuts (C28, K070): one short report per fight with a tool, skill or rule; an on-demand digest | `papercuts.md`, `tools/papercut.mjs` | Lookup; tool run, never loaded |
| Owner pull-ins (C19, K113): one entry per pull-in with its cause and its fix; counted weekly against a target of about one | `owner-pulls.md`, `tools/owner-pulls.mjs` | Lookup; tool run, never loaded |
| Read-only lookups (K070): the state note and a failed log through a Haiku worker, the queue and papercut table by script | `lookups.md` | Lookup |
| Runbook and skill linter (K070): numbered steps, a command and a check per step, a failure table, for every `SKILL.md` and file marked `<!-- runbook -->` | `tools/steps.mjs` | Run, never loaded |
| Where the allowance goes (K072): price-weighted use by model, role and trigger from the threads' session records | `usage.md`, `tools/usage.mjs` | Lookup; tool run, never loaded |
| Files no thread opened (K125): the on-demand list of Markdown files no recent thread read, from the same records, in plain code | `usage.md`, `tools/opened.mjs` | Lookup; tool run, never loaded |
| The usage guard (K118): may a session start more work now, and which; GitHub's hourly budget (one per account, shared by every AI session), the feed's allowances and runners; unchanged GitHub answers read free (ETag), the secondary limit waited out | `github-budget.md`, `tools/budget.mjs` | Lookup; tool run, never loaded |

`VERSION` is the kit version a project pins (imported by `CLAUDE.md`); cards record it. In a project,
`kit.lock.json` lists every kit-managed file with its hash; `profile.json` is the project's own.

Install in a project (from its root): `node <kit checkout>/.harness/tools/harness.mjs init --version
X.Y.Z --preset web-app`, then fill `.harness/profile.json` and add `.github/harness-settings.json`
(`node .harness/tools/hands.mjs export --repo owner/name` writes today's settings). The owner's hands
App (A14) then applies those settings and keeps the kit current from the control repository (templates:
`templates/hands/`). Presets are built only when a real project needs one (K001).
