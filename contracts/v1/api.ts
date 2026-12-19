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
  /** 409 on cancel with `never_ran` after the server recorded the task's start. */
  | "ALREADY_STARTED"
  | "PROVIDER_UNREACHABLE"
  | "UNSUPPORTED"
  | "INTERNAL";

export interface ApiError {
  ok: false;
  code: ErrorCode;
  error: string;
}

/** Device key scopes. `read`: catalog, accounts, tasks. `run`: start and run tasks.
 *  `doctor`: report on-device checks, only for accounts bound to this device
 *  (`runner_device_id`). New keys get `read` and `run`; `doctor` is opt-in. */
export type Scope = "read" | "run" | "doctor";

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
  /** Name of the Worker secret, never its value. Managed providers only, and only under the
   *  provider's own prefix (`VERS_` for vers, `BOAT_`, `INSTABOX_`, `FREESTYLE_`), e.g.
   *  `VERS_KEY_WORK`. Local-runner providers (local, ssh, colab) take none. */
  secret_ref: string | null;
  /** Last 4 characters of the API key pasted in the dashboard (stored encrypted in D1), or
   *  null when none is stored. The key itself is write-only (`api_key` in AccountInput)
   *  and never returned. A stored key wins over `secret_ref`. */
  api_key_last4: string | null;
  /** What the provider reported when the key was saved; null when it has no such API. */
  provider_info: ProviderInfo | null;
  /** Local-runner accounts: the one device whose `agent-ws doctor` (scope `doctor`) may
   *  report this account's readiness. null = only the owner can. */
  runner_device_id: string | null;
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
  /** Bumped by every change. Send it back in a PATCH to refuse the save (409) if the
   *  account changed since it was read. */
  settings_version: number;
}

export type AccountInput = Partial<
  Pick<
    Account,
    | "name"
    | "priority"
    | "enabled"
    | "secret_ref"
    | "runner_device_id"
    | "config"
    | "max_concurrency"
    | "daily_job_limit"
    | "cost_cap_cents"
    | "spent_cents"
    | "repo_allowlist"
    | "settings_version"
  >
> & {
  provider_id?: string;
  /** Managed providers: the raw API key. Checked against the provider, stored encrypted,
   *  never returned. Replaces `secret_ref` (sets it to null). */
  api_key?: string;
};

/** Read from the provider's own API with the account's key; only what it really offers. */
export interface ProviderInfo {
  /** Who the key belongs to, e.g. `org acme · ana@acme.dev · key "ci"`. */
  identity: string | null;
  /** Existing targets (Vers computers) the key can see: one page, newest first. */
  targets: { id: string; state: string }[];
  /** Provider-reported usage in words, e.g. `3 VMs, 1 active (2 vCPU, 4096 MiB)`; null = not offered. */
  usage: string | null;
  checked_at: number;
}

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
  /** Client-generated id (8-80 of `A-Za-z0-9_-`), unique per device. Retrying with the same
   *  id and the same request returns the task it made (200) instead of a new one: no second
   *  reservation, no second provider exec, no second charge. Same id, other request: 409. */
  client_request_id?: string | null;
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
  /** The command's main process only. Background processes it left in its process group are stopped when it exits. */
  exit_code: number | null;
  /** The last 64 KiB of the main process's stdout and stderr (and what its process group printed before the main process exited). */
  output_tail: string;
  error: string | null;
  estimated_cost_cents: number | null;
  /** What was charged: the provider's or runner's report, but for a billed task never less
   *  than estimated_cost_cents (the server's floor); null = unknown. */
  cost_cents: number | null;
  client_request_id: string | null;
  created_at: number;
  /** When the command was handed to its runner/provider; null = never started. */
  started_at: number | null;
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
 * Task routes (device key or owner session; cookie mutations need a same-origin `Origin`):
 * - `POST /tasks` (run) → 201 TaskCreated. Managed tasks have already run and settled.
 *   A retry with the same `client_request_id` → 200 with the existing task; other payload → 409.
 * - `GET /tasks?client_request_id=ID` (read) → Task[] (0 or 1): find what a timed-out request made.
 * - `GET /tasks/:id` (read) → Task. A local runner polls it and stops its command once it ended.
 * - `POST /tasks/:id/start` (run, the reserving device) → Task. Right before the runner spawns the
 *   command, after its own checks: `reserved` → `running`, `started_at` set. One start wins; 409 after.
 * - `POST /tasks/:id/heartbeat` (run, the reserving device) → Task. Renews the local runner's lease
 *   (default 15 min) while the command runs; 409 once cancelled, finished or expired, 401 when the
 *   key is revoked. The runner stops its command on any of these.
 * - `POST /tasks/:id/result` (run) → Task. Local runner only; settles once (409 CANCELLED/CONFLICT after).
 *   Charges max(reported cost_cents, estimated_cost_cents) for a billed task.
 * - `POST /tasks/:id/cancel` (run) → Task. Body optional: `{ never_ran?: boolean }`. Before `started_at`:
 *   uncharged. After it: the estimate is charged once. `never_ran` (the task's own device only) is
 *   accepted only before `started_at`; after it → 409 ALREADY_STARTED and nothing changes. Only a `reserved`
 *   task or a running local-runner task; a managed command already at the provider → 409. Lease
 *   expiry after the start charges the estimate too (managed lease 15 min, local runner 15 min
 *   renewed by heartbeats).
 */
export interface TaskResult {
  /** The main process's exit code (see `Task.exit_code`). */
  exit_code: number;
  /** See `Task.output_tail`. */
  output_tail: string;
  cost_cents?: number | null;
}

/** `POST /accounts/:id/runner-check`: posted by `agent-ws doctor` for local-runner accounts the
 *  Worker cannot check. Needs the `doctor` scope and `runner_device_id` = this device (else 403). */
export interface RunnerCheck {
  ok: boolean;
  detail: string;
}

/** Answer of `POST /accounts/:id/verify` and `/runner-check`. `saved: false`: the account's
 *  settings changed during the check, so the result was dropped; verify again. */
export type VerifyResult = Account & { saved: boolean };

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
