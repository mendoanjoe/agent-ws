import type { Account, AccountStatus } from "../../contracts/v1/api.ts";
import { type Ctx, body, fail, int, json, newId, optInt, str, strList } from "./http.ts";
import { ADAPTERS } from "./providers/index.ts";
import type { AccountCtx, Adapter, Verification } from "./providers/adapter.ts";
import { validPattern } from "./workspace.ts";

// A secret_ref is the NAME of a Worker secret, like VERS_KEY_WORK. Anything
// else (lowercase, long random strings) is refused so raw keys never land in D1.
const SECRET_REF = /^[A-Z][A-Z0-9_]{2,63}$/;
const SECRETISH = /(pass|secret|token|key|cred|auth)/i;

export function toAccount(r: Record<string, unknown>): Account {
  return {
    id: r.id as string,
    provider_id: r.provider_id as string,
    name: r.name as string,
    priority: r.priority as number,
    enabled: !!r.enabled,
    status: r.status as AccountStatus,
    status_detail: r.status_detail as string,
    secret_ref: (r.secret_ref as string) ?? null,
    config: JSON.parse(r.config as string),
    max_concurrency: r.max_concurrency as number,
    daily_job_limit: (r.daily_job_limit as number) ?? null,
    cost_cap_cents: (r.cost_cap_cents as number) ?? null,
    spent_cents: (r.spent_cents as number) ?? null,
    reserved_cents: (r.reserved_cents as number) ?? 0,
    balance_cents: (r.balance_cents as number) ?? null,
    repo_allowlist: JSON.parse(r.repo_allowlist as string),
    verified_at: (r.verified_at as number) ?? null,
    created_at: r.created_at as number,
  };
}

export const adapterFor = (provider_id: string): Adapter =>
  ADAPTERS[provider_id] ?? fail(404, "NOT_FOUND", `unknown provider ${provider_id}`);

export function accountCtx(c: Ctx, a: Account): AccountCtx {
  const v = a.secret_ref ? c.env[a.secret_ref] : null;
  return { id: a.id, name: a.name, config: a.config, secret_ref: a.secret_ref, secret: typeof v === "string" && v ? v : null, fetch: c.fetch };
}

// Cost bounds held by in-flight tasks; counts against the cap like spend.
const SELECT_ACCOUNT = `SELECT a.*, (SELECT COALESCE(SUM(r.reserved_cents), 0) FROM resources r
  WHERE r.account_id = a.id AND r.state != 'released' AND r.lease_expires_at > ?1) AS reserved_cents FROM accounts a`;

export async function getAccount(c: Ctx, id: string): Promise<Account> {
  const r = await c.env.DB.prepare(`${SELECT_ACCOUNT} WHERE a.id = ?2`).bind(c.now, id).first();
  return r ? toAccount(r) : fail(404, "NOT_FOUND", "no account with that id");
}

export async function listAccounts(c: Ctx): Promise<Account[]> {
  const { results } = await c.env.DB.prepare(`${SELECT_ACCOUNT} ORDER BY a.provider_id, a.priority, a.name`).bind(c.now).all();
  return results.map(toAccount);
}

function checkConfig(adapter: Adapter, v: unknown): Record<string, string> {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v)) return fail(400, "INVALID_INPUT", "config must be an object");
  const allowed = new Set(adapter.manifest.config_fields.map((f) => f.key));
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!allowed.has(k)) fail(400, "INVALID_INPUT", `config.${k} is not a ${adapter.manifest.id} setting${SECRETISH.test(k) ? "; secrets go in a Worker secret named by secret_ref" : ""}`);
    if (typeof val !== "string" || val.length > 300) fail(400, "INVALID_INPUT", `config.${k} must be a string`);
  }
  return v as Record<string, string>;
}

/** Validates the editable fields present in `b`; returns column -> value. */
function fields(b: Record<string, unknown>, adapter: Adapter): Record<string, unknown> {
  const f: Record<string, unknown> = {};
  if ("name" in b) f.name = str(b.name, "name", 60);
  if ("priority" in b) f.priority = int(b.priority, "priority", 0, 10_000);
  if ("enabled" in b) f.enabled = b.enabled ? 1 : 0;
  if ("secret_ref" in b) {
    if (b.secret_ref != null && (typeof b.secret_ref !== "string" || !SECRET_REF.test(b.secret_ref))) {
      fail(400, "INVALID_INPUT", "secret_ref must be a secret NAME like VERS_KEY_WORK, not the key itself");
    }
    f.secret_ref = b.secret_ref ?? null;
  }
  if ("config" in b) f.config = JSON.stringify(checkConfig(adapter, b.config));
  if ("max_concurrency" in b) f.max_concurrency = int(b.max_concurrency, "max_concurrency", 1, 100);
  if ("daily_job_limit" in b) f.daily_job_limit = optInt(b.daily_job_limit, "daily_job_limit", 1);
  if ("cost_cap_cents" in b) f.cost_cap_cents = optInt(b.cost_cap_cents, "cost_cap_cents", 0);
  // Owner sets or resets the tracked spend (e.g. a new billing period); null = unknown.
  if ("spent_cents" in b) f.spent_cents = optInt(b.spent_cents, "spent_cents", 0);
  if ("repo_allowlist" in b) {
    const list = strList(b.repo_allowlist, "repo_allowlist");
    for (const p of list) if (!validPattern(p)) fail(400, "INVALID_INPUT", `repo pattern ${p} must look like github.com/owner/repo or github.com/owner/*`);
    f.repo_allowlist = JSON.stringify(list);
  }
  return f;
}

export async function createAccount(c: Ctx): Promise<Response> {
  const b = await body(c.req);
  const adapter = adapterFor(str(b.provider_id, "provider_id", 40));
  const f = fields(b, adapter);
  if (!f.name) fail(400, "INVALID_INPUT", "name is required");
  const id = newId("acc");
  // Spend is what agent-ws charged since tracking began: a known 0 for free
  // providers and for capped accounts (a cap needs a known spend); else unknown.
  if (!("spent_cents" in f)) f.spent_cents = adapter.manifest.cost_model === "free" || f.cost_cap_cents != null ? 0 : null;
  const cols = ["id", "provider_id", "created_at", ...Object.keys(f)];
  const vals = [id, adapter.manifest.id, c.now, ...Object.values(f)];
  try {
    await c.env.DB.prepare(`INSERT INTO accounts (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...vals).run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) fail(409, "CONFLICT", `a ${adapter.manifest.id} account named ${f.name} already exists`);
    throw e;
  }
  return json(await getAccount(c, id), 201);
}

export async function updateAccount(c: Ctx, id: string): Promise<Response> {
  const a = await getAccount(c, id);
  const f = fields(await body(c.req), adapterFor(a.provider_id));
  // Changing how we reach the provider invalidates the last verification.
  if ("secret_ref" in f || "config" in f) Object.assign(f, { status: "unverified", status_detail: "settings changed; verify again", verified_at: null });
  const keys = Object.keys(f);
  if (keys.length) {
    await c.env.DB.prepare(`UPDATE accounts SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`).bind(...Object.values(f), id).run();
  }
  return json(await getAccount(c, id));
}

export async function deleteAccount(c: Ctx, id: string): Promise<Response> {
  const busy = await c.env.DB.prepare("SELECT 1 FROM resources WHERE account_id = ? AND state != 'released' AND lease_expires_at > ?").bind(id, c.now).first();
  if (busy) fail(409, "CONFLICT", "account has active reservations; cancel them first");
  // Keep history: an account with tasks is disabled, not deleted.
  const used = await c.env.DB.prepare("SELECT 1 FROM tasks WHERE account_id = ?").bind(id).first();
  const sql = used ? "UPDATE accounts SET enabled = 0 WHERE id = ?" : "DELETE FROM accounts WHERE id = ?";
  const r = await c.env.DB.prepare(sql).bind(id).run();
  if (r.meta.changes !== 1) fail(404, "NOT_FOUND", "no account with that id");
  return json({ ok: true, deleted: !used });
}

async function saveVerification(c: Ctx, id: string, v: Verification): Promise<Account> {
  await c.env.DB.prepare("UPDATE accounts SET status = ?, status_detail = ?, balance_cents = ?, verified_at = ? WHERE id = ?")
    .bind(v.status, v.detail, v.balance_cents, v.status === "ready" ? c.now : null, id)
    .run();
  return getAccount(c, id);
}

/** Verify / reconnect. Managed adapters call the provider; local-runner ones say how to check on the device. */
export async function verifyAccount(c: Ctx, id: string): Promise<Response> {
  const a = await getAccount(c, id);
  const v = await adapterFor(a.provider_id).verify(accountCtx(c, a));
  return json(await saveVerification(c, id, v));
}

/** `agent-ws doctor` reports the result of its on-device check for a local-runner account. */
export async function runnerCheck(c: Ctx, id: string): Promise<Response> {
  const a = await getAccount(c, id);
  if (adapterFor(a.provider_id).manifest.runner !== "local") fail(400, "INVALID_INPUT", "only local-runner accounts are checked on the device");
  const b = await body(c.req);
  const detail = str(b.detail, "detail", 500);
  return json(await saveVerification(c, id, { status: b.ok === true ? "ready" : "needs_setup", detail, balance_cents: null }));
}
