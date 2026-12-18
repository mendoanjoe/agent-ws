// D1-compatible wrapper over node:sqlite, for tests and the local dev server.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1, D1Result, D1Stmt } from "../src/http.ts";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

type Stmt = D1Stmt & { runSync(): D1Result };

export function openD1(file = ":memory:"): D1 & { db: DatabaseSync } {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY)");
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    if (db.prepare("SELECT 1 FROM d1_migrations WHERE name = ?").get(f)) continue;
    db.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
    db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f);
  }
  const stmt = (sql: string, args: unknown[] = []): Stmt => {
    const prep = () => db.prepare(sql);
    const vals = args.map((v) => (typeof v === "boolean" ? Number(v) : v === undefined ? null : v)) as never[];
    const runSync = (): D1Result => {
      // RETURNING rows come back as results, as on D1.
      if (/\breturning\b/i.test(sql)) {
        const rows = prep().all(...vals) as Record<string, unknown>[];
        return { results: rows, meta: { changes: rows.length } };
      }
      return { results: [], meta: { changes: Number(prep().run(...vals).changes) } };
    };
    return {
      bind: (...a) => stmt(sql, a),
      first: async <T,>() => ((prep().get(...vals) as T) ?? null),
      all: async <T,>() => ({ results: prep().all(...vals) as T[], meta: { changes: 0 } }) as D1Result<T>,
      run: async () => runSync(),
      runSync,
    };
  };
  return {
    db,
    prepare: (sql) => stmt(sql),
    // Synchronous inside, like D1's batch: no other request can interleave.
    batch: async (stmts) => {
      db.exec("BEGIN");
      try {
        const out = (stmts as Stmt[]).map((s) => s.runSync());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
