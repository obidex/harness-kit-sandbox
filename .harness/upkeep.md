# Weekly upkeep

> On demand (K129). One light, shared way to see what rots quietly. No AI, no fixing, one issue.

**The idea.** Each kind of rot is one number against a target, lower is better. Once a week `upkeep.mjs` measures
them all and edits one issue, "Weekly upkeep": this week, the target, the last weeks, a verdict, and one line,
`Next:`, naming the first measure over its target in the order the settings file lists them, so list the most important
first. It starts no work by itself (C32): if the owner's plan ranks it, find the cause, bring the number down, show it before
and after. One item a week; the rest wait their turn.

| Measure | What the number is | How |
|---|---|---|
| `ci-speed` | median minutes a green run works, newest 30 of 7 days; the wait for a runner is in the detail | built in: `workflow` |
| `flaky` | green runs of 7 days that had failed first, nothing changed | built in: `workflow`; target 0 |
| `stale-docs` | links and file paths in Markdown that lead nowhere (decision logs and changelogs left out) | built in; `paths`; `skip` pages, or paths that belong to another repository |
| `dead-code` | script files no other tracked file names (tests left out) | built in; or `run` a better finder the project has |
| `bundle` | kilobytes, or whatever the project ships | `run` |
| `fuzz` | inputs that broke something in a time-boxed random search | `run` |
| any other | one number of the project's own | `run` |

A `run` command prints `UPKEEP: <number> [a short note]` as its last such line and exits 0. A crash, a timeout
(`minutes`, 10 unless named, at most 60) or no such line is "not measured", never zero; two weeks running fails the run,
and a failed run opens one issue, closed when it passes again.
It gets no token, key or password in its environment.

**Speed tuning.** `ci-speed` and `bundle` are the ratchet: over the target, `Next:` names them; at 80% of it or less
for four weeks, the verdict is TIGHTEN and the item is to lower the target. A target is raised only by a decision.

**Enrolling** (one pull request in the project):
1. `.github/upkeep.json`: `until` (at most 190 days ahead), the measures, and `wake` with the project's wake label
   if its coordinator looks for that label (a label set by a workflow's own token starts no other workflow). The shape is at the top of `tools/upkeep.mjs`.
2. `templates/upkeep.yml` copied to `.github/workflows/upkeep.yml`, pinned to a released kit commit, on a quiet hour.
3. `node <kit>/.harness/tools/upkeep.mjs check` and one `run --repo <owner/name>` without `--post`: read the table, set
   honest targets (the log lists every file found), and `skip` what the finders cannot know.

A repository without a schedule (one that would spend hosted minutes) runs the last command by hand instead.

**The end.** After `until` the run closes the issue and switches its own workflow off. To go on, a pull request moves
`until`, and the workflow is switched on again.
