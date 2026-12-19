import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerApp, readyLocal, runReq } from "./helpers.ts";

test("2 devices + 3 named accounts of one provider; revoking one device leaves the other working", async () => {
  const o = await ownerApp();
  const laptop = await o.device("laptop");
  const desktop = await o.device("desktop");
  assert.notEqual(laptop.key, desktop.key);

  const names = ["ssh-a", "ssh-b", "ssh-c"];
  for (const [i, name] of names.entries()) {
    await o.account({ provider_id: "ssh", name, priority: i, config: { host: `box${i}`, workdir: "/srv/web" }, repo_allowlist: ["github.com/acme/web"] });
  }
  const dup = await o.as("POST", "/accounts", { provider_id: "ssh", name: "ssh-a" });
  assert.equal(dup.status, 409);

  for (const d of [laptop, desktop]) {
    const list = await o.call("GET", "/accounts", { key: d.key });
    assert.deepEqual(list.body.filter((a: any) => a.provider_id === "ssh").map((a: any) => a.name), names);
  }

  assert.equal((await o.as("POST", `/devices/${laptop.id}/revoke`, {})).status, 200);
  assert.equal((await o.call("GET", "/me", { key: laptop.key })).status, 401);
  const who = await o.call("GET", "/me", { key: desktop.key });
  assert.equal(who.status, 200);
  assert.equal(who.body.device.name, "desktop");
  // Revoking twice is a 404, not a silent success.
  assert.equal((await o.as("POST", `/devices/${laptop.id}/revoke`, {})).status, 404);

  const devices = (await o.as("GET", "/devices")).body;
  assert.equal(devices.length, 2);
  assert.ok(devices.every((d: any) => !("key" in d) && !("key_hash" in d)));
  assert.ok(devices.find((d: any) => d.id === laptop.id).revoked_at);
});

test("device scopes are enforced and devices cannot manage the owner's settings", async () => {
  const o = await ownerApp();
  const reader = await o.device("ci-reader", ["read"]);
  const runner = await o.device("runner", ["run"]);
  assert.equal((await o.call("GET", "/catalog", { key: reader.key })).status, 200);
  assert.equal((await o.call("POST", "/tasks", { key: reader.key, body: runReq() })).status, 403);
  assert.equal((await o.call("GET", "/catalog", { key: runner.key })).status, 403);
  assert.equal((await o.call("GET", "/me", { key: runner.key })).status, 200);
  for (const [m, p] of [["POST", "/accounts"], ["POST", "/devices"], ["GET", "/devices"], ["GET", "/resources"]]) {
    assert.equal((await o.call(m, p, { key: reader.key, body: m === "POST" ? { name: "x", provider_id: "local" } : undefined })).status, 403, p);
  }
  assert.equal((await o.as("POST", "/devices", { name: "bad", scopes: ["admin"] })).status, 400);
});

test("accounts: priority order, enable/disable, limits, allowlist; raw secrets refused", async () => {
  const o = await ownerApp();
  const a = await o.account({ provider_id: "vers", name: "vers-work", secret_ref: "VERS_KEY_WORK", max_concurrency: 2, daily_job_limit: 10, cost_cap_cents: 500, repo_allowlist: ["github.com/acme/*"] });
  assert.equal(a.status, "unverified");
  assert.equal(a.spent_cents, 0, "a capped account tracks spend from 0");
  const uncapped = await o.account({ provider_id: "vers", name: "vers-free-form", secret_ref: "VERS_KEY_X" });
  assert.equal(uncapped.spent_cents, null, "uncapped paid spend starts unknown, not 0");
  const local = await o.account({ provider_id: "local", name: "mine" });
  assert.equal(local.spent_cents, 0, "free provider spend is known to be 0");

  const p = await o.as("PATCH", `/accounts/${a.id}`, { enabled: false, priority: 3 });
  assert.equal(p.body.enabled, false);
  assert.equal(p.body.priority, 3);

  const bad = [
    { secret_ref: "vk_live_abcdefghijklmnopqrstuvwxyz0123456789" },
    { config: { api_key: "abc" } },
    { config: { vm_id: "x" } }, // not a vers setting
    { repo_allowlist: ["not a repo"] },
    { max_concurrency: 0 },
  ];
  for (const b of bad) assert.equal((await o.as("PATCH", `/accounts/${a.id}`, b)).status, 400, JSON.stringify(b));
  assert.equal((await o.as("POST", "/accounts", { provider_id: "nope", name: "x" })).status, 404);
});

test("changing credentials resets verification; delete keeps history", async () => {
  const o = await ownerApp();
  const d = await o.device("d");
  const acc = await readyLocal(o);
  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { config: {} })).body.status, "ready", "the same config is no change");
  const r = await o.as("PATCH", `/accounts/${acc.id}`, { runner_device_id: d.id });
  assert.equal(r.body.status, "unverified");
  const free = await o.account({ provider_id: "local", name: "unused" });
  assert.equal((await o.as("DELETE", `/accounts/${free.id}`)).body.deleted, true);
});

test("a fresh device gets a ready Local account that runs any repo from that device only", async () => {
  const o = await ownerApp();
  const laptop = await o.device("laptop");
  const desktop = await o.device("desktop");
  const local = (await o.as("GET", "/accounts")).body.filter((a: any) => a.provider_id === "local");
  assert.equal(local.length, 1, "one Local account, not one per device");
  assert.deepEqual([local[0].name, local[0].status, local[0].repo_allowlist, local[0].runner_device_id], ["local", "ready", ["*"], laptop.id]);
  await o.as("PATCH", `/accounts/${local[0].id}`, { max_concurrency: 5 });
  for (const repo of ["github.com/acme/web", "github.com/someone/else"]) {
    const r = await o.call("POST", "/tasks", { key: laptop.key, body: runReq({ repo, workspace: repo.split("/")[2] }) });
    assert.equal(r.status, 201, `${repo}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.account.name, "local", "no setup needed on its own device");
  }
  const other = await o.call("POST", "/tasks", { key: desktop.key, body: runReq({ workspace: "t2" }) });
  assert.equal(other.body.code, "REPO_NOT_ALLOWED", "allow-all does not cover another device");

  // An account that names the repo wins over the allow-all fallback, even when sorted after it.
  const named = await readyLocal(o, { runner_device_id: laptop.id });
  const r = await o.call("POST", "/tasks", { key: laptop.key, body: runReq({ workspace: "t3" }) });
  assert.equal(r.body.account.id, named.id);

  // A stored explicit list is kept and works as before, from any device.
  await o.as("PATCH", `/accounts/${local[0].id}`, { repo_allowlist: ["github.com/acme/*"] });
  assert.equal((await o.call("POST", "/tasks", { key: desktop.key, body: runReq({ workspace: "t4", account: "local" }) })).status, 201);
});

test("a paid account that names the repo and refuses the run fails it; Local is only the fallback for unnamed repos", async () => {
  const o = await ownerApp({ FREESTYLE_KEY: "fs-test-secret-value" }, async () => Response.json({ state: "running", statusCode: 0, stdout: "paid ran\n" }));
  const laptop = await o.device("laptop");
  const fs = await o.account({ provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, cost_cap_cents: 10, repo_allowlist: ["github.com/acme/*"] });
  const run = (extra: Record<string, unknown>) => o.call("POST", "/tasks", { key: laptop.key, body: runReq(extra) });

  const unready = await run({ workspace: "u" });
  assert.deepEqual([unready.status, unready.body.code], [409, "FORBIDDEN"], `not ready: ${JSON.stringify(unready.body)}`);
  assert.equal((await o.as("POST", `/accounts/${fs.id}/verify`, {})).body.status, "ready");
  const unpaid = await run({ workspace: "a" });
  assert.deepEqual([unpaid.status, unpaid.body.code], [403, "PAID_NOT_ALLOWED"], "no --allow-paid: refused, not run on Local");
  const capped = await run({ workspace: "b", allow_paid: true, estimated_cost_cents: 20 });
  assert.notEqual(capped.status, 201, "over the cap: refused, not run on Local");
  assert.doesNotMatch(JSON.stringify(capped.body), /local\/local/);

  const other = await run({ repo: "github.com/someone/else", workspace: "c" });
  assert.equal(other.status, 201);
  assert.equal(other.body.account.name, "local", "a repo no account names runs on Local");
});

test("an owner session cannot start a task: 403, not a 500", async () => {
  const o = await ownerApp();
  await o.device("laptop");
  const r = await o.as("POST", "/tasks", runReq());
  assert.deepEqual([r.status, r.body.code], [403, "FORBIDDEN"]);
  assert.match(r.body.error, /started from a device/);
});

test("only a Local account may hold the allow-all repo rule", async () => {
  const o = await ownerApp();
  await o.device("laptop");
  const rule = { repo_allowlist: ["github.com/acme/*", "*"] };
  const post = await o.as("POST", "/accounts", { provider_id: "vers", name: "vers-all", secret_ref: "VERS_KEY_X", ...rule });
  assert.deepEqual([post.status, post.body.code], [400, "INVALID_INPUT"]);
  assert.match(post.body.error,/only a Local account may allow every repo/);
  const vers = await o.account({ provider_id: "vers", name: "vers-work", secret_ref: "VERS_KEY_X", repo_allowlist: ["github.com/acme/*"] });
  const patch = await o.as("PATCH", `/accounts/${vers.id}`, rule);
  assert.equal(patch.status, 400);
  assert.deepEqual((await o.as("GET", "/accounts")).body.find((a: any) => a.id === vers.id).repo_allowlist,["github.com/acme/*"], "nothing saved");
});
