// What happens to a managed task when its client disconnects mid-exec, in the real
// Workers runtime (`wrangler dev --local`, workerd + local D1), with and without
// ctx.waitUntil. Offline: the provider is a slow fake (dev/slow-worker.ts, 8 s exec).
// State lives in a temp dir that is deleted at the end. Run one at a time:
//   node dev/disconnect-check.ts
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const ENV = { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", NO_COLOR: "1" };

async function scenario(noWaitUntil: boolean, port: number) {
  const dir = mkdtempSync(join(tmpdir(), "aws-disconnect-"));
  const cfg = join(dir, "wrangler.jsonc");
  writeFileSync(
    cfg,
    JSON.stringify({
      name: "agent-ws-disconnect-check",
      main: join(here, "slow-worker.ts"),
      compatibility_date: "2026-12-01",
      d1_databases: [{ binding: "DB", database_name: "agent-ws-cloud", database_id: "00000000-0000-0000-0000-000000000000", migrations_dir: join(here, "../migrations") }],
    }),
  );
  const mig = spawnSync("wrangler", ["d1", "migrations", "apply", "agent-ws-cloud", "--local", "--persist-to", dir, "-c", cfg], { env: ENV, encoding: "utf8" });
  if (mig.status !== 0) throw new Error(`migrations failed: ${mig.stdout}\n${mig.stderr}`);
  const vars = ["BOOTSTRAP_TOKEN:disconnect-check-token", "FREESTYLE_KEY:fake-not-a-secret", `NO_WAIT_UNTIL:${noWaitUntil ? "1" : "0"}`];
  const dev = spawn("wrangler", ["dev", "--local", "--persist-to", dir, "-c", cfg, "--port", String(port), "--ip", "127.0.0.1", ...vars.flatMap((v) => ["--var", v])], {
    env: ENV,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  const timeline: string[] = [];
  const t0 = Date.now();
  const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  try {
    for (let i = 0; ; i++) {
      if (i > 120) throw new Error(`wrangler dev did not start:\n${log}`);
      if (await fetch(`${base}/api/v1/health`).then((r) => r.ok, () => false)) break;
      await sleep(500);
    }
    let cookie = "";
    const api = async (method: string, path: string, body?: unknown, key?: string, signal?: AbortSignal) => {
      const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : { cookie, origin: base };
      if (body !== undefined) headers["content-type"] = "application/json";
      const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
      return { status: r.status, body: await r.json(), setCookie: r.headers.get("set-cookie") };
    };
    const boot = await api("POST", "/auth/bootstrap", { email: "owner@example.test", password: "disconnect check pw", bootstrap_token: "disconnect-check-token" });
    if (boot.status !== 200) throw new Error(`bootstrap: ${JSON.stringify(boot.body)}`);
    cookie = boot.setCookie!.split(";")[0];
    const key = (await api("POST", "/devices", { name: "dc" })).body.key as string;
    const acc = (await api("POST", "/accounts", { provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, cost_cap_cents: 500, repo_allowlist: ["github.com/acme/*"] })).body;
    const v = await api("POST", `/accounts/${acc.id}/verify`, {});
    if (v.body.status !== "ready") throw new Error(`verify: ${JSON.stringify(v.body)}`);

    const crid = `req_disconnect_${noWaitUntil ? "nowait" : "wait"}`;
    const ac = new AbortController();
    const req = api("POST", "/tasks", { repo: "github.com/acme/web", workspace: "dc", command: ["sleep", "8"], allow_paid: true, estimated_cost_cents: 20, client_request_id: crid }, key, ac.signal).then(
      (r) => timeline.push(`${at()} POST answered ${r.status} (unexpected: should have been aborted)`),
      () => timeline.push(`${at()} client aborted POST /tasks (disconnect)`),
    );
    await sleep(1500);
    ac.abort();
    await req;
    let last = "";
    let final: Record<string, unknown> | null = null;
    for (let i = 0; i < 40; i++) {
      const [t] = (await api("GET", `/tasks?client_request_id=${crid}`)).body;
      const s = t ? `${t.state}${t.error ? ` (${t.error})` : ""}` : "no task";
      if (s !== last) timeline.push(`${at()} task: ${s}`), (last = s);
      if (t && !["reserved", "running"].includes(t.state)) {
        final = t;
        break;
      }
      await sleep(1000);
    }
    const a = (await api("GET", "/accounts")).body.find((x: any) => x.id === acc.id);
    const retry = await api("POST", "/tasks", { repo: "github.com/acme/web", workspace: "dc", command: ["sleep", "8"], allow_paid: true, estimated_cost_cents: 20, client_request_id: crid }, key);
    return {
      wait_until: !noWaitUntil,
      timeline,
      final_state: final?.state ?? `still ${last} after 40 s`,
      output_tail: final?.output_tail ?? null,
      spent_cents: a.spent_cents,
      reserved_cents: a.reserved_cents,
      retry_status: retry.status,
      retry_same_task: retry.body?.task?.state ?? retry.body,
    };
  } finally {
    dev.kill("SIGTERM");
    await new Promise((ok) => dev.once("close", ok));
    rmSync(dir, { recursive: true, force: true });
  }
}

const results = [];
for (const [noWait, port] of [[false, 8791], [true, 8792]] as const) results.push(await scenario(noWait, port));
console.log(JSON.stringify(results, null, 2));
