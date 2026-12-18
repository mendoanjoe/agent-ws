# Custom SSH

- Runner: local (device). The Worker cannot open SSH connections; the CLI runs
  `ssh -o BatchMode=yes -- <host> 'cd <workdir> && <command>'` (hosts that look like options are refused).
- Keys stay in the device's ssh-agent / `~/.ssh/config`; nothing SSH-related is sent to the cloud.
- Cost unknown (`null`): it may be a paid VPS. With a cost cap, each run needs `--estimated-cost-cents`.
- `agent-ws cancel` (or the dashboard) kills the running ssh command within ~2 s.
- `agent-ws doctor` verifies with `ssh -o BatchMode=yes -o ConnectTimeout=5 <host> test -d <workdir>`.

Config: `host` (name or alias), `workdir` (remote checkout of the repo).

Cost caps gate the `--estimated-cost-cents` upper bound when a run is reserved; they cannot limit or guarantee what the host's provider actually bills. Set a budget at the provider too.
