# Standing approvals (the one source)

> Lookup only. The text every project copies into its own project instructions (saved in the
> claude.ai project from a file in its repository, K123), so routine work never stops for an owner
> sentence. It mirrors existing rules and adds no gate: O09 (identity), C07 (checks), A10 and A15
> (push and branch updates), C10, C12 and O11 (merge), O14 (talk). Source: K021, K022.

## How a project uses it

1. Copy the block below into the project instructions, replacing every `{{…}}` and keeping its
   `kit text` release as written (the release that last changed the block):
   - `{{DATE}}`: the day the owner approved this block for the project.
   - `{{PROJECT}}`: the project's name. `{{REPOS}}`: its repositories, `owner/name`, comma-separated.
   - `{{SETTINGS_LINE}}`: one of the two lines under "Settings line", by the number of repositories.
   - `{{OWNER_NAME}}`, `{{OWNER_EMAIL}}`: the identity commits are authored as (O09).
   - `{{INBOX_REPOS}}`: the repositories this project files inbox requests in (O14).
   - `{{RESERVED}}`: the owner's reserved list for this project (O01): at least spending money,
     going live in production, and any action the safety check refuses.
2. Change nothing else: the block is the same text in every project, so one kit release keeps them
   all in step. A project may only tighten it, through an exception in its profile naming a decision.
3. A release that changes the block sets its `kit text` to that release and says "standing
   approvals" in its changelog entry (`check-version` fails otherwise). The kit's maintainer
   sends each enrolled project one inbox request (O14) carrying its filled-in new block; that
   project's coordinator replaces its old block in its instructions file, saves the text and closes the request with the date. A project
   whose block names an older `kit text` than this file is out of step.

## Where a project keeps its instructions (K123)

- **The source is a file in the project's own repository,** `docs/project-instructions.md`: plain text, no secret, no
  host. It is project-owned, and nothing imports it, so no session loads it twice. The claude.ai project settings
  hold a saved copy.
- **The project's coordinator saves it itself** (its main chat has a tool for the project's settings), after the pull
  request that changes the file has merged. The owner pastes nothing. A thread cannot save it: it asks its coordinator.
- **It says only what the repositories cannot:** the owner's words for this project, its limits, the shape of messages
  to him. For anything else it names the rule (`kit O03`) and never repeats its text.
- **A release checks it.** The trial (`.harness/tools/trial.mjs`) makes a project RED when the release rewords eight or more
  words in a row that its instructions repeat, or removes a C or O rule they name. The fix is a pull request to that
  file, named with `--prepared`. A rule told in other words is not seen: that is why the text points instead.

## Settings line

- One repository: `A cloud thread does not load {{REPOS}}'s .claude/settings.json, even with this one repository (A15); these approvals stand in for it, and a thread never attaches a second repository.`
- Several: `This project has several repositories, and a cloud thread loads no repository's settings (A15); these approvals stand in for them.`

## The block

<!-- standing-approvals:begin -->
```
STANDING APPROVALS (kit text 0.39.0; owner, {{DATE}}; standing, for every {{PROJECT}} thread working an approved card)
{{SETTINGS_LINE}} The owner approves in advance:
- Identity: before the first commit, run `git config user.name {{OWNER_NAME}}` and `git config user.email {{OWNER_EMAIL}}` in each clone; commits and squash bodies carry no Claude attribution (O09). Never re-author a commit.
- Edits: change the files the card names in {{REPOS}}, including agent rule files (AGENTS.md, CLAUDE.md, .claude/rules, .claude/skills, the decisions log) and the project's shared agent memory, when the card is an owner-approved change to them, using the file-edit tools (A16). Kit-managed files change only through kit updates.
- Checks: run the repository's own checks and tests on the session's branch (its test and check scripts, linters and the kit's self-checks, as its CI runs them) before pushing; this is the real check C07 requires.
- Push: push the session's own claude/* branch (never the default branch, never a force push), open its PR, and bring the PR branch up to date on the server (A10); once, open the project's inbox-wake channel branch (O14).
- Merge: merge its own PR on green required checks plus the review its risk tier requires (C10, C12, O11). Never around a gate.
- Talk: comment on issues and PRs in {{REPOS}}; file and wake inbox issues in {{INBOX_REPOS}} (O14), through the coordinator when a thread holds one repository (A15).
- Refusals: a safety-check refusal is never retried, reworded or moved to another thread, session or tool (C14). Record the exact command and denial where the project keeps refusals; fix a real configuration gap only where the fix is not itself the refused action.
- Permission settings and secrets are never changed by the agents they govern.
Not covered (still the owner's): {{RESERVED}}; secrets, .claude/settings.json, root steps on machines, deleting data without a verified backup.
```
<!-- standing-approvals:end -->
