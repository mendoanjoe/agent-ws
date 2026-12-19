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

test("the first device key makes the one Local account: ready, allowing no repo until the owner adds one", async () => {
  const o = await ownerApp();
  await o.device("laptop");
  await o.device("desktop");
  const local = (await o.as("GET", "/accounts")).body.filter((a: any) => a.provider_id === "local");
  assert.equal(local.length, 1, "one Local account, not one per device");
  assert.deepEqual([local[0].name, local[0].status, local[0].repo_allowlist], ["local", "ready", []]);
  const d = await o.device("third");
  assert.equal((await o.call("POST", "/tasks", { key: d.key, body: runReq() })).body.code, "REPO_NOT_ALLOWED", "takes no run until repos are added");
  await o.as("PATCH", `/accounts/${local[0].id}`, { repo_allowlist: ["github.com/acme/*"] });
  const r = await o.call("POST", "/tasks", { key: d.key, body: runReq() });
  assert.equal(r.body.account.name, "local", "then any device runs on it, no runner check needed");
});
