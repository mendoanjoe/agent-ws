# Colab

- Runner: local (device), through the official Colab CLI
  (https://github.com/googlecolab/google-colab-cli). Paid, metered (compute units).
- Target: `config.session`, an existing session name. Before every run the CLI calls `colab sessions`.
  In google-colab-cli 0.8.0 (`commands/session.py`, `_format_session_line`) it prints no header, one row
  per assignment: `[NAME] ENDPOINT | Hardware: X | Shape: Y | Variant: Z[ | Status: W]` (`?` = orphan),
  plus `[colab] …` notices. agent-ws compares the NAME cell exactly (`gpu` ≠ `gpu-t4`; other cells never
  count) and refuses: `NOT_FOUND` when not listed, `UNAVAILABLE` for any other line, an empty listing or a
  duplicate name. A refused run never calls `colab ssh` and is cancelled uncharged.
- Exec: `colab --auth adc --config <profile>/sessions.json ssh -s NAME -- '<shell-quoted argv>'`
  (one argument after `--` is a remote shell line). In 0.8.0 the `-- CMD` form only resolves an existing
  session: if NAME vanished after the listing it prints `[colab] session 'NAME' not found.` and exits 2,
  creating nothing. agent-ws reports that and cancels the task: charged at its estimate
  when the session vanished after the start (the server recorded it, so agent-ws cannot
  prove nothing ran); uncharged when it was missing at the pre-start check. Only interactive `colab ssh` (no `-s`,
  no sessions) and `--proxy-mode -s NAME` auto-create, and agent-ws never uses them.
  Exit code, stdout and stderr pass through; `agent-ws cancel`, Ctrl-C and SIGTERM stop it.
- Each profile's `home/.config/colab-cli/settings.json` gets `{"enable_update_check": false}`: the daily
  update check otherwise prints a banner into `colab sessions` and calls out.
- Isolation, per account, in `~/.agent-ws/colab/<account-id>/` (0700, derived from the account id, not configurable):
  `HOME`/`XDG_*` → `home/`, sessions → `sessions.json`, ADC token → `gcloud/application_default_credentials.json`
  (`CLOUDSDK_CONFIG`), `PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring` so no token reaches the shared OS
  keychain (the CLI's keyring entry has a fixed name), and `GOOGLE_APPLICATION_CREDENTIALS` removed.
- Sign-in (the user, once per account): `agent-ws doctor` prints
  `CLOUDSDK_CONFIG=<profile>/gcloud gcloud auth application-default login --scopes=openid,…/cloud-platform,…/userinfo.email,…/colaboratory`.
- `agent-ws doctor` shows `colab usage` output as printed; no balance is parsed (`balance_cents` stays null).
- Unverified: tested with a fake `colab` CLI modelled on the 0.8.0 source, not a live Google account.
  A CLI version with a different row format is refused until the parser is updated.

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what Colab actually bills. Set a budget at the provider too.
