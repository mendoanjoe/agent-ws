import type { AccountStatus, ProviderManifest } from "../../../contracts/v1/api.ts";

export interface AccountCtx {
  id: string;
  name: string;
  config: Record<string, string>;
  /** Value of the Worker secret named by secret_ref; never stored or logged. */
  secret: string | null;
  secret_ref: string | null;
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
  /** Extra env the local runner needs (e.g. an isolated profile directory). */
  runnerEnv?(accountId: string): Record<string, string>;
}

export class ProviderDown extends Error {}

/** Quote argv for a POSIX shell. */
export const shellJoin = (argv: string[]): string =>
  argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");

export const missingSecret = (a: AccountCtx): Verification => ({
  status: "needs_setup",
  detail: a.secret_ref
    ? `secret ${a.secret_ref} is not set on the Worker: sv set ${a.secret_ref} -e production, then sv push cf -e production`
    : "set a secret reference (secret_ref) naming the Worker secret that holds the API key",
  balance_cents: null,
});

/** Authenticated GET that changes nothing and costs nothing: proves the key works. */
export async function httpVerify(a: AccountCtx, url: string): Promise<Verification> {
  if (!a.secret) return missingSecret(a);
  let res: Response;
  try {
    res = await a.fetch(url, { headers: { authorization: `Bearer ${a.secret}` } });
  } catch {
    return { status: "error", detail: `cannot reach ${new URL(url).host}`, balance_cents: null };
  }
  if (res.ok) return { status: "ready", detail: `credentials accepted by ${new URL(url).host}`, balance_cents: null };
  if (res.status === 401 || res.status === 403) {
    return { status: "error", detail: `credentials rejected (HTTP ${res.status}); reconnect with a new key`, balance_cents: null };
  }
  return { status: "error", detail: `unexpected HTTP ${res.status} from ${new URL(url).host}`, balance_cents: null };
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
