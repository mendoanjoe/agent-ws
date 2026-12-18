# InstaBox

- Runner: managed. Paid, metered.
- Implemented: credential check, `GET https://api.instabox.sh/v1/templates` with `Authorization: Bearer`.
- Not implemented: running commands, balance, usage.
- Unverified: InstaBox may expect a different API key header; check on first Verify.

Setup: `sv set INSTABOX_KEY_<ACCOUNT> -e production`, `sv push cf -e production`, set `secret_ref`, press Verify.
