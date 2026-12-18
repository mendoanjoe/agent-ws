# Colab

- Runner: local (device). Cost unknown (free tier or paid Colab plans).
- Colab has no official public API for running commands, so `exec` is off and accounts never take tasks.
- Each named account has its own OAuth profile directory, `~/.agent-ws/colab/<account-id>/`, derived
  from the account id and not configurable, so two accounts can never share a Google session.
- `agent-ws doctor` reports `ready` only when that directory exists; it never signs in for you.
