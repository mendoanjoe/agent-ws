import { type Adapter, EXEC_TIMEOUT_S, call, discoverWith, execResult, manifest, targetVerify } from "../adapter.ts";

// Official: https://docs.vers.sh/api-reference/overview (Bearer VERS_API_KEY), OpenAPI
// https://docs.vers.sh/api-reference/openapi.json.
// POST /api/v2/computers/{computer_id}/exec: {command: argv, timeout_secs} -> {exit_code, stdout, stderr}.
// GET /api/v2/whoami -> {api_key: {label}, user: {email, user_name}, org: {name}}.
// GET /api/v2/computers -> {computers: [{computer_id, state}], next_cursor}.
// GET /api/v2/usage -> {vm_count, active_totals: {vm_count, vcpus, memory_mib}} (allocations, not money).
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
      "Add account: paste the API key. The Worker checks it with Vers and stores it encrypted.",
      "If the key sees one computer it is used; with several, pick one in Edit → Advanced. It must be running.",
    ],
    docs_url: "https://docs.vers.sh/api-reference/computers/execute-one-bounded-process-inside-a-computer",
    unverified: ["checked live on one 1 vCPU computer (key check, verify, exec); paging past 50 computers and project-restricted keys were not tried"],
  }),
  verify: (a) =>
    targetVerify(a, { field: "computer_id", url: (id) => `${API}/computers/${id}`, state: (b) => b.state, ready: ["running"], auth: "bearer" }),
  async exec(a, command) {
    const res = await call(a, `${API}/computers/${encodeURIComponent(a.config.computer_id)}/exec`, "bearer", { command, timeout_secs: EXEC_TIMEOUT_S });
    const r = (await res.json()) as Record<string, unknown>;
    return execResult({ exit: r.exit_code, stdout: r.stdout, stderr: r.stderr });
  },
  discover: (a) =>
    discoverWith(a, "bearer", {
      list: `${API}/computers?limit=50`,
      targets: (b) => b.computers?.map((c: Record<string, unknown>) => ({ id: c.computer_id, state: c.state })),
      who: `${API}/whoami`,
      identity: (w) => [w.org?.name && `org ${w.org.name}`, w.user?.email, w.api_key?.label && `key "${w.api_key.label}"`],
      // Real personal orgs are named "<user uuid>:<handle>" (not in the spec): keep the handle.
      name: (w) => String(w.org?.name ?? "").replace(/^[0-9a-f]{8}-[0-9a-f-]{27}:/i, "") || null,
      use: `${API}/usage?limit=1`,
      usage: (u) => (typeof u.vm_count === "number" ? `${u.vm_count} VMs, ${u.active_totals?.vm_count ?? "?"} active (${u.active_totals?.vcpus ?? "?"} vCPU, ${u.active_totals?.memory_mib ?? "?"} MiB)` : null),
    }),
};
