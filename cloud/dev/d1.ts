// D1-compatible wrapper over node:sqlite, for tests and the local dev server.
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1, D1Result, D1Stmt } from "../src/http.ts";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

export function openD1(file = ":memory:"): D1 & { db: DatabaseSync } {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (name TEXT PRIMARY KEY)");
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    if (db.prepare("SELECT 1 FROM d1_migrations WHERE name = ?").get(f)) continue;
    db.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
    db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(f);
  }
  const stmt = (sql: string, args: unknown[] = []): D1Stmt => {
    const run = () => db.prepare(sql);
    const vals = args.map((v) => (typeof v === "boolean" ? Number(v) : v === undefined ? null : v)) as never[];
    return {
      bind: (...a) => stmt(sql, a),
      first: async <T,>() => ((run().get(...vals) as T) ?? null),
      all: async <T,>() => ({ results: run().all(...vals) as T[], meta: { changes: 0 } }) as D1Result<T>,
      run: async () => ({ results: [], meta: { changes: Number(run().run(...vals).changes) } }),
    };
  };
  return {
    db,
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
