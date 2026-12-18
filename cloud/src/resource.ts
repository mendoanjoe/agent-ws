import type { ErrorCode } from "../../contracts/v1/api.ts";
import { type Ctx, type D1Stmt, json, newId } from "./http.ts";

/** A reservation not released by then is treated as abandoned. */
export const LEASE_MS = 2 * 3600_000;
const DAY_MS = 24 * 3600_000;

/** Active = not released and lease not expired. `?4` is now in `reserve`. */
const RESERVED_SUM = `(SELECT COALESCE(SUM(r.reserved_cents), 0) FROM resources r
  WHERE r.account_id = a.id AND r.state != 'released' AND r.lease_expires_at > ?4)`;

/**
 * Takes one concurrency slot AND reserves the task's cost upper bound, then
 * inserts the task row, in one D1 batch (a transaction). The conditional
 * INSERT checks, atomically:
 *   active slots < max_concurrency, jobs in 24h < daily_job_limit, and with a
 *   cost cap: spent + in-flight reserved + estimate <= cap (fail closed when
 *   spent or the estimate is unknown).
 * Concurrent callers can never overbook either limit. Returns false when full.
 */
export async function reserve(c: Ctx, account_id: string, task_id: string, estimate: number | null, insertTask: D1Stmt): Promise<boolean> {
  const [r] = await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO resources (id, account_id, task_id, state, lease_expires_at, created_at, reserved_cents)
       SELECT ?1, a.id, ?2, 'reserved', ?3, ?4, COALESCE(?7, 0) FROM accounts a
        WHERE a.id = ?5 AND a.enabled = 1
          AND (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.state != 'released' AND r.lease_expires_at > ?4) < a.max_concurrency
          AND (a.daily_job_limit IS NULL OR (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.created_at > ?4 - ?6) < a.daily_job_limit)
          AND (a.cost_cap_cents IS NULL
               OR (a.spent_cents IS NOT NULL AND ?7 IS NOT NULL AND a.spent_cents + ${RESERVED_SUM} + ?7 <= a.cost_cap_cents))`,
    ).bind(newId("res"), task_id, c.now + LEASE_MS, c.now, account_id, DAY_MS, estimate),
    // The task row exists only if the slot was taken.
    insertTask,
  ]);
  return r.meta.changes === 1;
}

/** Why `reserve` said no, as an error code and message. */
export async function fullReason(c: Ctx, account_id: string, estimate: number | null): Promise<[ErrorCode, string]> {
  const r = await c.env.DB.prepare(
    `SELECT a.max_concurrency, a.daily_job_limit, a.cost_cap_cents, a.spent_cents,
            (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.state != 'released' AND r.lease_expires_at > ?4) AS active,
            (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.created_at > ?2) AS jobs,
            ${RESERVED_SUM} AS reserved
       FROM accounts a WHERE a.id = ?1`,
  )
    .bind(account_id, c.now - DAY_MS, null, c.now)
    .first<{ max_concurrency: number; daily_job_limit: number | null; cost_cap_cents: number | null; spent_cents: number | null; active: number; jobs: number; reserved: number }>();
  if (!r) return ["NOT_FOUND", "account is gone"];
  if (r.active >= r.max_concurrency) return ["NO_CAPACITY", `all ${r.max_concurrency} concurrency slots busy`];
  if (r.daily_job_limit != null && r.jobs >= r.daily_job_limit) return ["NO_CAPACITY", `daily job limit ${r.daily_job_limit} reached`];
  if (r.cost_cap_cents != null && (r.spent_cents == null || estimate == null)) return ["COST_UNKNOWN", "cost cap set: spend and estimated_cost_cents must be known"];
  if (r.cost_cap_cents != null) {
    return ["COST_CAP_REACHED", `spent ${r.spent_cents} + reserved ${r.reserved} + estimate ${estimate} cents exceeds cap ${r.cost_cap_cents}`];
  }
  return ["NO_CAPACITY", "account is full"];
}

/**
 * Ends a task once: charges the account, finishes the task, frees the slot,
 * in one transaction. Every statement is conditional on the task still being
 * active with an unexpired lease, so a repeated finish, a finish after cancel
 * or after lease expiry charges nothing and changes nothing.
 * `charge`: the actual cost; null = unknown, which charges the reserved
 * estimate (the bound), or makes spend unknown when there was none.
 * Returns false when the task was no longer active.
 */
export async function settle(
  c: Ctx,
  task_id: string,
  t: { state: "succeeded" | "failed"; exit_code: number; output: string; cost: number | null; error: string | null; charge: boolean },
): Promise<boolean> {
  const live = `EXISTS (SELECT 1 FROM tasks WHERE id = ?1 AND state IN ('reserved', 'running'))
    AND EXISTS (SELECT 1 FROM resources WHERE task_id = ?1 AND state != 'released' AND lease_expires_at > ?2)`;
  const stmts = [];
  if (t.charge) {
    stmts.push(
      c.env.DB.prepare(
        `UPDATE accounts SET spent_cents = spent_cents + COALESCE(?3, (SELECT estimated_cost_cents FROM tasks WHERE id = ?1))
          WHERE id = (SELECT account_id FROM tasks WHERE id = ?1) AND ${live}`,
      ).bind(task_id, c.now, t.cost),
    );
  }
  stmts.push(
    c.env.DB.prepare(
      `UPDATE tasks SET state = ?3, exit_code = ?4, output_tail = ?5, cost_cents = ?6, error = ?7, finished_at = ?2 WHERE id = ?1 AND ${live}`,
    ).bind(task_id, c.now, t.state, t.exit_code, t.output, t.cost, t.error),
    c.env.DB.prepare("UPDATE resources SET state = 'released', released_at = ?2 WHERE task_id = ?1 AND state != 'released'").bind(task_id, c.now),
  );
  const out = await c.env.DB.batch(stmts);
  return out[stmts.length - 2].meta.changes === 1;
}

/** Cancel: task cancelled and slot plus estimate released, never charged. */
export async function cancel(c: Ctx, task_id: string): Promise<boolean> {
  const [t] = await c.env.DB.batch([
    // A managed command already sent to the provider keeps running (and costing) there,
    // so only a reserved or a local-runner task can be cancelled; the check is in the UPDATE.
    c.env.DB.prepare(
      "UPDATE tasks SET state = 'cancelled', finished_at = ? WHERE id = ? AND (state = 'reserved' OR (state = 'running' AND runner = 'local'))",
    ).bind(c.now, task_id),
    c.env.DB.prepare(
      "UPDATE resources SET state = 'released', released_at = ?1 WHERE task_id = ?2 AND state != 'released' AND EXISTS (SELECT 1 FROM tasks WHERE id = ?2 AND state = 'cancelled')",
    ).bind(c.now, task_id),
  ]);
  return t.meta.changes === 1;
}

/** Fails tasks whose lease ran out and frees their slots, without charging. */
export const sweepExpired = (c: Ctx) =>
  c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE tasks SET state = 'failed', error = 'lease expired', finished_at = ?1
        WHERE state IN ('reserved', 'running')
          AND id IN (SELECT task_id FROM resources WHERE state != 'released' AND lease_expires_at <= ?1)`,
    ).bind(c.now),
    c.env.DB.prepare("UPDATE resources SET state = 'released', released_at = ?1 WHERE state != 'released' AND lease_expires_at <= ?1").bind(c.now),
  ]);

/** False when the task left 'reserved' first (cancelled): then nothing may be started. */
export async function markRunning(c: Ctx, task_id: string): Promise<boolean> {
  const [, t] = await c.env.DB.batch([
    c.env.DB.prepare("UPDATE resources SET state = 'running' WHERE task_id = ? AND state = 'reserved'").bind(task_id),
    c.env.DB.prepare("UPDATE tasks SET state = 'running' WHERE id = ? AND state = 'reserved'").bind(task_id),
  ]);
  return t.meta.changes === 1;
}

export async function listResources(c: Ctx): Promise<Response> {
  const { results } = await c.env.DB.prepare(
    `SELECT r.*, a.name AS account_name, a.provider_id,
            CASE WHEN r.state != 'released' AND r.lease_expires_at <= ? THEN 1 ELSE 0 END AS expired
       FROM resources r JOIN accounts a ON a.id = r.account_id ORDER BY r.created_at DESC LIMIT 200`,
  )
    .bind(c.now)
    .all();
  return json(results);
}
