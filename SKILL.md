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
- `agent-ws run [--provider P] [--account A] [--repo github.com/o/r] [--workspace W] --json -- <cmd>`:
  the last stdout line is the task JSON; the exit code is the command's.
- `agent-ws cancel <TASK_ID> --json`

Rules:

- Never pass `--allow-paid` unless the user asked for a paid provider in this task.
- On `FORBIDDEN` (`REPO_NOT_ALLOWED`, `PAID_NOT_ALLOWED`) or `LIMIT_EXCEEDED`, report it; do not retry on another provider.
- On `UNAUTHORIZED`, ask the user to run `agent-ws login`. Never print, echo or store a device key.
- Secrets come from `sv` (`sv run -- agent-ws ...` sets `AGENT_WS_API_KEY`).

Docs: `docs/cloud.md` (setup, secrets, troubleshooting), `docs/adding-a-provider.md`.
