import type { Account, ErrorCode, Task, TaskCreated } from "../../contracts/v1/api.ts";
import { accountCtx, adapterFor, listAccounts } from "./account.ts";
import type { Principal } from "./auth.ts";
import { type Ctx, body, fail, int, json, newId, str, strList } from "./http.ts";
import { ProviderDown } from "./providers/adapter.ts";
import { fullReason, markRunning, release, reserve } from "./resource.ts";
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
  cost_cents: (r.cost_cents as number) ?? null,
  created_at: r.created_at as number,
  finished_at: (r.finished_at as number) ?? null,
});

async function getTask(c: Ctx, id: string): Promise<Task> {
  const r = await c.env.DB.prepare(`${TASK_SELECT} WHERE t.id = ?`).bind(id).first();
  return r ? toTask(r) : fail(404, "NOT_FOUND", "no task with that id");
}

/** Why an account cannot take this task, or null when it can. Order matters: cheapest checks first. */
function blocker(a: Account, repo: string, allowPaid: boolean): [ErrorCode, string] | null {
  const m = adapterFor(a.provider_id).manifest;
  if (!repoAllowed(a.repo_allowlist, repo)) return ["REPO_NOT_ALLOWED", "repo not in allowlist"];
  if (!m.capabilities.exec) return ["UNSUPPORTED", `${m.name} cannot run commands yet`];
  if (a.status !== "ready") return ["FORBIDDEN", `not ready (${a.status}): ${a.status_detail}`];
  // Never fall back to a paid account on our own, even if it was named.
  if (m.paid && !allowPaid) return ["PAID_NOT_ALLOWED", "paid provider; pass allow_paid (agent-ws run --allow-paid)"];
  if (a.cost_cap_cents != null && a.spent_cents == null) return ["COST_UNKNOWN", "cost cap set but spend is unknown, so it cannot be enforced"];
  if (a.cost_cap_cents != null && a.spent_cents! >= a.cost_cap_cents) return ["COST_CAP_REACHED", `spent ${a.spent_cents} of ${a.cost_cap_cents} cents`];
  return null;
}

const STATUS: Partial<Record<ErrorCode, number>> = { REPO_NOT_ALLOWED: 403, PAID_NOT_ALLOWED: 403, FORBIDDEN: 409, UNSUPPORTED: 409 };

async function addCost(c: Ctx, a: Account, cost: number | null): Promise<void> {
  if (adapterFor(a.provider_id).manifest.cost_model === "free") return;
  // NULL + n stays NULL: once spend is unknown it stays unknown until reset.
  const sql = cost == null ? "UPDATE accounts SET spent_cents = NULL WHERE id = ?" : "UPDATE accounts SET spent_cents = spent_cents + ? WHERE id = ?";
  await c.env.DB.prepare(sql).bind(...(cost == null ? [a.id] : [cost, a.id])).run();
}

async function finish(c: Ctx, task: Task, exit_code: number, output: string, cost: number | null, error: string | null = null): Promise<boolean> {
  const state = error == null && exit_code === 0 ? "succeeded" : "failed";
  const r = await c.env.DB.prepare(
    "UPDATE tasks SET state = ?, exit_code = ?, output_tail = ?, cost_cents = ?, error = ?, finished_at = ? WHERE id = ? AND state IN ('reserved', 'running')",
  )
    .bind(state, exit_code, tail(output), cost, error, c.now, task.id)
    .run();
  await release(c, task.id);
  return r.meta.changes === 1;
}

export async function createTask(c: Ctx, p: Principal): Promise<Response> {
  if (p.kind !== "device") fail(403, "FORBIDDEN", "tasks are started from a device (agent-ws run)");
  const device_id = (p as Extract<Principal, { kind: "device" }>).device.id;
  const b = await body(c.req);
  const repo = normalizeRepo(str(b.repo, "repo", 300));
  const workspace = str(b.workspace, "workspace", 80);
  const command = strList(b.command, "command");
  if (!command.length) fail(400, "INVALID_INPUT", "command must not be empty");
  const allowPaid = b.allow_paid === true;

  let accounts = (await listAccounts(c)).filter((a) => a.enabled);
  if (b.provider != null) accounts = accounts.filter((a) => a.provider_id === b.provider);
  if (b.account != null) accounts = accounts.filter((a) => a.id === b.account || a.name === b.account);
  if (!accounts.length) fail(404, "NOT_FOUND", "no enabled account matches that provider/account");
  if (!accounts.some((a) => repoAllowed(a.repo_allowlist, repo))) fail(403, "REPO_NOT_ALLOWED", `no enabled account allows repo ${repo}`);

  const reasons: string[] = [];
  let firstCode: ErrorCode | null = null;
  const eligible = accounts.filter((a) => {
    const why = blocker(a, repo, allowPaid);
    if (why) {
      firstCode ??= why[0];
      reasons.push(`${a.provider_id}/${a.name}: ${why[1]}`);
    }
    return !why;
  });

  // Everything that can reject the input happens before a slot is taken.
  const ws = await upsertWorkspace(c, repo, workspace, device_id);
  const task_id = newId("tsk");
  let chosen: Account | null = null;
  for (const a of eligible) {
    if (await reserve(c, a.id, task_id)) {
      chosen = a;
      break;
    }
    reasons.push(`${a.provider_id}/${a.name}: ${await fullReason(c, a.id)}`);
  }
  if (!chosen) {
    const code: ErrorCode = eligible.length ? "NO_CAPACITY" : (firstCode ?? "NO_CAPACITY");
    fail(STATUS[code] ?? 409, code, `no account can take this task: ${reasons.join("; ")}`);
  }
  const a = chosen!;
  const adapter = adapterFor(a.provider_id);
  const runner = adapter.manifest.runner;
  try {
    await c.env.DB.prepare(
      "INSERT INTO tasks (id, device_id, account_id, provider_id, workspace_id, command, state, runner, created_at) VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)",
    )
      .bind(task_id, device_id, a.id, a.provider_id, ws, JSON.stringify(command), runner, c.now)
      .run();
  } catch (e) {
    await release(c, task_id);
    throw e;
  }

  if (runner === "managed") {
    await markRunning(c, task_id);
    await c.env.DB.prepare("UPDATE tasks SET state = 'running' WHERE id = ?").bind(task_id).run();
    const task = await getTask(c, task_id);
    try {
      const r = await adapter.exec!(accountCtx(c, a), command);
      await finish(c, task, r.exit_code, r.output, r.cost_cents);
      await addCost(c, a, r.cost_cents);
    } catch (e) {
      // Any failure ends the task and frees the slot; spend becomes unknown.
      const down = e instanceof ProviderDown;
      await finish(c, task, -1, "", null, down ? e.message : "internal error");
      await addCost(c, a, null);
      if (!down) throw e;
      fail(502, "PROVIDER_UNREACHABLE", `${(e as Error).message} (task ${task_id} failed, reservation released)`);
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

/** The local runner reports how its command ended. */
export async function postResult(c: Ctx, p: Principal, id: string): Promise<Response> {
  const t = await getTask(c, id);
  ownTask(p, t);
  if (t.runner !== "local") fail(400, "INVALID_INPUT", "only local-runner tasks report results");
  const b = await body(c.req);
  const exit = int(b.exit_code, "exit_code", -1, 255);
  const output = typeof b.output_tail === "string" ? b.output_tail : "";
  const cost = b.cost_cents == null ? null : int(b.cost_cents, "cost_cents");
  if (!(await finish(c, t, exit, output, cost))) {
    const now = await getTask(c, id);
    fail(409, now.state === "cancelled" ? "CANCELLED" : "CONFLICT", `task is already ${now.state}`);
  }
  await addCost(c, { id: t.account_id, provider_id: t.provider_id } as Account, cost);
  return json(await getTask(c, id));
}

export async function cancelTask(c: Ctx, p: Principal, id: string): Promise<Response> {
  const t = await getTask(c, id);
  ownTask(p, t);
  const r = await c.env.DB.prepare("UPDATE tasks SET state = 'cancelled', finished_at = ? WHERE id = ? AND state IN ('reserved', 'running')").bind(c.now, id).run();
  if (r.meta.changes !== 1) fail(409, "CONFLICT", `task is already ${t.state}`);
  await release(c, id);
  return json(await getTask(c, id));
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
            (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.created_at > ?) AS jobs_24h,
            (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.state != 'released' AND r.lease_expires_at > ?) AS active
       FROM accounts a ORDER BY a.provider_id, a.priority`,
  )
    .bind(c.now - 24 * 3600_000, c.now)
    .all();
  return json(results);
}
