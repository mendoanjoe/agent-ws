import { type Adapter, EXEC_TIMEOUT_S, call, discoverWith, execResult, manifest, shellJoin, targetVerify } from "../adapter.ts";

// Official OpenAPI: https://docs.boat.dev/openapi/boat-v1.yaml (server https://boat.dev/api/v1, Bearer boat_...).
// GET /sandboxes -> {sandboxes: [{id, state}]}; GET /me -> {user: {login, email}}.
// POST /sandboxes/{sandboxId}/commands: {command, timeoutSeconds<=600} -> {exitCode|null, stdout, stderr, timedOut, signal}.
const API = "https://boat.dev/api/v1";

export const boat: Adapter = {
  manifest: manifest({
    id: "boat",
    name: "Boat",
    runner: "managed",
    paid: true,
    cost_model: "metered",
    capabilities: { verify: true, exec: true, balance: false, usage: false },
    config_fields: [{ key: "sandbox_id", label: "Existing Boat sandbox id, bx_... (never created for you)", required: true }],
    setup: [
      "Create a sandbox yourself (agent-ws never calls boat new) and an API key that can run commands in it.",
      "Add account: paste the API key. The Worker checks it with Boat and stores it encrypted in D1.",
      "If the key sees one sandbox it is used; with several, pick one in Edit → Advanced. It must be ready, idle or running.",
    ],
    docs_url: "https://docs.boat.dev/quickstart",
    unverified: ["not yet run against a live Boat account", "key check, target list and identity: shapes from the OpenAPI spec only"],
  }),
  verify: (a) =>
    targetVerify(a, {
      field: "sandbox_id",
      url: (id) => `${API}/sandboxes/${id}`,
      state: (b) => (b.sandbox as Record<string, unknown> | undefined)?.state,
      ready: ["ready", "idle", "running"],
      auth: "bearer",
    }),
  discover: (a) =>
    discoverWith(a, "bearer", {
      list: `${API}/sandboxes?limit=50&state=!archived`,
      targets: (b) => b.sandboxes,
      who: `${API}/me`,
      identity: (w) => [w.user?.login, w.user?.email],
      name: (w) => w.user?.login,
    }),
  async exec(a, command) {
    const res = await call(a, `${API}/sandboxes/${encodeURIComponent(a.config.sandbox_id)}/commands`, "bearer", {
      command: shellJoin(command),
      timeoutSeconds: EXEC_TIMEOUT_S,
    });
    const r = (await res.json()) as Record<string, unknown>;
    return execResult({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, signal: r.signal });
  },
};
