import { type Adapter, ProviderDown, httpVerify, manifest, shellJoin } from "../adapter.ts";

const API = "https://api.freestyle.sh/v1";

// Runs in an existing VM named by config.vm_id; it never creates (and pays for) a new VM.
export const freestyle: Adapter = {
  manifest: manifest({
    id: "freestyle",
    name: "Freestyle",
    runner: "managed",
    paid: true,
    cost_model: "metered",
    capabilities: { verify: true, exec: true, balance: false, usage: false },
    config_fields: [{ key: "vm_id", label: "VM id or slug to run in", required: true }],
    setup: [
      "Create an API key in the Freestyle dashboard and a VM (freestyle vm create).",
      "sv set FREESTYLE_KEY_<ACCOUNT> -e production, then sv push cf -e production.",
      "Set secret_ref to that name and config vm_id to the VM, then press Verify.",
    ],
    docs_url: "https://docs.freestyle.sh/API-Reference/vm/exec_await",
    unverified: [`GET ${API}/vms (credential check)`, `POST ${API}/vms/{vm_id}/exec-await response fields`],
  }),
  async verify(a) {
    if (!a.config.vm_id) return { status: "needs_setup", detail: "set config vm_id to the VM commands run in", balance_cents: null };
    return httpVerify(a, `${API}/vms`);
  },
  async exec(a, command) {
    let res: Response;
    try {
      res = await a.fetch(`${API}/vms/${encodeURIComponent(a.config.vm_id)}/exec-await`, {
        method: "POST",
        headers: { authorization: `Bearer ${a.secret}`, "content-type": "application/json" },
        body: JSON.stringify({ command: shellJoin(command) }),
      });
    } catch {
      throw new ProviderDown("cannot reach api.freestyle.sh");
    }
    if (!res.ok) throw new ProviderDown(`freestyle exec failed: HTTP ${res.status}`);
    const r = (await res.json()) as Record<string, unknown>;
    const code = r.exitCode ?? r.exit_code ?? r.statusCode;
    return {
      exit_code: typeof code === "number" ? code : 1,
      output: [r.stdout, r.stderr].filter((s) => typeof s === "string").join(""),
      cost_cents: null,
    };
  },
};
