import { type Adapter, manifest, runnerVerify } from "../adapter.ts";

// Runs through the official Colab CLI on the device (https://github.com/googlecolab/google-colab-cli):
// `colab sessions` gates the run (exact name cell, fail closed), then `colab ssh -s NAME -- cmd`.
// In google-colab-cli 0.8.0 that `-- CMD` form only resolves an existing session (exit 2 when it
// is gone); only interactive and --proxy-mode ssh auto-create, and agent-ws never uses them.
// Each account gets its own HOME/config/gcloud ADC dir and a null keyring, so
// OAuth tokens and sessions never cross accounts. Compute units can cost money: paid + metered.
export const colab: Adapter = {
  manifest: manifest({
    id: "colab",
    name: "Colab",
    runner: "local",
    paid: true,
    cost_model: "metered",
    capabilities: { verify: true, exec: true, balance: false, usage: true },
    config_fields: [{ key: "session", label: "Existing Colab session name (`colab sessions`)", required: true }],
    setup: [
      "Install the Colab CLI on the device (`pipx install google-colab-cli`).",
      "Sign in for this account only: `agent-ws doctor` prints the isolated gcloud ADC login command for each Colab account (profile ~/.agent-ws/colab/<account-id>/).",
      "Start a runtime yourself in that profile, note its session name, and set config session to it. agent-ws refuses to run when the session is not listed; it never creates a runtime.",
      "Compute units are billed by Google: runs need --allow-paid, and a cost cap needs --estimated-cost-cents.",
    ],
    docs_url: "https://github.com/googlecolab/google-colab-cli",
    unverified: [
      "tested against a fake colab CLI modelled on google-colab-cli 0.8.0 source, not a live Google account",
      "`colab sessions` row format read from 0.8.0 source; another version's format is refused (fail closed)",
      "`colab usage` output is shown as text; balance is not parsed",
    ],
  }),
  verify: runnerVerify,
  runnerEnv: (accountId) => ({ AGENT_WS_COLAB_PROFILE: `colab/${accountId}` }),
};
