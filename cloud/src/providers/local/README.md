# Local

- Runner: local (device). Free: cost is known to be 0.
- The CLI runs the command in an agent-ws copy-on-write workspace of the current repo
  (`agent-ws run --workspace NAME`), then reports exit code and output tail.
- `agent-ws doctor` verifies that git works and the current directory is a repository.
