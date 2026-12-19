// API keys pasted in the dashboard: checked with the provider, stored AES-GCM encrypted in
// D1, never returned; legacy secret_ref accounts keep working.
import assert from "node:assert/strict";
import { test } from "node:test";
import { seal, unseal } from "../src/crypto.ts";
import { ownerApp, runReq } from "./helpers.ts";

const MASTER = "m".repeat(16) + "-test-master-key-0123456789";
const KEY = "vers_live_PASTEDKEY_abcdef0123456789wxyz";

type Seen = { url: string; auth: string };

/** Mock Vers: whoami, one page of computers, usage, computer GET and exec. 401 for any other key. */
function versMock(opts: { org?: string | null; computers?: { computer_id: string; state: string }[] } = {}) {
  const seen: Seen[] = [];
  const fetcher = (async (u: string | URL, init?: RequestInit) => {
    const url = String(u);
    const auth = (init?.headers as Record<string, string>).authorization ?? "";
    seen.push({ url, auth });
    if (!auth.endsWith(KEY) && !auth.endsWith("legacy-env-key")) return Response.json({ error: "unauthorized" }, { status: 401 });
    const computers = opts.computers ?? [{ computer_id: "c1", state: "running" }];
    if (url.endsWith("/whoami")) return Response.json({ api_key: { id: "k", label: "ci", created_at: "", project_restricted: false, project_ids: [] }, user: { id: "u", email: "ana@acme.dev", user_name: "ana" }, org: { id: "o", name: opts.org === undefined ? "acme" : opts.org } });
    if (url.includes("/computers?")) return Response.json({ computers, next_cursor: null });
    if (url.includes("/usage?")) return Response.json({ as_of: "", vm_count: 3, active_totals: { vm_count: 1, vcpus: 2, memory_mib: 4096 }, api_keys: [], next_cursor: null });
    if (url.endsWith("/exec")) return Response.json({ exit_code: 0, stdout: "ok", stderr: "" });
    const c = computers.find((x) => url.endsWith(`/computers/${x.computer_id}`));
    return c ? Response.json(c) : Response.json({}, { status: 404 });
  }) as typeof fetch;
  return { seen, fetcher };
}

const dump = (o: { DB: { db: { prepare(s: string): { all(): unknown[] } } } }) => JSON.stringify(o.DB.db.prepare("SELECT * FROM accounts").all());

test("seal/unseal: round trip, fresh IV, bound to the row and the master key", async () => {
  const a = await seal(MASTER, KEY, "acc_1");
  const b = await seal(MASTER, KEY, "acc_1");
  assert.notEqual(a, b, "random IV per seal");
  assert.ok(!a.includes(KEY) && a.startsWith("v1."));
  assert.equal(await unseal(MASTER, a, "acc_1"), KEY);
  await assert.rejects(unseal(MASTER, a, "acc_2"), "another account's ciphertext does not decrypt");
  await assert.rejects(unseal(MASTER + "x", a, "acc_1"), "wrong master key");
  const [v, iv, ct] = a.split(".");
  const flipped = ct.slice(0, -2) + (ct.at(-2) === "A" ? "B" : "A") + ct.at(-1);
  await assert.rejects(unseal(MASTER, `${v}.${iv}.${flipped}`, "acc_1"), "tampering is detected");
});

test("api_key: checked with Vers, defaults pulled from it, stored encrypted, never returned", async () => {
  const v = versMock();
  const o = await ownerApp({ PROVIDER_KEY_ENCRYPTION_KEY: MASTER }, v.fetcher);
  const bodies: string[] = [];
  const r = await o.as("POST", "/accounts", { provider_id: "vers", api_key: ` ${KEY} `, repo_allowlist: ["github.com/acme/*"] });
  bodies.push(JSON.stringify(r.body));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.name, "acme", "name from the Vers org");
  assert.deepEqual(r.body.config, { computer_id: "c1" }, "the only computer the key sees");
  assert.equal(r.body.status, "ready", r.body.status_detail);
  assert.equal(r.body.secret_ref, null);
  assert.equal(r.body.api_key_last4, "wxyz");
  assert.equal(r.body.provider_info.identity, 'org acme · ana@acme.dev · key "ci"');
  assert.deepEqual(r.body.provider_info.targets, [{ id: "c1", state: "running" }]);
  assert.equal(r.body.provider_info.usage, "3 VMs, 1 active (2 vCPU, 4096 MiB)");
  assert.ok(v.seen.every((s) => s.auth === `Bearer ${KEY}`), "the trimmed key is what Vers gets");
  assert.ok(v.seen.every((s) => s.url.startsWith("https://api.vers.sh/api/v2/")));

  // The key works for runs, and appears in no response and not in D1.
  const d = await o.device("laptop");
  const t = await o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true }) });
  bodies.push(JSON.stringify(t.body));
  assert.equal(t.body.task.state, "succeeded", JSON.stringify(t.body));
  for (const p of ["/accounts", "/tasks", "/resources", "/usage"]) bodies.push(JSON.stringify((await o.as("GET", p)).body));
  bodies.push(JSON.stringify((await o.as("POST", `/accounts/${r.body.id}/verify`, {})).body));
  bodies.push(JSON.stringify((await o.as("PATCH", `/accounts/${r.body.id}`, { priority: 5 })).body));
  assert.ok(!bodies.join("\n").includes(KEY), "no response carries the key");
  assert.ok(!bodies.join("\n").includes("secret_enc"), "nor its ciphertext");
  assert.ok(!dump(o).includes(KEY), "a D1 export alone does not reveal the key");
  assert.match(dump(o), /"secret_enc":"v1\./);
});

test("api_key: missing master key fails clearly and saves nothing", async () => {
  for (const env of [{}, { PROVIDER_KEY_ENCRYPTION_KEY: "too-short" }]) {
    const v = versMock();
    const o = await ownerApp(env, v.fetcher);
    const r = await o.as("POST", "/accounts", { provider_id: "vers", name: "v", api_key: KEY });
    assert.equal(r.status, 503);
    assert.match(r.body.error, /PROVIDER_KEY_ENCRYPTION_KEY is not set .*not saved/);
    assert.equal(v.seen.length, 0, "the key is not even sent to Vers");
    assert.equal(dump(o), "[]");
  }
});

test("api_key: a rejected key saves nothing; bad input is refused", async () => {
  const v = versMock();
  const o = await ownerApp({ PROVIDER_KEY_ENCRYPTION_KEY: MASTER }, v.fetcher);
  const r = await o.as("POST", "/accounts", { provider_id: "vers", api_key: "vers_wrong_key_123456" });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /Vers did not accept the key .*HTTP 401.*nothing was saved/);
  assert.equal(dump(o), "[]");
  assert.equal((await o.as("POST", "/accounts", { provider_id: "local", name: "l", api_key: KEY })).status, 400, "local runners take no key");
  assert.equal((await o.as("POST", "/accounts", { provider_id: "vers", api_key: KEY, secret_ref: "VERS_KEY_WORK" })).status, 400, "not both");
  assert.equal((await o.as("POST", "/accounts", { provider_id: "vers", api_key: "short" })).status, 400);
  assert.equal((await o.as("POST", "/accounts", { provider_id: "vers", api_key: 42 })).status, 400);
  assert.equal(dump(o), "[]");
});

test("api_key: no org name -> 'vers'; several computers -> none picked", async () => {
  const v = versMock({ org: null, computers: [{ computer_id: "c1", state: "running" }, { computer_id: "c2", state: "sleeping" }] });
  const o = await ownerApp({ PROVIDER_KEY_ENCRYPTION_KEY: MASTER }, v.fetcher);
  const r = await o.as("POST", "/accounts", { provider_id: "vers", api_key: KEY });
  assert.equal(r.status, 201);
  assert.equal(r.body.name, "vers");
  assert.deepEqual(r.body.config, {});
  assert.equal(r.body.status, "needs_setup");
  assert.equal(r.body.provider_info.targets.length, 2, "listed so the owner can pick one");
  const picked = await o.as("PATCH", `/accounts/${r.body.id}`, { config: { computer_id: "c1" } });
  assert.equal(picked.body.status, "unverified");
  assert.equal((await o.as("POST", `/accounts/${r.body.id}/verify`, {})).body.status, "ready");
});

test("legacy secret_ref accounts keep working; a pasted key replaces the reference", async () => {
  const v = versMock();
  const env = { PROVIDER_KEY_ENCRYPTION_KEY: MASTER, VERS_KEY_WORK: "legacy-env-key" };
  const o = await ownerApp(env, v.fetcher);
  const acc = await o.account({ provider_id: "vers", name: "vers-work", secret_ref: "VERS_KEY_WORK", config: { computer_id: "c1" }, repo_allowlist: ["github.com/acme/*"] });
  assert.equal(acc.api_key_last4, null);
  assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "ready");
  const d = await o.device("laptop");
  assert.equal((await o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true }) })).body.task.state, "succeeded");
  assert.ok(v.seen.every((s) => s.auth === "Bearer legacy-env-key"), "fallback read the Worker secret");

  // Replacing: the key is checked and verified right away; the reference is dropped.
  const r = await o.as("PATCH", `/accounts/${acc.id}`, { api_key: KEY });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.secret_ref, r.body.api_key_last4, r.body.status, r.body.name], [null, "wxyz", "ready", "vers-work"]);
  assert.equal(v.seen.at(-1)!.auth, `Bearer ${KEY}`);

  // Without the master key the stored key cannot be read: verify says so, never falls back.
  delete (o.env as Record<string, unknown>).PROVIDER_KEY_ENCRYPTION_KEY;
  const after = await o.as("POST", `/accounts/${acc.id}/verify`, {});
  assert.equal(after.body.status, "needs_setup");
  assert.match(after.body.status_detail, /PROVIDER_KEY_ENCRYPTION_KEY is not set/);
  (o.env as Record<string, unknown>).PROVIDER_KEY_ENCRYPTION_KEY = MASTER + "-rotated";
  assert.match((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status_detail, /cannot be decrypted .*paste the key again/);

  // Naming a Worker secret again drops the stored key.
  (o.env as Record<string, unknown>).PROVIDER_KEY_ENCRYPTION_KEY = MASTER;
  const back = await o.as("PATCH", `/accounts/${acc.id}`, { secret_ref: "VERS_KEY_WORK" });
  assert.deepEqual([back.body.secret_ref, back.body.api_key_last4], ["VERS_KEY_WORK", null]);
  assert.ok(!dump(o).includes('"secret_enc":"v1.'));
});
