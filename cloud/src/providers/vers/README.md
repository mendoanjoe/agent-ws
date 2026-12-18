# Vers

- Runner: managed (Worker calls the Vers HTTP API). Paid, metered.
- Implemented: credential check, `GET https://api.vers.sh/api/v1/vms` with `Authorization: Bearer`.
- Not implemented: running commands, balance, usage. Accounts never take tasks until `exec` exists.
- Unverified: the endpoint path comes from the published OpenAPI summary, not a live account.

Setup: create an API key in Vers, `sv set VERS_KEY_<ACCOUNT> -e production`, `sv push cf -e production`, set the account's `secret_ref` to that name, press Verify.
