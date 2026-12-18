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
| Colab Google session | one profile dir per account, `~/.agent-ws/colab/<account-id>/` | device |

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
- Spend `null` means unknown, never 0. A cost cap on an account whose spend is
  unknown refuses tasks (`COST_UNKNOWN`) rather than guess.
- Cancel (`agent-ws cancel ID` or the dashboard) frees the slot; a late result is rejected (`CANCELLED`).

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
| Managed account `needs_setup` | Its Workers secret is missing: `sv set NAME -e production && sv push cf -e production`. |
