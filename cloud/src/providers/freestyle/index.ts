import { type Adapter, EXEC_TIMEOUT_S, call, discoverWith, execResult, manifest, shellJoin, targetVerify } from "../adapter.ts";

// Official OpenAPI: https://api.freestyle.sh/openapi.json (Bearer API key).
// GET /v5/vms -> {vms: [{id, state}], totalCount, runningCount} (no identity endpoint).
// POST /v5/vms/{vmIdOrSlug}/exec-await: {command, timeoutMs<=300000} -> {statusCode|null, stdout, stderr};
// statusCode is absent when the timeout killed the command. CLI equivalent: freestyle vm exec <vm> -- <cmd>.
const API = "https://api.freestyle.sh/v5";

export const freestyle: Adapter = {
  manifest: manifest({
    id: "freestyle",
    name: "Freestyle",
    runner: "managed",
    paid: true,
    cost_model: "metered",
    capabilities: { verify: true, exec: true, balance: false, usage: false },
    config_fields: [{ key: "vm_id", label: "Existing Freestyle VM id or slug (never created for you)", required: true }],
    setup: [
      "Create a VM yourself (freestyle vm create) and an API key.",
      "Add account: paste the API key. The Worker checks it with Freestyle and stores it encrypted in D1.",
      "If the key sees one VM it is used; with several, pick one in Edit → Advanced. It must be running.",
    ],
    docs_url: "https://www.freestyle.sh/docs/vms/cli",
    unverified: ["not yet run against a live Freestyle account", "key check, target list and identity: shapes from the OpenAPI spec only"],
  }),
  verify: (a) =>
    targetVerify(a, { field: "vm_id", url: (id) => `${API}/vms/${id}`, state: (b) => b.state, ready: ["running"], auth: "bearer" }),
  discover: (a) =>
    discoverWith(a, "bearer", {
      list: `${API}/vms?limit=50`,
      targets: (b) => b.vms,
      use: `${API}/vms?limit=1`,
      usage: (u) => (typeof u.totalCount === "number" ? `${u.totalCount} VMs, ${u.runningCount ?? "?"} running` : null),
    }),
  async exec(a, command) {
    const res = await call(a, `${API}/vms/${encodeURIComponent(a.config.vm_id)}/exec-await`, "bearer", {
      command: shellJoin(command),
      timeoutMs: EXEC_TIMEOUT_S * 1000,
    });
    const r = (await res.json()) as Record<string, unknown>;
    return execResult({ exit: r.statusCode, stdout: r.stdout, stderr: r.stderr, timedOut: typeof r.statusCode !== "number" });
  },
};
