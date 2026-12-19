// Task lifecycle: idempotent creation by client_request_id, explicit start, lease
// heartbeats, and what each way of ending charges (pre-start 0, post-start the estimate).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerApp, readyLocal, runReq } from "./helpers.ts";

const count = (o: { DB: any }, sql: string, ...a: unknown[]) => (o.DB.db.prepare(sql).get(...a) as { n: number }).n;
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const CRID = "req_0123456789abcdef";

/** A capped ssh account (billed, cost unknown) and a device to run on it. */
async function sshWorld(env: Record<string, unknown> = {}) {
  const o = await ownerApp(env);
  const d = await o.device("laptop");
  const acc = await readyLocal(o, { cost_cap_cents: 1000, max_concurrency: 5, config: { host: "box", workdir: "/w" } }, "ssh");
  const run = (extra: Record<string, unknown> = {}) => o.call("POST", "/tasks", { key: d.key, body: runReq({ provider: "ssh", estimated_cost_cents: 50, ...extra }) });
  const post = (id: string, what: string, body: unknown = {}, key = d.key) => o.call("POST", `/tasks/${id}/${what}`, { key, body });
  const account = async () => (await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id);
  return { o, d, acc, run, post, account };
}

test("retrying POST /tasks with the same client_request_id returns the one task: no second slot", async () => {
  const { o, d, run, account } = await sshWorld();
  const first = await run({ client_request_id: CRID });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.task.client_request_id, CRID);
  const again = await run({ client_request_id: CRID });
  assert.equal(again.status, 200, "a replay, not a new task");
  assert.equal(again.body.task.id, first.body.task.id);
  assert.deepEqual(Object.keys(again.body).sort(), Object.keys(first.body).sort());
  assert.equal(count(o, "SELECT count(*) AS n FROM tasks"), 1);
  assert.equal(count(o, "SELECT count(*) AS n FROM resources"), 1);
  assert.equal((await account()).reserved_cents, 50, "reserved once");

  // Same id, different payload: refused, nothing new.
  const other = await run({ client_request_id: CRID, command: ["rm", "-rf", "/"] });
  assert.equal(other.status, 409);
  assert.equal(other.body.code, "CONFLICT");
  assert.match(other.body.error, /already used for a different request/);
  assert.equal(count(o, "SELECT count(*) AS n FROM tasks"), 1);

  // Lookup after a timeout: by request id, scoped to the calling device.
  const found = await o.call("GET", `/tasks?client_request_id=${CRID}`, { key: d.key });
  assert.deepEqual(found.body.map((t: any) => t.id), [first.body.task.id]);
  assert.deepEqual((await o.call("GET", "/tasks?client_request_id=req_unknown_000", { key: d.key })).body, []);
  const stranger = await o.device("stranger");
  assert.deepEqual((await o.call("GET", `/tasks?client_request_id=${CRID}`, { key: stranger.key })).body, [], "another device cannot see it");
  assert.equal((await o.as("GET", `/tasks?client_request_id=${CRID}`)).body.length, 1, "the owner can");
  // The same id from another device is a different request.
  const theirs = await o.call("POST", "/tasks", { key: stranger.key, body: runReq({ provider: "ssh", estimated_cost_cents: 50, client_request_id: CRID }) });
  assert.equal(theirs.status, 201);

  for (const bad of ["short", "has space here", "x".repeat(81), 42]) assert.equal((await run({ client_request_id: bad })).status, 400, String(bad));
});

test("managed: a retried or concurrent duplicate request never re-runs the provider or double-charges", async () => {
  let execs = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const o = await ownerApp({ FREESTYLE_KEY: "fs-secret-value" }, async (u) => {
    if (String(u).endsWith("/exec-await")) {
      execs++;
      await gate;
    }
    return Response.json({ state: "running", statusCode: 0, stdout: "ran once\n", stderr: "" });
  });
  const d = await o.device("laptop");
  const acc = await o.account({ provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, cost_cap_cents: 500, repo_allowlist: ["github.com/acme/*"] });
  assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "ready");
  const go = () => o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true, estimated_cost_cents: 20, client_request_id: CRID }) });

  // Two concurrent sends of one request (a client retry racing its original). Whichever
  // loses (by lookup or by the unique index) answers at once while the winner waits at the provider.
  const pa = go();
  const pb = go();
  const replayed = await Promise.race([pa, pb]);
  assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
  assert.ok(["reserved", "running"].includes(replayed.body.task.state), "the retry sees the original still in flight");
  release();
  const both = await Promise.all([pa, pb]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 201]);
  const first = both.find((r) => r.status === 201)!;
  assert.equal(first.body.task.state, "succeeded");
  assert.equal(replayed.body.task.id, first.body.task.id);

  // A later retry (the client timed out and tries again) gets the settled task.
  const late = await go();
  assert.equal(late.status, 200);
  assert.deepEqual([late.body.task.state, late.body.task.output_tail], ["succeeded", "ran once\n"]);
  assert.equal(execs, 1, "the provider ran the command exactly once");
  const after = (await o.as("GET", "/accounts")).body.find((x: any) => x.id === acc.id);
  assert.deepEqual([after.spent_cents, after.reserved_cents], [20, 0], "charged once");
  assert.equal(count(o, "SELECT count(*) AS n FROM resources"), 1);
});

test("start: one wins, only the reserving device, never after cancel; pre-start cancel is uncharged", async () => {
  const { o, d, run, post, account } = await sshWorld();
  const pre = (await run()).body.task;
  assert.deepEqual([pre.state, pre.started_at], ["reserved", null]);
  const c = await post(pre.id, "cancel");
  assert.deepEqual([c.body.state, c.body.cost_cents], ["cancelled", null]);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [0, 0], "pre-start cancel charges 0");
  assert.equal((await post(pre.id, "start")).body.code, "CANCELLED", "a cancelled task cannot start");

  const t = (await run()).body.task;
  const stranger = await o.device("stranger");
  assert.equal((await post(t.id, "start", {}, stranger.key)).status, 403);
  assert.equal((await o.as("POST", `/tasks/${t.id}/start`, {})).status, 403, "the owner does not run commands");
  const s = await post(t.id, "start");
  assert.equal(s.status, 200);
  assert.equal(s.body.state, "running");
  assert.ok(s.body.started_at >= s.body.created_at);
  assert.equal((await post(t.id, "start")).status, 409, "a second start loses");
  assert.ok(d.key);
});

test("post-start cancel charges the estimate once; never_ran is refused once the server recorded the start", async () => {
  const { o, d, run, post, account } = await sshWorld();
  const t = (await run()).body.task;
  await post(t.id, "start");
  const c = await post(t.id, "cancel");
  assert.equal(c.body.state, "cancelled");
  assert.equal(c.body.cost_cents, 50);
  assert.match(c.body.error, /after the command started: charged its estimate/);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [50, 0]);
  assert.equal((await post(t.id, "cancel")).status, 409);
  assert.equal((await o.as("POST", `/tasks/${t.id}/cancel`, {})).status, 409);
  assert.equal((await account()).spent_cents, 50, "a repeated cancel charges nothing more");

  // Owner cancel of a started task charges too (it may have run).
  const u = (await run()).body.task;
  await post(u.id, "start");
  assert.equal((await o.as("POST", `/tasks/${u.id}/cancel`, {})).body.cost_cents, 50);
  assert.equal((await account()).spent_cents, 100);
  const w = (await run()).body.task;
  assert.equal((await o.as("POST", `/tasks/${w.id}/cancel`, { never_ran: true })).status, 400, "only the runner device reports never_ran");
  assert.equal((await post(w.id, "cancel")).body.cost_cents, null, "not started: uncharged");

  // never_ran before start: uncharged (same as a plain pre-start cancel).
  const pre = (await run()).body.task;
  const ok = await post(pre.id, "cancel", { never_ran: true });
  assert.deepEqual([ok.status, ok.body.state, ok.body.cost_cents], [200, "cancelled", null]);
  assert.match(ok.body.error, /before start: the runner reported the command never ran/);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [100, 0]);

  // never_ran after the server recorded the start: 409, the task stays running and charged
  // once by whatever ends it (here a plain cancel at the bound).
  const v = (await run()).body.task;
  await post(v.id, "start");
  const nr = await post(v.id, "cancel", { never_ran: true });
  assert.equal(nr.status, 409);
  assert.match(nr.body.error, /recorded this task's start, so never_ran is refused/);
  assert.equal(nr.body.code, "ALREADY_STARTED", "a machine-readable code, not only the wording");
  const still = (await o.call("GET", `/tasks/${v.id}`, { key: d.key })).body;
  assert.deepEqual([still.state, still.cost_cents], ["running", null]);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [100, 50]);
  assert.equal((await post(v.id, "cancel")).body.cost_cents, 50);
  assert.equal((await post(v.id, "cancel", { never_ran: true })).status, 409, "a replayed cancel after settlement changes nothing");
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [150, 0]);

  // never_ran after a result settled the task: 409, no second charge, no refund.
  const r = (await run()).body.task;
  await post(r.id, "start");
  assert.equal((await post(r.id, "result", { exit_code: 0, output_tail: "" })).body.cost_cents, 50);
  assert.equal((await post(r.id, "cancel", { never_ran: true })).status, 409);
  assert.equal((await post(r.id, "cancel")).status, 409);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [200, 0]);
});

test("cancel races: concurrent cancels, never_ran vs /start, and replays settle exactly once", async () => {
  const { o, run, post, account } = await sshWorld();
  const spent = async () => (await account()).spent_cents;

  // Two concurrent cancels of a started task: one wins and charges once, the other is 409.
  const a = (await run()).body.task;
  await post(a.id, "start");
  const both = await Promise.all([post(a.id, "cancel"), post(a.id, "cancel")]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal(await spent(), 50);

  // never_ran racing /start, many times: either the cancel came first (uncharged, start
  // refused) or the start did (never_ran refused, task running). Never a free post-start cancel.
  let expected = 50;
  for (let i = 0; i < 12; i++) {
    const t = (await run()).body.task;
    const [s, c] = i % 2 ? await Promise.all([post(t.id, "start"), post(t.id, "cancel", { never_ran: true })]) : (await Promise.all([post(t.id, "cancel", { never_ran: true }), post(t.id, "start")])).reverse();
    const row = o.DB.db.prepare("SELECT state, started_at, cost_cents FROM tasks WHERE id = ?").get(t.id) as any;
    if (c.status === 200) {
      assert.equal(s.status, 409, "a cancelled task cannot start");
      assert.deepEqual([row.state, row.started_at, row.cost_cents], ["cancelled", null, null]);
    } else {
      assert.equal(s.status, 200);
      assert.equal(c.status, 409);
      assert.equal(row.state, "running");
      assert.ok(row.started_at != null);
      // The runner then ends it the honest way: charged once.
      assert.equal((await post(t.id, "cancel")).body.cost_cents, 50);
      expected += 50;
    }
    assert.equal(await spent(), expected);
  }
  assert.equal((await account()).reserved_cents, 0);
  assert.equal(count(o, "SELECT count(*) AS n FROM tasks WHERE state = 'cancelled' AND started_at IS NOT NULL AND cost_cents IS NULL"), 0, "no free cancel after start");
});

test("post-start lease expiry charges the estimate; free local tasks stay 0", async () => {
  const { o, d, run, post, account } = await sshWorld();
  const t = (await run()).body.task;
  await post(t.id, "start");
  o.DB.db.prepare("UPDATE resources SET lease_expires_at = 0 WHERE task_id = ?").run(t.id);
  const read = await o.call("GET", `/tasks/${t.id}`, { key: d.key });
  assert.deepEqual([read.body.state, read.body.cost_cents], ["failed", 50]);
  assert.match(read.body.error, /lease expired after the command started/);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [50, 0]);
  assert.equal((await post(t.id, "result", { exit_code: 0, output_tail: "" })).status, 409, "a late result changes nothing");
  assert.equal((await account()).spent_cents, 50);

  const free = await readyLocal(o);
  const l = (await o.call("POST", "/tasks", { key: d.key, body: runReq({ account: free.name, workspace: "free" }) })).body.task;
  await post(l.id, "start");
  assert.equal((await post(l.id, "cancel")).body.cost_cents, 0);
  const l2 = (await o.call("POST", "/tasks", { key: d.key, body: runReq({ account: free.name, workspace: "free2" }) })).body.task;
  await post(l2.id, "start");
  o.DB.db.prepare("UPDATE resources SET lease_expires_at = 0 WHERE task_id = ?").run(l2.id);
  assert.equal((await o.call("GET", `/tasks/${l2.id}`, { key: d.key })).body.cost_cents, 0);
  assert.equal((await o.as("GET", "/accounts")).body.find((a: any) => a.id === free.id).spent_cents, 0, "free stays $0");
});

test("heartbeats keep a running task's lease past its TTL; expiry, cancel and revocation stop them", async () => {
  const { o, d, run, post, account } = await sshWorld({ RUNNER_LEASE_MS: "300" });
  const t = (await run()).body.task;
  await post(t.id, "start");
  const lease = () => (o.DB.db.prepare("SELECT lease_expires_at AS n FROM resources WHERE task_id = ?").get(t.id) as { n: number }).n;
  const initial = lease();
  for (let i = 0; i < 8; i++) {
    await sleep(100);
    const hb = await post(t.id, "heartbeat");
    assert.equal(hb.status, 200, JSON.stringify(hb.body));
    assert.equal(hb.body.state, "running");
  }
  assert.ok(lease() > initial + 500, "the lease moved past its initial 300 ms");
  assert.equal((await o.call("GET", `/tasks/${t.id}`, { key: d.key })).body.state, "running", "still alive at ~3x its TTL");
  const stranger = await o.device("stranger");
  assert.equal((await post(t.id, "heartbeat", {}, stranger.key)).status, 403);

  // No heartbeat for longer than the lease: expired, charged, and the heartbeat says so.
  await sleep(450);
  const late = await post(t.id, "heartbeat");
  assert.equal(late.status, 409);
  assert.match(late.body.error, /failed \(lease expired after the command started/);
  assert.equal((await account()).spent_cents, 50);

  // Cancelled elsewhere: the heartbeat answers CANCELLED.
  const c = (await run()).body.task;
  await post(c.id, "start");
  await o.as("POST", `/tasks/${c.id}/cancel`, {});
  assert.equal((await post(c.id, "heartbeat")).body.code, "CANCELLED");

  // Device key revoked mid-run: 401 on heartbeat (and everything else).
  const r = (await run()).body.task;
  await post(r.id, "start");
  await o.as("POST", `/devices/${d.id}/revoke`, {});
  const gone = await post(r.id, "heartbeat");
  assert.equal(gone.status, 401);
  assert.equal(gone.body.code, "UNAUTHORIZED");
});

/** A verified, capped freestyle account whose exec the test controls. */
async function managedWorld(exec: (init?: RequestInit) => Promise<Response>) {
  let execs = 0;
  const o = await ownerApp({ FREESTYLE_KEY: "fs-secret-value" }, async (u, init) => {
    if (String(u).endsWith("/exec-await")) {
      execs++;
      return exec(init);
    }
    return Response.json({ state: "running" });
  });
  const d = await o.device("laptop");
  const acc = await o.account({ provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, cost_cap_cents: 500, repo_allowlist: ["github.com/acme/*"] });
  assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "ready");
  const go = () => o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true, estimated_cost_cents: 20, client_request_id: CRID }) });
  const account = async () => (await o.as("GET", "/accounts")).body.find((a: any) => a.id === acc.id);
  return { o, d, go, account, execs: () => execs };
}

test("managed: a handler cut off mid-exec is recovered by the lease sweep, settled once, never re-run", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { o, d, go, account, execs } = await managedWorld(async () => {
    await gate;
    return Response.json({ state: "running", statusCode: 0, stdout: "late\n", stderr: "" });
  });
  // The client disconnects and the runtime stops the handler: modelled as a request nobody
  // awaits whose provider answer only arrives after the lease ran out.
  const cutOff = go();
  while (execs() < 1) await sleep(5);
  const id = (o.DB.db.prepare("SELECT id FROM tasks").get() as { id: string }).id;
  assert.equal((await o.call("GET", `/tasks/${id}`, { key: d.key })).body.state, "running");
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [0, 20]);

  // Lease runs out (no settle came): the next read sweeps it, charging the bound once.
  o.DB.db.prepare("UPDATE resources SET lease_expires_at = 0 WHERE task_id = ?").run(id);
  const swept = (await o.call("GET", `/tasks/${id}`, { key: d.key })).body;
  assert.deepEqual([swept.state, swept.cost_cents], ["failed", 20]);
  assert.match(swept.error, /lease expired after the command started/);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [20, 0]);

  // A client retry with the same request id gets the settled task: no second exec.
  const retry = await go();
  assert.deepEqual([retry.status, retry.body.task.id, retry.body.task.state], [200, id, "failed"]);
  assert.equal(execs(), 1);

  // The late provider answer (a handler that did survive) changes nothing: settle is conditional.
  release();
  await cutOff;
  const after = (await o.call("GET", `/tasks/${id}`, { key: d.key })).body;
  assert.deepEqual([after.state, after.cost_cents, after.output_tail], ["failed", 20, ""]);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [20, 0]);
  assert.equal(execs(), 1, "never re-dispatched");
});

test("managed: every provider fetch carries a ~310 s abort; a timeout charges the bound once", async () => {
  let signal: AbortSignal | undefined;
  const { o, go, account, execs } = await managedWorld(async (init) => {
    signal = init?.signal ?? undefined;
    throw new DOMException("The operation timed out.", "TimeoutError");
  });
  const r = await go();
  assert.ok(signal instanceof AbortSignal, "the exec fetch has an abort signal");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.task.state, r.body.task.cost_cents], ["failed", 20]);
  assert.match(r.body.task.error, /no answer within 310 s; the command may have run, charged the estimate/);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [20, 0]);
  assert.equal((await go()).body.task.id, r.body.task.id);
  assert.equal(execs(), 1);
  assert.equal(count(o, "SELECT count(*) AS n FROM tasks"), 1);
});

/** A response whose headers arrive at once; its body sends `first`, then stalls until the abort fires (simulated). */
const stalledBody = (contentType: string, first: string) =>
  new Response(
    new ReadableStream({
      start: (ctl) => ctl.enqueue(new TextEncoder().encode(first)),
      pull: () => new Promise((_, bad) => setTimeout(() => bad(new DOMException("The operation was aborted due to timeout", "TimeoutError")), 30)),
    }),
    { headers: { "content-type": contentType } },
  );

test("managed: a timeout while the body is read (JSON or SSE) is ProviderNoAnswer: 201, charged the bound once", async () => {
  // freestyle reads res.json(); instabox reads res.text() of an SSE stream.
  for (const p of [
    { id: "freestyle", key: "FREESTYLE_KEY", cfg: { vm_id: "vm1" }, exec: "/exec-await", body: () => stalledBody("application/json", "{") },
    { id: "instabox", key: "INSTABOX_KEY", cfg: { machine_id: "m1" }, exec: "/exec", body: () => stalledBody("text/event-stream", "event: stdout\ndata: partial\n\n") },
  ]) {
    let execs = 0;
    const o = await ownerApp({ [p.key]: "fake-provider-value" }, async (u) => {
      if (String(u).endsWith(p.exec)) {
        execs++;
        return p.body();
      }
      return Response.json({ state: "running" });
    });
    const d = await o.device("laptop");
    const acc = await o.account({ provider_id: p.id, name: p.id, secret_ref: p.key, config: p.cfg, cost_cap_cents: 500, repo_allowlist: ["github.com/acme/*"] });
    assert.equal((await o.as("POST", `/accounts/${acc.id}/verify`, {})).body.status, "ready", p.id);
    const go = () => o.call("POST", "/tasks", { key: d.key, body: runReq({ allow_paid: true, estimated_cost_cents: 20, client_request_id: CRID }) });
    const r = await go();
    assert.equal(r.status, 201, `${p.id}: ${JSON.stringify(r.body)}`);
    assert.deepEqual([r.body.task.state, r.body.task.cost_cents], ["failed", 20], p.id);
    assert.match(r.body.task.error, /the response body did not arrive within 310 s; the command may have run, charged the estimate/);
    assert.doesNotMatch(r.body.task.error, /unreadable/);
    const after = (await o.as("GET", "/accounts")).body.find((x: any) => x.id === acc.id);
    assert.deepEqual([after.spent_cents, after.reserved_cents], [20, 0], `${p.id}: charged once`);
    assert.equal((await go()).body.task.id, r.body.task.id);
    assert.equal(execs, 1);
  }
});

test("managed: a slow body that completes before the abort is unaffected", async () => {
  const { go, account, execs } = await managedWorld(async () =>
    new Response(
      new ReadableStream({
        start: async (ctl) => {
          await sleep(150);
          ctl.enqueue(new TextEncoder().encode(JSON.stringify({ state: "running", statusCode: 0, stdout: "slow but fine\n", stderr: "" })));
          ctl.close();
        },
      }),
      { headers: { "content-type": "application/json" } },
    ),
  );
  const r = await go();
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.task.state, r.body.task.output_tail, r.body.task.error], ["succeeded", "slow but fine\n", null]);
  assert.deepEqual([(await account()).spent_cents, (await account()).reserved_cents], [20, 0]);
  assert.equal(execs(), 1);
});

test("verify: a body that does not arrive in time says so, not 'unreadable'; nothing is charged", async () => {
  const o = await ownerApp({ FREESTYLE_KEY: "fs-secret-value" }, async () => stalledBody("application/json", "{"));
  const acc = await o.account({ provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, cost_cap_cents: 500, repo_allowlist: ["github.com/acme/*"] });
  const v = await o.as("POST", `/accounts/${acc.id}/verify`, {});
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.status, "error");
  assert.match(v.body.status_detail, /api\.freestyle\.sh: the response body did not arrive within 310 s/);
  assert.doesNotMatch(v.body.status_detail, /unreadable/);
  assert.deepEqual([v.body.spent_cents, v.body.reserved_cents], [0, 0]);
});
