# Boat

- Runner: managed. Paid, metered (per-second billing per Boat's listing).
- Implemented: credential check, `GET https://boat.dev/api/v1/sandboxes` with `Authorization: Bearer`.
- Not implemented: running commands, balance, usage.
- Unverified: the path; use an account-wide key (machine-scoped keys cannot list sandboxes).

Setup: `sv set BOAT_KEY_<ACCOUNT> -e production`, `sv push cf -e production`, set `secret_ref`, press Verify.
