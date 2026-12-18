// Entry for dev/disconnect-check.ts only: the real Worker under `wrangler dev --local`
// (workerd), with provider HTTP replaced by a slow fake, so nothing leaves the machine.
// Var NO_WAIT_UNTIL=1 drops the ExecutionContext, to compare against waitUntil.
import { handle } from "../src/index.ts";
import type { Env } from "../src/http.ts";

const EXEC_MS = 8000;

const slowProvider = (async (u: string | URL | Request) => {
  if (String(u).endsWith("/exec-await")) {
    await new Promise((ok) => setTimeout(ok, EXEC_MS));
    return Response.json({ state: "running", statusCode: 0, stdout: "slow exec done\n", stderr: "" });
  }
  return Response.json({ state: "running" });
}) as typeof fetch;

export default {
  fetch: (req: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) =>
    handle(req, env, slowProvider, env.NO_WAIT_UNTIL === "1" ? undefined : ctx),
};
