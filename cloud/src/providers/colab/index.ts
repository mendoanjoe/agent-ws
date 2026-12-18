import { type Adapter, manifest, runnerVerify } from "../adapter.ts";

// Colab has no official public API to run commands, so exec is off. Each named
// account gets its own OAuth profile directory; nothing is shared between accounts.
export const colab: Adapter = {
  manifest: manifest({
    id: "colab",
    name: "Colab",
    runner: "local",
    paid: false,
    cost_model: "unknown",
    capabilities: { verify: true, exec: false, balance: false, usage: false },
    setup: [
      "Colab is signed in per account on the device; profiles live in ~/.agent-ws/colab/<account-id>/.",
      "Sign in with that profile only (never a shared browser profile).",
      "Run `agent-ws doctor` to check the profile. Running commands on Colab is not supported yet.",
    ],
    docs_url: "https://research.google.com/colaboratory/faq.html",
    unverified: ["no official Colab execution API; exec stays disabled"],
  }),
  verify: runnerVerify,
  runnerEnv: (accountId) => ({ AGENT_WS_COLAB_PROFILE: `colab/${accountId}` }),
};
