// Contract every adapter must meet, plus the per-provider facts that matter.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerApp } from "../../test/helpers.ts";
import type { AccountCtx } from "./adapter.ts";
import { ADAPTERS } from "./index.ts";

const IDS = ["vers", "boat", "freestyle", "instabox", "colab", "ssh", "local"];
const SECRET = "provider-secret-value-123";

const ctx = (over: Partial<AccountCtx> = {}): AccountCtx => ({
  id: "acc_1",
  name: "a",
  config: { vm_id: "vm1" },
  secret: SECRET,
  secret_ref: "KEY",
  fetch: async () => Response.json({}),
  ...over,
});

test("catalog has exactly the seven providers with honest manifests", () => {
  assert.deepEqual(Object.keys(ADAPTERS).sort(), [...IDS].sort());
  for (const a of Object.values(ADAPTERS)) {
    const m = a.manifest;
    assert.ok(m.setup.length, `${m.id} documents setup`);
    assert.equal(m.capabilities.exec, typeof a.exec === "function" || m.runner === "local" && m.id !== "colab", `${m.id} exec flag matches code`);
    // Paid providers must say cost is metered; nothing claims a balance it cannot read.
    if (m.paid) assert.equal(m.cost_model, "metered");
    assert.equal(m.capabilities.balance, false, `${m.id} cannot read balances yet`);
    // The Worker runtime cannot spawn ssh/CLIs: local-runner adapters have no Worker exec.
    if (m.runner === "local") assert.equal(a.exec, undefined, `${m.id} must not exec inside the Worker`);
    if (m.runner === "managed") assert.ok(m.needs_secret);
    assert.ok(m.config_fields.every((f) => !/key|secret|token|pass/i.test(f.key)), `${m.id} config holds no secrets`);
  }
});

for (const id of IDS) {
  const a = ADAPTERS[id];
  test(`${id}: never reports ready without a real check`, async () => {
    const v = await a.verify(ctx({ secret: null }));
    assert.notEqual(v.status, "ready");
    assert.equal(v.balance_cents, null, "balance is unknown (null), not 0");
    assert.ok(v.detail.length > 0);
  });

  if (a.manifest.runner !== "managed") continue;

  test(`${id}: verify maps HTTP outcomes and never leaks the secret`, async () => {
    const seen: string[] = [];
    const ok = await a.verify(ctx({ fetch: async (u, init) => (seen.push(String(u), JSON.stringify(init)), new Response("{}", { status: 200 })) }));
    assert.equal(ok.status, "ready");
    assert.ok(seen[0].startsWith("https://"), "calls the provider over HTTPS");
    assert.ok(seen[1].includes(`Bearer ${SECRET}`), "secret is only sent as the auth header");
    const denied = await a.verify(ctx({ fetch: async () => new Response("", { status: 401 }) }));
    assert.equal(denied.status, "error");
    assert.match(denied.detail, /reconnect/);
    const down = await a.verify(ctx({ fetch: async () => { throw new TypeError("fetch failed"); } }));
    assert.equal(down.status, "error");
    for (const v of [ok, denied, down]) assert.ok(!v.detail.includes(SECRET));
  });
}

test("freestyle exec: runs in the configured VM, quotes argv, cost unknown", async () => {
  let req: { url: string; body: any } | null = null;
  const r = await ADAPTERS.freestyle.exec!(
    ctx({ fetch: async (u, init) => ((req = { url: String(u), body: JSON.parse(String(init!.body)) }), Response.json({ exitCode: 3, stdout: "o", stderr: "e" })) }),
    ["echo", "it's"],
  );
  assert.equal(req!.url, "https://api.freestyle.sh/v1/vms/vm1/exec-await");
  assert.equal(req!.body.command, `echo 'it'\\''s'`);
  assert.deepEqual(r, { exit_code: 3, output: "oe", cost_cents: null });
  assert.equal((await ADAPTERS.freestyle.verify(ctx({ config: {} }))).status, "needs_setup");
});

test("colab: each named account gets its own OAuth profile, exec stays off", async () => {
  const o = await ownerApp();
  const a1 = await o.account({ provider_id: "colab", name: "colab-personal" });
  const a2 = await o.account({ provider_id: "colab", name: "colab-lab" });
  const p1 = ADAPTERS.colab.runnerEnv!(a1.id).AGENT_WS_COLAB_PROFILE;
  const p2 = ADAPTERS.colab.runnerEnv!(a2.id).AGENT_WS_COLAB_PROFILE;
  assert.notEqual(p1, p2);
  assert.ok(p1.endsWith(a1.id) && p2.endsWith(a2.id));
  // The profile path is derived, not configurable, so two accounts cannot share one.
  assert.equal((await o.as("PATCH", `/accounts/${a1.id}`, { config: { profile: p2 } })).status, 400);
  assert.equal(ADAPTERS.colab.manifest.capabilities.exec, false);
});

test("managed verify without a secret explains the sv setup", async () => {
  const o = await ownerApp();
  const acc = await o.account({ provider_id: "vers", name: "v", secret_ref: "VERS_KEY_WORK" });
  const v = await o.as("POST", `/accounts/${acc.id}/verify`, {});
  assert.equal(v.body.status, "needs_setup");
  assert.match(v.body.status_detail, /sv set VERS_KEY_WORK/);
});

test("local-runner accounts are verified on the device, not by the Worker", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop");
  const acc = await o.account({ provider_id: "ssh", name: "box", config: { host: "box", workdir: "/srv" } });
  assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "unverified");
  const bad = await o.call("POST", `/accounts/${acc.id}/runner-check`, { key: d.key, body: { ok: false, detail: "ssh: Permission denied (publickey)" } });
  assert.equal(bad.body.status, "needs_setup");
  const vers = await o.account({ provider_id: "vers", name: "v" });
  assert.equal((await o.call("POST", `/accounts/${vers.id}/runner-check`, { key: d.key, body: { ok: true, detail: "x" } })).status, 400);
});
