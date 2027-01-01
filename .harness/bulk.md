# Bulk work · a batch's ready cards

> Lookup only, never loaded. The record behind C20's "its ready cards start, within C32's limit" (K051, K138). The
> owner's plan says which cards are in the batch and how many threads a project runs at once.

## The rule

1. **The owner's thread limit.** The batch's ready cards start, each in its own thread, up to the
   number his current plan gives the project; the rest wait in ranked order. Nothing outside the plan
   is started to fill a free slot.
2. **Two other reasons to wait.** A card also waits when it changes the same files or the same database
   tables as a card already running, or when it needs the owner. A waiting card says which
   (C22: its wait record names the running card or the owner step) and starts when that clears.
   "Ready" means approved and buildable: an Idea, a Later item or a card with an open owner decision
   is not ready.
3. **Subagents wherever they speed the work up.** A thread splits independent parts across
   subagents (searches, reviews, replays, files nobody else touches). Each is named with its model
   and effort, or inherits them knowingly (A23, `models.md`). The thread still owns the result.
4. **Every rung before any owner step** (O17, `owner-steps.md`): redesign, an API or a script, his
   terminal, his signed-in browser and computer use. Its limits hold: nothing paid; stop only at his
   password, a code or a payment; a secret moves only as O04 allows; a step that still reaches him
   carries its `Tried:` line.
5. **Protect what is scarce.** Usage is scarce, and so are these; a batch is laid out around them:
   metered CI minutes, a server's disk, a host's daily build or deploy allowance, API rate limits and
   any other counted allowance the project names. Before a batch starts many runs against one of
   them, the coordinator states the count against the allowance; cards that would exceed it queue for
   that resource and for nothing else. Use still grows only as O13 says.
6. **One report at the end.** The owner gets one report when the batch finishes, not one per card.
   Before that only an outage, a refusal (C14) or a step only he can take reaches him, bundled (O02).
   Threads still close card by card (C03, O16); their notes go to the coordinator.

## What does not change

- One outcome per card (C02), scope (C06), evidence (C07), review by risk (C10), the gates (C12).
  More threads never means a weaker check.
- One coordinator run at a time per repository (`wake.md`); the wake caps only stop loops.
- A decision is one file (`decisions.md`), so parallel threads no longer collide on the register.
- Two cards that turn out to touch the same file anyway: the later pull request is brought up to
  date on the server (A10) and its checks run again; if they truly conflict, the later card waits
  for the first to merge and is rebuilt on it.

## An agent on a server

No AI runs on a machine a project owns unless the owner allows it there by name (capability rule
HI05): it is proposed on a card when uninterrupted work needs it, and nothing is installed, signed in
or started on the machine before he approves that card.
