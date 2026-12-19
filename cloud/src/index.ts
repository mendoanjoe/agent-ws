import { createAccount, deleteAccount, listAccounts, runnerCheck, updateAccount, verifyAccount } from "./account.ts";
import { type Principal, authState, bootstrap, createDevice, listDevices, login, logout, me, need, principal, revokeDevice } from "./auth.ts";
import { ApiErr, type Ctx, type Env, fail, json } from "./http.ts";
import { ADAPTERS } from "./providers/index.ts";
import { listResources } from "./resource.ts";
import { cancelTask, createTask, heartbeatTask, listTasks, postResult, readTask, startTask, usage } from "./task.ts";
import { listWorkspaces } from "./workspace.ts";

type Handler = (c: Ctx, id: string, p: Principal) => Promise<Response>;

// [method, path pattern (":id" = one segment), required scope or null for public, handler]
const ROUTES: [string, string, "any" | "read" | "run" | "doctor" | "owner" | null, Handler][] = [
  ["GET", "/health", null, async () => json({ ok: true, api_version: "v1" })],
  ["GET", "/auth/state", null, (c) => authState(c)],
  ["POST", "/auth/bootstrap", null, (c) => bootstrap(c)],
  ["POST", "/auth/login", null, (c) => login(c)],
  ["POST", "/auth/logout", null, (c) => logout(c)],
  ["GET", "/me", "any",(c, _, p) => me(c, p)],
  ["GET", "/catalog", "read", async () => json(Object.values(ADAPTERS).map((a) => a.manifest))],
  // What the provider said about the key (identity, usage, last 4) is for the owner only.
  ["GET", "/accounts", "read", async (c, _, p) =>
    json((await listAccounts(c)).map((a) => (p.kind === "owner" ? a : { ...a, api_key_last4: null, provider_info: null })))],
  ["POST", "/accounts", "owner", (c) => createAccount(c)],
  ["PATCH", "/accounts/:id", "owner", (c, id) => updateAccount(c, id)],
  ["DELETE", "/accounts/:id", "owner", (c, id) => deleteAccount(c, id)],
  ["POST", "/accounts/:id/verify", "owner", (c, id) => verifyAccount(c, id)],
  ["POST", "/accounts/:id/runner-check", "doctor", (c, id, p) => runnerCheck(c, id, p)],
  ["GET", "/devices", "owner", (c, _, p) => listDevices(c, p)],
  ["POST", "/devices", "owner", (c, _, p) => createDevice(c, p)],
  ["POST", "/devices/:id/revoke", "owner", (c, id, p) => revokeDevice(c, p, id)],
  ["GET", "/tasks", "read", (c, _, p) => listTasks(c, p)],
  ["POST", "/tasks", "run", (c, _, p) => createTask(c, p)],
  ["GET", "/tasks/:id", "read", (c, id, p) => readTask(c, p, id)],
  ["POST", "/tasks/:id/start", "run", (c, id, p) => startTask(c, p, id)],
  ["POST", "/tasks/:id/heartbeat", "run", (c, id, p) => heartbeatTask(c, p, id)],
  ["POST", "/tasks/:id/result", "run", (c, id, p) => postResult(c, p, id)],
  ["POST", "/tasks/:id/cancel", "run", (c, id, p) => cancelTask(c, p, id)],
  ["GET", "/resources", "owner", (c) => listResources(c)],
  ["GET", "/workspaces", "owner", (c) => listWorkspaces(c)],
  ["GET", "/usage", "read", (c) => usage(c)],
];

function match(pattern: string, path: string): string | null {
  const p = pattern.split("/");
  const s = path.split("/");
  if (p.length !== s.length) return null;
  let id = "";
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ":id") id = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return id || "";
}

/**
 * CSRF guard for every state change not made with a device key (cookie sessions and the
 * public auth routes), bodyless ones included: the browser's Origin must be this origin.
 * A Bearer request carries no ambient credential, so the CLI needs no Origin.
 */
function sameOrigin(req: Request, url: URL): void {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
  if ((req.headers.get("authorization") ?? "").startsWith("Bearer ")) return;
  const origin = req.headers.get("origin");
  if (req.headers.get("sec-fetch-site") === "cross-site" || origin !== url.origin) {
    fail(403, "FORBIDDEN", origin ? `cross-origin request from ${origin.slice(0, 100)} refused` : "missing Origin header: browser requests only");
  }
}

export async function handle(req: Request, env: Env, fetcher: typeof fetch = (u, i) => fetch(u, i), ctx?: { waitUntil(p: Promise<unknown>): void }): Promise<Response> {
  const url = new URL(req.url);
  if (!url.pathname.startsWith("/api/v1/")) return json({ ok: false, code: "NOT_FOUND", error: "not found" }, 404);
  const path = url.pathname.slice("/api/v1".length);
  const c: Ctx = { env, req, now: Date.now(), fetch: fetcher, waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined };
  try {
    for (const [method, pattern, scope, h] of ROUTES) {
      const id = match(pattern, path);
      if (id == null || method !== req.method) continue;
      sameOrigin(req, url);
      // Public routes get a null principal; they never read it.
      const p = scope ? need(await principal(c), scope) : (null as unknown as Principal);
      return await h(c, id, p);
    }
    return json({ ok: false, code: "NOT_FOUND", error: `no route ${req.method} ${url.pathname}` }, 404);
  } catch (e) {
    if (e instanceof ApiErr) return json({ ok: false, code: e.code, error: e.message }, e.status);
    // Log the error type only: messages may echo request data.
    console.error("internal error", (e as Error)?.name);
    return json({ ok: false, code: "INTERNAL", error: "internal error" }, 500);
  }
}

// Static dashboard files are served by Workers assets (wrangler.jsonc); only /api reaches here.
export default {
  fetch: (req: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) => handle(req, env, (u, i) => fetch(u, i), ctx),
};
