# Boat

- Runner: managed. Paid, metered.
- Target: `config.sandbox_id`, an existing sandbox. agent-ws never creates one.
- Verify: `GET https://boat.dev/api/v1/sandboxes/{sandbox_id}` with `Authorization: Bearer boat_…`;
  `ready` when `sandbox.state` is `ready`, `idle` or `running`.
- Key check on save (read-only): `GET https://boat.dev/api/v1/sandboxes?limit=50&state=!archived` → `sandboxes[].{id,state}`
  (must succeed), and `GET /me` → `user.{login,email}` (identity and default name; optional). Boat's `GET /usage`
  needs a `groupBy` label and `account.read`, so usage is not pulled; no balance endpoint.
- Exec: `POST https://boat.dev/api/v1/sandboxes/{sandbox_id}/commands` with
  `{ "command": "<shell-quoted argv>", "timeoutSeconds": 300 }` → `CommandResponse`
  (`exitCode` null with `timedOut`/`signal` = timeout or kill, reported as 124 / 1 with an error).
- Source: OpenAPI https://docs.boat.dev/openapi/boat-v1.yaml. Unverified: not yet run against a live account.

Setup: Add account, paste the API key. With one sandbox it is used; with several, pick one in Edit → Advanced.
Older accounts may still name a Worker secret (`secret_ref`, `BOAT_…`).

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what Boat actually bills. Set a budget at the provider too.
