# Freestyle

- Runner: managed. Paid, metered.
- Target: `config.vm_id` (id or slug), an existing VM. agent-ws never creates or starts one.
- Verify: `GET https://api.freestyle.sh/v5/vms/{vm_id}` with `Authorization: Bearer`; `ready` only when `state` is `running`.
- Exec: `POST https://api.freestyle.sh/v5/vms/{vm_id}/exec-await` with
  `{ "command": "<shell-quoted argv>", "timeoutMs": 300000 }` → `{ statusCode, stdout, stderr }`;
  `statusCode` absent/null = timed out (reported as 124).
- Source: OpenAPI https://api.freestyle.sh/openapi.json. Unverified: not yet run against a live account.

Setup: `sv set FREESTYLE_KEY_<ACCOUNT> -e production && sv push cf -e production`, set `secret_ref` and `vm_id`,
press Verify. Runs need `agent-ws run --allow-paid`.

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what Freestyle actually bills. Set a budget at the provider too.
