# Screen look · someone looks at every finished screen before it is released

> Lookup only, never loaded. K134. Tool: `tools/screen-look.mjs`. A trial: it ends on 17 January 2027,
> then it is kept or dropped on what it caught.

Code review reads code. It does not see two buttons for one action, a sentence that stopped being true,
or a button that shows nothing when pressed. This does.

## When

One look per release that changes a screen (the profile's `screens.paths`, or what a reader of the
change would call a screen). Who releases looks: the lander or release thread for a batch, else the
thread that owns the pull request. A change with no screen gets none.

Fixes for money, sign-in, orders or an outage never wait: write `Look: <sha> AFTER <why>` and look
after the release.

## How

1. **Pictures** of each changed screen at 390 px and 1280 px, in every language it has, signed in as
   the person who uses it, with test data only. For each changed button that talks to a server, one more
   picture 0.5 s after pressing it while the server does not answer:
   `node .harness/tools/screen-look.mjs shoot --base <local address> --page /a --page /ar/a --press /a::<selector> --out .look`.
   It holds every request and socket message after the press, so the press changes nothing. A project with its own picture
   tool may use it. What a project's rules say is never opened or pressed stays so. Check: every changed
   screen has both widths.
2. **Keep them on the pull request**, on an orphan branch that holds only pictures (no check runs for
   it), linked in the description by commit. No secret, private data or restricted price in a picture.
3. **A fresh reviewer** who has not seen the code gets only the output of
   `screen-look.mjs prompt --about "<one sentence on the product>" --dir .look`: the pictures, that
   sentence and the questions. No diff, card or description. It runs on the model O06 names for
   independent review.
4. **The line.** `screen-look.mjs result --answers <file> --sha <head>` prints `Look: <sha> PASS|HOLD
   (round 1, N no, M fixed)`. Put it in the pull request's description. Check: the sha is the head, or no
   screen file changed since it.

## A "no"

It holds that screen change as a code review's BLOCK does; the rest of a batch goes on without it. Fix
and look again (`--round 2 --fixed <how many>`). Two rounds at most: after the second, fix the worst,
file one card for the rest, and write `Look: <sha> PASS (round 2, N no, M fixed, rest on #<card>)`.
A reviewer's "no" that is plainly wrong is answered with a picture, not obeyed (C30).

## The questions

The tool holds them (`QUESTIONS`), each answered yes, or no with where: main action clear at a glance;
every action once per screen; no box in a box; no text explaining a control or repeating its neighbour;
every sentence true today; buttons, corners and accent match the other screens; no "?", placeholder or
builder words; nothing cut, covered or wrapped to one word; rows line up; still clearly this product
with the logo covered; a pressed button shows it is working.

## Motion, one rule

The motion rule is R6 of the `design` skill (jahjah-tools).

## The style count

`screen-look.mjs count --base <ref>` counts the distinct text sizes, corner sizes and hard-coded colours
in the screen files (a colour in a token's own definition does not count). A count may go down, never
up. No model, seconds, and harness-guard runs it on every pull request that changes a screen.

## What the gates do

A project turns this on in its profile: `"screens": { "paths": ["src/pages/**", "src/styles/**"] }`.
harness-guard then has two gates, `look` (the `Look:` line) and `styles` (the count). Like every gate
they warn (`observe`) until the profile's `gates` says `"enforce"`; a project that means the hold says
so there. They run inside the guard's existing job: no extra run.

Where the profile batches its landing (`landing.batches`, `hands.md`), only the batch is asked, and the gate only
warns there (`land` would close a red batch before anyone had looked): the hold is the lander taking the change out.

## Did it pay

`screen-look.mjs tally --repo <owner/name> --since <date>` reads the merged pull requests' `Look:` lines:
releases looked at, "no"s, how many were fixed. On 17 January 2027 each project's count goes to the
owner's coordinator: keep it, change the questions, or remove it.
