---
name: correct
description: "Turn an owner correction or a repeated failure into a prevention: find the mistake class, make it impossible at the highest level that works (architecture, types, a check naming the fix, a behaviour test, a rule last), diagnose repeats first, prove each prevention catches a real failure and accepts correct code, and keep the prevention register. Use for /correct, after any owner correction, and when the same mistake happens twice (core C19)."
---

<!--
Adapted from pstack's `correct` skill: https://github.com/cursor/plugins, pstack/skills/correct/SKILL.md
MIT License. Copyright (c) 2026 Lauren Tan. Permission is hereby granted, free of charge, to any
person obtaining a copy of this software and associated documentation files (the "Software"), to
deal in the Software without restriction, including without limitation the rights to use, copy,
modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions: The above
copyright notice and this permission notice shall be included in all copies or substantial portions
of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
Changes for the Harness Kit (K004): escalation threshold, no owner approval for exceptions, owner
review is not a prevention, evidence sources, diagnosis before escalating, priority by impact,
the register in lookup docs, release tracking of existing defects, two-sided proof (K005).
-->

# Correct

The owner, a reviewer or a failing check keeps catching the same mistakes. Change the project so the
next agent cannot make them (core C19).

Assume every contributor is an agent that sees only the files it opened, copies the nearest example,
and takes the shortest path that compiles. A change that looks right from one file must be right for
the whole project.

The prevention register is one table, `Rule · What enforces it · Where it lives · Proven by`, in a
lookup doc of the project (`docs/preventions.md` unless the project names another), never in an
always-loaded file (`CLAUDE.md`, `AGENTS.md` or one they import). Each prevention has one row. A row
enforced by nothing is a rule; keep those few and judgment-only. Drop a row once an architecture or type
change has made its mistake impossible.

1. **Find the mistake classes.** Read the evidence: recent commits and reverts (`git log`), review
   and verifier findings, the `Found:` lines of recent threads and cards (C14), owner corrections,
   and comments that explain workarounds. Group the mistakes into classes and mark each:
   - **escalate** once it has happened twice, or once if it was costly (lost data, a red default
     branch, a security or money error, owner time);
   - **one-off**: a small mistake that is fixed, not ruled (no new check, no new rule);
   - **repeat**: already in the register and still happening (table below: diagnose before escalating).

   Rank by impact and recurrence, not frequency alone: one costly class outranks several cheap ones.
   Check: each class has its evidence and its mark, in priority order.
2. **Pick the highest level that works** for each escalated class. No command: this is the
   judgment the levels below rank.
   1. **Architecture and one source of truth.** Give each piece of state one owner and each task one
      supported way. Hide internals so the wrong import fails. Replace hand-synced lists with one
      source. Delete old ways and dead code an agent would copy.
   2. **Types**, so the bad state cannot be written.
   3. **A lint or CI check whose error names the fix**: the file, type or function to use instead.
      If the pattern is already common, fail only on new occurrences (the C18 ratchet).
   4. **A behaviour test** that would fail if every function it calls returned nothing.
   5. **A rule, last, only for judgment calls**: nothing fails when an agent skips a rule.

   The owner's review is never a level. An independent AI review (C10) counts only in risky areas
   where no check can decide. Check: each class names its level and why each higher level does not work.
3. **Fix**, highest priority first, one commit per class (`git commit`). The check is a project
   command, and CI calls that same command. An exception sits on the offending line with a reason and
   an expiry date; the reviewer checks both, an expired one fails, and none needs the owner's approval.
   Check: one commit per class, and CI calls the same command you run locally.
4. **Prove both sides of each prevention** (C07): re-apply a real past mistake (or
   `git checkout <commit>` of it) and run the check; then run it on the fix and on existing correct
   code. When a check fails only on new occurrences, every serious existing one stays on the release's
   tracked findings (C11) until fixed. Check: two cited outputs, the check failing on the past mistake
   with its message, and passing on correct code.
5. **Keep the register.** For an escalated class, add or raise its row in the register in the same
   change. **An owner correction names its homes:** its decision entry (C18) carries one `Homes:` line
   listing every always-loaded place it must reach (the kit's core or owner defaults, each project's
   instructions, each project's own rulebook). The coordinator files one request per home in another
   project (`inbox.mjs send`, O14); the correction is done only when each home carries it or its
   request is closed with a reason. Check: the row appears once in the register, and every `Homes:`
   entry carries the correction or has a closed request.

| If | Do |
|---|---|
| The prevention passes on the re-applied past mistake | It misses the real failure: move it to the boundary where the mistake happens, or a level up; prove it again (step 4). |
| It fails on the fix or on existing correct code | Narrow it; if the pattern is common, fail only on new occurrences and track the serious existing ones (C11). |
| A class in the register still happens | Diagnose first: did the check run, is it wired right, does it cover the right boundary? Fix that; go up a level only if working enforcement still lets it through. |
| A test would pass if every function it calls returned nothing | Make it assert the behaviour, or reject it. |
| The only guard is the owner's review | That is no prevention: pick a level from step 2. |

## Reply

Each class with its evidence, the level picked and why a higher level did not work, the proof that the
prevention catches the past mistake and accepts correct code, and the register rows changed. In a card,
this is the `Found:` line's "where it is now prevented" (C14).
