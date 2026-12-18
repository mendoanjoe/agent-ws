# Custom SSH

- Runner: local (device). The Worker cannot open SSH connections; the CLI runs
  `ssh -o BatchMode=yes <host> 'cd <workdir> && <command>'`.
- Keys stay in the device's ssh-agent / `~/.ssh/config`; nothing SSH-related is sent to the cloud.
- Cost unknown (`null`): it may be a paid VPS. A cost cap on an SSH account refuses tasks (COST_UNKNOWN).
- `agent-ws doctor` verifies with `ssh -o BatchMode=yes -o ConnectTimeout=5 <host> true`.

Config: `host` (name or alias), `workdir` (remote checkout of the repo).
