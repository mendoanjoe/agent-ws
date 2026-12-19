import { openD1 } from "../dev/d1.ts";
import { handle } from "../src/index.ts";

export const BOOT = "test-bootstrap-token";
export const OWNER = { email: "owner@example.test", password: "correct horse battery" };

/** `origin`: the browser's Origin header; same-origin by default for non-key calls, null = none. */
type Opts = { body?: unknown; cookie?: string; key?: string; ip?: string; origin?: string | null; headers?: Record<string, string> };
export type Res = { status: number; body: any; headers: Headers };
export const ORIGIN = "http://x";

/** A fresh Worker + in-memory D1. `env` adds Worker secrets; `fetcher` mocks provider HTTP. */
export function app(env: Record<string, unknown> = {}, fetcher: typeof fetch = () => Promise.reject(new Error("no network in tests"))) {
  const DB = openD1();
  const fullEnv = { DB, BOOTSTRAP_TOKEN: BOOT, ...env };
  const call = async (method: string, path: string, o: Opts = {}): Promise<Res> => {
    const headers: Record<string, string> = { ...o.headers };
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.cookie) headers.cookie = o.cookie;
    if (o.key) headers.authorization = `Bearer ${o.key}`;
    if (o.ip) headers["cf-connecting-ip"] = o.ip;
    const origin = o.origin === undefined ? (o.key ? null : ORIGIN) : o.origin;
    if (origin) headers.origin = origin;
    const res = await handle(
      new Request(`${ORIGIN}/api/v1${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }),
      fullEnv as never,
      fetcher,
    );
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  return { DB, env: fullEnv, call };
}

export const sessionCookie = (r: Res) => (r.headers.get("set-cookie") ?? "").split(";")[0];

/** Bootstraps the owner and returns an app plus the owner's cookie. */
export async function ownerApp(env: Record<string, unknown> = {}, fetcher?: typeof fetch) {
  const a = app(env, fetcher);
  const r = await a.call("POST", "/auth/bootstrap", { body: { ...OWNER, bootstrap_token: BOOT } });
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
  const cookie = sessionCookie(r);
  const as = (method: string, path: string, body?: unknown) => a.call(method, path, { cookie, body });
  const device = async (name: string, scopes?: string[]) => {
    const d = await as("POST", "/devices", { name, scopes });
    return { id: d.body.device.id as string, key: d.body.key as string };
  };
  const account = async (body: Record<string, unknown>) => {
    const r = await as("POST", "/accounts", body);
    if (r.status !== 201) throw new Error(JSON.stringify(r.body));
    return r.body;
  };
  return { ...a, cookie, as, device, account };
}

/** A ready local-runner account (its check reported by the owner), allowing github.com/acme/*. */
export async function readyLocal(o: Awaited<ReturnType<typeof ownerApp>>, extra: Record<string, unknown> = {}, provider = "local") {
  const acc = await o.account({ provider_id: provider, name: `${provider}-${Math.random().toString(36).slice(2, 6)}`, repo_allowlist: ["github.com/acme/*"], ...extra });
  const r = await o.as("POST", `/accounts/${acc.id}/runner-check`, { ok: true, detail: "checked in test" });
  if (r.body.status !== "ready") throw new Error(JSON.stringify(r.body));
  return r.body;
}

/** Disables the automatic Local account (allow-all on the first device) for tests about the other accounts' rules. */
export async function withoutAutoLocal(o: Awaited<ReturnType<typeof ownerApp>>) {
  const local = (await o.as("GET", "/accounts")).body.find((a: any) => a.provider_id === "local" && a.repo_allowlist.includes("*"));
  if (!local) throw new Error("no automatic Local account");
  const r = await o.as("PATCH", `/accounts/${local.id}`, { enabled: false });
  if (r.status !== 200) throw new Error(JSON.stringify(r.body));
}

export const runReq =(extra: Record<string, unknown> = {}) => ({ repo: "github.com/acme/web", workspace: "t1", command: ["echo", "hi"], ...extra });
