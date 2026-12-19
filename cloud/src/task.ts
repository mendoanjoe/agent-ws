import type { Account, ErrorCode, Task, TaskCreated } from "../../contracts/v1/api.ts";
import { accountCtx, adapterFor, getAccount, listAccounts } from "./account.ts";
import type { Principal } from "./auth.ts";
import { sha256 } from "./crypto.ts";
import { type Ctx, body, fail, int, json, newId, optInt, str, strList } from "./http.ts";
import { FETCH_TIMEOUT_MS, ProviderDown, ProviderNoAnswer, isAbort, secretRefError } from "./providers/adapter.ts";
import { LEASE_MS, cancel, fullReason, markRunning, renewLease, reserve, runnerLease, settle, sweepExpired } from "./resource.ts";
import { ALL_REPOS, normalizeRepo, repoAllowed, upsertWorkspace } from "./workspace.ts";

const OUTPUT_MAX = 64 * 1024;
const tail = (s: string) => (s.length > OUTPUT_MAX ? s.slice(-OUTPUT_MAX) : s);

const TASK_SELECT = `SELECT t.*, w.repo, w.name AS workspace FROM tasks t JOIN workspaces w ON w.id = t.workspace_id`;

const toTask = (r: Record<string, unknown>): Task => ({
  id: r.id as string,
  device_id: (r.device_id as string) ?? null,
  account_id: r.account_id as string,
  provider_id: r.provider_id as string,
  repo: r.repo as string,
  workspace: r.workspace as string,
  command: JSON.parse(r.command as string),
  state: r.state as Task["state"],
  runner: r.runner as Task["runner"],
  exit_code: (r.exit_code as number) ?? null,
  output_tail: r.output_tail as string,
  error: (r.error as string) ?? null,
  estimated_cost_cents: (r.estimated_cost_cents as number) ?? null,
  cost_cents: (r.cost_cents as number) ?? null,
  client_request_id: (r.client_request_id as string) ?? null,
  created_at: r.created_at as number,
  started_at: (r.started_at as number) ?? null,
  finished_at: (r.finished_at as number) ?? null,
});

async function getTask(c: Ctx, id: string): Promise<Task> {
  const r = await c.env.DB.prepare(`${TASK_SELECT} WHERE t.id = ?`).bind(id).first();
  return r ? toTask(r) : fail(404, "NOT_FOUND", "no task with that id");
}

/** Free providers cost a known 0; otherwise the caller's bound (null = unknown). */
const estimateFor = (a: Account, est: number | null) => (adapterFor(a.provider_id).manifest.cost_model === "free" ? 0 : est);

/** The allow-all entry counts only for a run from the account's own runner device. */
const allowsRepo = (a: Account, repo: string, device_id: string) =>
  repoAllowed(a.repo_allowlist, repo) || (a.repo_allowlist.includes(ALL_REPOS) && a.runner_device_id === device_id);

/** Why an account cannot take this task, or null. Limits are checked again atomically in `reserve`. */
function blocker(a: Account, repo: string, device_id: string, allowPaid: boolean, est: number | null): [ErrorCode, string] | null {
  const m = adapterFor(a.provider_id).manifest;
  if (!allowsRepo(a, repo, device_id)) return ["REPO_NOT_ALLOWED", "repo not in allowlist"];
  if (!m.capabilities.exec) return ["UNSUPPORTED", `${m.name} cannot run commands yet`];
  if (a.status !== "ready") return ["FORBIDDEN", `not ready (${a.status}): ${a.status_detail}`];
  if (m.needs_secret && !a.api_key_last4 && secretRefError(m, a.secret_ref)) return ["FORBIDDEN", secretRefError(m, a.secret_ref)!];
  // Never fall back to a paid account on our own, even if it was named.
  if (m.paid && !allowPaid) return ["PAID_NOT_ALLOWED", "paid provider; pass allow_paid (agent-ws run --allow-paid)"];
  // Fail closed: a cap cannot hold if spend or the task's cost bound is unknown.
  if (a.cost_cap_cents != null && a.spent_cents == null) return ["COST_UNKNOWN", "cost cap set but spend is unknown; reset spent_cents"];
  if (a.cost_cap_cents != null && estimateFor(a, est) == null) return ["COST_UNKNOWN", "cost cap set: pass estimated_cost_cents (agent-ws run --estimated-cost-cents N)"];
  // A billed task is never free: a 0 bound would be charged as 0 when the provider reports no cost.
  if (a.cost_cap_cents != null && m.cost_model !== "free" && est === 0) return ["COST_UNKNOWN", "cost cap set: estimated_cost_cents must be at least 1 for a billed provider"];
  return null;
}

const STATUS: Partial<Record<ErrorCode, number>> = { REPO_NOT_ALLOWED: 403, PAID_NOT_ALLOWED: 403, FORBIDDEN: 409, UNSUPPORTED: 409 };

/** Charges only for metered/unknown providers; a free one records 0. */
const chargeFor = (provider_id: string, cost: number | null) => (adapterFor(provider_id).manifest.cost_model === "free" ? 0 : cost);

/** The TaskCreated answer for an existing task (a new one, or the replay of a retried request). */
async function created(c: Ctx, task_id: string, status: number): Promise<Response> {
  const task = await getTask(c, task_id);
  const a = await getAccount(c, task.account_id);
  const out: TaskCreated = {
    task,
    account: { id: a.id, name: a.name, provider_id: a.provider_id, config: a.config },
    runner_env: adapterFor(a.provider_id).runnerEnv?.(a.id) ?? {},
  };
  return json(out, status);
}

const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;

/**
 * A retried request (same device, same client_request_id): the task it already made,
 * never a second reservation or a second provider exec. Another payload under the
 * same id is a client bug: 409. null when the id is new.
 */
async function replay(c: Ctx, device_id: string, crid: string, hash: string): Promise<Response | null> {
  const r = await c.env.DB.prepare("SELECT id, request_hash FROM tasks WHERE device_id = ? AND client_request_id = ?").bind(device_id, crid).first<{ id: string; request_hash: string }>();
  if (!r) return null;
  if (r.request_hash !== hash) fail(409, "CONFLICT", `client_request_id ${crid} was already used for a different request (task ${r.id})`);
  return created(c, r.id, 200);
}

export async function createTask(c: Ctx, p: Principal): Promise<Response> {
  if (p.kind !== "device") fail(403, "FORBIDDEN", "tasks are started from a device (agent-ws run)");
  const device_id = (p as Extract<Principal, { kind: "device" }>).device.id;
  const b = await body(c.req);
  const repo = normalizeRepo(str(b.repo, "repo", 300));
  const workspace = str(b.workspace, "workspace", 80);
  const command = strList(b.command, "command");
  if (!command.length) fail(400, "INVALID_INPUT", "command must not be empty");
  const est = optInt(b.estimated_cost_cents, "estimated_cost_cents");
  const allowPaid = b.allow_paid === true;
  const crid = b.client_request_id == null ? null : (b.client_request_id as string);
  if (crid != null && (typeof crid !== "string" || !REQUEST_ID.test(crid))) fail(400, "INVALID_INPUT", "client_request_id must be 8-80 of A-Z a-z 0-9 _ -");
  const hash = await sha256(JSON.stringify([repo, workspace, command, b.provider ?? null, b.account ?? null, allowPaid, est]));
  if (crid) {
    const again = await replay(c, device_id, crid, hash);
    if (again) return again;
  }
  await sweepExpired(c);

  let accounts = (await listAccounts(c)).filter((a) => a.enabled);
  if (b.provider != null) accounts = accounts.filter((a) => a.provider_id === b.provider);
  if (b.account != null) accounts = accounts.filter((a) => a.id === b.account || a.name === b.account);
  if (!accounts.length) fail(404, "NOT_FOUND", "no enabled account matches that provider/account");
  if (!accounts.some((a) => allowsRepo(a, repo, device_id))) fail(403, "REPO_NOT_ALLOWED", `no enabled account allows repo ${repo}`);
  // Allow-all is only the fallback for a repo no account names: a paid account that names it
  // and refuses the run (no --allow-paid, cap, not ready) fails it, never a silent switch to Local.
  if (accounts.some((a) => repoAllowed(a.repo_allowlist, repo))) accounts = accounts.filter((a) => !a.repo_allowlist.includes(ALL_REPOS));

  const reasons: string[] = [];
  let code: ErrorCode | null = null;
  const note = ([k, msg]: [ErrorCode, string], a: Account) => {
    code ??= k;
    reasons.push(`${a.provider_id}/${a.name}: ${msg}`);
  };
  const eligible = accounts.filter((a) => {
    const why = blocker(a, repo, device_id, allowPaid, est);
    if (why) note(why, a);
    return !why;
  });

  // Everything that can reject the input happens before a slot is taken.
  const ws = await upsertWorkspace(c, repo, workspace, device_id);
  const task_id = newId("tsk");
  let chosen: Account | null = null;
  if (eligible.length) code = null; // a reservation failure explains more than a skipped account
  for (const a of eligible) {
    const e = estimateFor(a, est);
    const runner = adapterFor(a.provider_id).manifest.runner;
    const insertTask = c.env.DB.prepare(
      `INSERT INTO tasks (id, device_id, account_id, provider_id, workspace_id, command, state, runner, estimated_cost_cents, created_at, client_request_id, request_hash)
       SELECT ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM resources WHERE task_id = ?)`,
    ).bind(task_id, device_id, a.id, a.provider_id, ws, JSON.stringify(command), runner, e, c.now, crid, crid ? hash : null, task_id);
    let ok: boolean;
    try {
      // A local runner renews its shorter lease with heartbeats; a managed exec has the long one.
      ok = await reserve(c, a.id, task_id, e, insertTask, runner === "local" ? runnerLease(c) : LEASE_MS);
    } catch (err) {
      // A concurrent retry with the same client_request_id won the unique index; the whole
      // batch (slot included) rolled back, so answer with the task the winner made.
      if (crid && String(err).includes("UNIQUE")) return (await replay(c, device_id, crid, hash)) ?? fail(409, "CONFLICT", "request id race; retry");
      throw err;
    }
    if (ok) {
      chosen = a;
      break;
    }
    note(await fullReason(c, a.id, e), a);
  }
  if (!chosen) {
    const k: ErrorCode = code ?? "NO_CAPACITY";
    fail(STATUS[k] ?? 409, k, `no account can take this task: ${reasons.join("; ")}`);
  }
  const a = chosen!;

  if (adapterFor(a.provider_id).manifest.runner === "managed") {
    if (!(await markRunning(c, task_id))) fail(409, "CANCELLED", `task ${task_id} was cancelled before it started`);
    const work = runManaged(c, task_id, a, command);
    // If the client drops, waitUntil asks the runtime to keep the exec alive so it settles.
    // The platform bounds that time; if the handler is cut off first, the task stays
    // 'running' until its lease (LEASE_MS) expires and the sweep charges the estimate once.
    // Nothing ever re-dispatches a managed command.
    c.waitUntil?.(work.catch(() => undefined));
    const down = await work;
    if (down) fail(502, "PROVIDER_UNREACHABLE", `${down} (task ${task_id} failed, reservation released)`);
  }
  return created(c, task_id, 201);
}

/** Runs a managed task at its provider and settles it once. Returns why the provider was down, or null. */
async function runManaged(c: Ctx, task_id: string, a: Account, command: string[]): Promise<string | null> {
  try {
    const r = await adapterFor(a.provider_id).exec!(await accountCtx(c, a), command);
    c.now = Date.now(); // an exec can take minutes: finish with the real time
    await settle(c, task_id, {
      state: r.exit_code === 0 ? "succeeded" : "failed",
      exit_code: r.exit_code,
      output: tail(r.output),
      cost: r.cost_cents,
      error: r.error ?? null,
      charge: true,
    });
    return null;
  } catch (err) {
    // The 310 s abort also covers reading the body (res.json(), res.text(), SSE), which the
    // adapters do outside call(): that is the provider not answering in time, too.
    const e = isAbort(err) ? new ProviderNoAnswer(`${a.provider_id}: the response body did not arrive within ${FETCH_TIMEOUT_MS / 1000} s`) : err;
    // ProviderDown = unreachable or refused (non-2xx): nothing ran, charge nothing.
    // Anything else came after the provider accepted the command (e.g. an unreadable
    // 2xx body), so it may have run and cost money: charge the reserved estimate.
    c.now = Date.now();
    const down = e instanceof ProviderDown;
    const error = down ? e.message : `${e instanceof ProviderNoAnswer ? e.message : "unreadable provider response"}; the command may have run, charged the estimate`;
    await settle(c, task_id, { state: "failed", exit_code: -1, output: "", cost: null, error, charge: !down });
    if (down) return e.message;
    if (!(e instanceof SyntaxError || e instanceof ProviderNoAnswer)) throw e;
    return null;
  }
}

function ownTask(p: Principal, t: Task): void {
  if (p.kind === "device" && t.device_id !== p.device.id) fail(404, "NOT_FOUND", "no task with that id");
}

/** A local-runner task, for the device that runs it (start, heartbeat). */
async function runnerTask(c: Ctx, p: Principal, id: string): Promise<Task> {
  if (p.kind !== "device") fail(403, "FORBIDDEN", "only the device running the task can do this");
  const t = await getTask(c, id);
  if (t.device_id !== (p as Extract<Principal, { kind: "device" }>).device.id) fail(403, "FORBIDDEN", "only the device that reserved this task can run it");
  if (t.runner !== "local") fail(400, "INVALID_INPUT", "only local-runner tasks are started and renewed by a device");
  return t;
}

/** Why a task is no longer active, as a 409. Sweeps first, so an expired lease reads as such. */
async function ended(c: Ctx, id: string): Promise<never> {
  await sweepExpired(c);
  const now = await getTask(c, id);
  return fail(409, now.state === "cancelled" ? "CANCELLED" : "CONFLICT", `task is ${now.state}${now.error ? ` (${now.error})` : ""}`);
}

/**
 * The runner is about to spawn the command (after every pre-flight check passed):
 * reserved -> running, started_at set. Exactly one start wins. From now on a cancel or
 * lease expiry charges the estimate.
 */
export async function startTask(c: Ctx, p: Principal, id: string): Promise<Response> {
  await runnerTask(c, p, id);
  if (!(await markRunning(c, id))) return ended(c, id);
  return json(await getTask(c, id));
}

/** Renews the lease of an active local-runner task; 409 once it was cancelled, finished or expired. */
export async function heartbeatTask(c: Ctx, p: Principal, id: string): Promise<Response> {
  await runnerTask(c, p, id);
  if (!(await renewLease(c, id, runnerLease(c)))) return ended(c, id);
  return json(await getTask(c, id));
}

/** The local runner reports how its command ended. Idempotent: a second report changes nothing. */
export async function postResult(c: Ctx, p: Principal, id: string): Promise<Response> {
  const t = await getTask(c, id);
  ownTask(p, t);
  if (t.runner !== "local") fail(400, "INVALID_INPUT", "only local-runner tasks report results");
  const b = await body(c.req);
  const exit = int(b.exit_code, "exit_code", -1, 255);
  const output = typeof b.output_tail === "string" ? tail(b.output_tail) : "";
  let cost = chargeFor(t.provider_id, b.cost_cents == null ? null : int(b.cost_cents, "cost_cents"));
  // Floor: a device's report can raise the charge above the reserved bound, never undercut
  // it (a 0 or low report cannot bypass the cap). Unknown (null) charges the bound too.
  if (cost != null && t.estimated_cost_cents != null && t.estimated_cost_cents > 0) cost = Math.max(cost, t.estimated_cost_cents);
  const ok = await settle(c, id, { state: exit === 0 ? "succeeded" : "failed", exit_code: exit, output, cost, error: null, charge: true });
  if (!ok) {
    const now = await getTask(c, id);
    fail(409, now.state === "cancelled" ? "CANCELLED" : "CONFLICT", `task is already ${now.state}${now.error ? ` (${now.error})` : ""}`);
  }
  return json(await getTask(c, id));
}

/**
 * Cancel. Before the command started: uncharged. After the server recorded the start: the
 * estimate is charged, once. `never_ran` (the runner's "I never spawned it") is accepted only
 * before start; after it the answer is 409 and the task stays as it is, to be cancelled
 * (charged) or finished normally. The SQL decides, so a race with /start cannot slip through.
 */
export async function cancelTask(c: Ctx, p: Principal, id: string): Promise<Response> {
  const t = await getTask(c, id);
  ownTask(p, t);
  const b = (c.req.headers.get("content-type") ?? "").includes("application/json") ? await body(c.req) : {};
  const neverRan = b.never_ran === true;
  if (neverRan && (p.kind !== "device" || t.runner !== "local")) fail(400, "INVALID_INPUT", "never_ran is reported only by the device running a local-runner task");
  if (!(await cancel(c, id, neverRan))) {
    const now = await getTask(c, id);
    if (neverRan && now.started_at != null && (now.state === "reserved" || now.state === "running")) {
      fail(409, "ALREADY_STARTED", "the server recorded this task's start, so never_ran is refused; cancel without it (charges the estimate) or report the result");
    }
    fail(409, "CONFLICT", now.runner === "managed" && now.state === "running" ? "a managed command is running at the provider; it settles when it returns or times out" : `task is already ${now.state}`);
  }
  return json(await getTask(c, id));
}

/** One task; a running CLI polls this to stop its command when the task is cancelled. */
export async function readTask(c: Ctx, p: Principal, id: string): Promise<Response> {
  await sweepExpired(c);
  const t = await getTask(c, id);
  ownTask(p, t);
  return json(t);
}

/** Tasks, newest first. `?client_request_id=` finds the task a (possibly timed-out) request made. */
export async function listTasks(c: Ctx, p: Principal): Promise<Response> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (p.kind === "device") where.push("t.device_id = ?"), args.push(p.device.id);
  const crid = new URL(c.req.url).searchParams.get("client_request_id");
  if (crid != null) where.push("t.client_request_id = ?"), args.push(crid);
  const { results } = await c.env.DB.prepare(`${TASK_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY t.created_at DESC LIMIT 200`)
    .bind(...args)
    .all();
  return json(results.map(toTask));
}

export async function usage(c: Ctx): Promise<Response> {
  const { results } = await c.env.DB.prepare(
    `SELECT a.id AS account_id, a.provider_id, a.name, a.spent_cents, a.cost_cap_cents,
            (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.created_at > ?1) AS jobs_24h,
            (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.state != 'released' AND r.lease_expires_at > ?2) AS active,
            (SELECT COALESCE(SUM(r.reserved_cents), 0) FROM resources r WHERE r.account_id = a.id AND r.state != 'released' AND r.lease_expires_at > ?2) AS reserved_cents
       FROM accounts a ORDER BY a.provider_id, a.priority`,
  )
    .bind(c.now - 24 * 3600_000, c.now)
    .all();
  return json(results);
}
