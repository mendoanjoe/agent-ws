# InstaBox

- Runner: managed. Paid, metered.
- Target: `config.machine_id` (`m_…`), an existing machine. agent-ws never creates or resumes one.
- Auth: `X-API-Key: ibk_…` (key needs scope `machines:write` for exec).
- Verify: `GET https://api.instabox.sh/v1/machines/{machine_id}`; `ready` only when `state` is `running`.
- Key check on save (read-only): `GET https://api.instabox.sh/v1/machines?limit=50` → `machines[].{id,state}` (must
  succeed); `GET /v1/me` → `login`, `email`, `org.name` (identity, default name); `GET /v1/usage` → `machines`,
  `cost.costUSD` (this month), `cost.creditsUSD` (credit balance), shown as text. Both optional.
- Exec: `POST https://api.instabox.sh/v1/machines/{machine_id}/exec` with `{ "argv": [...], "timeoutSeconds": 300 }`
  → `ExecResult` (`exitCode` 124 on timeout). JSON answers (with keepalive newlines) and SSE
  (`stdout`/`stderr`/`exit`/`error` events) are both parsed.
- Source: OpenAPI https://api.instabox.sh/v1/openapi.json. Unverified: not yet run against a live account.

Setup: Add account, paste the API key. With one sandbox it is used; with several, pick one in Edit → Advanced.
Older accounts may still name a Worker secret (`secret_ref`, `INSTABOX_…`).

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what InstaBox actually bills. Set a budget at the provider too.
