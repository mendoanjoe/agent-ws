# InstaBox

- Runner: managed. Paid, metered.
- Target: `config.machine_id` (`m_…`), an existing machine. agent-ws never creates or resumes one.
- Auth: `X-API-Key: ibk_…` (key needs scope `machines:write` for exec).
- Verify: `GET https://api.instabox.sh/v1/machines/{machine_id}`; `ready` only when `state` is `running`.
- Exec: `POST https://api.instabox.sh/v1/machines/{machine_id}/exec` with `{ "argv": [...], "timeoutSeconds": 300 }`
  → `ExecResult` (`exitCode` 124 on timeout). JSON answers (with keepalive newlines) and SSE
  (`stdout`/`stderr`/`exit`/`error` events) are both parsed.
- Source: OpenAPI https://api.instabox.sh/v1/openapi.json. Unverified: not yet run against a live account.

Setup: `sv set INSTABOX_KEY_<ACCOUNT> -e production && sv push cf -e production`, set `secret_ref` and `machine_id`, press Verify.

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what InstaBox actually bills. Set a budget at the provider too.
