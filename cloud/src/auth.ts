import type { Device, Scope } from "../../contracts/v1/api.ts";
import { ensureLocalAccount } from "./account.ts";
import { PBKDF2_ITER, pbkdf2, randomToken, safeEqual, sha256 } from "./crypto.ts";
import { type Ctx, body, fail, json, newId, str } from "./http.ts";

const SESSION_COOKIE = "aws_session";
const SESSION_MS = 7 * 24 * 3600_000;
export const MAX_FAILURES = 5;
export const MAX_FAILURES_PER_EMAIL = 50;
const WINDOW_MS = 15 * 60_000;
const SCOPES: Scope[] = ["read", "run", "doctor"];
/** `doctor` (report on-device checks) is never implied: the owner opts a device in. */
const DEFAULT_SCOPES: Scope[] = ["read", "run"];

export type Principal = { kind: "owner"; user_id: string } | { kind: "device"; user_id: string; device: Device };

// ---- owner: bootstrap, login, session ----

const cookie = (token: string, maxAgeSec: number) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;

async function startSession(c: Ctx, user_id: string): Promise<Response> {
  const token = randomToken();
  await c.env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(token), user_id, c.now + SESSION_MS, c.now)
    .run();
  return json({ ok: true }, 200, { "set-cookie": cookie(token, SESSION_MS / 1000) });
}

function checkPassword(pw: unknown): string {
  const p = str(pw, "password", 200);
  if (p.length < 12) fail(400, "INVALID_INPUT", "password must be at least 12 characters");
  return p;
}

export async function authState(c: Ctx): Promise<Response> {
  const row = await c.env.DB.prepare("SELECT count(*) AS n FROM users").first<{ n: number }>();
  return json({ initialized: (row?.n ?? 0) > 0, bootstrap_enabled: !!c.env.BOOTSTRAP_TOKEN });
}

/** One-time owner creation. Needs the BOOTSTRAP_TOKEN Worker secret; there is no signup. */
export async function bootstrap(c: Ctx): Promise<Response> {
  const b = await body(c.req);
  const expected = c.env.BOOTSTRAP_TOKEN;
  if (!expected) fail(403, "BOOTSTRAP_DISABLED", "bootstrap is disabled: set the BOOTSTRAP_TOKEN secret (sv gen BOOTSTRAP_TOKEN)");
  if (typeof b.bootstrap_token !== "string" || !safeEqual(b.bootstrap_token, expected as string)) {
    fail(403, "FORBIDDEN", "wrong bootstrap token");
  }
  const email = str(b.email, "email").toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) fail(400, "INVALID_INPUT", "email is not valid");
  const password = checkPassword(b.password);
  const salt = randomToken(16);
  const id = newId("usr");
  // Conditional insert: only succeeds while no user exists, even under races.
  const r = await c.env.DB.prepare(
    "INSERT INTO users (id, email, pw_hash, pw_salt, pw_iter, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)",
  )
    .bind(id, email, await pbkdf2(password, salt), salt, PBKDF2_ITER, c.now)
    .run();
  if (r.meta.changes !== 1) fail(409, "CONFLICT", "owner already exists; sign in instead");
  return startSession(c, id);
}

/** Counts an attempt atomically (before the password check, so parallel guesses all count); returns the count in the window. */
async function bump(c: Ctx, key: string): Promise<number> {
  const r = await c.env.DB.prepare(
    `INSERT INTO login_attempts (key, failures, window_start) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET
       failures = CASE WHEN window_start < ?2 - ?3 THEN 1 ELSE failures + 1 END,
       window_start = CASE WHEN window_start < ?2 - ?3 THEN ?2 ELSE window_start END
     RETURNING failures`,
  )
    .bind(key, c.now, WINDOW_MS)
    .first<{ failures: number }>();
  return r!.failures;
}

export async function login(c: Ctx): Promise<Response> {
  const b = await body(c.req);
  const email = str(b.email, "email").toLowerCase();
  const password = str(b.password, "password");
  // Per IP: MAX_FAILURES. Per email: a much higher cap, so one attacker cannot
  // lock the owner out, yet guessing from many IPs stays bounded.
  const ipKey = `ip:${c.req.headers.get("cf-connecting-ip") ?? "local"}`;
  const emailKey = `email:${email}`;
  if ((await bump(c, ipKey)) > MAX_FAILURES || (await bump(c, emailKey)) > MAX_FAILURES_PER_EMAIL) {
    fail(429, "RATE_LIMITED", "too many failed sign-ins; try again in 15 minutes");
  }

  const u = await c.env.DB.prepare("SELECT id, pw_hash, pw_salt, pw_iter FROM users WHERE email = ?")
    .bind(email)
    .first<{ id: string; pw_hash: string; pw_salt: string; pw_iter: number }>();
  // Hash even for unknown emails so timing does not reveal which exist.
  const hash = await pbkdf2(password, u?.pw_salt ?? "no-such-user", u?.pw_iter ?? PBKDF2_ITER);
  if (!u || !safeEqual(hash, u.pw_hash)) fail(401, "UNAUTHORIZED", "wrong email or password");
  // Success: forget this email's failures and give back the attempt counted on the IP.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM login_attempts WHERE key = ?").bind(emailKey),
    c.env.DB.prepare("UPDATE login_attempts SET failures = max(failures - 1, 0) WHERE key = ?").bind(ipKey),
  ]);
  return startSession(c, u!.id);
}

const sessionToken = (req: Request): string | null =>
  (req.headers.get("cookie") ?? "").split(/;\s*/).find((p) => p.startsWith(SESSION_COOKIE + "="))?.slice(SESSION_COOKIE.length + 1) ?? null;

export async function logout(c: Ctx): Promise<Response> {
  const t = sessionToken(c.req);
  if (t) await c.env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(t)).run();
  return json({ ok: true }, 200, { "set-cookie": cookie("", 0) });
}

// ---- devices: per-device API keys, stored as SHA-256 only ----

const deviceRow = (r: Record<string, unknown>): Device => ({
  id: r.id as string,
  name: r.name as string,
  key_prefix: r.key_prefix as string,
  scopes: JSON.parse(r.scopes as string),
  created_at: r.created_at as number,
  last_used_at: (r.last_used_at as number) ?? null,
  revoked_at: (r.revoked_at as number) ?? null,
});

const DEVICE_COLS = "id, name, key_prefix, scopes, created_at, last_used_at, revoked_at";

export async function listDevices(c: Ctx, p: Principal): Promise<Response> {
  const { results } = await c.env.DB.prepare(`SELECT ${DEVICE_COLS} FROM devices WHERE user_id = ? ORDER BY created_at`).bind(p.user_id).all();
  return json(results.map(deviceRow));
}

export async function createDevice(c: Ctx, p: Principal): Promise<Response> {
  const b = await body(c.req);
  const name = str(b.name, "name", 80);
  const scopes = (b.scopes ?? DEFAULT_SCOPES) as Scope[];
  if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !SCOPES.includes(s))) fail(400, "INVALID_INPUT", `scopes must be a subset of ${SCOPES.join(", ")}`);
  const key = "aws_" + randomToken(32);
  const id = newId("dev");
  await c.env.DB.prepare("INSERT INTO devices (id, user_id, name, key_hash, key_prefix, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, p.user_id, name, await sha256(key), key.slice(0, 8), JSON.stringify([...new Set(scopes)]), c.now)
    .run();
  await ensureLocalAccount(c, id);
  const row = await c.env.DB.prepare(`SELECT ${DEVICE_COLS} FROM devices WHERE id = ?`).bind(id).first();
  // The only response that ever carries the key.
  return json({ device: deviceRow(row!), key }, 201);
}

export async function revokeDevice(c: Ctx, p: Principal, id: string): Promise<Response> {
  const r = await c.env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(c.now, id, p.user_id).run();
  if (r.meta.changes !== 1) fail(404, "NOT_FOUND", "no active device with that id");
  return json({ ok: true });
}

// ---- who is calling ----

export async function principal(c: Ctx): Promise<Principal | null> {
  const auth = c.req.headers.get("authorization") ?? "";
  if (auth.startsWith("Bearer ")) {
    const row = await c.env.DB.prepare(`SELECT ${DEVICE_COLS}, user_id FROM devices WHERE key_hash = ? AND revoked_at IS NULL`)
      .bind(await sha256(auth.slice(7).trim()))
      .first();
    if (!row) return null;
    await c.env.DB.prepare("UPDATE devices SET last_used_at = ? WHERE id = ?").bind(c.now, row.id).run();
    return { kind: "device", user_id: row.user_id as string, device: deviceRow(row) };
  }
  const t = sessionToken(c.req);
  if (!t) return null;
  const s = await c.env.DB.prepare("SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?").bind(await sha256(t), c.now).first<{ user_id: string }>();
  return s ? { kind: "owner", user_id: s.user_id } : null;
}

/** Owner sessions may do everything; devices only what their scopes allow. */
export function need(p: Principal | null, scope: Scope | "owner" | "any"): Principal {
  if (!p) return fail(401, "UNAUTHORIZED", "sign in, or send a device key as Authorization: Bearer");
  if (p.kind === "owner" || scope === "any") return p;
  if (scope === "owner" || !p.device.scopes.includes(scope)) fail(403, "FORBIDDEN", `this device key lacks the ${scope} scope`);
  return p;
}

export async function me(c: Ctx, p: Principal): Promise<Response> {
  if (p.kind === "device") return json({ device: p.device, api_version: "v1" });
  const u = await c.env.DB.prepare("SELECT id, email FROM users WHERE id = ?").bind(p.user_id).first();
  return json({ user: u, api_version: "v1" });
}
