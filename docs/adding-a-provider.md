# Adding a provider adapter

Accounts are data; adapters are code. A new account needs no deploy. A new
provider is one directory plus one import, then a backend deploy.

1. `cloud/src/providers/<id>/index.ts` exporting an `Adapter` (`adapter.ts`):
   - `manifest(...)`: `runner` (`managed` = Worker calls an HTTP API; `local` = the
     CLI runs it on the device), `paid`, `cost_model` (`free` | `metered` | `unknown`),
     `capabilities` that match the code, non-secret `config_fields`, `setup` steps,
     and `unverified` for every endpoint not yet checked against a live account.
   - `verify(a)`: a free, read-only call (usually `httpVerify(a, url)`). Return `ready`
     only when the provider accepted the credentials. Missing secret → `needs_setup`.
   - `exec(a, argv)` only if the Worker can really run commands there; throw
     `ProviderDown` on network errors. Never create paid capacity implicitly.
   - Local-runner providers have no `exec`; teach the CLI (`src/cloud_cmd.rs`:
     `device_check` and `execute`) instead.
2. Add it to `ADAPTERS` in `cloud/src/providers/index.ts`.
3. `cloud/src/providers/<id>/README.md`: what is implemented, what is not, setup.
4. `npm test` in `cloud/`: `contract.test.ts` runs every adapter through the shared
   contract (honest status, null balance, no secret in details, HTTPS only). Add
   provider-specific cases there.
5. Secrets: the user stores the key with `sv set <ID>_KEY_<ACCOUNT>` and
   `sv push cf`; the account's `secret_ref` names it. Never accept a key in config.
