import { type Ctx, fail, json, newId } from "./http.ts";

const REPO = /^[a-z0-9.-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

/** `git@github.com:Acme/Web.git`, `https://github.com/acme/web` -> `github.com/acme/web`. */
export function normalizeRepo(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):/, "$1/")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  if (!REPO.test(s) || s.includes("..")) fail(400, "INVALID_INPUT", `repo ${raw} must look like github.com/owner/name`);
  return s;
}

export const validPattern = (p: string): boolean => REPO.test(p.replace(/\/\*$/, "/x"));

/** Allowlist entry for every repo; only a Local account may hold it, and only for its runner device. */
export const ALL_REPOS = "*";

/** An empty allowlist allows nothing: repos must be granted explicitly. */
export const repoAllowed = (allowlist: string[], repo: string): boolean =>
  allowlist.some((p) => p === repo || (p.endsWith("/*") && repo.startsWith(p.slice(0, -1))));

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export async function upsertWorkspace(c: Ctx, repo: string, name: string, device_id: string | null): Promise<string> {
  if (!NAME.test(name) || name.includes("..")) fail(400, "INVALID_INPUT", "workspace must use letters, digits, '.', '_' or '-'");
  await c.env.DB.prepare("INSERT INTO workspaces (id, repo, name, device_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(newId("ws"), repo, name, device_id, c.now)
    .run();
  const row = await c.env.DB.prepare("SELECT id FROM workspaces WHERE repo = ? AND name = ? AND device_id IS ?").bind(repo, name, device_id).first<{ id: string }>();
  return row!.id;
}

export async function listWorkspaces(c: Ctx): Promise<Response> {
  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.repo, w.name, w.device_id, d.name AS device_name, w.created_at,
            count(t.id) AS tasks, max(t.created_at) AS last_task_at
       FROM workspaces w LEFT JOIN devices d ON d.id = w.device_id LEFT JOIN tasks t ON t.workspace_id = w.id
      GROUP BY w.id ORDER BY last_task_at DESC`,
  ).all();
  return json(results);
}
