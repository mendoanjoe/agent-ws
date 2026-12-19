import { type Adapter, EXEC_TIMEOUT_S, call, discoverWith, execResult, manifest, parseSse, targetVerify } from "../adapter.ts";

// Official OpenAPI: https://api.instabox.sh/v1/openapi.json (X-API-Key: ibk_..., Bearer also accepted).
// GET /v1/machines -> {machines: [{id, state}]}; GET /v1/me -> {login, email, org: {name}};
// GET /v1/usage -> {machines, cost: {costUSD, creditsUSD}}.
// POST /v1/machines/{id}/exec: {argv, timeoutSeconds<=600} -> ExecResult {exitCode, stdout, stderr, timedOut, signal};
// with Accept: text/event-stream the same result arrives as stdout/stderr events then exit/error.
const API = "https://api.instabox.sh/v1";

export const instabox: Adapter = {
  manifest: manifest({
    id: "instabox",
    name: "InstaBox",
    runner: "managed",
    paid: true,
    cost_model: "metered",
    capabilities: { verify: true, exec: true, balance: false, usage: false },
    config_fields: [{ key: "machine_id", label: "Existing InstaBox sandbox id, m_... (never created for you)", required: true }],
    setup: [
      "Create a sandbox yourself and an API key with the machines:write scope.",
      "Add account: paste the API key. The Worker checks it with InstaBox and stores it encrypted in D1.",
      "If the key sees one sandbox it is used; with several, pick one in Edit → Advanced. It must be running.",
    ],
    docs_url: "https://api.instabox.sh/v1/openapi.json",
    unverified: ["not yet run against a live InstaBox account", "key check, target list and identity: shapes from the OpenAPI spec only"],
  }),
  verify: (a) =>
    targetVerify(a, { field: "machine_id", url: (id) => `${API}/machines/${id}`, state: (b) => b.state, ready: ["running"], auth: "x-api-key" }),
  discover: (a) =>
    discoverWith(a, "x-api-key", {
      list: `${API}/machines?limit=50`,
      targets: (b) => b.machines,
      who: `${API}/me`,
      identity: (w) => [w.org?.name && `org ${w.org.name}`, w.email ?? w.login],
      name: (w) => w.org?.name ?? w.login,
      use: `${API}/usage`,
      usage: (u) =>
        [typeof u.machines === "number" && `${u.machines} sandboxes`, typeof u.cost?.costUSD === "number" && `$${u.cost.costUSD.toFixed(2)} this month`, typeof u.cost?.creditsUSD === "number" && `$${u.cost.creditsUSD.toFixed(2)} credits`]
          .filter(Boolean)
          .join(", ") || null,
    }),
  async exec(a, command) {
    const res = await call(a, `${API}/machines/${encodeURIComponent(a.config.machine_id)}/exec`, "x-api-key", {
      argv: command,
      timeoutSeconds: EXEC_TIMEOUT_S,
    });
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const s = parseSse(await res.text());
      if (!s.exit) return { exit_code: -1, output: s.output, cost_cents: null, error: s.error ?? "stream ended without exit" };
      return execResult({ exit: s.exit.exitCode, stdout: s.output, stderr: "", timedOut: s.exit.timedOut, signal: s.exit.signal });
    }
    // Keepalive newlines may precede the JSON; JSON.parse skips leading whitespace.
    const r = JSON.parse(await res.text()) as Record<string, unknown>;
    return execResult({ exit: r.exitCode, stdout: r.stdout, stderr: r.stderr, timedOut: r.timedOut, signal: r.signal });
  },
};
