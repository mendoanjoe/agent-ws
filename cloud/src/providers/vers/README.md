# Vers

- Runner: managed (the Worker calls the Vers HTTP API). Paid, metered.
- Target: `config.computer_id`, an existing computer. agent-ws never creates, starts or resumes one.
- Verify: `GET https://api.vers.sh/api/v2/computers/{computer_id}` with `Authorization: Bearer <key>`;
  `ready` only when `state` is `running` (other states: starting, booting, paused, sleeping, … → `needs_setup`).
- Key check on save (read-only, OpenAPI https://docs.vers.sh/api-reference/openapi.json):
  `GET /api/v2/computers?limit=50` → `computers[].{computer_id,state}` (must succeed);
  `GET /api/v2/whoami` → `org.name`, `user.email`, `api_key.label` (identity; the default account name is the org handle: real personal orgs are named
  `<user uuid>:<handle>`, which the spec does not say, so the uuid prefix is dropped);
  `GET /api/v2/usage?limit=1` → `vm_count`, `active_totals.{vm_count,vcpus,memory_mib}` (VM allocations, not money).
  Vers has no balance or billing endpoint, so `balance_cents` stays null.
- Exec: `POST https://api.vers.sh/api/v2/computers/{computer_id}/exec` with
  `{ "command": [argv…], "timeout_secs": 300 }` → `{ exit_code, stdout, stderr }`.
- Cost per task is not reported (`null`): the reserved `estimated_cost_cents` is charged.
- Source: https://docs.vers.sh/ (API reference: computers, exec). Checked against the live API on 2026-12-19 (PR #21): key check, whoami, usage, verify and exec
  (`echo ok`, `sh -c …`) on a 1 vCPU computer, through a local Worker and `agent-ws run --allow-paid`.

Setup: Add account, paste the API key. With one computer it is used; with several, pick one in Edit → Advanced.
Runs need `agent-ws run --allow-paid`. Older accounts may still name a Worker secret (`secret_ref`, e.g. `VERS_KEY_WORK`).

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what Vers actually bills. Set a budget at the provider too.
