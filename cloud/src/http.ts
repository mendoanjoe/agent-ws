import type { ErrorCode } from "../../contracts/v1/api.ts";

// The slice of the D1 API this Worker uses; dev/d1.ts implements it on node:sqlite.
export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  meta: { changes: number };
}
export interface D1Stmt {
  bind(...values: unknown[]): D1Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1 {
  prepare(sql: string): D1Stmt;
  batch(stmts: D1Stmt[]): Promise<D1Result[]>;
}

export interface Env {
  DB: D1;
  /** Workers secret; bootstrap is disabled while it is unset. */
  BOOTSTRAP_TOKEN?: string;
  /** Local-runner lease in ms, renewed by heartbeats (default 15 min). Tests shorten it. */
  RUNNER_LEASE_MS?: string;
  /** Encrypts provider API keys stored in D1 (accounts.secret_enc); 32+ characters, set once. */
  PROVIDER_KEY_ENCRYPTION_KEY?: string;
  /** Legacy provider credentials, named by accounts.secret_ref. */
  [secret: string]: unknown;
}

export interface Ctx {
  env: Env;
  req: Request;
  now: number;
  /** Outbound HTTP for provider adapters; tests inject a mock. */
  fetch: typeof fetch;
  /** Workers ExecutionContext.waitUntil when there is one: keeps settlement alive if the client drops. */
  waitUntil?: (p: Promise<unknown>) => void;
}

export class ApiErr extends Error {
  status: number;
  code: ErrorCode;
  constructor(status: number, code: ErrorCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const fail = (status: number, code: ErrorCode, msg: string): never => {
  throw new ApiErr(status, code, msg);
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/** Parses a JSON object body; mutations must send application/json (CSRF guard). */
export async function body(req: Request): Promise<Record<string, unknown>> {
  if (!(req.headers.get("content-type") ?? "").includes("application/json")) {
    fail(415, "INVALID_INPUT", "send Content-Type: application/json");
  }
  const v = await req.json().catch(() => null);
  if (!v || typeof v !== "object" || Array.isArray(v)) fail(400, "INVALID_INPUT", "body must be a JSON object");
  return v as Record<string, unknown>;
}

export const str = (v: unknown, field: string, max = 200): string => {
  if (typeof v !== "string" || !v.trim() || v.length > max) fail(400, "INVALID_INPUT", `${field} must be a non-empty string (max ${max})`);
  return (v as string).trim();
};

export const int = (v: unknown, field: string, min = 0, max = 1e9): number => {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) fail(400, "INVALID_INPUT", `${field} must be an integer ${min}..${max}`);
  return v as number;
};

export const optInt = (v: unknown, field: string, min = 0): number | null => (v == null ? null : int(v, field, min));

export const strList = (v: unknown, field: string): string[] => {
  if (!Array.isArray(v) || v.some((s) => typeof s !== "string" || !s || s.length > 300)) fail(400, "INVALID_INPUT", `${field} must be a list of strings`);
  return v as string[];
};

export function newId(prefix: string): string {
  const b = crypto.getRandomValues(new Uint8Array(10));
  return prefix + "_" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
