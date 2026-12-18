import type { Account, ErrorCode, Task, TaskCreated } from "../../contracts/v1/api.ts";
import { accountCtx, adapterFor, listAccounts } from "./account.ts";
import type { Principal } from "./auth.ts";
import { type Ctx, body, fail, int, json, newId, optInt, str, strList } from "./http.ts";
import { ProviderDown } from "./providers/adapter.ts";
import { cancel, fullReason, markRunning, reserve, settle, sweepExpired } from "./resource.ts";
import { normalizeRepo, repoAllowed, upsertWorkspace } from "./workspace.ts";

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
  created_at: r.created_at as number,
  finished_at: (r.finished_at as number) ?? null,
});

async function getTask(c: Ctx, id: string): Promise<Task> {
  const r = await c.env.DB.prepare(`${TASK_SELECT} WHERE t.id = ?`).bind(id).first();
  return r ? toTask(r) : fail(404, "NOT_FOUND", "no task with that id");
}

/** Free providers cost a known 0; otherwise the caller's bound (null = unknown). */
const estimateFor = (a: Account, est: number | null) => (adapterFor(a.provider_id).manifest.cost_model === "free" ? 0 : est);

/** Why an account cannot take this task, or null. Limits are checked again atomically in `reserve`. */
function blocker(a: Account, repo: string, allowPaid: boolean, est: number | null): [ErrorCode, string] | null {
  const m = adapterFor(a.provider_id).manifest;
  if (!repoAllowed(a.repo_allowlist, repo)) return ["REPO_NOT_ALLOWED", "repo not in allowlist"];
  if (!m.capabilities.exec) return ["UNSUPPORTED", `${m.name} cannot run commands yet`];
  if (a.status !== "ready") return ["FORBIDDEN", `not ready (${a.status}): ${a.status_detail}`];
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
  await sweepExpired(c);

  let accounts = (await listAccounts(c)).filter((a) => a.enabled);
  if (b.provider != null) accounts = accounts.filter((a) => a.provider_id === b.provider);
  if (b.account != null) accounts = accounts.filter((a) => a.id === b.account || a.name === b.account);
  if (!accounts.length) fail(404, "NOT_FOUND", "no enabled account matches that provider/account");
  if (!accounts.some((a) => repoAllowed(a.repo_allowlist, repo))) fail(403, "REPO_NOT_ALLOWED", `no enabled account allows repo ${repo}`);

  const reasons: string[] = [];
  let code: ErrorCode | null = null;
  const note = ([k, msg]: [ErrorCode, string], a: Account) => {
    code ??= k;
    reasons.push(`${a.provider_id}/${a.name}: ${msg}`);
  };
  const eligible = accounts.filter((a) => {
    const why = blocker(a, repo, allowPaid, est);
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
      `INSERT INTO tasks (id, device_id, account_id, provider_id, workspace_id, command, state, runner, estimated_cost_cents, created_at)
       SELECT ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ? WHERE EXISTS (SELECT 1 FROM resources WHERE task_id = ?)`,
    ).bind(task_id, device_id, a.id, a.provider_id, ws, JSON.stringify(command), runner, e, c.now, task_id);
    if (await reserve(c, a.id, task_id, e, insertTask)) {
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
  const adapter = adapterFor(a.provider_id);

  if (adapter.manifest.runner === "managed") {
    await markRunning(c, task_id);
    try {
      const r = await adapter.exec!(accountCtx(c, a), command);
      await settle(c, task_id, {
        state: r.exit_code === 0 ? "succeeded" : "failed",
        exit_code: r.exit_code,
        output: tail(r.output),
        cost: r.cost_cents,
        error: r.error ?? null,
        charge: true,
      });
    } catch (e) {
      // ProviderDown = unreachable or refused (non-2xx): nothing ran, charge nothing.
      // Anything else came after the provider accepted the command (e.g. an unreadable
      // 2xx body), so it may have run and cost money: charge the reserved estimate.
      const down = e instanceof ProviderDown;
      const error = down ? e.message : "unreadable provider response; the command may have run, charged the estimate";
      await settle(c, task_id, { state: "failed", exit_code: -1, output: "", cost: null, error, charge: !down });
      if (down) fail(502, "PROVIDER_UNREACHABLE", `${e.message} (task ${task_id} failed, reservation released)`);
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  const out: TaskCreated = {
    task: await getTask(c, task_id),
    account: { id: a.id, name: a.name, provider_id: a.provider_id, config: a.config },
    runner_env: adapter.runnerEnv?.(a.id) ?? {},
  };
  return json(out, 201);
}

function ownTask(p: Principal, t: Task): void {
  if (p.kind === "device" && t.device_id !== p.device.id) fail(404, "NOT_FOUND", "no task with that id");
}

/** The local runner reports how its command ended. Idempotent: a second report changes nothing. */
export async function postResult(c: Ctx, p: Principal, id: string): Promise<Response> {
  const t = await getTask(c, id);
  ownTask(p, t);
  if (t.runner !== "local") fail(400, "INVALID_INPUT", "only local-runner tasks report results");
  const b = await body(c.req);
  const exit = int(b.exit_code, "exit_code", -1, 255);
  const output = typeof b.output_tail === "string" ? tail(b.output_tail) : "";
  const cost = chargeFor(t.provider_id, b.cost_cents == null ? null : int(b.cost_cents, "cost_cents"));
  const ok = await settle(c, id, { state: exit === 0 ? "succeeded" : "failed", exit_code: exit, output, cost, error: null, charge: true });
  if (!ok) {
    const now = await getTask(c, id);
    fail(409, now.state === "cancelled" ? "CANCELLED" : "CONFLICT", `task is already ${now.state}${now.error ? ` (${now.error})` : ""}`);
  }
  return json(await getTask(c, id));
}

export async function cancelTask(c: Ctx, p: Principal, id: string): Promise<Response> {
  const t = await getTask(c, id);
  ownTask(p, t);
  // A managed command already sent to the provider keeps running (and costing) there;
  // releasing it here would free its cost reservation early. It settles when exec returns.
  if (t.runner === "managed" && t.state === "running") fail(409, "CONFLICT", "a managed command is running at the provider; it settles when it returns or times out");
  if (!(await cancel(c, id))) fail(409, "CONFLICT", `task is already ${t.state}`);
  return json(await getTask(c, id));
}

/** One task; a running CLI polls this to stop its command when the task is cancelled. */
export async function readTask(c: Ctx, p: Principal, id: string): Promise<Response> {
  await sweepExpired(c);
  const t = await getTask(c, id);
  ownTask(p, t);
  return json(t);
}

export async function listTasks(c: Ctx, p: Principal): Promise<Response> {
  const own = p.kind === "device";
  const stmt = c.env.DB.prepare(`${TASK_SELECT} ${own ? "WHERE t.device_id = ?" : ""} ORDER BY t.created_at DESC LIMIT 200`);
  const { results } = await (own ? stmt.bind(p.device.id) : stmt).all();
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
