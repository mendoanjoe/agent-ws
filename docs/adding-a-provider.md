# Adding a provider adapter

Accounts are data; adapters are code. A new account needs no deploy. A new
provider is one directory plus one import, then a backend deploy.

1. `cloud/src/providers/<id>/index.ts` exporting an `Adapter` (`adapter.ts`):
   - `manifest(...)`: `runner` (`managed` = Worker calls an HTTP API; `local` = the
     CLI runs it on the device), `paid`, `cost_model` (`free` | `metered` | `unknown`),
     `capabilities` that match the code, non-secret `config_fields` (a required
     `<thing>_id` naming an **existing** target), `setup` steps, `docs_url`, and
     `unverified` for everything not yet checked against a live account.
   - `verify(a)`: `targetVerify(a, { field, url, state, ready, auth })` — a read-only
     GET of the configured target. `ready` only when its state is in `ready`; a missing
     key → `needs_setup` with the `sv` command; a missing target id → `needs_setup`;
     401/403/404/409/429 and network errors → `error` with a safe message (never the key).
   - `exec(a, argv)`: `call(a, url, auth, body)` POSTs to the provider's documented exec
     endpoint for that target and throws `ProviderDown` on network errors and non-2xx
     (the task fails and nothing is charged). Map the answer with `execResult(...)`
     (null exit = timeout 124 or kill 1, with `error`); use `parseSse` for SSE streams.
     Keep the timeout at `EXEC_TIMEOUT_S` or below the provider's maximum.
     **Never create, start or resume a runtime, and never pick a target on your own.**
     A 2xx answer you cannot parse is charged the reservation (it may have run).
   - `discover(a)`: `discoverWith(a, auth, { list, targets, who?, identity?, name?, use?, usage? })`,
     read-only GETs run when a key is pasted. `list` (existing targets) is the key check and
     must succeed; identity and usage are optional extras. Only what the provider's API
     really offers: no endpoint, no field. It picks a target only when the key sees exactly one.
   - Local-runner providers have no `exec`; teach the CLI (`src/cloud_cmd.rs`:
     `device_check` and `execute`, using `supervise` so cancel kills the command) instead.
2. Add it to `ADAPTERS` in `cloud/src/providers/index.ts`.
3. `cloud/src/providers/<id>/README.md`: target, endpoints with their official source
   (OpenAPI URL), what is unverified, setup.
4. `npm test` in `cloud/`: `contract.test.ts` runs every adapter through the shared
   contract. Add the provider to `MANAGED` there with its official request and response
   shapes: it checks the URL, auth header, request body, that verify is one GET and exec
   one POST (no create call), and the error mapping.
5. Secrets: the user pastes the key in the dashboard (`api_key`); the Worker stores it
   AES-GCM encrypted in D1 under `PROVIDER_KEY_ENCRYPTION_KEY`. Older accounts name a Worker
   secret (`secret_ref`, `<ID>_…`). Never accept a key in config.
