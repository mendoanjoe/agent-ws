import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_FAILURES, MAX_FAILURES_PER_EMAIL } from "../src/auth.ts";
import { BOOT, OWNER, app, ownerApp, sessionCookie } from "./helpers.ts";

test("bootstrap is off without BOOTSTRAP_TOKEN and needs the right token", async () => {
  const off = app({ BOOTSTRAP_TOKEN: undefined });
  assert.equal((await off.call("GET", "/auth/state")).body.bootstrap_enabled, false);
  assert.equal((await off.call("POST", "/auth/bootstrap", { body: { ...OWNER, bootstrap_token: "x" } })).body.code, "BOOTSTRAP_DISABLED");

  const a = app();
  assert.equal((await a.call("POST", "/auth/bootstrap", { body: { ...OWNER, bootstrap_token: "wrong" } })).status, 403);
  assert.equal((await a.call("POST", "/auth/bootstrap", { body: { ...OWNER, password: "short", bootstrap_token: BOOT } })).status, 400);
  assert.equal((await a.call("GET", "/auth/state")).body.initialized, false);
});

test("bootstrap works once; there is no signup", async () => {
  const o = await ownerApp();
  assert.equal((await o.call("GET", "/auth/state")).body.initialized, true);
  const again = await o.call("POST", "/auth/bootstrap", { body: { email: "evil@example.test", password: "another long password", bootstrap_token: BOOT } });
  assert.equal(again.status, 409);
  assert.equal((await o.call("POST", "/auth/signup", { body: OWNER })).status, 404);
  assert.equal((await o.call("POST", "/auth/register", { body: OWNER })).status, 404);
  const users = o.DB.db.prepare("SELECT count(*) AS n FROM users").get() as { n: number };
  assert.equal(users.n, 1);
});

test("concurrent bootstraps create exactly one owner", async () => {
  const a = app();
  const rs = await Promise.all(
    [1, 2, 3].map((i) => a.call("POST", "/auth/bootstrap", { body: { email: `o${i}@example.test`, password: "long enough password", bootstrap_token: BOOT } })),
  );
  assert.equal(rs.filter((r) => r.status === 200).length, 1);
});

test("session cookie is HttpOnly, Secure, SameSite=Strict and DB-backed", async () => {
  const o = await ownerApp();
  const r = await o.call("POST", "/auth/login", { body: OWNER });
  assert.equal(r.status, 200);
  const sc = r.headers.get("set-cookie")!;
  for (const flag of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"]) assert.ok(sc.includes(flag), flag);
  const cookie = sessionCookie(r);
  assert.equal((await o.call("GET", "/me", { cookie })).body.user.email, OWNER.email);
  // Only the hash is stored.
  const token = cookie.split("=")[1];
  assert.equal(o.DB.db.prepare("SELECT count(*) AS n FROM sessions WHERE token_hash = ?").get(token)!.n, 0);
  await o.call("POST", "/auth/logout", { cookie, body: {} });
  assert.equal((await o.call("GET", "/me", { cookie })).status, 401);
  assert.equal((await o.call("GET", "/accounts")).status, 401);
  assert.equal((await o.call("GET", "/accounts", { cookie: "aws_session=forged" })).status, 401);
});

test("failed logins are rate limited, even for the right password afterwards", async () => {
  const o = await ownerApp();
  for (let i = 0; i < MAX_FAILURES; i++) {
    assert.equal((await o.call("POST", "/auth/login", { body: { ...OWNER, password: "wrong password!!" } })).status, 401);
  }
  const r = await o.call("POST", "/auth/login", { body: OWNER });
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "RATE_LIMITED");
  // The per-IP lock also stops guessing other emails from the same address.
  assert.equal((await o.call("POST", "/auth/login", { body: { email: "x@example.test", password: "whatever pw" } })).status, 429);
  // The attacker's failures do not lock the owner out from another address.
  assert.equal((await o.call("POST", "/auth/login", { body: OWNER, ip: "10.0.0.2" })).status, 200);
});

test("parallel guesses are all counted before any password check", async () => {
  const o = await ownerApp();
  const rs = await Promise.all(Array.from({ length: 12 }, () => o.call("POST", "/auth/login", { body: { ...OWNER, password: "wrong password!!" }, ip: "10.9.9.9" })));
  assert.equal(rs.filter((r) => r.status === 401).length, MAX_FAILURES);
  assert.equal(rs.filter((r) => r.status === 429).length, 12 - MAX_FAILURES);
});

test("per-email cap bounds guessing spread over many IPs", async () => {
  const o = await ownerApp();
  for (let i = 0; i < MAX_FAILURES_PER_EMAIL; i++) await o.call("POST", "/auth/login", { body: { ...OWNER, password: "wrong password!!" }, ip: `10.1.${i}.1` });
  assert.equal((await o.call("POST", "/auth/login", { body: { ...OWNER, password: "wrong password!!" }, ip: "10.2.0.1" })).status, 429);
});

test("unknown email and wrong password give the same answer", async () => {
  const o = await ownerApp();
  const a = await o.call("POST", "/auth/login", { body: { email: "nobody@example.test", password: "whatever pw" } });
  const b = await o.call("POST", "/auth/login", { body: { ...OWNER, password: "wrong password!!" }, ip: "10.0.0.3" });
  assert.deepEqual([a.status, a.body], [b.status, b.body]);
});

test("mutations require a JSON body", async () => {
  const o = await ownerApp();
  const { handle } = await import("../src/index.ts");
  const res = await handle(
    new Request("http://x/api/v1/accounts", { method: "POST", headers: { cookie: o.cookie, origin: "http://x", "content-type": "application/x-www-form-urlencoded" }, body: "provider_id=local&name=x" }),
    o.env as never,
  );
  assert.equal(res.status, 415);
});
