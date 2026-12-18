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
```

## First run

1. `sv gen BOOTSTRAP_TOKEN -e dev` (and `-e production` for the Worker).
2. Open the dashboard. With no owner yet it asks for email, password (12+) and the bootstrap token.
   Bootstrap works once; there is no signup. Without `BOOTSTRAP_TOKEN` bootstrap is disabled.
3. Providers: add named accounts, set priority, limits, cost cap and the repo allowlist
   (`github.com/owner/repo` or `github.com/owner/*`; an empty list allows nothing).
4. Devices: create a key per device. It is shown once.
5. On the device: `agent-ws login --url https://<worker>` (paste the key; input is hidden),
   then `agent-ws doctor`, `agent-ws list --cloud`, `agent-ws run -- npm test`.

## Deploy (by a human; not run by agents)

```sh
cd cloud
wrangler d1 create agent-ws-cloud            # put the id in wrangler.jsonc
wrangler d1 migrations apply agent-ws-cloud --remote
sv push cf -e production                     # BOOTSTRAP_TOKEN and provider keys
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
| Provider API key | Workers secret; D1 holds only its **name** (`secret_ref`) | `sv` → `sv push cf` |
| SSH keys | ssh-agent / `~/.ssh` on the device; never sent | device |
| Colab Google sign-in | per-account ADC token `~/.agent-ws/colab/<account-id>/gcloud/application_default_credentials.json`; null keyring, own HOME and sessions file | device |

`secret_ref` must look like `VERS_KEY_WORK`; raw-looking values and config
keys such as `api_key` are refused. Changing `secret_ref` or config resets the
account to `unverified`. Adding a new key needs `sv push cf` (a secret update),
not a code deploy.

## Scheduling rules

- An account takes a task only if it is enabled, `ready`, its adapter can run
  commands, its allowlist has the repo, and it is under its concurrency slots,
  daily job limit and cost cap.
- Candidates are tried in priority order (lower first). A slot is one
  conditional `INSERT`, so concurrent requests cannot overbook. Leases expire
  after 2 hours if a runner disappears.
- Paid providers are skipped unless the request says `allow_paid`
  (`agent-ws run --allow-paid`), even when the account is named. A full free
  account never spills over to a paid one.
- Spend `null` means unknown, never 0. Accounts created with a cost cap (and free
  providers) count spend from 0; an owner can reset it (`PATCH spent_cents`).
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
- Finish is idempotent: the actual cost (or the estimate when the provider does not
  report one) is charged once, in the same transaction that releases the slot. The
  actual cost is charged even above the estimate, so spend can overrun the cap by that
  difference; pick estimates as upper bounds.
- Cancel, a provider failure before a result (unreachable, non-2xx) and lease expiry
  release the reservation **without charging**. A managed command already sent to the
  provider cannot be cancelled (it settles when it returns), and a 2xx answer that
  cannot be read is charged the estimate.
- Cancel (`agent-ws cancel ID` or the dashboard) frees the slot; a running ssh/colab
  command sees it within ~2 s and is killed (`run` exits 130); a late result is rejected (`CANCELLED`).
- Ctrl-C or SIGTERM during an ssh/colab `agent-ws run` stops the command's whole local
  process group (TERM, then KILL after 2 s), cancels the task uncharged (10 s HTTP limit)
  and exits 130; with `--json` stdout is the task plus `interrupted` and `note`. If the API
  cannot be reached it says so: run `agent-ws cancel ID` later, or the 2 h lease expires
  the task, uncharged.

## CLI output

`agent-ws run --json` prints exactly one JSON document on stdout (the task), so
`agent-ws run --json -- cmd | jq .` works; the command's own output goes to stderr and
is also in `output_tail`. Errors print `{ok:false, code, error}` on stderr with exit 1.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `BOOTSTRAP_DISABLED` | Set the `BOOTSTRAP_TOKEN` secret. |
| `RATE_LIMITED` on sign-in | 5 failures per IP or 50 per email in 15 minutes. The per-email cap means attackers with 50+ IPs can block sign-in for 15 minutes; it is the price of bounding distributed guessing. |
| `agent-ws doctor`: `auth fail UNAUTHORIZED` | Key revoked or wrong: create a new device key, `agent-ws login`. |
| `UNAVAILABLE: cannot reach …` | Wrong URL or no network; `AGENT_WS_API_URL` overrides the saved URL. |
| `FORBIDDEN: REPO_NOT_ALLOWED` | Add the repo to an account's allowlist. Repo ids come from `origin` (`--repo` overrides). |
| `LIMIT_EXCEEDED: NO_CAPACITY` | Slots or daily jobs used up; see Reservations, cancel stuck tasks. |
| Account stays `unverified` | Local-runner accounts (local, ssh, colab) are checked by `agent-ws doctor` on the device, not by the Worker. |
| Managed account `needs_setup` | Its Workers secret is missing (`sv set NAME -e production && sv push cf -e production`), its target id is not set, or the target is not running (start it yourself). |
| `LIMIT_EXCEEDED: COST_UNKNOWN` | The account has a cap: pass `--estimated-cost-cents N` (an upper bound). |
| Colab `NOT_FOUND: … not running` | Start the session yourself in that account's profile; agent-ws never creates one. Not signed in: run the `gcloud auth application-default login` command `agent-ws doctor` prints. |
