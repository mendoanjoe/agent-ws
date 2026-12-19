# Boat

- Runner: managed. Paid, metered.
- Target: `config.sandbox_id`, an existing sandbox. agent-ws never creates one.
- Verify: `GET https://boat.dev/api/v1/sandboxes/{sandbox_id}` with `Authorization: Bearer boat_…`;
  `ready` when `sandbox.state` is `ready`, `idle` or `running`.
- Exec: `POST https://boat.dev/api/v1/sandboxes/{sandbox_id}/commands` with
  `{ "command": "<shell-quoted argv>", "timeoutSeconds": 300 }` → `CommandResponse`
  (`exitCode` null with `timedOut`/`signal` = timeout or kill, reported as 124 / 1 with an error).
- Source: OpenAPI https://docs.boat.dev/openapi/boat-v1.yaml. Unverified: not yet run against a live account.

Setup: `sv set BOAT_KEY_<ACCOUNT> -e production && sv push cf -e production`, set `secret_ref` and `sandbox_id`, press Verify.

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what Boat actually bills. Set a budget at the provider too.
