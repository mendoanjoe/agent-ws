# Freestyle

- Runner: managed. Paid, metered.
- Target: `config.vm_id` (id or slug), an existing VM. agent-ws never creates or starts one.
- Verify: `GET https://api.freestyle.sh/v5/vms/{vm_id}` with `Authorization: Bearer`; `ready` only when `state` is `running`.
- Key check on save (read-only): `GET https://api.freestyle.sh/v5/vms?limit=50` → `vms[].{id,state}` (must succeed);
  `totalCount`/`runningCount` as usage. The OpenAPI has no identity or balance endpoint, so the account is named `freestyle`.
- Exec: `POST https://api.freestyle.sh/v5/vms/{vm_id}/exec-await` with
  `{ "command": "<shell-quoted argv>", "timeoutMs": 300000 }` → `{ statusCode, stdout, stderr }`;
  `statusCode` absent/null = timed out (reported as 124).
- Source: OpenAPI https://api.freestyle.sh/openapi.json. Unverified: not yet run against a live account.

Setup: Add account, paste the API key. With one VM it is used; with several, pick one in Edit → Advanced.
Older accounts may still name a Worker secret (`secret_ref`, `FREESTYLE_…`). Runs need `agent-ws run --allow-paid`.

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what Freestyle actually bills. Set a budget at the provider too.
