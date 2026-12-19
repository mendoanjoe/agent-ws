# agent-ws cloud

Optional. A Cloudflare Worker (`cloud/`) with a D1 database and a static
dashboard (`dashboard/`) lets one owner manage provider accounts and device
keys, and lets `agent-ws run` pick an allowed account for a command. Without
it, every local `agent-ws` command works as before.

```
dashboard (owner) ──cookie──▶ Worker /api/v1 ◀──device key── agent-ws CLI
                                 │   D1                         │
                                 └─ managed providers (HTTP)    └─ local / ssh runner
```

- Contract: `contracts/v1/api.ts` (types) and `contracts/v1/fixtures/*.json`. Breaking changes go to `v2`.
- Domains: `cloud/src/{auth,account,resource,workspace,task}.ts`; adapters in `cloud/src/providers/<id>/`.
- The Worker never runs processes. SSH, Colab and local work runs on the device through the CLI.
- Every provider runs on an **existing** target named in the account config (Vers `computer_id`,
  Boat `sandbox_id`, InstaBox `machine_id`, Freestyle `vm_id`, Colab `session`, SSH `host`).
  Nothing ever creates, starts or resumes a runtime. Endpoints and sources: each provider's `README.md`.

## Local development

Node 24+ and the built CLI. No npm install: tests use `node:test` and
`node:sqlite`, through a D1 shim (`cloud/dev/d1.ts`) that applies `cloud/migrations/*.sql`.

```sh
cd cloud
npm test                      # API, providers, secret hygiene, e2e (e2e needs target/debug/agent-ws)
npm run ui-check              # headless Chrome: desktop + mobile screenshots to $TMPDIR/agent-ws-ui
sv run -e dev -- npm run dev  # http://localhost:8787 (needs BOOTSTRAP_TOKEN in the env)
```

Keep it to one heavy process at a time on a 16 GB machine: build the CLI
(`CARGO_BUILD_JOBS=1 cargo build -j 1`) before `npm test`, not alongside it.

The real Workers runtime, locally (state in a temp dir, nothing in git; stop it right after):

```sh
P=$(mktemp -d)
wrangler d1 migrations apply agent-ws-cloud --local --persist-to "$P"
wrangler dev --local --persist-to "$P" --var BOOTSTRAP_TOKEN:<dev token>   # /api/v1/... and the dashboard
wrangler deploy --dry-run --outdir "$P/out"                                 # bundle check, no upload
node dev/disconnect-check.ts   # workerd: a client drops mid managed exec, with and without waitUntil
```

## First run

1. `sv gen BOOTSTRAP_TOKEN -e dev` (and `-e production` for the Worker). Once, also
   `sv gen PROVIDER_KEY_ENCRYPTION_KEY -e dev` (and `-e production`): the master key that
   encrypts provider API keys in D1 (32+ characters). After that, adding or rotating a
   provider key is a dashboard action: no `sv set`, no secret push, no redeploy.
2. Open the dashboard. With no owner yet it asks for email, password (12+) and the bootstrap token.
   Bootstrap works once; there is no signup. Without `BOOTSTRAP_TOKEN` bootstrap is disabled.
3. Providers: **Add account** asks only for what the provider needs; everything else
   (priority, limits, cost cap, target id, repo allowlist) sits under a collapsed
   **Advanced** with working defaults.
   - Vers, Boat, InstaBox, Freestyle: Name (optional) and API key. On save the Worker checks
     the key with the provider's read-only API (it lists your existing computers, sandboxes
     or VMs; Vers and InstaBox also say who the key belongs to and report usage), names the
     account after the provider account (Vers org handle, Boat login, InstaBox org) or the
     provider id, with `-2`, `-3`, … when that name is taken (a name you type is never
     changed), uses the target when the key sees exactly one (several: pick one in Edit →
     Advanced; nothing is ever created or started), stores the key encrypted and verifies
     it. A rejected key or a missing master key saves nothing.
   - Colab: a name, then the one command that signs this account in with Google on the
     device (the same one `agent-ws doctor` prints). Then set the session name in Edit.
   - Custom SSH: name, host and remote directory.
   - Local: no provider card and no setup. The first device key makes one `local`
     account, ready at once, with that device as its runner and the allow-all rule `["*"]`:
     any repo, but only for runs from that device (a Local account has no provider bill).
     To narrow it, or to let other devices use it, set explicit repos through the API
     (`PATCH /api/v1/accounts/<id>` with `repo_allowlist`). Local accounts made before this
     change keep their stored allowlist. Devices shows it as a row under its device
     ("local runner: any repo from this device") with Disable/Enable: switch it off if
     that device's key leaks.
   - Repo allowlist (`github.com/owner/repo` or `github.com/owner/*`; an empty list allows
     nothing). The Add form prefills it with the repos the owner already allows on enabled
     accounts plus repos already run through agent-ws (exact repos, minus those an
     `owner/*` pattern covers). A fresh install has none, so the form says "no repos allowed
     yet". `*` (allow every repo) is accepted only on a Local account; the API refuses it
     with `400 INVALID_INPUT` for any other provider, since a paid one bills per run.
4. Devices: create a key per device. It is shown once. Scopes: `read`, `run`, and opt-in
   `doctor` (may report `agent-ws doctor` checks).
5. SSH and Colab accounts: pick their **runner device** (Edit → Advanced). Only that
   device, with the `doctor` scope, or the owner can change the account's readiness;
   any other device gets `403`.
6. On the device: `agent-ws login --url https://<worker>` (paste the key; input is hidden),
   then `agent-ws doctor`, `agent-ws list --cloud`, `agent-ws run -- npm test`.
   The URL must be `https://`; plain `http://` works only for exactly `localhost`,
   `127.0.0.1` or `[::1]`. This holds for `--url`, `AGENT_WS_API_URL` and the saved
   `~/.agent-ws/cloud.json`, and is checked before any request.

## Deploy (by a human; not run by agents)

Release order, gates, the reviewed-SHA check and rollback: [release.md](release.md).

```sh
cd cloud
wrangler d1 create agent-ws-cloud            # put the id in wrangler.jsonc
wrangler d1 migrations apply agent-ws-cloud --remote
sv push cf -e production                     # BOOTSTRAP_TOKEN, PROVIDER_KEY_ENCRYPTION_KEY (once)
wrangler deploy
sv links set production https://<worker>
```

## Secrets: where each one lives

| Secret | Stored as | Where |
|---|---|---|
| Owner password | PBKDF2-SHA256, 100k iterations, per-user salt | D1 `users` |
| Session token | SHA-256 hash; cookie is HttpOnly, Secure, SameSite=Strict, 7 days | D1 `sessions` |
| Device key (`aws_…`, 256 bits) | SHA-256 hash + 8-char prefix; shown once | D1 `devices` |
| Device key on the device | plaintext, mode 0600, or `AGENT_WS_API_KEY` via `sv run` | `~/.agent-ws/cloud.json` |
| Provider API key (pasted in the dashboard) | AES-256-GCM, random 96-bit IV, bound to the account id; only the last 4 characters in the clear; write-only (never returned) | D1 `accounts.secret_enc` |
| Master key for those (`PROVIDER_KEY_ENCRYPTION_KEY`, 32+ characters, hashed to a 256-bit key) | Workers secret, set once | `sv gen` → `sv push cf` |
| Provider API key, older accounts | Workers secret; D1 holds only its **name** (`secret_ref`) | `sv` → `sv push cf` |
| SSH keys | ssh-agent / `~/.ssh` on the device; never sent | device |
| Colab Google sign-in | per-account ADC token `~/.agent-ws/colab/<account-id>/gcloud/application_default_credentials.json`; null keyring, own HOME and sessions file | device |

A pasted key (`api_key` in `POST`/`PATCH /accounts`) is trimmed, checked with the provider,
then sealed with AES-GCM under `PROVIDER_KEY_ENCRYPTION_KEY` with the account id as
additional data, so a D1 export alone does not reveal it and a ciphertext copied onto
another row does not decrypt. No response carries it or its ciphertext: accounts show
`api_key_last4` and `provider_info` (what the provider reported), and only to the owner's
session: device keys get both as null. A run whose key cannot be read fails with that
reason (`502`, uncharged) and sends nothing to the provider. Edit → API key replaces
it (empty keeps it). Without the master key, adding a key fails with `503` and nothing is
saved; a stored key that cannot be decrypted (master key unset or changed) leaves the
account `needs_setup` with that reason, never a plaintext fallback. A stored key wins over
`secret_ref`; setting a `secret_ref` again drops the stored key.

`secret_ref` (older accounts, still read as a fallback) names a Worker secret under the provider's own prefix: `VERS_…` for vers,
`BOAT_…`, `INSTABOX_…`, `FREESTYLE_…` (uppercase `A-Z 0-9 _`, up to 64 characters, e.g.
`VERS_KEY_WORK`). Local-runner providers (local, ssh, colab) take none. Another provider's
prefix, `BOOTSTRAP_TOKEN`, `PROVIDER_KEY_ENCRYPTION_KEY`, `DB` and `ASSETS` are refused (`400`), and the Worker checks
the rule again before it reads the secret, so an account can never make it send another
binding. Raw-looking values and config keys such as `api_key` are refused. Changing what
was verified (name, the key or `secret_ref`, config values, repo allowlist or runner device) resets
the account to `unverified` (a Local account's repos excepted: they are part of no check); saving the Edit form with only priority, caps, spend, limits
or enabled changed keeps it verified (the Worker compares values). The comparison and
the reset are one compare-and-set on a settings version, and a verify or `agent-ws doctor`
result is saved only if the settings it checked are still current, so a check that
finishes after an Edit never marks the new settings ready. Every save bumps that version
(`settings_version` on the account); the Edit form sends back the one it was opened at,
and a save from a form opened before another change is refused (`409 CONFLICT`) instead
of writing over it. A PATCH without it (CLI, Enable/Disable) still saves. A verify or
`runner-check` answer has `saved: false` when its result was dropped this way; the
dashboard and `agent-ws doctor` then say it was not saved, so check again. A pasted key
is verified right away. Adding a key through `secret_ref` needs `sv push cf` (a secret
update), not a code deploy.

The device key reaches `curl` on file descriptor 3 and a request body on stdin, so neither
shows up in `ps`. curl always runs with `-q` first, so `~/.curlrc` (a proxy, `--insecure`,
extra headers) cannot change a request. Every state-changing dashboard request (cookie session) must carry this
site's `Origin`; a missing or cross-site one is refused (`403`). CLI requests with a device
key are not affected.

## Scheduling rules

- An account takes a task only if it is enabled, `ready`, its adapter can run
  commands, its allowlist has the repo (a Local `*` counts only for a run from its
  runner device), and it is under its concurrency slots, daily job limit and cost cap.
- The allow-all `*` account is used only when no candidate account names the repo. If one
  does (say a paid account) and refuses the run (no `--allow-paid`, cap reached, not
  ready), the run fails with that refusal (e.g. `PAID_NOT_ALLOWED`); it never falls back
  to Local. `agent-ws run` ends with `task <id> <state> on <provider>/<account>`.
- Tasks start only from a device key; an owner session gets `403 FORBIDDEN`.
- Candidates are tried in priority order (lower first). A slot is one
  conditional `INSERT`, so concurrent requests cannot overbook. A local-runner task's
  lease (local, ssh and colab alike) is 15 minutes (`RUNNER_LEASE_MS`). The CLI runs every
  local-runner command under one supervisor that renews it with a heartbeat
  (`POST /tasks/:id/heartbeat`, every 60 s or `AGENT_WS_HEARTBEAT_MS`) for as long as the
  process is alive, and stops renewing once it is reaped; a `local` command therefore
  runs in its own process group with stdin closed, like ssh/colab. A heartbeat or poll
  answer of cancelled, ended, expired (`409`/`404`) or a rejected key (`401`/`403`) stops
  the command's process group (TERM, then KILL after 2 s) and `run` exits non-zero with the
  server's state. Tested with the lease scaled down (`RUNNER_LEASE_MS=1500`, a 4 s run).
- A managed task's lease is 15 minutes. Every provider fetch is aborted after 310 s
  (the exec cap is 300 s); no answer in time fails the task, charged its estimate (it may
  have run). When the client disconnects, `ctx.waitUntil` asks the runtime to let the
  exec finish and settle. **Production limit, not verified locally:** Cloudflare bounds
  how long `waitUntil` work may continue after the response, and may cut a handler off
  sooner than a 300 s exec. Then the task stays `running` (a managed command cannot be
  cancelled) until its lease expires; the next sweep fails it and charges its estimate
  once. Nothing re-dispatches a managed command, and a late provider answer changes
  nothing (settlement is conditional). Local `wrangler dev` (workerd) does not cancel a
  handler on client disconnect, so `dev/disconnect-check.ts` cannot show either case; the
  cut-off path is covered by `test/lifecycle.test.ts` with a simulated lease expiry.
- Request ids: every `agent-ws run` sends a `client_request_id` (`--request-id` to set
  it). The same id with the same request returns the task already made (no second
  reservation, exec or charge); with a different request it is `409`. The CLI waits up
  to 360 s for `POST /tasks` (the Worker's provider timeout is 300 s); on a timeout,
  dropped connection or Ctrl-C it prints the request id: `agent-ws cancel --request-id ID`
  or a retry with `--request-id ID` settles it (`GET /api/v1/tasks?client_request_id=ID`).
  A replayed managed task still `reserved` is not yet handed to the provider: the
  original request may still start it, or it was cut off and never will. Check again
  with the same `--request-id`, or stop it with `agent-ws cancel --request-id ID`
  (uncharged while it is still reserved); otherwise its lease expires it uncharged. One
  that is `running` is at the provider and settles
  when it returns (see the managed lease above).
- Paid providers are skipped unless the request says `allow_paid`
  (`agent-ws run --allow-paid`), even when the account is named. A full free
  account never spills over to a paid one.
- Spend `null` means unknown, never 0. Accounts created with a cost cap (and free
  providers) count spend from 0. Adding a cap later leaves unknown spend unknown (runs
  stay refused, `COST_UNKNOWN`, and the dashboard warns); removing a cap keeps the spend
  history. An owner sets a baseline explicitly (`PATCH spent_cents`, in the dashboard's
  Edit form behind a confirmation).
- **What a cost cap is:** a gate on *estimated upper bounds at reservation time*. It
  decides whether a run may start. It cannot limit or guarantee what a provider actually
  bills: agent-ws never sees the provider's invoice, managed providers and Colab report no
  per-task cost (the estimate is recorded instead), and a command can cost more than its
  estimate. Set a budget or spending limit at the provider as well.
- Cost caps are enforced atomically with the slot: one conditional `INSERT` takes the
  slot and reserves `estimated_cost_cents` only if
  `spent + reserved (active tasks) + estimate <= cap`. Two concurrent runs that each
  fit but not together: one gets `LIMIT_EXCEEDED` (`COST_CAP_REACHED`).
- Fail closed: under a cap, a run without an estimate, with 0 for a billed provider,
  or on an account whose spend is unknown is refused (`COST_UNKNOWN`).
- Finish is idempotent: `max(estimate, reported cost)` is charged once, in the same
  transaction that releases the slot (a negative or non-integer cost is `400`). The
  reported cost is charged even above the estimate, so spend can overrun the cap by that
  difference; pick estimates as upper bounds.
- A local-runner task is **started** (`POST /tasks/:id/start`, sets `started_at`) right
  before the command is spawned, after every gate (Colab session, binary, ssh). The binary
  gate is a file probe with the same search rules as the spawn (a path as given, else the
  first regular file on `PATH` that this user may execute, checked with `access(X_OK)`);
  a missing or non-executable binary is refused before the start, uncharged. It does not
  run the file, so it cannot see a wrong architecture, a missing shared library, a broken
  `#!` interpreter, or the file being removed or changed between the check and the spawn.
  A spawn that fails after the start for such a reason is charged the estimate like any
  started run. Before
  that, cancel, Ctrl-C, a failed gate and lease expiry release the reservation
  **without charging**. After it, cancel (CLI, dashboard or owner), Ctrl-C and lease
  expiry charge the estimate once, atomically. The runner may say `never_ran` on cancel
  only before the server recorded the start; after it the cancel is refused (`409`) and
  the task is settled the normal, charged way. The check is in the cancel SQL, so a race
  with `/start` is decided by the server. The CLI sends `never_ran` only when no start was
  confirmed; if its `/start` answer was lost and the server refuses `never_ran`, it
  cancels again without it (charged once). A Colab session that vanishes after start is
  therefore charged; one missing at the pre-start check is not. A managed provider failure before a result
  (unreachable, non-2xx) is uncharged; a managed command already sent to the provider
  cannot be cancelled (it settles when it returns), and a 2xx answer that cannot be read
  is charged the estimate.
- Cancel (`agent-ws cancel ID`, `agent-ws cancel --request-id ID` or the dashboard) frees
  the slot; a running ssh/colab command sees it within ~2 s and is killed (`run` exits
  130); a late result is rejected (`CANCELLED`).
- Ctrl-C, SIGTERM or SIGHUP (terminal closed) during `agent-ws run` (also while `POST /tasks` is in flight) stops the
  command's whole local process group (TERM, then KILL after 2 s), cancels the task (10 s
  HTTP limit; uncharged if the command had not started) and exits 130; with `--json`
  stdout is the task plus `interrupted` and `note`. If the API cannot be reached it says
  so: run `agent-ws cancel ID` later, or the lease expires the task. SIGKILL cannot be
  handled: the command keeps running unsupervised (no heartbeats, no cancel, nothing
  stops it) until the lease fails the task, charged its estimate if it had started.
  A signal already ignored when the run starts (`nohup agent-ws run …`, `trap '' HUP INT
  TERM`, a background job's SIGINT) stays ignored: the run survives it and settles normally.
- When the command's leader exits, whatever it left running in its process group (a
  `server &`) gets TERM, then KILL after 2 s, so `run` returns at once with the
  leader's exit code; in plain mode it says on stderr that the background processes
  were stopped. `exit_code` and `output_tail` describe the main process. A child that
  left the group (`setsid`, `nohup` + its own group) is not stopped, and what it prints
  after the main process exited (plus up to 1 s to drain) is dropped, never written to
  stdout or kept in `output_tail`.

## CLI output

`agent-ws run --json` prints exactly one JSON document on stdout (the task), so
`agent-ws run --json -- cmd | jq .` works; the command's own output goes to stderr and
is also in `output_tail`. `run` streams the output live and keeps only its last 64 KiB
in memory; that tail is what `output_tail` stores and `--json` prints. Errors print `{ok:false, code, error}` on stderr with exit 1.
When a failed `run` could not release its task (the API was unreachable), the error
document also has `"reservation_held": true` and `task_id`: the reservation stays until
`agent-ws cancel TASK_ID` or its lease expires.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `BOOTSTRAP_DISABLED` | Set the `BOOTSTRAP_TOKEN` secret. |
| `RATE_LIMITED` on sign-in | 5 failures per IP or 50 per email in 15 minutes. The per-email cap means attackers with 50+ IPs can block sign-in for 15 minutes; it is the price of bounding distributed guessing. |
| `agent-ws doctor`: `auth fail UNAUTHORIZED` | Key revoked or wrong: create a new device key, `agent-ws login`. |
| `UNAVAILABLE: cannot reach …` | Wrong URL or no network; `AGENT_WS_API_URL` overrides the saved URL. |
| `FORBIDDEN: REPO_NOT_ALLOWED` | Add the repo to an account's allowlist. Repo ids come from `origin` (`--repo` overrides). |
| `LIMIT_EXCEEDED: NO_CAPACITY` | Slots or daily jobs used up; see Reservations, cancel stuck tasks. |
| Account stays `unverified` | SSH and Colab accounts are checked by `agent-ws doctor` on the device, not by the Worker. |
| Managed account `needs_setup` | No key (Edit → API key), the stored key cannot be decrypted (`PROVIDER_KEY_ENCRYPTION_KEY` unset or changed: paste the key again), an older account's Workers secret is missing (`sv set NAME -e production && sv push cf -e production`), its target id is not set (Edit → Advanced), or the target is not running (start it yourself). |
| Add account: `503 … PROVIDER_KEY_ENCRYPTION_KEY is not set` | Set the master key once: `sv gen PROVIDER_KEY_ENCRYPTION_KEY -e production && sv push cf -e production`. Nothing was saved. |
| `LIMIT_EXCEEDED: COST_UNKNOWN` | The account has a cap: pass `--estimated-cost-cents N` (an upper bound). |
| Colab `NOT_FOUND: … not running` | Start the session yourself in that account's profile; agent-ws never creates one. Not signed in: run the `gcloud auth application-default login` command `agent-ws doctor` prints. |
