// CSRF on cookie mutations, per-provider secret_ref names, and who may report runner checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BOOT, OWNER, app, ownerApp, readyLocal, runReq } from "./helpers.ts";

const EVIL = "https://evil.example";

test("every cookie mutation, bodyless ones included, needs a same-origin Origin", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  const victim = await o.device("victim");
  const acc = await readyLocal(o);
  const task = (await o.call("POST", "/tasks", { key: d.key, body: runReq() })).body.task;
  const routes: [string, string, unknown?][] = [
    ["POST", "/auth/logout"],
    ["POST", `/devices/${victim.id}/revoke`],
    ["POST", `/accounts/${acc.id}/verify`],
    ["POST", `/tasks/${task.id}/cancel`],
    ["POST", "/auth/login", OWNER],
    ["POST", "/auth/bootstrap", { ...OWNER, bootstrap_token: BOOT }],
    ["POST", "/accounts", { provider_id: "local", name: "csrf" }],
    ["PATCH", `/accounts/${acc.id}`, { enabled: false }],
    ["DELETE", `/accounts/${acc.id}`],
    ["POST", `/accounts/${acc.id}/runner-check`, { ok: false, detail: "csrf" }],
    ["POST", "/devices", { name: "csrf" }],
  ];
  for (const [m, p, body] of routes) {
    for (const [label, opts] of [
      ["no Origin", { origin: null }],
      ["cross-origin", { origin: EVIL }],
      ["Sec-Fetch-Site cross-site", { headers: { "sec-fetch-site": "cross-site" } }],
      ["look-alike origin", { origin: "http://x.evil.example" }],
    ] as const) {
      const r = await o.call(m, p, { cookie: o.cookie, body, ...opts });
      assert.equal(r.status, 403, `${m} ${p} (${label}): ${JSON.stringify(r.body)}`);
      assert.equal(r.body.code, "FORBIDDEN");
    }
  }
  // Nothing changed: session alive, device active, task reserved, account untouched.
  assert.equal((await o.as("GET", "/me")).status, 200);
  assert.equal((await o.call("GET", "/me", { key: victim.key })).status, 200);
  assert.equal((await o.as("GET", `/tasks/${task.id}`)).body.state, "reserved");
  // Two: the one under test and the Local account made with the first device key.
  const after = (await o.as("GET", "/accounts")).body;
  assert.deepEqual(after.map((a: any) => [a.enabled, a.status]), [[true, "ready"], [true, "ready"]]);
  assert.equal((await o.as("GET", "/devices")).body.length, 2);

  // Same-origin dashboard calls and Bearer CLI calls (no Origin) still work.
  assert.equal((await o.as("POST", `/tasks/${task.id}/cancel`, {})).body.state, "cancelled");
  const t2 = (await o.call("POST", "/tasks", { key: d.key, body: runReq() })).body.task;
  assert.equal((await o.call("POST", `/tasks/${t2.id}/cancel`, { key: d.key, origin: null })).body.state, "cancelled", "bodyless Bearer cancel");
  assert.equal((await o.call("POST", `/tasks/${t2.id}/cancel`, { key: d.key, origin: EVIL })).status, 409, "Bearer ignores Origin (no ambient credential)");
  assert.equal((await o.as("POST", "/auth/logout")).status, 200);
  // A cross-site page cannot sign the owner in either (login CSRF).
  assert.equal((await app().call("POST", "/auth/login", { body: OWNER, origin: EVIL })).status, 403);
});

test("secret_ref: only the provider's own prefix, never a binding or another provider's key", async () => {
  const seen: string[] = [];
  const o = await ownerApp({ VERS_KEY_WORK: "vers-secret", BOAT_KEY: "boat-secret" }, async (_u, init) => {
    seen.push(JSON.stringify(init?.headers ?? {}));
    return Response.json({ id: "c1", status: "running", state: "running" });
  });
  const ok: [string, string][] = [["vers", "VERS_KEY_WORK"], ["boat", "BOAT_KEY"], ["instabox", "INSTABOX_TOKEN_2"], ["freestyle", "FREESTYLE_KEY"]];
  for (const [p, ref] of ok) assert.equal((await o.as("POST", "/accounts", { provider_id: p, name: `ok-${p}`, secret_ref: ref })).status, 201, `${p} ${ref}`);
  const bad: [string, unknown][] = [
    ["vers", "BOOTSTRAP_TOKEN"],
    ["vers", "DB"],
    ["vers", "ASSETS"],
    ["boat", "VERS_KEY_WORK"],
    ["vers", "VERS_"],
    ["vers", "vers_key_work"],
    ["vers", "VERS-KEY"],
    ["freestyle", "FREESTYLE_" + "A".repeat(60)],
    ["vers", 42],
    ["colab", "COLAB_KEY"],
    ["ssh", "SSH_KEY"],
    ["local", "LOCAL_X"],
  ];
  for (const [p, ref] of bad) {
    const r = await o.as("POST", "/accounts", { provider_id: p, name: `bad-${Math.random()}`, secret_ref: ref });
    assert.equal(r.status, 400, `${p} ${String(ref)}: ${JSON.stringify(r.body)}`);
  }
  const vers = (await o.as("GET", "/accounts")).body.find((a: any) => a.name === "ok-vers");
  assert.equal((await o.as("PATCH", `/accounts/${vers.id}`, { secret_ref: "BOAT_KEY" })).status, 400);

  // Defense in depth: a row edited in D1 to name BOOTSTRAP_TOKEN is never read or sent.
  o.DB.db.prepare("UPDATE accounts SET secret_ref = 'BOOTSTRAP_TOKEN', config = '{\"computer_id\":\"c1\"}' WHERE id = ?").run(vers.id);
  const v = await o.as("POST", `/accounts/${vers.id}/verify`, {});
  assert.equal(v.body.status, "needs_setup");
  assert.ok(!seen.join("\n").includes(BOOT), "the bootstrap token never left the Worker");
  o.DB.db.prepare("UPDATE accounts SET status = 'ready', repo_allowlist = '[\"github.com/acme/*\"]' WHERE id = ?").run(vers.id);
  const d = await o.device("laptop");
  const r = await o.call("POST", "/tasks", { key: d.key, body: runReq({ account: "ok-vers", allow_paid: true }) });
  assert.equal(r.body.code, "FORBIDDEN");
  assert.match(r.body.error, /secret_ref must be a Worker secret NAME starting with VERS_/);
  assert.ok(!seen.join("\n").includes(BOOT));
});

test("runner-check: doctor scope and the bound runner device only (or the owner)", async () => {
  const o = await ownerApp();
  const runOnly = await o.device("run-only", ["read", "run"]);
  const doc = await o.device("doctor", ["read", "doctor"]);
  const otherDoc = await o.device("other-doctor", ["doctor"]);
  const acc = await o.account({ provider_id: "ssh", name: "box", config: { host: "h", workdir: "/w" }, repo_allowlist: ["github.com/acme/*"] });
  const check = (key: string, ok = true) => o.call("POST", `/accounts/${acc.id}/runner-check`, { key, body: { ok, detail: "on device" } });
  const status = async () => (await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id).status;

  assert.equal((await check(runOnly.key)).status, 403, "run scope alone cannot report");
  assert.equal((await check(doc.key)).status, 403, "doctor scope but no binding");
  assert.equal(await status(), "unverified", "unchanged");

  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { runner_device_id: doc.id })).body.runner_device_id, doc.id);
  const other = await check(otherDoc.key);
  assert.equal(other.status, 403, "doctor scope, bound to another device");
  assert.match(other.body.error, /another device/);
  assert.equal(await status(), "unverified");
  const good = await check(doc.key);
  assert.equal(good.status, 200);
  assert.equal(good.body.status, "ready");
  assert.equal((await check(runOnly.key, false)).status, 403);
  assert.equal(await status(), "ready", "an unbound device cannot flip it back");

  // Rebinding resets readiness; bad bindings are refused.
  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { runner_device_id: otherDoc.id })).body.status, "unverified");
  await o.as("POST", `/devices/${runOnly.id}/revoke`, {});
  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { runner_device_id: runOnly.id })).status, 400, "revoked device");
  assert.equal((await o.as("PATCH", `/accounts/${acc.id}`, { runner_device_id: "dev_nope" })).status, 400);
  assert.equal((await o.as("POST", "/accounts", { provider_id: "vers", name: "v", secret_ref: "VERS_K", runner_device_id: doc.id })).status, 400, "managed accounts take no runner device");
  // The owner session may still record a check (from the dashboard).
  assert.equal((await o.as("POST", `/accounts/${acc.id}/runner-check`, { ok: true, detail: "owner" })).body.status, "ready");
  assert.equal((await o.as("POST", "/devices", { name: "all", scopes: ["read", "run", "doctor"] })).status, 201);
  assert.deepEqual((await o.as("POST", "/devices", { name: "default" })).body.device.scopes, ["read", "run"], "doctor is opt-in");
});
