# The three principle files

> On demand (K129). One shape for `docs/PRODUCT.md`, `docs/DESIGN.md` and `docs/SECURITY.md`. The project fills them in.

They answer what a rulebook and a feature map do not: who it is for, what good looks like, what could go wrong. An
agent opens the one it needs; none is loaded every session. Rules, in the order they matter:

1. **Replace or point, never repeat.** Text the repository already holds moves here, or gets a link. Two copies drift.
2. **At most 6,144 bytes a file.** The headings below, each once, in this order. More headings are allowed after them.
3. **Say what is true today.** A plan is a card. A guard that does not exist yet goes under "Left open".
4. **One pointer line** in the rulebook, for example: `Who it is for, how it should look, what could go wrong:
   docs/PRODUCT.md, docs/DESIGN.md, docs/SECURITY.md; read the one your change touches.` Never an `@` import.
5. **No secret, host name or address**, as everywhere.

`node <kit>/.harness/tools/principles.mjs check [--root <project>] [--rules <file>,...]` holds a project to the shape:
headings, size, no `<placeholder>` left, links that resolve, at least three threats each with a guard and a proof, and no
passage of 12 words or more copied from the rule files (`CLAUDE.md` and `AGENTS.md` unless named).

## PRODUCT.md

```markdown
# Product
## Who it is for
<the people, what they are trying to do, where and on what device>
## What it must do
<the few outcomes that matter, most important first; each one a person could check>
## What it is not
<what is left out on purpose, so nobody builds it>
## How we know
<the numbers or checks that say it works, and where they are read>
```

## DESIGN.md

Only what is this project's own. Shared design rules live in the `design` skill; point to it, copy nothing.

```markdown
# Design
## Principles
<three to six, each one able to settle an argument>
## Patterns
<the screens, commands or messages to copy, each with a link to a good one>
## Words
<the names used for things, the tone, the languages>
## Not allowed
<what was tried and rejected, and why>
```

## SECURITY.md: the threat model

```markdown
# Security
## What we protect
<data, money, access, reputation: most valuable first>
## Who could harm it
<a stranger, a signed-in user, a supplier, a careless agent, planted text>
## Threats
| Threat | Guard | Proof | Left open |
|---|---|---|---|
| <who does what to which asset> | <what stops it> | <the test, check or drill that shows it> | <what remains, or none> |
## When something is wrong
<the first three steps, who is told, how to undo>
```

A row without a proof is a wish: write the check, or say in "Left open" that there is none. A change to a tier 3 path
(C09) reads the threats it touches, and adds a row when it opens a new way in.
