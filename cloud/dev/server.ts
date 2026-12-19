// Local stand-in for `wrangler dev`: the same Worker handler on node:sqlite,
// plus the static dashboard. Secrets come from the environment, e.g.
//   sv run -e dev -- node dev/server.ts
// Env: PORT (8787), DB_FILE (.dev/agent-ws.db, ":memory:" for throwaway), BOOTSTRAP_TOKEN.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { handle } from "../src/index.ts";
import { openD1 } from "./d1.ts";

const DASH = new URL("../../dashboard/", import.meta.url).pathname;
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

/** `fetcher` replaces outbound provider calls (ui-check passes a stub; nothing leaves the machine). */
export function serve(port = Number(process.env.PORT ?? 8787), file = process.env.DB_FILE ?? ".dev/agent-ws.db", fetcher: typeof fetch = fetch) {
  if (file !== ":memory:") mkdirSync(join(file, ".."), { recursive: true });
  const env = { ...process.env, DB: openD1(file) };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if (url.pathname.startsWith("/api/")) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const r = await handle(
        new Request(url, { method: req.method, headers: req.headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined }),
        env as never,
        fetcher,
      );
      res.writeHead(r.status, Object.fromEntries(r.headers));
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }
    const path = normalize(join(DASH, url.pathname === "/" ? "index.html" : url.pathname));
    const ok = path.startsWith(DASH) && statSync(path, { throwIfNoEntry: false })?.isFile();
    const f = ok ? path : join(DASH, "index.html");
    res.writeHead(200, { "content-type": TYPES[extname(f)] ?? "application/octet-stream" });
    res.end(readFileSync(f));
  });
  return new Promise<typeof server>((ok) => server.listen(port, "127.0.0.1", () => ok(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await serve();
  const a = s.address() as { port: number };
  console.log(`agent-ws cloud dev: http://127.0.0.1:${a.port}  (bootstrap ${process.env.BOOTSTRAP_TOKEN ? "enabled" : "disabled: set BOOTSTRAP_TOKEN"})`);
}
