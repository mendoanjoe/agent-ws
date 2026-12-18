// agent-ws cloud API contract, version 1. Shared by the Workers API (cloud/),
// the dashboard (dashboard/, via JSDoc) and the Rust CLI (src/cloud.rs mirrors
// the fields it reads). Example payloads live in fixtures/; they are secret-free.
// Breaking changes go to contracts/v2 and /api/v2, never into this file.

export const API_VERSION = "v1";
export const API_PREFIX = "/api/v1";

/** Every error body: `{ ok: false, code, error }` with an HTTP 4xx/5xx status. */
export type ErrorCode =
  | "INVALID_INPUT"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "BOOTSTRAP_DISABLED"
  | "REPO_NOT_ALLOWED"
  | "PAID_NOT_ALLOWED"
  | "NO_CAPACITY"
  | "COST_CAP_REACHED"
  | "COST_UNKNOWN"
  | "CANCELLED"
  | "PROVIDER_UNREACHABLE"
  | "UNSUPPORTED"
  | "INTERNAL";

export interface ApiError {
  ok: false;
  code: ErrorCode;
  error: string;
}

/** Device key scopes. `read`: catalog, accounts, doctor. `run`: tasks, runner checks. */
export type Scope = "read" | "run";

/** Where a provider's commands execute. The Worker never spawns processes. */
export type Runner = "managed" | "local";

/** `free`: cost is known to be 0. `metered`: billed by the provider. `unknown`: we cannot tell. */
export type CostModel = "free" | "metered" | "unknown";

/** Honest account state: `ready` only after a real check passed. */
export type AccountStatus = "unverified" | "needs_setup" | "ready" | "error";

export interface ProviderManifest {
  id: string;
  name: string;
  runner: Runner;
  paid: boolean;
  cost_model: CostModel;
  /** What this adapter really does today, not what the provider could do. */
  capabilities: { verify: boolean; exec: boolean; balance: boolean; usage: boolean };
  /** Non-secret per-account settings the adapter accepts. */
  config_fields: { key: string; label: string; required: boolean }[];
  /** True when the account needs a secret reference (a Workers secret name). */
  needs_secret: boolean;
  setup: string[];
  docs_url: string | null;
  /** Endpoints that were not checked against a live account. */
  unverified: string[];
}

export interface Account {
  id: string;
  provider_id: string;
  name: string;
  priority: number;
  enabled: boolean;
  status: AccountStatus;
  status_detail: string;
  /** Name of the secret (e.g. `VERS_KEY_WORK`), never its value. */
  secret_ref: string | null;
  config: Record<string, string>;
  max_concurrency: number;
  daily_job_limit: number | null;
  cost_cap_cents: number | null;
  /** Charged by agent-ws since tracking began. null means unknown, which is not 0. */
  spent_cents: number | null;
  /** Cost bounds held by in-flight tasks. A task reserves only if
   *  spent + reserved + its estimate <= cost_cap_cents (one atomic insert). */
  reserved_cents: number;
  balance_cents: number | null;
  repo_allowlist: string[];
  verified_at: number | null;
  created_at: number;
}

export type AccountInput = Partial<
  Pick<
    Account,
    | "name"
    | "priority"
    | "enabled"
    | "secret_ref"
    | "config"
    | "max_concurrency"
    | "daily_job_limit"
    | "cost_cap_cents"
    | "spent_cents"
    | "repo_allowlist"
  >
> & { provider_id?: string };

export interface Device {
  id: string;
  name: string;
  key_prefix: string;
  scopes: Scope[];
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

/** Only the create response carries `key`, once. */
export interface DeviceCreated {
  device: Device;
  key: string;
}

export interface WhoAmI {
  device: Device;
  api_version: string;
}

export type TaskState = "reserved" | "running" | "succeeded" | "failed" | "cancelled";

export interface TaskRequest {
  /** `host/owner/name`, lowercase, no `.git`. */
  repo: string;
  workspace: string;
  command: string[];
  provider?: string;
  account?: string;
  /** Paid accounts are never picked without this, even when named. */
  allow_paid?: boolean;
  /** Upper bound of the task's cost. Required by accounts with a cost cap
   *  (fail closed: COST_UNKNOWN without it). Reserved until the task ends; if
   *  the provider reports no actual cost, this bound is what gets charged. */
  estimated_cost_cents?: number | null;
}

export interface Task {
  id: string;
  device_id: string | null;
  account_id: string;
  provider_id: string;
  repo: string;
  workspace: string;
  command: string[];
  state: TaskState;
  runner: Runner;
  exit_code: number | null;
  output_tail: string;
  error: string | null;
  estimated_cost_cents: number | null;
  /** Actual cost reported by the provider or runner; null = unknown. */
  cost_cents: number | null;
  created_at: number;
  finished_at: number | null;
}

/** For `runner: "local"` the CLI runs the command, then posts a TaskResult. */
export interface TaskCreated {
  task: Task;
  account: Pick<Account, "id" | "name" | "provider_id" | "config">;
  /** Local-runner hints, e.g. the isolated Colab profile directory. */
  runner_env: Record<string, string>;
}

/**
 * Task routes (device key or owner session):
 * - `POST /tasks` (run) → 201 TaskCreated. Managed tasks have already run and settled.
 * - `GET /tasks/:id` (read) → Task. A local runner polls it and kills its command once `cancelled`.
 * - `POST /tasks/:id/result` (run) → Task. Local runner only; settles once (409 CANCELLED/CONFLICT after).
 * - `POST /tasks/:id/cancel` (run) → Task. Releases the reservation without charging. Only a
 *   `reserved` task or a running local-runner task; a managed command already at the provider → 409.
 */
export interface TaskResult {
  exit_code: number;
  output_tail: string;
  cost_cents?: number | null;
}

/** Posted by `agent-ws doctor` for local-runner accounts the Worker cannot check. */
export interface RunnerCheck {
  ok: boolean;
  detail: string;
}

export interface Resource {
  id: string;
  account_id: string;
  task_id: string;
  state: "reserved" | "running" | "released";
  external_id: string | null;
  lease_expires_at: number;
  created_at: number;
  released_at: number | null;
}

export interface UsageRow {
  account_id: string;
  provider_id: string;
  name: string;
  jobs_24h: number;
  active: number;
  spent_cents: number | null;
  reserved_cents: number;
  cost_cap_cents: number | null;
}
