import { type Adapter, manifest, runnerVerify } from "../adapter.ts";

// The CLI runs `ssh -o BatchMode=yes <host>`; keys stay in the device's ssh-agent.
export const ssh: Adapter = {
  manifest: manifest({
    id: "ssh",
    name: "Custom SSH",
    runner: "local",
    paid: false,
    cost_model: "unknown",
    capabilities: { verify: true, exec: true, balance: false, usage: false },
    config_fields: [
      { key: "host", label: "SSH host or ~/.ssh/config alias", required: true },
      { key: "workdir", label: "Remote directory that holds the repo", required: true },
    ],
    setup: [
      "Make `ssh -o BatchMode=yes <host> true` work on the device (key in ssh-agent or ~/.ssh/config).",
      "Clone the repo into workdir on the host.",
      "Run `agent-ws doctor` on the device to verify.",
    ],
  }),
  verify: runnerVerify,
};
