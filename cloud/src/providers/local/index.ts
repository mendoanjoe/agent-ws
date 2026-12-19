import { type Adapter, manifest, runnerVerify } from "../adapter.ts";

// Runs in an agent-ws copy-on-write workspace on the device itself.
export const local: Adapter = {
  manifest: manifest({
    id: "local",
    name: "Local",
    runner: "local",
    paid: false,
    cost_model: "free",
    capabilities: { verify: true, exec: true, balance: false, usage: true },
    setup: ["Install agent-ws on the device, `agent-ws login`, then `agent-ws doctor` inside the repo."],
  }),
  verify: runnerVerify,
};
