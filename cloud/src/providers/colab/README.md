# Colab

- Runner: local (device), through the official Colab CLI
  (https://github.com/googlecolab/google-colab-cli). Paid, metered (compute units).
- Target: `config.session`, an existing session name. Before every run the CLI calls `colab sessions`
  and refuses (`NOT_FOUND`) when the session is not listed, because `colab ssh -s NAME` creates a
  runtime when NAME is missing. agent-ws never creates a runtime.
- Exec: `colab --auth adc --config <profile>/sessions.json ssh -s NAME -- '<shell-quoted argv>'`
  (one argument after `--` is a remote shell line, per the CLI README). Exit code, stdout and stderr pass through;
  `agent-ws cancel` kills it.
- Isolation, per account, in `~/.agent-ws/colab/<account-id>/` (0700, derived from the account id, not configurable):
  `HOME`/`XDG_*` → `home/`, sessions → `sessions.json`, ADC token → `gcloud/application_default_credentials.json`
  (`CLOUDSDK_CONFIG`), `PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring` so no token reaches the shared OS
  keychain (the CLI's keyring entry has a fixed name), and `GOOGLE_APPLICATION_CREDENTIALS` removed.
- Sign-in (the user, once per account): `agent-ws doctor` prints
  `CLOUDSDK_CONFIG=<profile>/gcloud gcloud auth application-default login --scopes=openid,…/cloud-platform,…/userinfo.email,…/colaboratory`.
- `agent-ws doctor` shows `colab usage` output as printed; no balance is parsed (`balance_cents` stays null).
- Unverified: tested with a fake `colab` CLI only; the `colab sessions` table format is matched by whole-word session name.
