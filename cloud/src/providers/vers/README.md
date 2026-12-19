# Vers

- Runner: managed (the Worker calls the Vers HTTP API). Paid, metered.
- Target: `config.computer_id`, an existing computer. agent-ws never creates, starts or resumes one.
- Verify: `GET https://api.vers.sh/api/v2/computers/{computer_id}` with `Authorization: Bearer <key>`;
  `ready` only when `state` is `running` (other states: starting, booting, paused, sleeping, … → `needs_setup`).
- Exec: `POST https://api.vers.sh/api/v2/computers/{computer_id}/exec` with
  `{ "command": [argv…], "timeout_secs": 300 }` → `{ exit_code, stdout, stderr }`.
- Cost per task is not reported (`null`): the reserved `estimated_cost_cents` is charged.
- Source: https://docs.vers.sh/ (API reference: computers, exec). Unverified: not yet run against a live account.

Setup: `sv set VERS_KEY_<ACCOUNT> -e production && sv push cf -e production`, set `secret_ref` and
`computer_id`, press Verify. Runs need `agent-ws run --allow-paid`.

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what Vers actually bills. Set a budget at the provider too.
