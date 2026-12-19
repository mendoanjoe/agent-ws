import type { Account, AccountStatus, VerifyResult } from "../../contracts/v1/api.ts";
import type { Principal } from "./auth.ts";
import { ApiErr, type Ctx, body, fail, int, json, newId, optInt, str, strList } from "./http.ts";
import { ADAPTERS } from "./providers/index.ts";
import { seal, unseal } from "./crypto.ts";
import { type AccountCtx, type Adapter, ProviderDown, ProviderNoAnswer, type Verification, secretRefError } from "./providers/adapter.ts";
import { ALL_REPOS, validPattern } from "./workspace.ts";

// A provider key reaches the Worker one of two ways: pasted in the dashboard (`api_key`,
// stored AES-GCM encrypted in secret_enc under PROVIDER_KEY_ENCRYPTION_KEY), or, for older
// accounts, a secret_ref naming a Worker secret under the provider's own prefix, like
// VERS_KEY_WORK (see secretRefError). A stored key wins. No raw key ever lands in D1.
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
    api_key_last4: (r.secret_last4 as string) ?? null,
    provider_info: r.provider_info ? JSON.parse(r.provider_info as string) : null,
    runner_device_id: (r.runner_device_id as string) ?? null,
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
    settings_version: r.settings_version as number,
  };
}

export const adapterFor = (provider_id: string): Adapter =>
  ADAPTERS[provider_id] ?? fail(404, "NOT_FOUND", `unknown provider ${provider_id}`);

const MASTER = "PROVIDER_KEY_ENCRYPTION_KEY";

/** The master key that encrypts provider keys in D1, or null when unset or too short to be one. */
const masterKey = (c: Ctx): string | null => {
  const m = c.env[MASTER];
  return typeof m === "string" && m.length >= 32 ? m : null;
};

export async function accountCtx(c: Ctx, a: Account): Promise<AccountCtx> {
  const base = { id: a.id, name: a.name, config: a.config, fetch: c.fetch };
  if (a.api_key_last4) {
    const row = await c.env.DB.prepare("SELECT secret_enc FROM accounts WHERE id = ?").bind(a.id).first<{ secret_enc: string | null }>();
    const master = masterKey(c);
    if (row?.secret_enc && master) {
      try {
        return { ...base, secret_ref: null, secret: await unseal(master, row.secret_enc, a.id) };
      } catch {
        // Fall through: a changed master key cannot decrypt; say so, never fall back to plaintext.
      }
    }
    const why = master ? `the stored API key cannot be decrypted (was ${MASTER} changed?): paste the key again (Edit → API key)` : `${MASTER} is not set on the Worker, so the stored API key cannot be read`;
    return { ...base, secret_ref: null, secret: null, secret_error: why };
  }
  // Legacy path. Checked again here, before env is read: rows written before the per-provider
  // rule (or edited in D1 by hand) never make the Worker read another binding.
  const ref = a.secret_ref && !secretRefError(adapterFor(a.provider_id).manifest, a.secret_ref) ? a.secret_ref : null;
  const v = ref ? c.env[ref] : null;
  return { ...base, secret_ref: ref, secret: typeof v === "string" && v ? v : null };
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
    const why = b.secret_ref == null ? null : secretRefError(adapter.manifest, b.secret_ref);
    if (why) fail(400, "INVALID_INPUT", why);
    f.secret_ref = b.secret_ref ?? null;
    // Naming a Worker secret again drops a stored key (it would win otherwise).
    if (f.secret_ref) Object.assign(f, { secret_enc: null, secret_last4: null, provider_info: null });
  }
  if ("runner_device_id" in b) {
    if (adapter.manifest.runner !== "local" && b.runner_device_id != null) fail(400, "INVALID_INPUT", `${adapter.manifest.id} is checked by the Worker; it takes no runner device`);
    f.runner_device_id = b.runner_device_id == null ? null : str(b.runner_device_id, "runner_device_id", 80);
  }
  if ("config" in b) f.config = JSON.stringify(checkConfig(adapter, b.config));
  if ("max_concurrency" in b) f.max_concurrency = int(b.max_concurrency, "max_concurrency", 1, 100);
  if ("daily_job_limit" in b) f.daily_job_limit = optInt(b.daily_job_limit, "daily_job_limit", 1);
  if ("cost_cap_cents" in b) f.cost_cap_cents = optInt(b.cost_cap_cents, "cost_cap_cents", 0);
  // Owner sets or resets the tracked spend (e.g. a new billing period); null = unknown.
  if ("spent_cents" in b) f.spent_cents = optInt(b.spent_cents, "spent_cents", 0);
  if ("repo_allowlist" in b) {
    const list = strList(b.repo_allowlist, "repo_allowlist");
    // A paid provider bills per run, so it must name its repos; Local runs on its own device.
    if (list.includes(ALL_REPOS) && adapter.manifest.id !== "local") fail(400, "INVALID_INPUT", `only a Local account may allow every repo (${ALL_REPOS}); list ${adapter.manifest.id} repos as github.com/owner/repo or github.com/owner/*`);
    for (const p of list) if (p !== ALL_REPOS && !validPattern(p)) fail(400, "INVALID_INPUT", `repo pattern ${p} must look like github.com/owner/repo or github.com/owner/*`);
    f.repo_allowlist = JSON.stringify(list);
  }
  return f;
}

async function checkRunnerDevice(c: Ctx, f: Record<string, unknown>): Promise<void> {
  if (f.runner_device_id == null) return;
  const d = await c.env.DB.prepare("SELECT 1 FROM devices WHERE id = ? AND revoked_at IS NULL").bind(f.runner_device_id).first();
  if (!d) fail(400, "INVALID_INPUT", "runner_device_id must name an active device");
}

/**
 * `api_key` in a create or update: checked against the provider first, then encrypted for
 * this account id into `f`. Nothing is saved when the master key is missing or the key is
 * rejected. Returns what the provider reported (null = the adapter has no discover).
 */
async function takeKey(c: Ctx, adapter: Adapter, b: Record<string, unknown>, id: string, f: Record<string, unknown>) {
  if (!("api_key" in b)) return null;
  const m = adapter.manifest;
  if (!m.needs_secret) fail(400, "INVALID_INPUT", `${m.id} runs on the device and takes no API key`);
  if (b.secret_ref != null) fail(400, "INVALID_INPUT", "send api_key or secret_ref, not both");
  const key = typeof b.api_key === "string" ? b.api_key.trim() : "";
  if (key.length < 8 || key.length > 1000 || /\s/.test(key)) fail(400, "INVALID_INPUT", "api_key must be the provider's API key (8-1000 characters, no spaces)");
  const master = masterKey(c);
  if (!master) {
    fail(503, "UNSUPPORTED", `${MASTER} is not set on the Worker (32+ characters), so API keys cannot be stored safely; the key was not saved. Set it once: sv gen ${MASTER} -e production, then sv push cf -e production`);
  }
  let info = null;
  if (adapter.discover) {
    try {
      const d = await adapter.discover({ id, name: "", config: {}, secret: key, secret_ref: null, fetch: c.fetch });
      info = { ...d, checked_at: c.now };
    } catch (e) {
      const msg = e instanceof ProviderDown || e instanceof ProviderNoAnswer ? e.message : "unreadable provider response";
      // Saving a key (Add or Edit): "check the key", not the Reconnect hint the provider error carries.
      const rejected = /HTTP (40[13])/.exec(msg)?.[1];
      if (rejected) fail(400, "INVALID_INPUT", `${m.name} rejected this key (HTTP ${rejected}): check the key and try again. Nothing was saved.`);
      fail(502, "PROVIDER_UNREACHABLE", `${m.name} could not check the key (${msg}); try again. Nothing was saved.`);
    }
  }
  Object.assign(f, { secret_enc: await seal(master!, key, id), secret_last4: key.slice(-4), secret_ref: null, provider_info: info && JSON.stringify({ ...info, name: undefined }) });
  return info;
}

/** The provider's only target, when the key sees exactly one and none is configured yet. */
function defaultTarget(adapter: Adapter, f: Record<string, unknown>, current: Record<string, string>, info: { targets: { id: string }[] } | null) {
  const field = adapter.manifest.config_fields.find((x) => x.required)?.key;
  const cfg = "config" in f ? (JSON.parse(f.config as string) as Record<string, string>) : current;
  if (!field || cfg[field] || info?.targets.length !== 1) return;
  f.config = JSON.stringify({ ...cfg, [field]: info.targets[0].id });
}

export async function createAccount(c: Ctx): Promise<Response> {
  const b = await body(c.req);
  const adapter = adapterFor(str(b.provider_id, "provider_id", 40));
  const f = fields(b, adapter);
  await checkRunnerDevice(c, f);
  const id = newId("acc");
  const info = await takeKey(c, adapter, b, id, f);
  const named = "name" in f;
  const base = String(info?.name ?? adapter.manifest.id).slice(0, 57);
  f.name ??= base;
  defaultTarget(adapter, f, {}, info);
  // A default name that is taken gets a suffix (-2, -3, …): the key was already accepted.
  for (let n = 2; ; n++) {
    try {
      await insertAccount(c, adapter, id, f);
      break;
    } catch (e) {
      if (named || n > 20 || !(e instanceof ApiErr && e.code === "CONFLICT")) throw e;
      f.name = `${base}-${n}`;
    }
  }
  if (info) await verifyNow(c, id);
  return json(await getAccount(c, id), 201);
}

async function insertAccount(c: Ctx, adapter: Adapter, id: string, f: Record<string, unknown>): Promise<void> {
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
}

/**
 * The one Local account, made with the first device key: cloud `agent-ws run` needs an account
 * to reserve a slot and count usage, and a local run happens on whichever device asked, so it
 * needs no setup. Ready at once (free; the CLI still checks git and the binary before each run).
 * Its allowlist is ["*"]: any repo, but only for runs from its runner device, and tried after
 * every account with an explicit allowlist, so it never takes a run meant for a paid provider.
 * The dashboard shows no Local card; the owner can narrow it through PATCH /accounts/:id.
 */
export async function ensureLocalAccount(c: Ctx, device_id: string): Promise<void> {
  if (await c.env.DB.prepare("SELECT 1 FROM accounts WHERE provider_id = 'local'").first()) return;
  try {
    await insertAccount(c, adapterFor("local"), newId("acc"), {
      name: "local",
      runner_device_id: device_id,
      repo_allowlist: JSON.stringify([ALL_REPOS]),
      status: "ready",
      status_detail: "runs any repo on its own device; made with the first device key",
      verified_at: c.now,
    });
  } catch (e) {
    // A concurrent first device made it: fine. Never fail the device (its key is shown once).
    if (!(e instanceof ApiErr && e.code === "CONFLICT")) throw e;
  }
}

const asIs = (v: unknown) => String(v ?? "");
/** Stored JSON config without empty values, keys sorted: `{a:"1",b:""}` equals `{a:"1"}`. */
const canonicalConfig = (v: unknown) =>
  JSON.stringify(Object.entries(JSON.parse(String(v ?? "{}")) as Record<string, string>).filter(([, x]) => x !== "").sort(([a], [b]) => (a < b ? -1 : 1)));
/** The columns a verification depends on, each with how to compare it. */
const VERIFIED_AS: Record<string, (v: unknown) => string> = {
  name: asIs,
  secret_ref: asIs,
  secret_enc: asIs,
  config: canonicalConfig,
  repo_allowlist: asIs,
  runner_device_id: asIs,
};

export async function updateAccount(c: Ctx, id: string): Promise<Response> {
  const a = await getAccount(c, id);
  const b = await body(c.req);
  const adapter = adapterFor(a.provider_id);
  const f = fields(b, adapter);
  // The version the Edit form was opened at: a save from a stale form is refused, never
  // written over a change made since. Omitted (CLI, toggles): last write wins.
  const expected = b.settings_version == null ? null : int(b.settings_version, "settings_version");
  await checkRunnerDevice(c, f);
  const info = await takeKey(c, adapter, b, id, f);
  defaultTarget(adapter, f, a.config, info);
  // A change to what was verified (identity, target, credentials, repos, who checks it)
  // invalidates the verification. Caps, spend, priority, limits and enabled do not: the
  // dashboard always sends every field, so compare values, not presence.
  // Compare-and-set on settings_version: every PATCH bumps it, so an UPDATE that still
  // finds the version it compared against wrote over exactly the values it compared;
  // otherwise a concurrent PATCH won and we compare again.
  for (let attempt = 0; Object.keys(f).length && attempt < 5; attempt++) {
    const old = await c.env.DB.prepare("SELECT name, secret_ref, secret_enc, config, repo_allowlist, runner_device_id, settings_version FROM accounts WHERE id = ?")
      .bind(id)
      .first<Record<string, unknown>>();
    if (!old) return fail(404, "NOT_FOUND", "no account with that id");
    if (expected != null && Number(old.settings_version) !== expected)
      fail(409, "CONFLICT", "this account was changed since the form was opened; close it and edit again");
    // Local runs on whichever device asks: its repos are not part of any check.
    const changed = Object.keys(VERIFIED_AS).some(
      (k) => k in f && !(k === "repo_allowlist" && a.provider_id === "local") && VERIFIED_AS[k](f[k]) !== VERIFIED_AS[k](old[k]),
    );
    const bump = { settings_version: Number(old.settings_version) + 1 };
    const set = changed ? { ...f, status: "unverified", status_detail: "settings changed; verify again", verified_at: null, ...bump } : { ...f, ...bump };
    const keys = Object.keys(set);
    const r = await c.env.DB.prepare(`UPDATE accounts SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ? AND settings_version = ?`)
      .bind(...Object.values(set), id, old.settings_version)
      .run();
    // A new key is checked right away, like on create.
    if (r.meta.changes === 1) {
      if ("secret_enc" in f) await verifyNow(c, id);
      return json(await getAccount(c, id));
    }
  }
  if (Object.keys(f).length) fail(409, "CONFLICT", "the account kept changing while it was saved; try again");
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

/** The settings version a verification is about to check; read before the settings themselves. */
async function settingsVersion(c: Ctx, id: string): Promise<number> {
  const r = await c.env.DB.prepare("SELECT settings_version FROM accounts WHERE id = ?").bind(id).first<{ settings_version: number }>();
  return r?.settings_version ?? -1;
}

/** Saves a result only if the settings it checked are still current; a stale one is dropped
 *  (`saved: false`: the settings changed during the check, so verify again). */
async function saveVerification(c: Ctx, id: string, version: number, v: Verification): Promise<VerifyResult> {
  const r = await c.env.DB.prepare("UPDATE accounts SET status = ?, status_detail = ?, balance_cents = ?, verified_at = ? WHERE id = ? AND settings_version = ?")
    .bind(v.status, v.detail, v.balance_cents, v.status === "ready" ? c.now : null, id, version)
    .run();
  return { ...(await getAccount(c, id)), saved: r.meta.changes === 1 };
}

/** Verify / reconnect. Managed adapters call the provider; local-runner ones say how to check on the device. */
export async function verifyAccount(c: Ctx, id: string): Promise<Response> {
  return json(await verifyNow(c, id));
}

async function verifyNow(c: Ctx, id: string): Promise<VerifyResult> {
  const version = await settingsVersion(c, id);
  const a = await getAccount(c, id);
  const v = await adapterFor(a.provider_id).verify(await accountCtx(c, a));
  return saveVerification(c, id, version, v);
}

/**
 * `agent-ws doctor` reports the result of its on-device check for a local-runner account.
 * Only the account's bound runner device (with the `doctor` scope, enforced by the route)
 * or the owner may change its readiness.
 */
export async function runnerCheck(c: Ctx, id: string, p: Principal): Promise<Response> {
  const version = await settingsVersion(c, id);
  const a = await getAccount(c, id);
  if (adapterFor(a.provider_id).manifest.runner !== "local") fail(400, "INVALID_INPUT", "only local-runner accounts are checked on the device");
  if (p.kind === "device" && a.runner_device_id !== p.device.id) {
    fail(403, "FORBIDDEN", a.runner_device_id ? "another device is this account's runner device" : "no runner device is bound to this account: pick one when editing it in the dashboard");
  }
  const b = await body(c.req);
  const detail = str(b.detail, "detail", 500);
  return json(await saveVerification(c, id, version, { status: b.ok === true ? "ready" : "needs_setup", detail, balance_cents: null }));
}
