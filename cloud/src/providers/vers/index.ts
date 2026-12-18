import { type Adapter, EXEC_TIMEOUT_S, call, execResult, manifest, targetVerify } from "../adapter.ts";

// Official: https://docs.vers.sh/api-reference/overview (Bearer VERS_API_KEY),
// POST /api/v2/computers/{computer_id}/exec: {command: argv, timeout_secs} -> {exit_code, stdout, stderr}.
const API = "https://api.vers.sh/api/v2";

export const vers: Adapter = {
  manifest: manifest({
    id: "vers",
    name: "Vers",
    runner: "managed",
    paid: true,
    cost_model: "metered",
    capabilities: { verify: true, exec: true, balance: false, usage: false },
    config_fields: [{ key: "computer_id", label: "Existing Vers computer id (never created for you)", required: true }],
    setup: [
      "Create an API key (https://docs.vers.sh/get-api-key) and a computer in Vers yourself.",
      "sv set VERS_KEY_<ACCOUNT> -e production, then sv push cf -e production.",
      "Set secret_ref to that name and config computer_id to the computer, then press Verify (it must be running).",
    ],
    docs_url: "https://docs.vers.sh/api-reference/computers/execute-one-bounded-process-inside-a-computer",
    unverified: ["not yet run against a live Vers account"],
  }),
  verify: (a) =>
    targetVerify(a, { field: "computer_id", url: (id) => `${API}/computers/${id}`, state: (b) => b.state, ready: ["running"], auth: "bearer" }),
  async exec(a, command) {
    const res = await call(a, `${API}/computers/${encodeURIComponent(a.config.computer_id)}/exec`, "bearer", { command, timeout_secs: EXEC_TIMEOUT_S });
    const r = (await res.json()) as Record<string, unknown>;
    return execResult({ exit: r.exit_code, stdout: r.stdout, stderr: r.stderr });
  },
};
