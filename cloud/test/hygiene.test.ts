// Secret hygiene: raw keys, passwords and provider secrets never reach D1,
// responses after creation, logs, or files in the repository.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { OWNER, ownerApp, readyLocal, runReq } from "./helpers.ts";

const PROVIDER_SECRET = "fs_live_SUPERSECRETVALUE_0123456789";

test("no raw secret in D1, later responses, or logs", async () => {
  const logs: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  for (const k of ["log", "error", "warn"] as const) console[k] = (...a: unknown[]) => logs.push(a.map(String).join(" "));
  try {
    const bodies: string[] = [];
    const o = await ownerApp({ FREESTYLE_KEY: PROVIDER_SECRET }, async () => Response.json({ state: "running", statusCode: 0, stdout: "ok" }));
    const track = async (p: Promise<{ body: unknown }>) => (bodies.push(JSON.stringify((await p).body)), (await p).body as any);

    const d1 = await o.device("one");
    const d2 = await o.device("two");
    await readyLocal(o);
    const fs = await track(o.as("POST", "/accounts", { provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, repo_allowlist: ["github.com/acme/*"] }));
    await track(o.as("POST", `/accounts/${fs.id}/verify`, {}));
    const t = await track(o.call("POST", "/tasks", { key: d1.key, body: runReq() }));
    await track(o.call("POST", `/tasks/${t.task.id}/result`, { key: d1.key, body: { exit_code: 0, output_tail: "" } }));
    await track(o.call("POST", "/tasks", { key: d2.key, body: runReq({ provider: "freestyle", allow_paid: true }) }));
    await o.call("POST", "/auth/login", { body: { ...OWNER, password: "wrong password!!" } });
    for (const p of ["/devices", "/accounts", "/tasks", "/resources", "/usage", "/workspaces", "/catalog"]) await track(o.as("GET", p));
    for (const k of [d1, d2]) await track(o.call("GET", "/me", { key: k.key }));
    await track(o.call("POST", "/tasks", { key: d1.key, body: { not: "valid" } }));

    const dump = (o.DB.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map(({ name }) => JSON.stringify(o.DB.db.prepare(`SELECT * FROM ${name}`).all()))
      .join("\n");
    const secrets = [d1.key, d2.key, OWNER.password, PROVIDER_SECRET, "wrong password!!"];
    for (const s of secrets) {
      assert.ok(!dump.includes(s), `D1 holds a raw secret (${s.slice(0, 6)}…)`);
      assert.ok(!bodies.join("\n").includes(s), `a response leaks ${s.slice(0, 6)}…`);
      assert.ok(!logs.join("\n").includes(s), `logs leak ${s.slice(0, 6)}…`);
    }
    assert.ok(dump.includes("FREESTYLE_KEY"), "only the secret's name is stored");
  } finally {
    Object.assign(console, orig);
  }
});

test("repository files hold no live-looking device keys or private keys", () => {
  const root = new URL("../../", import.meta.url).pathname;
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && !f.endsWith(".lock") && !f.endsWith(".png") && !f.includes("node_modules"));
  // Real PEM bodies only; the Rust tests hold truncated fake headers on purpose.
  const bad = /aws_[A-Za-z0-9_-]{43}|-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=\s]{200,}|sk_live_[A-Za-z0-9]{10,}/;
  const hits = files.filter((f) => {
    try {
      return bad.test(readFileSync(root + f, "utf8"));
    } catch {
      return false;
    }
  });
  assert.deepEqual(hits, []);
});
