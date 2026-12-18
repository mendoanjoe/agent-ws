import { type Ctx, json, newId } from "./http.ts";

/** A reservation not released by then is treated as abandoned. */
export const LEASE_MS = 2 * 3600_000;
const DAY_MS = 24 * 3600_000;

const ACTIVE = "state != 'released' AND lease_expires_at > ?";

/**
 * Takes one concurrency slot on the account. A single conditional INSERT, so it
 * is atomic on D1/SQLite: concurrent callers can never exceed max_concurrency
 * or the daily job limit. Returns false when the account is full.
 */
export async function reserve(c: Ctx, account_id: string, task_id: string): Promise<boolean> {
  const r = await c.env.DB.prepare(
    `INSERT INTO resources (id, account_id, task_id, state, lease_expires_at, created_at)
     SELECT ?1, a.id, ?2, 'reserved', ?3, ?4 FROM accounts a
      WHERE a.id = ?5 AND a.enabled = 1
        AND (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.state != 'released' AND r.lease_expires_at > ?4) < a.max_concurrency
        AND (a.daily_job_limit IS NULL OR (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.created_at > ?4 - ?6) < a.daily_job_limit)`,
  )
    .bind(newId("res"), task_id, c.now + LEASE_MS, c.now, account_id, DAY_MS)
    .run();
  return r.meta.changes === 1;
}

/** Why `reserve` said no, for the error message. */
export async function fullReason(c: Ctx, account_id: string): Promise<string> {
  const r = await c.env.DB.prepare(
    `SELECT a.max_concurrency, a.daily_job_limit,
            (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.${ACTIVE}) AS active,
            (SELECT count(*) FROM resources r WHERE r.account_id = a.id AND r.created_at > ?) AS jobs
       FROM accounts a WHERE a.id = ?`,
  )
    .bind(c.now, c.now - DAY_MS, account_id)
    .first<{ max_concurrency: number; daily_job_limit: number | null; active: number; jobs: number }>();
  if (!r) return "account is gone";
  if (r.daily_job_limit != null && r.jobs >= r.daily_job_limit) return `daily job limit ${r.daily_job_limit} reached`;
  return `all ${r.max_concurrency} concurrency slots busy`;
}

export const markRunning = (c: Ctx, task_id: string) =>
  c.env.DB.prepare("UPDATE resources SET state = 'running' WHERE task_id = ? AND state = 'reserved'").bind(task_id).run();

export const release = (c: Ctx, task_id: string) =>
  c.env.DB.prepare("UPDATE resources SET state = 'released', released_at = ? WHERE task_id = ? AND state != 'released'").bind(c.now, task_id).run();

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
