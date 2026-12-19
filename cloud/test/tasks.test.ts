import assert from "node:assert/strict";
import { test } from "node:test";
import { handle } from "../src/index.ts";
import { ORIGIN, ownerApp, readyLocal, runReq, withoutAutoLocal } from "./helpers.ts";

const active = (o: { DB: any }) => (o.DB.db.prepare("SELECT count(*) AS n FROM resources WHERE state != 'released'").get() as { n: number }).n;

test("local task: reserve -> runner posts result -> released", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  await readyLocal(o);
  const r = await o.call("POST", "/tasks", { key: d.key, body: runReq({ repo: "git@github.com:Acme/Web.git" }) });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.task.runner, "local");
  assert.equal(r.body.task.repo, "github.com/acme/web");
  assert.equal(r.body.task.state, "reserved");
  assert.equal(active(o), 1);
  const done = await o.call("POST", `/tasks/${r.body.task.id}/result`, { key: d.key, body: { exit_code: 0, output_tail: "hi\n", cost_cents: 0 } });
  assert.equal(done.body.state, "succeeded");
  assert.equal(active(o), 0);
  // A second device cannot see or touch this task.
  const other = await o.device("other");
  assert.equal((await o.call("POST", `/tasks/${r.body.task.id}/cancel`, { key: other.key, body: {} })).status, 404);
  assert.equal((await o.call("GET", "/tasks", { key: other.key })).body.length, 0);
  assert.equal((await o.as("GET", "/workspaces")).body[0].name, "t1");
});

test("unauthorized repo is rejected before anything is reserved", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  await withoutAutoLocal(o);
  await readyLocal(o);
  const r = await o.call("POST", "/tasks", { key: d.key, body: runReq({ repo: "github.com/evil/secrets" }) });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "REPO_NOT_ALLOWED");
  const empty = await o.account({ provider_id: "local", name: "no-list" });
  await o.as("POST", `/accounts/${empty.id}/runner-check`, { ok: true, detail: "ok" });
  const r2 = await o.call("POST", "/tasks", { key: d.key, body: runReq({ account: "no-list" }) });
  assert.equal(r2.body.code, "REPO_NOT_ALLOWED", "empty allowlist allows nothing");
  assert.equal(active(o), 0);
});

test("invalid input never leaks a reservation", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  await readyLocal(o, { max_concurrency: 1 });
  for (const bad of [{ workspace: "../escape" }, { workspace: "" }, { command: [] }, { repo: "not a repo" }]) {
    assert.equal((await o.call("POST", "/tasks", { key: d.key, body: runReq(bad) })).status, 400, JSON.stringify(bad));
  }
  assert.equal(active(o), 0);
  assert.equal((await o.call("POST", "/tasks", { key: d.key, body: runReq() })).status, 201);
});

test("concurrent reservations never exceed max_concurrency", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  await withoutAutoLocal(o);
  await readyLocal(o, { max_concurrency: 2 });
  const rs = await Promise.all(Array.from({ length: 8 }, (_, i) => o.call("POST", "/tasks", { key: d.key, body: runReq({ workspace: `w${i}` }) })));
  assert.equal(rs.filter((r) => r.status === 201).length, 2);
  const busy = rs.find((r) => r.status !== 201)!;
  assert.equal(busy.body.code, "NO_CAPACITY");
  assert.match(busy.body.error, /concurrency slots busy/);
  assert.equal(active(o), 2);
});

test("overflow goes to the next account by priority, never to a paid one", async () => {
  const o = await ownerApp({ FREESTYLE_KEY: "fs-test-secret-value" }, async () => Response.json({ state: "running", statusCode: 0, stdout: "paid ran\n" }));
  const d = await o.device("laptop");
  await withoutAutoLocal(o);
  const first = await readyLocal(o, { priority: 1, max_concurrency: 1 });
  const second = await readyLocal(o, { priority: 2, max_concurrency: 1 });
  const paid = await o.account({ provider_id: "freestyle", name: "fs", priority: 0, secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, repo_allowlist: ["github.com/acme/*"] });
  assert.equal((await o.as("POST", `/accounts/${paid.id}/verify`, {})).body.status, "ready");

  const a = await o.call("POST", "/tasks", { key: d.key, body: runReq({ workspace: "a" }) });
  const b = await o.call("POST", "/tasks", { key: d.key, body: runReq({ workspace: "b" }) });
  assert.equal(a.body.account.id, first.id, "paid account has the best priority but is skipped");
  assert.equal(b.body.account.id, second.id);
  const c = await o.call("POST", "/tasks", { key: d.key, body: runReq({ workspace: "c" }) });
  assert.equal(c.body.code, "NO_CAPACITY", "full free accounts do not spill over to paid");

  // Naming the paid account is not enough either; allow_paid is required.
  const named = await o.call("POST", "/tasks", { key: d.key, body: runReq({ account: "fs" }) });
  assert.equal(named.body.code, "PAID_NOT_ALLOWED");
  const ok = await o.call("POST", "/tasks", { key: d.key, body: runReq({ account: "fs", allow_paid: true }) });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.task.state, "succeeded");
  assert.equal(ok.body.task.output_tail, "paid ran\n");
  assert.equal(ok.body.task.cost_cents, null, "provider did not report cost: unknown, not 0");
});

test("daily job limit and cost cap", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  await withoutAutoLocal(o);
  const acc = await readyLocal(o, { daily_job_limit: 2, max_concurrency: 5 });
  for (const w of ["a", "b"]) {
    const r = await o.call("POST", "/tasks", { key: d.key, body: runReq({ workspace: w }) });
    await o.call("POST", `/tasks/${r.body.task.id}/result`, { key: d.key, body: { exit_code: 0, output_tail: "" } });
  }
  const third = await o.call("POST", "/tasks", { key: d.key, body: runReq({ workspace: "c" }) });
  assert.equal(third.body.code, "NO_CAPACITY");
  assert.match(third.body.error, /daily job limit 2/);

  // SSH cost is unknown: under a cap, a task without a cost bound is refused (fail closed).
  const ssh = await readyLocal(o, { cost_cap_cents: 100, config: { host: "h", workdir: "/w" } }, "ssh");
  assert.equal(ssh.spent_cents, 0);
  const r = await o.call("POST", "/tasks", { key: d.key, body: runReq({ provider: "ssh" }) });
  assert.equal(r.body.code, "COST_UNKNOWN");
  // Unknown spend under a cap refuses too.
  await o.as("PATCH", `/accounts/${ssh.id}`, { spent_cents: null });
  assert.equal((await o.call("POST", "/tasks", { key: d.key, body: runReq({ provider: "ssh", estimated_cost_cents: 1 }) })).body.code, "COST_UNKNOWN");
  // A known spend at the cap blocks.
  await o.as("PATCH", `/accounts/${ssh.id}`, { spent_cents: 100 });
  assert.equal((await o.call("POST", "/tasks", { key: d.key, body: runReq({ provider: "ssh", estimated_cost_cents: 1 }) })).body.code, "COST_CAP_REACHED");
  assert.equal(acc.spent_cents, 0);
});

test("cancel releases the slot and rejects the late result", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  await readyLocal(o, { max_concurrency: 1 });
  const r = await o.call("POST", "/tasks", { key: d.key, body: runReq() });
  assert.equal(active(o), 1);
  const c = await o.as("POST", `/tasks/${r.body.task.id}/cancel`, {});
  assert.equal(c.body.state, "cancelled");
  assert.equal(active(o), 0);
  const late = await o.call("POST", `/tasks/${r.body.task.id}/result`, { key: d.key, body: { exit_code: 0, output_tail: "" } });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, "CANCELLED");
  // The freed slot is usable again.
  assert.equal((await o.call("POST", "/tasks", { key: d.key, body: runReq() })).status, 201);
});

test("provider connection failure fails the task and frees the slot", async () => {
  const o = await ownerApp({ FREESTYLE_KEY: "fs-secret" }, async () => {
    throw new TypeError("fetch failed");
  });
  const d = await o.device("laptop");
  const acc = await o.account({ provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, repo_allowlist: ["github.com/acme/web"] });
  o.DB.db.prepare("UPDATE accounts SET status = 'ready' WHERE id = ?").run(acc.id);
  const r = await o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true }) });
  assert.equal(r.status, 502);
  assert.equal(r.body.code, "PROVIDER_UNREACHABLE");
  assert.equal(active(o), 0);
  const t = (await o.as("GET", "/tasks")).body[0];
  assert.equal(t.state, "failed");
  assert.equal(t.cost_cents, null);
});

test("expired leases do not block new reservations", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  await readyLocal(o, { max_concurrency: 1 });
  const old = await o.call("POST", "/tasks", { key: d.key, body: runReq() });
  o.DB.db.prepare("UPDATE resources SET lease_expires_at = 0").run();
  assert.equal((await o.call("POST", "/tasks", { key: d.key, body: runReq({ workspace: "t2" }) })).status, 201);
  // The abandoned task was failed by the sweep; its late result is refused.
  const late = await o.call("POST", `/tasks/${old.body.task.id}/result`, { key: d.key, body: { exit_code: 0, output_tail: "" } });
  assert.equal(late.status, 409);
  assert.match(late.body.error, /lease expired/);
  assert.equal(active(o), 1);
});

test("unverified accounts are never picked", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  await withoutAutoLocal(o);
  await o.account({ provider_id: "colab", name: "colab-1", config: { session: "s1" }, repo_allowlist: ["github.com/acme/*"] });
  await o.account({ provider_id: "local", name: "fresh", repo_allowlist: ["github.com/acme/*"] });
  const r = await o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true }) });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /colab-1.*not ready \(unverified\)/);
  assert.match(r.body.error, /fresh.*not ready \(unverified\)/);
});

test("Edit → Save of safe fields keeps a local-runner account verified; identity, target or access changes reset it", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  const run = (provider: string, workspace: string) => o.call("POST", "/tasks", { key: d.key, body: runReq({ provider, workspace, estimated_cost_cents: 10 }) });
  const ssh = await readyLocal(o, { cost_cap_cents: 1000, config: { host: "box", workdir: "/w" } }, "ssh");
  const local = await readyLocal(o);
  // What the dashboard's Edit form sends: every field, the unchanged ones too (config with
  // its keys in another order).
  const form = (a: any, change: Record<string, unknown>) => ({
    name: a.name, priority: a.priority, config: Object.fromEntries(Object.entries(a.config).reverse()), repo_allowlist: a.repo_allowlist,
    max_concurrency: a.max_concurrency, daily_job_limit: a.daily_job_limit, cost_cap_cents: a.cost_cap_cents, ...change,
  });
  for (const [a, change] of [
    [ssh, { cost_cap_cents: 3000 }],
    [ssh, { priority: 7, spent_cents: 0 }],
    [ssh, { enabled: true, max_concurrency: 3, daily_job_limit: 50 }],
    [ssh, { config: { workdir: "/w", host: "box" } }],
    [local, { priority: 1, cost_cap_cents: null }],
  ] as [any, Record<string, unknown>][]) {
    const r = await o.as("PATCH", `/accounts/${a.id}`, form(a, change));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, "ready", `${a.provider_id} ${JSON.stringify(change)} keeps it verified`);
  }
  // Runs at once, no doctor needed.
  assert.equal((await run("ssh", "after-cap")).status, 201);
  assert.equal((await run("local", "after-prio")).status, 201);

  for (const change of [{ config: { host: "other-box", workdir: "/w" } }, { config: { host: "box", workdir: "/srv" } }, { name: "renamed" }, { repo_allowlist: ["github.com/acme/*", "github.com/other/*"] }, { runner_device_id: d.id }]) {
    await o.as("POST", `/accounts/${ssh.id}/runner-check`, { ok: true, detail: "rechecked" });
    const now = (await o.as("GET", "/accounts")).body.find((x: any) => x.id === ssh.id);
    const r = await o.as("PATCH", `/accounts/${ssh.id}`, form(now, change));
    assert.equal(r.body.status, "unverified", `${JSON.stringify(change)} resets verification`);
    const blocked = await run("ssh", `after-${Object.keys(change)[0]}`);
    assert.equal(blocked.body.code, "FORBIDDEN", "runs wait for doctor / re-verify");
  }
});

test("a verification only counts for the settings it checked: a PATCH mid-verify wins, concurrent PATCHes stay unverified", async () => {
  let release!: () => void;
  let gate: Promise<void> | null = null;
  let checks = 0;
  const o = await ownerApp({ FREESTYLE_KEY: "fs-secret-value" }, async () => {
    checks++;
    if (gate) await gate;
    return Response.json({ state: "running" });
  });
  const acc = await o.account({ provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, repo_allowlist: ["github.com/acme/*"] });
  const get = async () => (await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id);

  // Unchanged settings: the verify marks it ready.
  assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "ready");

  // The verify of vm1 answers only after the target moved to vm2: vm2 was never checked.
  gate = new Promise<void>((r) => (release = r));
  const verifying = o.as("POST", `/accounts/${acc.id}/verify`, {});
  while (checks < 2) await new Promise((r) => setTimeout(r, 5));
  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { config: { vm_id: "vm2" } })).body.status, "unverified");
  release();
  const dropped = (await verifying).body;
  assert.equal(dropped.status, "unverified", "a stale verify is dropped");
  assert.equal(dropped.saved, false, "and says it was not saved");
  assert.equal((await get()).status, "unverified");
  gate = null;
  const fresh = (await o.as("POST", `/accounts/${acc.id}/verify`, {})).body;
  assert.equal(fresh.status, "ready", "a fresh verify of vm2 counts");
  assert.equal(fresh.saved, true);

  // Two Edit → Saves at once, one moving the target: whichever lands last, it is not left verified.
  for (let i = 0; i < 5; i++) {
    const vm = `vm-${i}`;
    await Promise.all([
      o.as("PATCH", `/accounts/${acc.id}`, { config: { vm_id: vm } }),
      o.as("PATCH", `/accounts/${acc.id}`, { config: (await get()).config, priority: i }),
    ]);
    const now = await get();
    assert.equal(now.status, "unverified", JSON.stringify(now));
    assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "ready");
  }
});

test("an Edit form opened before another change cannot save over it", async () => {
  const o = await ownerApp();
  const acc = await o.account({ provider_id: "local", name: "box", priority: 10, repo_allowlist: ["github.com/acme/*"] });
  const opened = acc.settings_version;
  assert.equal(typeof opened, "number");
  // Someone else saves first, from a current form.
  const other = await o.as("PATCH", `/accounts/${acc.id}`, { priority: 20, settings_version: opened });
  assert.equal(other.status, 200);
  assert.equal(other.body.settings_version, opened + 1, "every save bumps the version");
  // The stale form is refused, and the other change stays.
  const stale = await o.as("PATCH", `/accounts/${acc.id}`, { priority: 30, settings_version: opened });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "CONFLICT");
  assert.match(stale.body.error, /changed since the form was opened/);
  const now = (await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id);
  assert.equal(now.priority, 20);
  // Without a version (CLI, Enable/Disable) the last write still wins.
  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { priority: 40 })).body.priority, 40);
});

test("a runner-check only counts for the settings it checked: a PATCH mid-check wins", async () => {
  const o = await ownerApp();
  const d = await o.device("runner", ["read", "run", "doctor"]);
  const ssh = await readyLocal(o, { config: { host: "box", workdir: "/w" } }, "ssh");
  assert.equal((await o.as("PATCH", `/accounts/${ssh.id}`, { runner_device_id: d.id })).status, 200);
  const check = (body: ReadableStream | string) =>
    handle(
      new Request(`${ORIGIN}/api/v1/accounts/${ssh.id}/runner-check`, {
        method: "POST",
        headers: { authorization: `Bearer ${d.key}`, "content-type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit),
      o.env as never,
      () => Promise.reject(new Error("no network")),
    ).then(async (r) => ({ status: r.status, body: await r.json() }));

  // Unchanged settings: the check marks it ready.
  assert.equal((await check(JSON.stringify({ ok: true, detail: "checked box" }))).body.status, "ready");

  // The device checked host "box"; its report arrives only after the host moved to "other".
  let send!: () => void;
  const sent = new Promise<void>((r) => (send = r));
  const late = check(
    new ReadableStream({
      async pull(ctl) {
        await sent;
        ctl.enqueue(new TextEncoder().encode(JSON.stringify({ ok: true, detail: "checked box" })));
        ctl.close();
      },
    }),
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await o.as("PATCH", `/accounts/${ssh.id}`, { config: { host: "other", workdir: "/w" } })).body.status, "unverified");
  send();
  const r = await late;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "unverified", "a stale check is dropped");
  assert.equal(r.body.saved, false, "and says it was not saved");
  assert.equal((await check(JSON.stringify({ ok: true, detail: "checked other" }))).body.status, "ready", "a fresh check counts");
});
