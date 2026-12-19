import type { AccountStatus, ProviderInfo, ProviderManifest } from "../../../contracts/v1/api.ts";

export interface AccountCtx {
  id: string;
  name: string;
  config: Record<string, string>;
  /** The decrypted dashboard key, else the Worker secret named by secret_ref; never stored or logged. */
  secret: string | null;
  secret_ref: string | null;
  /** Why a stored key could not be decrypted (master key unset or changed), or null. */
  secret_error?: string | null;
  fetch: typeof fetch;
}

export interface Verification {
  status: AccountStatus;
  detail: string;
  /** null = unknown. Only set when the provider API really reports it. */
  balance_cents: number | null;
}

export interface ExecResult {
  exit_code: number;
  output: string;
  /** null = unknown, which is not 0. */
  cost_cents: number | null;
  /** Set when the command did not finish normally (timeout, OOM, signal). */
  error?: string | null;
}

export interface Adapter {
  manifest: ProviderManifest;
  verify(a: AccountCtx): Promise<Verification>;
  /** Present only when the adapter can run commands from the Worker (runner "managed"). */
  exec?(a: AccountCtx, command: string[]): Promise<ExecResult>;
  /**
   * Read-only: who the key belongs to, its existing targets and usage. Throws ProviderDown
   * when the key is rejected. `name` is a default account name, when the provider has one.
   */
  discover?(a: AccountCtx): Promise<Omit<ProviderInfo, "checked_at"> & { name: string | null }>;
  /** Extra env the local runner needs (e.g. an isolated profile directory). */
  runnerEnv?(accountId: string): Record<string, string>;
}

export class ProviderDown extends Error {}
/** The request was sent but no answer came in time: the command may have run (charge the bound). */
export class ProviderNoAnswer extends Error {}
/** What a fetch or a body read throws when its AbortSignal fired. */
export const isAbort = (e: unknown) => e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");

/** Worker bindings and settings that are never a provider credential. */
const NOT_SECRETS = new Set(["BOOTSTRAP_TOKEN", "DB", "ASSETS", "RUNNER_LEASE_MS", "PROVIDER_KEY_ENCRYPTION_KEY"]);

/** The prefix every secret_ref of a provider must carry: `VERS_` for vers, `BOAT_` for boat. */
export const secretPrefix = (provider_id: string) => provider_id.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_";

/**
 * Why `ref` may not name this provider's credential, or null. Only managed providers take
 * one, and only a Worker secret under their own prefix, so an account can never make the
 * Worker read BOOTSTRAP_TOKEN, a binding, or another provider's key.
 */
export function secretRefError(m: ProviderManifest, ref: unknown): string | null {
  if (!m.needs_secret) return `${m.id} runs on the device and takes no secret_ref`;
  const prefix = secretPrefix(m.id);
  if (typeof ref !== "string" || !/^[A-Z0-9_]{1,64}$/.test(ref) || NOT_SECRETS.has(ref) || !ref.startsWith(prefix) || ref.length === prefix.length) {
    return `secret_ref must be a Worker secret NAME starting with ${prefix} (like ${prefix}KEY_WORK), not the key itself`;
  }
  return null;
}

/** Quote argv for a POSIX shell. */
export const shellJoin = (argv: string[]): string =>
  argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");

export const missingSecret = (a: AccountCtx): Verification => ({
  status: "needs_setup",
  detail:
    a.secret_error ??
    (a.secret_ref
      ? `secret ${a.secret_ref} is not set on the Worker: sv set ${a.secret_ref} -e production, then sv push cf -e production (or paste the API key in the dashboard: Edit → API key)`
      : "no API key: paste it in the dashboard (Edit → API key)"),
  balance_cents: null,
});

/** How a provider takes its key (from its official OpenAPI security scheme). */
export type Auth = "bearer" | "x-api-key";

/** Default per-command timeout, inside every provider's documented maximum. */
export const EXEC_TIMEOUT_S = 300;
/** Every provider fetch is aborted after this, in case a provider ignores its own timeout. */
export const FETCH_TIMEOUT_MS = (EXEC_TIMEOUT_S + 10) * 1000;

const authHeader = (a: AccountCtx, auth: Auth): Record<string, string> =>
  auth === "x-api-key" ? { "x-api-key": a.secret ?? "" } : { authorization: `Bearer ${a.secret ?? ""}` };

/** Why an HTTP status failed, in words; never echoes the request (it holds the key). */
async function why(res: Response, host: string): Promise<string> {
  const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const code = [b.code, b.error, (b.error as Record<string, unknown>)?.code].find((v) => typeof v === "string") as string | undefined;
  const hint: Record<number, string> = {
    401: "credentials rejected; reconnect with a new key",
    403: "key lacks permission for this target",
    404: "target not found; check the id in the account config",
    409: "target is not running; start or resume it first",
    429: "provider rate limit or concurrency quota reached",
  };
  return `${host}: HTTP ${res.status}${code ? ` ${code.slice(0, 80)}` : ""} (${hint[res.status] ?? "unexpected response"})`;
}

/** One provider call. Network errors and non-2xx answers throw ProviderDown with a safe message. */
export async function call(a: AccountCtx, url: string, auth: Auth, body?: unknown): Promise<Response> {
  const host = new URL(url).host;
  // No key (unset, or a stored one that cannot be decrypted): say why, never send an empty Bearer.
  if (!a.secret) throw new ProviderDown(missingSecret(a).detail);
  let res: Response;
  try {
    res = await a.fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...authHeader(a, auth), accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    if (isAbort(e)) {
      throw new ProviderNoAnswer(`${host}: no answer within ${FETCH_TIMEOUT_MS / 1000} s`);
    }
    throw new ProviderDown(`cannot reach ${host}`);
  }
  if (!res.ok) throw new ProviderDown(await why(res, host));
  return res;
}

/**
 * Verify = the key works AND the explicit existing target is there and usable,
 * via a read-only GET that creates and costs nothing. Never picks or creates a target.
 */
export async function targetVerify(
  a: AccountCtx,
  t: { field: string; url: (id: string) => string; state: (body: Record<string, unknown>) => unknown; ready: string[]; auth: Auth },
): Promise<Verification> {
  if (!a.secret) return missingSecret(a);
  const id = a.config[t.field];
  if (!id) return { status: "needs_setup", detail: `set config ${t.field} to an existing target; agent-ws never creates one`, balance_cents: null };
  let body: Record<string, unknown>;
  const url = t.url(encodeURIComponent(id));
  try {
    body = (await (await call(a, url, t.auth)).json()) as Record<string, unknown>;
  } catch (e) {
    const detail =
      e instanceof ProviderDown || e instanceof ProviderNoAnswer
        ? e.message
        : isAbort(e)
          ? `${new URL(url).host}: the response body did not arrive within ${FETCH_TIMEOUT_MS / 1000} s`
          : "unreadable provider response";
    return { status: "error", detail, balance_cents: null };
  }
  const state = String(t.state(body) ?? "unknown");
  if (t.ready.includes(state)) return { status: "ready", detail: `${t.field} ${id} is ${state}`, balance_cents: null };
  return { status: "needs_setup", detail: `${t.field} ${id} is ${state}; start or resume it, then verify again`, balance_cents: null };
}

type J = Record<string, any>;
const text = (v: unknown) => (typeof v === "string" && v ? v : null);

/**
 * `discover` from read-only GETs: `list` (existing targets) is the key check and must
 * succeed; `who` (identity) and `use` (usage) are extras a restricted key may lack.
 * Creates, starts and picks nothing.
 */
export async function discoverWith(
  a: AccountCtx,
  auth: Auth,
  o: {
    list: string;
    targets: (b: J) => J[] | undefined;
    who?: string;
    identity?: (w: J) => unknown[];
    name?: (w: J) => unknown;
    use?: string;
    usage?: (u: J) => string | null;
  },
) {
  const get = async (url: string | undefined): Promise<J | null> => (url ? (await call(a, url, auth)).json() : null);
  const [list, who, use] = await Promise.all([get(o.list), get(o.who).catch(() => null), get(o.use).catch(() => null)]);
  const ts = o.targets(list ?? {});
  return {
    name: (who && text(o.name?.(who))?.slice(0, 60)) ?? null,
    identity: (who && o.identity?.(who).map(text).filter(Boolean).join(" · ").slice(0, 200)) || null,
    // shortcut: first page only; a key with more targets picks one by id in Edit.
    targets: Array.isArray(ts) ? ts.map((t) => ({ id: String(t.id), state: String(t.state ?? "unknown") })) : [],
    usage: (use && o.usage?.(use)) || null,
  };
}

/** Parses an SSE exec stream: stdout/stderr chunks, then one exit (result) or error event. */
export function parseSse(text: string): { output: string; exit: Record<string, unknown> | null; error: string | null } {
  let output = "";
  let exit: Record<string, unknown> | null = null;
  let error: string | null = null;
  for (const block of text.split(/\r?\n\r?\n/)) {
    const event = /^event:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const data = [...block.matchAll(/^data:\s?(.*)$/gm)].map((m) => m[1]).join("\n");
    if (!event || !data) continue;
    const d = JSON.parse(data) as Record<string, unknown>;
    if (event === "stdout" || event === "stderr") output += String(d.data ?? "");
    else if (event === "exit") exit = d;
    else if (event === "error") error = String(d.code ?? d.error ?? "stream error");
  }
  return { output, exit, error };
}

const s = (v: unknown) => (typeof v === "string" ? v : "");

/** Normalises the providers' exec results: exit code null means timeout or kill. */
export function execResult(r: { exit: unknown; stdout: unknown; stderr: unknown; timedOut?: unknown; signal?: unknown }): ExecResult {
  const code = typeof r.exit === "number" ? r.exit : r.timedOut ? 124 : 1;
  const error = r.timedOut ? "command timed out" : typeof r.exit !== "number" ? `command killed${r.signal ? ` by ${r.signal}` : ""}` : null;
  return { exit_code: code, output: s(r.stdout) + s(r.stderr), cost_cents: null, error };
}

/** The Worker cannot run ssh, CLIs or local OAuth; the device's `agent-ws doctor` checks these. */
export const runnerVerify = async (): Promise<Verification> => ({
  status: "unverified",
  detail: "checked on the device: run `agent-ws doctor` there",
  balance_cents: null,
});

export function manifest(m: Partial<ProviderManifest> & Pick<ProviderManifest, "id" | "name" | "runner" | "paid" | "cost_model">): ProviderManifest {
  return {
    capabilities: { verify: true, exec: false, balance: false, usage: false },
    config_fields: [],
    needs_secret: m.runner === "managed",
    setup: [],
    docs_url: null,
    unverified: [],
    ...m,
  };
}
