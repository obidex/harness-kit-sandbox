# The test playground's shared pieces (K114)

> Lookup. A project's test playground is a throwaway copy of its app that agents run alone: made-up data, one
> test login per staff role, a fake clock and a slow-internet mode, so a thread proves its own work instead of
> waiting on a person. The data and the clock are the project's own (its seed files, its app's clock); the kit
> gives the two pieces every project needs the same way. Both are tools, run, never loaded.

## 1. Slow internet: `.harness/tools/slow-net.mjs`

Three named profiles, test settings for a poor line (not measurements; a project may pass its own figures):

| Profile | One-way latency | Down | Up | Drops |
|---|---|---|---|---|
| `syria-good` | 150 ms | 4 Mbit/s | 1 Mbit/s | none |
| `syria-slow` | 400 ms | 1 Mbit/s | 256 kbit/s | none |
| `syria-bad` | 1000 ms | 256 kbit/s | 64 kbit/s | 5 s every 45 s |

- **In a Playwright test (Chromium):** `slowPage(page, 'syria-slow')` slows the page's requests, every origin
  (the database's API too), and returns `stop()`; WebSockets (a realtime channel), service workers and popups are
  not slowed, so a spec about those uses the proxy. A project's fixture calls it when `profileFromEnv()`
  returns a profile, so `SLOW_NET=syria-bad npx playwright test` runs the whole suite on a bad line.
- **Anything else (another browser, a script, a phone on the same machine):** `node .harness/tools/slow-net.mjs
  proxy --to 127.0.0.1:3000 --profile syria-slow` and point the client at `http://127.0.0.1:8090`. It listens on
  this machine only; bandwidth is one shared line per direction; drops cut open connections and refuse new ones.
- A spec that must hold on a slow line says what it proves: the screen shows its loading state, a second tap does
  not send twice, a dropped request is retried or says so, nothing is lost.

## 2. Test logins: `.harness/tools/test-logins.mjs`

The project lists one login per role in its own `.harness/test-logins.json` (shape: `examples/test-logins.example.json`):
a key, a made-up email on a reserved test domain, `password` or `code` sign-in, and the REST steps that give the
role (`$USER_ID` filled in). Then, on the playground's database (a local stack's URL and its own service key):

- `make` makes or repairs every login, a fresh password each time, and keeps them in the file the list names
  (mode 0600; it refuses one git does not ignore);
- `run -- <command>` runs the command with `<prefix>EMAIL_<KEY>` and `<prefix>PASSWORD_<KEY>` set, the names a
  Playwright config already reads, so every role's project is on without a stored secret;
- `code <KEY>` prints a fresh one-time sign-in code for a `code` login, from the auth server's admin API, so a test
  signs in through the real form without a mailbox.

It refuses before any write: a database that is not this machine, a `.test` name or a host allowed by name
(`allowHosts`, or `TEST_LOGINS_ALLOW_HOSTS` for a staging machine whose name stays out of the repository); a hosted
Supabase project, always; an email outside the reserved test domains. No password is printed, logged or committed.
`TEST_LOGINS_ALLOW_HOSTS` is the trust boundary: whoever sets it names a playground, so only a staging machine's own
run sets it, never a live database's name. The live database is never a playground (O19).
