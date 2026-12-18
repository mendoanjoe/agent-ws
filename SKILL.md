---
name: agent-ws
description: Isolated copy-on-write workspaces for coding agents, plus optional agent-ws cloud runs on the user's provider accounts.
---

# agent-ws

Local (always works, no login): `agent-ws skill` prints the full local guide.

- `agent-ws spawn <NAME> --ensure --json`, `agent-ws exec <NAME> -- <cmd>`
- `agent-ws status --json`, `agent-ws diff <NAME> --stat --json`
- `agent-ws land <NAME> -m "<msg>" --json` / `agent-ws drop <NAME> --if-exists --json`

Cloud (optional; the user signs the device in, never you):

- `agent-ws doctor --json`: config, sign-in, reachability, each account. `skip` on `cloud` = local-only mode.
- `agent-ws list --cloud --json`: providers and named accounts with `status` and `spent_cents` (`null` = unknown, not 0).
- `agent-ws run [--provider P] [--account A] [--repo github.com/o/r] [--workspace W] [--estimated-cost-cents N] --json -- <cmd>`:
  stdout is exactly one JSON document (the task; `| jq .` works), command output goes to stderr;
  the exit code is the command's, 130 when the task was cancelled.
- `agent-ws cancel <TASK_ID> --json`: stops a running ssh/colab/local-runner command; charges nothing.
- Managed providers (vers, boat, instabox, freestyle) and Colab run only on the existing target named
  in the account config (computer / sandbox / machine / VM id, Colab session). Nothing creates a runtime.

Rules:

- Never pass `--allow-paid` unless the user asked for a paid provider in this task.
- Take `--estimated-cost-cents` from the user; never invent a bound to get past `COST_UNKNOWN`.
- A cost cap only gates estimated upper bounds when a run is reserved; it does not limit what a
  provider actually bills. Never tell the user a cap guarantees their spend.
- On `FORBIDDEN` (`REPO_NOT_ALLOWED`, `PAID_NOT_ALLOWED`) or `LIMIT_EXCEEDED`, report it; do not retry on another provider.
- On `UNAUTHORIZED`, ask the user to run `agent-ws login`. Never print, echo or store a device key.
- Secrets come from `sv` (`sv run -- agent-ws ...` sets `AGENT_WS_API_KEY`).

Docs: `docs/cloud.md` (setup, secrets, troubleshooting), `docs/adding-a-provider.md`.
