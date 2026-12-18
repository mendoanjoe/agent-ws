# Freestyle

- Runner: managed. Paid, metered.
- Implemented: credential check (`GET https://api.freestyle.sh/v1/vms`) and command execution in an
  existing VM: `POST /v1/vms/{vm_id}/exec-await` with `{ "command": "<shell-quoted argv>" }`.
- Never creates a VM, so it never starts paid capacity on its own. Cost per task is reported as unknown (`null`).
- Unverified: response field names (`exitCode`/`stdout`/`stderr` are parsed defensively).

Setup: create a VM, `sv set FREESTYLE_KEY_<ACCOUNT> -e production`, `sv push cf -e production`,
set `secret_ref` and `config.vm_id`, press Verify. Tasks need `agent-ws run --allow-paid`.
