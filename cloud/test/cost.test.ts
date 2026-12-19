// Atomic cost-cap reservations: slot + cost bound reserved together, and
// idempotent reconciliation that never double-charges or leaks capacity.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerApp, readyLocal, runReq, withoutAutoLocal } from "./helpers.ts";

async function capped(cap: number, extra: Record<string, unknown> = {}) {
  const o = await ownerApp();
  const d = await o.device("laptop");
  const acc = await readyLocal(o, { cost_cap_cents: cap, max_concurrency: 10, config: { host: "box", workdir: "/w" }, ...extra }, "ssh");
  const run = (est: number | null, ws = `w${Math.random().toString(36).slice(2, 7)}`) =>
    o.call("POST", "/tasks", { key: d.key, body: runReq({ provider: "ssh", workspace: ws, estimated_cost_cents: est }) });
  const result = (id: string, body: Record<string, unknown>) => o.call("POST", `/tasks/${id}/result`, { key: d.key, body: { exit_code: 0, output_tail: "", ...body } });
  const account = async () => (await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id);
  return { o, d, acc, run, result, account };
}

test("two concurrent jobs that each fit but together exceed the cap: exactly one reserves", async () => {
  const { run, result, account, o } = await capped(100);
  const [a, b] = await Promise.all([run(60), run(60)]);
  const ok = [a, b].filter((r) => r.status === 201);
  const no = [a, b].filter((r) => r.status !== 201);
  assert.equal(ok.length, 1);
  assert.equal(no.length, 1);
  assert.equal(no[0].body.code, "COST_CAP_REACHED"); // the CLI maps this to LIMIT_EXCEEDED
  assert.match(no[0].body.error, /spent 0 \+ reserved 60 \+ estimate 60 cents exceeds cap 100/);
  assert.equal((await account()).reserved_cents, 60);

  // Provider gave no actual cost: the reserved bound is charged, once.
  const id = ok[0].body.task.id;
  assert.equal((await result(id, { cost_cents: null })).status, 200);
  let acc = await account();
  assert.deepEqual([acc.spent_cents, acc.reserved_cents], [60, 0]);
  const again = await result(id, { cost_cents: 5 });
  assert.equal(again.status, 409);
  acc = await account();
  assert.deepEqual([acc.spent_cents, acc.reserved_cents], [60, 0], "a repeated finish charges nothing");

  // 60 + 40 fits exactly; cancelled, it releases without charging.
  const fits = await run(40);
  assert.equal(fits.status, 201);
  assert.equal((await run(1)).body.code, "COST_CAP_REACHED", "60 spent + 40 reserved leaves no room");
  await o.as("POST", `/tasks/${fits.body.task.id}/cancel`, {});
  acc = await account();
  assert.deepEqual([acc.spent_cents, acc.reserved_cents], [60, 0]);
  assert.equal((await result(fits.body.task.id, { cost_cents: 40 })).body.code, "CANCELLED", "finish after cancel");
  assert.equal((await account()).spent_cents, 60);
  assert.equal((await run(41)).body.code, "COST_CAP_REACHED");
  assert.equal((await run(40)).status, 201);
});

test("many concurrent reservations never exceed the cap", async () => {
  const { run, account } = await capped(100);
  const rs = await Promise.all(Array.from({ length: 10 }, () => run(30)));
  assert.equal(rs.filter((r) => r.status === 201).length, 3);
  assert.equal((await account()).reserved_cents, 90);
});

test("server cost floor: a reported cost below the reserved bound (even 0) is charged the bound; above it, the report", async () => {
  const { run, result, account } = await capped(1000);
  const low = await run(60);
  const r = await result(low.body.task.id, { cost_cents: 25 });
  assert.equal(r.body.cost_cents, 60, "max(reserved 60, reported 25)");
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [60, 0]);
  assert.equal((await result(low.body.task.id, { cost_cents: 25 })).status, 409);
  assert.equal((await account()).spent_cents, 60, "settled once");

  const zero = await run(40);
  assert.equal((await result(zero.body.task.id, { cost_cents: 0 })).body.cost_cents, 40, "a 0 report cannot bypass the cap");
  assert.equal((await account()).spent_cents, 100);

  const high = await run(30);
  assert.equal((await result(high.body.task.id, { cost_cents: 45 })).body.cost_cents, 45, "a higher actual cost is charged as reported");
  assert.equal((await account()).spent_cents, 145);

  const bad = await run(10);
  for (const c of [-1, 1.5, "7"]) assert.equal((await result(bad.body.task.id, { cost_cents: c })).status, 400, `cost_cents ${c}`);
  assert.equal((await account()).reserved_cents, 10, "a rejected report settles nothing");
});

test("no cost bound under a cap fails closed", async () => {
  const { run, account } = await capped(100);
  const r = await run(null);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "COST_UNKNOWN");
  assert.equal((await run(0)).body.code, "COST_UNKNOWN", "a 0 bound for a billed provider is refused");
  assert.equal((await account()).reserved_cents, 0);
});

test("lease expiry releases the bound without charging", async () => {
  const { run, result, account, o } = await capped(100);
  const t = await run(70);
  o.DB.db.prepare("UPDATE resources SET lease_expires_at = 0").run();
  assert.equal((await run(30)).status, 201, "expired bound no longer counts");
  assert.equal((await result(t.body.task.id, { cost_cents: 70 })).status, 409);
  const acc = await account();
  assert.equal(acc.spent_cents, 0);
  assert.equal(acc.reserved_cents, 30);
});

test("managed: success charges the bound when cost is unknown; provider failure charges nothing", async () => {
  let fail: false | "down" | "garbled" = false;
  const o = await ownerApp({ FREESTYLE_KEY: "fs-secret-value" }, async (u) => {
    if (fail === "down") throw new TypeError("fetch failed");
    if (fail === "garbled" && String(u).endsWith("/exec-await")) return new Response("<html>gateway", { status: 200 });
    return Response.json({ state: "running", statusCode: 0, stdout: "ok\n", stderr: "" });
  });
  const d = await o.device("laptop");
  await withoutAutoLocal(o);
  const acc = await o.account({ provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, cost_cap_cents: 50, repo_allowlist: ["github.com/acme/*"] });
  assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "ready");
  const go = () => o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true, estimated_cost_cents: 20 }) });
  const spent = async () => (await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id);
  assert.equal((await go()).body.task.state, "succeeded");
  assert.deepEqual([(await spent()).spent_cents, (await spent()).reserved_cents], [20, 0]);
  fail = "down";
  assert.equal((await go()).body.code, "PROVIDER_UNREACHABLE");
  assert.deepEqual([(await spent()).spent_cents, (await spent()).reserved_cents], [20, 0]);
  // Accepted (2xx) but unreadable: the command may have run, so the bound is charged.
  fail = "garbled";
  const g = await go();
  assert.equal(g.body.task.state, "failed");
  assert.match(g.body.task.error, /may have run/);
  assert.deepEqual([(await spent()).spent_cents, (await spent()).reserved_cents], [40, 0]);
  fail = false;
  assert.equal((await go()).body.code, "COST_CAP_REACHED", "40 spent + 20 > 50");
});

test("a managed command running at the provider cannot be cancelled out of its reservation", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const o = await ownerApp({ FREESTYLE_KEY: "fs-secret-value" }, async (u) => {
    if (String(u).endsWith("/exec-await")) await gate;
    return Response.json({ state: "running", statusCode: 0, stdout: "", stderr: "" });
  });
  const d = await o.device("laptop");
  const acc = await o.account({ provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, cost_cap_cents: 50, repo_allowlist: ["github.com/acme/*"] });
  await o.as("POST", `/accounts/${acc.id}/verify`, {});
  const pending = o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true, estimated_cost_cents: 20 }) });
  await new Promise((r) => setTimeout(r, 20));
  const id = (await o.as("GET", "/tasks")).body[0].id;
  const c = await o.call("POST", `/tasks/${id}/cancel`, { key: d.key, body: {} });
  assert.equal(c.status, 409);
  assert.match(c.body.error, /managed command is running/);
  release();
  assert.equal((await pending).body.task.state, "succeeded");
  assert.equal((await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id).spent_cents, 20);
  assert.equal((await o.call("GET", `/tasks/${id}`, { key: d.key })).body.state, "succeeded", "GET /tasks/:id reads one task");
});

test("spend across cap changes: unknown is never turned into 0; an explicit baseline recovers; history survives removing the cap", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  const acc = await readyLocal(o, { max_concurrency: 5, config: { host: "box", workdir: "/w" } }, "ssh");
  assert.equal(acc.spent_cents, null, "uncapped billed spend starts unknown");
  const run = () => o.call("POST", "/tasks", { key: d.key, body: runReq({ provider: "ssh", workspace: `w${Math.random().toString(36).slice(2, 7)}`, estimated_cost_cents: 10 }) });

  // Adding a cap keeps spend unknown, so the cap fails closed.
  const capped = await o.as("PATCH", `/accounts/${acc.id}`, { cost_cap_cents: 100 });
  assert.deepEqual([capped.body.cost_cap_cents, capped.body.spent_cents], [100, null]);
  const refused = await run();
  assert.equal(refused.body.code, "COST_UNKNOWN");
  assert.match(refused.body.error, /spend is unknown/);

  // The owner's explicit baseline (what the provider shows as spent) unblocks it.
  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { spent_cents: 30 })).body.spent_cents, 30);
  for (const bad of [-1, 1.5, "30"]) assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { spent_cents: bad })).status, 400, String(bad));
  const t = await run();
  assert.equal(t.status, 201);
  await o.call("POST", `/tasks/${t.body.task.id}/result`, { key: d.key, body: { exit_code: 0, output_tail: "" } });
  assert.equal((await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id).spent_cents, 40);

  // Removing the cap keeps the tracked history; adding it back keeps it too.
  const uncapped = await o.as("PATCH", `/accounts/${acc.id}`, { cost_cap_cents: null });
  assert.deepEqual([uncapped.body.cost_cap_cents, uncapped.body.spent_cents], [null, 40]);
  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { cost_cap_cents: 45 })).body.spent_cents, 40);
  assert.equal((await run()).body.code, "COST_CAP_REACHED", "40 + 10 > 45");
});
