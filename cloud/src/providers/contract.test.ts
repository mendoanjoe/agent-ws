// Contract every adapter must meet, plus each provider's official request/response
// shapes (from its OpenAPI spec, cited in the adapter). All HTTP is mocked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerApp } from "../../test/helpers.ts";
import { type AccountCtx, parseSse } from "./adapter.ts";
import { ADAPTERS } from "./index.ts";

const IDS = ["vers", "boat", "freestyle", "instabox", "colab", "ssh", "local"];
const SECRET = "provider-secret-value-123";

type Seen = { url: string; method: string; headers: Record<string, string>; body: any };

/** Mock fetch answering by URL; records every request. */
function mock(routes: [RegExp, () => Response][]) {
  const seen: Seen[] = [];
  const fetcher = (async (u: string | URL, init?: RequestInit) => {
    seen.push({ url: String(u), method: init?.method ?? "GET", headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null });
    const hit = routes.find(([re]) => re.test(String(u)));
    return hit ? hit[1]() : new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { seen, fetcher };
}

const ctx = (config: Record<string, string>, fetcher: typeof fetch, secret: string | null = SECRET): AccountCtx => ({
  id: "acc_1",
  name: "a",
  config,
  secret,
  secret_ref: "KEY",
  fetch: fetcher,
});

// Per managed provider: explicit target, official target GET (state), official exec request and answer.
const MANAGED = {
  vers: {
    config: { computer_id: "c1" },
    target: [/api\.vers\.sh\/api\/v2\/computers\/c1$/, { state: "running" }, { state: "sleeping" }],
    exec: [/api\.vers\.sh\/api\/v2\/computers\/c1\/exec$/, { exit_code: 3, stdout: "o", stderr: "e" }],
    request: (b: any) => assert.deepEqual(b, { command: ["echo", "it's"], timeout_secs: 300 }),
    auth: (h: Record<string, string>) => h.authorization === `Bearer ${SECRET}`,
    list: [/api\.vers\.sh\/api\/v2\/computers\?limit=50$/, { computers: [{ computer_id: "c1", state: "running" }], next_cursor: null }],
  },
  boat: {
    config: { sandbox_id: "bx_23456789" },
    target: [/boat\.dev\/api\/v1\/sandboxes\/bx_23456789$/, { ok: true, sandbox: { id: "bx_23456789", state: "idle" } }, { ok: true, sandbox: { state: "archived" } }],
    exec: [/boat\.dev\/api\/v1\/sandboxes\/bx_23456789\/commands$/, { ok: true, success: false, exitCode: 3, stdout: "o", stderr: "e", timedOut: false }],
    request: (b: any) => assert.deepEqual(b, { command: `echo 'it'\\''s'`, timeoutSeconds: 300 }),
    auth: (h: Record<string, string>) => h.authorization === `Bearer ${SECRET}`,
    list: [/boat\.dev\/api\/v1\/sandboxes\?limit=50&state=!archived$/, { ok: true, sandboxes: [{ id: "bx_23456789", state: "idle" }] }],
  },
  instabox: {
    config: { machine_id: "m_abc" },
    target: [/api\.instabox\.sh\/v1\/machines\/m_abc$/, { id: "m_abc", state: "running" }, { id: "m_abc", state: "suspended" }],
    exec: [/api\.instabox\.sh\/v1\/machines\/m_abc\/exec$/, { exitCode: 3, stdout: "o", stderr: "e", timedOut: false, truncated: false }],
    request: (b: any) => assert.deepEqual(b, { argv: ["echo", "it's"], timeoutSeconds: 300 }),
    auth: (h: Record<string, string>) => h["x-api-key"] === SECRET && !h.authorization,
    list: [/api\.instabox\.sh\/v1\/machines\?limit=50$/, { machines: [{ id: "m_abc", state: "running" }], nextCursor: null }],
  },
  freestyle: {
    config: { vm_id: "vm1" },
    target: [/api\.freestyle\.sh\/v5\/vms\/vm1$/, { id: "vm1", state: "running" }, { id: "vm1", state: "paused" }],
    exec: [/api\.freestyle\.sh\/v5\/vms\/vm1\/exec-await$/, { statusCode: 3, stdout: "o", stderr: "e" }],
    request: (b: any) => assert.deepEqual(b, { command: `echo 'it'\\''s'`, timeoutMs: 300000 }),
    auth: (h: Record<string, string>) => h.authorization === `Bearer ${SECRET}`,
    list: [/api\.freestyle\.sh\/v5\/vms\?limit=50$/, { vms: [{ id: "vm1", state: "running" }], totalCount: 1, runningCount: 1 }],
  },
} as const;

test("catalog has exactly the seven providers with honest manifests", () => {
  assert.deepEqual(Object.keys(ADAPTERS).sort(), [...IDS].sort());
  for (const a of Object.values(ADAPTERS)) {
    const m = a.manifest;
    assert.ok(m.setup.length, `${m.id} documents setup`);
    assert.ok(m.capabilities.exec, `${m.id} runs commands on an explicit target`);
    if (m.paid) assert.equal(m.cost_model, "metered");
    // The Worker runtime cannot spawn ssh/CLIs: local-runner adapters have no Worker exec.
    if (m.runner === "local") assert.equal(a.exec, undefined, `${m.id} must not exec inside the Worker`);
    if (m.runner === "managed") {
      assert.ok(m.needs_secret && typeof a.exec === "function" && typeof a.discover === "function", `${m.id}: a pasted key is checked on save`);
      assert.ok(m.config_fields.some((f) => f.required && /_id$/.test(f.key)), `${m.id} needs an explicit existing target id`);
    }
    assert.ok(m.config_fields.every((f) => !/key|secret|token|pass/i.test(f.key)), `${m.id} config holds no secrets`);
  }
});

for (const id of IDS) {
  test(`${id}: never reports ready without a real check`, async () => {
    const v = await ADAPTERS[id].verify(ctx({}, mock([]).fetcher, null));
    assert.notEqual(v.status, "ready");
    assert.equal(v.balance_cents, null, "balance is unknown (null), not 0");
    assert.ok(v.detail.length > 0);
  });
}

for (const [id, p] of Object.entries(MANAGED)) {
  const a = ADAPTERS[id];
  test(`${id}: verify checks the explicit target with the official auth header`, async () => {
    const [re, up, down] = p.target;
    const ok = mock([[re as RegExp, () => Response.json(up)]]);
    const v = await a.verify(ctx(p.config, ok.fetcher));
    assert.equal(v.status, "ready", v.detail);
    assert.equal(ok.seen.length, 1);
    assert.equal(ok.seen[0].method, "GET", "verify is read-only");
    assert.ok(p.auth(ok.seen[0].headers), "official auth header");
    assert.equal((await a.verify(ctx(p.config, mock([[re as RegExp, () => Response.json(down)]]).fetcher))).status, "needs_setup", "stopped target is not ready");
    assert.equal((await a.verify(ctx({}, ok.fetcher))).status, "needs_setup", "no target configured");
    const denied = await a.verify(ctx(p.config, mock([[re as RegExp, () => Response.json({ error: "unauthorized" }, { status: 401 })]]).fetcher));
    assert.equal(denied.status, "error");
    assert.match(denied.detail, /reconnect/);
    const gone = await a.verify(ctx(p.config, mock([]).fetcher));
    assert.match(gone.detail, /not found/);
    const down2 = await a.verify(ctx(p.config, (async () => { throw new TypeError("fetch failed"); }) as typeof fetch));
    assert.match(down2.detail, /cannot reach/);
    for (const x of [v, denied, gone, down2]) assert.ok(!x.detail.includes(SECRET));
  });

  test(`${id}: exec sends the official request to the explicit target and maps the result`, async () => {
    const [re, answer] = p.exec;
    const m = mock([[re as RegExp, () => Response.json(answer)]]);
    const r = await a.exec!(ctx(p.config, m.fetcher), ["echo", "it's"]);
    assert.deepEqual(r, { exit_code: 3, output: "oe", cost_cents: null, error: null });
    assert.equal(m.seen.length, 1, "one call: no create, no extra requests");
    assert.equal(m.seen[0].method, "POST");
    assert.ok(!/create|new|\/vms$|\/sandboxes$|\/machines$|\/computers$/.test(m.seen[0].url), "never creates a runtime");
    p.request(m.seen[0].body);
    assert.ok(p.auth(m.seen[0].headers));
    // Provider errors become ProviderDown (task fails, nothing charged) without leaking the key.
    for (const status of [401, 404, 409, 429, 502]) {
      const bad = mock([[re as RegExp, () => Response.json({ error: "x" }, { status })]]);
      await assert.rejects(a.exec!(ctx(p.config, bad.fetcher), ["true"]), (e: Error) => e.name === "Error" && !e.message.includes(SECRET));
    }
  });

  test(`${id}: discover lists existing targets with read-only GETs and rejects a bad key`, async () => {
    const [re, body] = p.list;
    const m = mock([[re as RegExp, () => Response.json(body)]]);
    const d = await a.discover!(ctx({}, m.fetcher));
    assert.deepEqual(d.targets.map((t) => t.id), [Object.values(p.config)[0]]);
    assert.ok(m.seen.length >= 1 && m.seen.every((s) => s.method === "GET" && p.auth(s.headers)), "GETs only, official auth");
    const denied = mock([[/./, () => Response.json({ error: "unauthorized" }, { status: 401 })]]);
    await assert.rejects(a.discover!(ctx({}, denied.fetcher)), (e: Error) => /HTTP 401/.test(e.message) && !e.message.includes(SECRET));
  });
}

test("timeouts and kills are reported, not hidden", async () => {
  const fs = await ADAPTERS.freestyle.exec!(ctx({ vm_id: "vm1" }, mock([[/exec-await/, () => Response.json({ statusCode: null, stdout: "partial", stderr: null })]]).fetcher), ["sleep", "999"]);
  assert.deepEqual([fs.exit_code, fs.error], [124, "command timed out"]);
  const boat = await ADAPTERS.boat.exec!(ctx({ sandbox_id: "bx_1" }, mock([[/commands$/, () => Response.json({ exitCode: null, stdout: "", stderr: "", timedOut: false, signal: "SIGKILL" })]]).fetcher), ["x"]);
  assert.deepEqual([boat.exit_code, boat.error], [1, "command killed by SIGKILL"]);
  const ib = await ADAPTERS.instabox.exec!(ctx({ machine_id: "m_1" }, mock([[/exec$/, () => Response.json({ exitCode: 124, stdout: "", stderr: "", timedOut: true })]]).fetcher), ["x"]);
  assert.deepEqual([ib.exit_code, ib.error], [124, "command timed out"]);
});

test("instabox: SSE and keepalive answers parse like JSON", async () => {
  const sse = 'event: stdout\ndata: {"data":"line 1\\n"}\n\n: ping\n\nevent: stderr\ndata: {"data":"warn\\n"}\n\nevent: exit\ndata: {"stdout":"","stderr":"","exitCode":2,"timedOut":false,"truncated":false}\n\n';
  const r = await ADAPTERS.instabox.exec!(
    ctx({ machine_id: "m_1" }, mock([[/exec$/, () => new Response(sse, { headers: { "content-type": "text/event-stream" } })]]).fetcher),
    ["x"],
  );
  assert.deepEqual(r, { exit_code: 2, output: "line 1\nwarn\n", cost_cents: null, error: null });
  const broken = parseSse('event: stdout\ndata: {"data":"a"}\n\nevent: error\ndata: {"code":"host_unavailable"}\n\n');
  assert.deepEqual(broken, { output: "a", exit: null, error: "host_unavailable" });
  const keepalive = await ADAPTERS.instabox.exec!(ctx({ machine_id: "m_1" }, mock([[/exec$/, () => new Response('\n\n{"exitCode":0,"stdout":"ok","stderr":""}')]]).fetcher), ["x"]);
  assert.equal(keepalive.output, "ok");
});

test("colab: each named account gets its own isolated profile; exec runs on the device", async () => {
  const o = await ownerApp();
  const a1 = await o.account({ provider_id: "colab", name: "colab-personal", config: { session: "s1" } });
  const a2 = await o.account({ provider_id: "colab", name: "colab-lab", config: { session: "s1" } });
  const p1 = ADAPTERS.colab.runnerEnv!(a1.id).AGENT_WS_COLAB_PROFILE;
  const p2 = ADAPTERS.colab.runnerEnv!(a2.id).AGENT_WS_COLAB_PROFILE;
  assert.notEqual(p1, p2);
  assert.ok(p1.endsWith(a1.id) && p2.endsWith(a2.id));
  // The profile path is derived, not configurable, so two accounts cannot share one.
  assert.equal((await o.as("PATCH", `/accounts/${a1.id}`, { config: { profile: p2 } })).status, 400);
  assert.equal(ADAPTERS.colab.manifest.runner, "local");
});

test("managed verify without a secret explains the sv setup", async () => {
  const o = await ownerApp();
  const acc = await o.account({ provider_id: "vers", name: "v", secret_ref: "VERS_KEY_WORK", config: { computer_id: "c1" } });
  const v = await o.as("POST", `/accounts/${acc.id}/verify`, {});
  assert.equal(v.body.status, "needs_setup");
  assert.match(v.body.status_detail, /sv set VERS_KEY_WORK/);
});

test("local-runner accounts are verified on the device, not by the Worker", async () => {
  const o = await ownerApp();
  const d = await o.device("laptop", ["read", "run", "doctor"]);
  const acc = await o.account({ provider_id: "ssh", name: "box", runner_device_id: d.id, config: { host: "box", workdir: "/srv" } });
  assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "unverified");
  const bad = await o.call("POST", `/accounts/${acc.id}/runner-check`, { key: d.key, body: { ok: false, detail: "ssh: Permission denied (publickey)" } });
  assert.equal(bad.body.status, "needs_setup");
  const vers = await o.account({ provider_id: "vers", name: "v" });
  assert.equal((await o.call("POST", `/accounts/${vers.id}/runner-check`, { key: d.key, body: { ok: true, detail: "x" } })).status, 400);
});
