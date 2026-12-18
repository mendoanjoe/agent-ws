// End to end: dashboard API (owner) -> device key -> real `agent-ws` binary ->
// cloud API -> local / ssh execution -> result. Offline: a local dev server on
// node:sqlite and a fake ssh. Needs a built CLI (cargo build); skipped otherwise.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "../dev/server.ts";

const BIN = process.env.AGENT_WS_BIN ?? new URL("../../target/debug/agent-ws", import.meta.url).pathname;

type Out = { code: number; stdout: string; stderr: string };
function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string } = {}): Promise<Out> {
  return new Promise((ok, bad) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env } });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", bad);
    p.on("close", (code) => ok({ code: code ?? -1, stdout, stderr }));
    p.stdin.end(opts.input ?? "");
  });
}

test("dashboard -> device key -> CLI login/list/doctor/run -> result", { skip: !existsSync(BIN) && `build the CLI first (${BIN})` }, async () => {
  process.env.BOOTSTRAP_TOKEN = "e2e-bootstrap";
  const server = await serve(0, ":memory:");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const tmp = mkdtempSync(join(tmpdir(), "aws-e2e-"));
  const repo = join(tmp, "demo");
  const home = join(tmp, "home");
  const remoteDir = join(tmp, "remote-checkout");
  const fakeSsh = join(tmp, "fake-ssh");
  // Fake ssh: runs the remote command string (last argument) locally.
  writeFileSync(fakeSsh, '#!/bin/sh\nfor a; do last="$a"; done\nexec sh -c "$last"\n');
  chmodSync(fakeSsh, 0o755);
  await run("mkdir", ["-p", repo, remoteDir]);
  writeFileSync(join(repo, "README.md"), "demo\n");
  for (const a of [["init", "-q"], ["add", "."], ["-c", "user.email=e@x", "-c", "user.name=e", "commit", "-q", "-m", "init"], ["remote", "add", "origin", "git@github.com:Acme/Demo.git"]]) {
    assert.equal((await run("git", a, { cwd: repo })).code, 0);
  }
  const env = { AGENT_WS_HOME: home, AGENT_WS_NO_REFILL: "1", AGENT_WS_NO_AUTO_PRUNE: "1", AGENT_WS_SSH: fakeSsh, AGENT_WS_API_KEY: "", AGENT_WS_API_URL: "" };
  const outputs: string[] = [];
  const cli = async (args: string[], input?: string, extra: Record<string, string> = {}) => {
    const r = await run(BIN, args, { cwd: repo, env: { ...env, ...extra }, input });
    outputs.push(r.stdout, r.stderr);
    return r;
  };
  const lastJson = (s: string) => JSON.parse(s.trim().split("\n").at(-1)!);

  let cookie = "";
  const api = async (method: string, path: string, body?: unknown, key?: string) => {
    const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : { cookie };
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json(), setCookie: r.headers.get("set-cookie") };
  };

  try {
    // Local-only mode before login: nothing breaks.
    const pre = await cli(["list", "--cloud", "--json"]);
    assert.equal(pre.code, 0);
    assert.equal(JSON.parse(pre.stdout).logged_in, false);
    const preDoc = await cli(["doctor", "--json"]);
    assert.equal(preDoc.code, 0, preDoc.stderr);
    assert.equal(JSON.parse(preDoc.stdout).find((c: any) => c.check === "cloud").status, "skip");
    assert.equal((await cli(["list"])).code, 0, "local list still works");

    // Dashboard: bootstrap owner, add accounts, issue a device key.
    const boot = await api("POST", "/auth/bootstrap", { email: "owner@example.test", password: "e2e long password", bootstrap_token: "e2e-bootstrap" });
    assert.equal(boot.status, 200);
    cookie = boot.setCookie!.split(";")[0];
    const local = (await api("POST", "/accounts", { provider_id: "local", name: "laptop", max_concurrency: 1, repo_allowlist: ["github.com/acme/*"] })).body;
    const ssh = (await api("POST", "/accounts", { provider_id: "ssh", name: "buildbox", priority: 200, config: { host: "buildbox", workdir: remoteDir }, repo_allowlist: ["github.com/acme/demo"] })).body;
    const dev = (await api("POST", "/devices", { name: "e2e-laptop" })).body;
    const key: string = dev.key;
    assert.ok(key.startsWith("aws_"));

    // CLI login reads the key from stdin (hidden prompt on a terminal).
    const login = await cli(["login", "--url", base, "--json"], key + "\n");
    assert.equal(login.code, 0, login.stderr);
    assert.equal(JSON.parse(login.stdout).device.name, "e2e-laptop");
    const cfg = join(home, "cloud.json");
    assert.equal(statSync(cfg).mode & 0o777, 0o600);

    const list = await cli(["list", "--cloud", "--json"]);
    assert.deepEqual(JSON.parse(list.stdout).accounts.map((a: any) => a.name).sort(), ["buildbox", "laptop"]);
    assert.equal(JSON.parse(list.stdout).catalog.length, 7);

    // Doctor verifies local-runner accounts on the device and reports them.
    const doc = await cli(["doctor", "--json"]);
    assert.equal(doc.code, 0, doc.stdout + doc.stderr);
    const checks = JSON.parse(doc.stdout);
    assert.equal(checks.find((c: any) => c.check === "local/laptop").status, "ok");
    assert.equal(checks.find((c: any) => c.check === "ssh/buildbox").status, "ok");
    const accs = (await api("GET", "/accounts")).body;
    assert.ok(accs.every((a: any) => a.status === "ready"), JSON.stringify(accs));

    // Run on the local provider: an agent-ws workspace, output reported back.
    const r = await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--json", "--", "sh", "-c", "echo hello-from-task"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /hello-from-task/);
    const task = lastJson(r.stdout);
    assert.equal(task.state, "succeeded");
    assert.match(task.output_tail, /hello-from-task/);
    assert.equal(task.cost_cents, 0);
    assert.equal(task.repo, "github.com/acme/demo");
    assert.equal(JSON.parse((await cli(["list", "--json"])).stdout)[0].name, "e2e-ws");

    // Failing command: exit code passes through and is recorded.
    const f = await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--", "sh", "-c", "exit 3"]);
    assert.equal(f.code, 3);

    // Unauthorized repo.
    const evil = await cli(["run", "--repo", "github.com/evil/x", "--json", "--", "true"]);
    assert.equal(evil.code, 1);
    assert.equal(JSON.parse(evil.stderr).code, "FORBIDDEN");
    assert.match(evil.stderr, /REPO_NOT_ALLOWED/);

    // Contention: hold the only local slot, the CLI is refused, never spills to paid.
    const held = (await api("POST", "/tasks", { repo: "github.com/acme/demo", workspace: "held", command: ["sleep"], provider: "local" }, key)).body;
    const busy = await cli(["run", "--provider", "local", "--json", "--", "true"]);
    assert.equal(JSON.parse(busy.stderr).code, "LIMIT_EXCEEDED");
    const cancelled = await cli(["cancel", held.task.id, "--json"]);
    assert.equal(JSON.parse(cancelled.stdout).state, "cancelled");
    assert.equal((await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--", "true"])).code, 0, "slot is free again");

    // SSH via the device's ssh (faked): cost stays unknown, not 0.
    const s = await cli(["run", "--provider", "ssh", "--json", "--", "sh", "-c", "pwd"]);
    assert.equal(s.code, 0, s.stderr);
    const st = lastJson(s.stdout);
    assert.equal(st.state, "succeeded");
    assert.ok(st.output_tail.includes("remote-checkout"));
    assert.equal(st.cost_cents, null);
    assert.equal((await api("GET", "/accounts")).body.find((a: any) => a.id === ssh.id).spent_cents, null);
    assert.equal((await api("GET", "/accounts")).body.find((a: any) => a.id === local.id).spent_cents, 0);

    // Connection failure is reported as UNAVAILABLE.
    const down = await cli(["run", "--json", "--", "true"], undefined, { AGENT_WS_API_URL: "http://127.0.0.1:9" });
    assert.equal(JSON.parse(down.stderr).code, "UNAVAILABLE");

    // No resource left reserved.
    const resources = (await api("GET", "/resources")).body;
    assert.ok(resources.every((x: any) => x.state === "released"), JSON.stringify(resources));

    // Revoke the device: CLI loses access, doctor says so.
    await api("POST", `/devices/${dev.device.id}/revoke`, {});
    const revoked = await cli(["doctor", "--json"]);
    assert.equal(revoked.code, 1);
    assert.match(JSON.parse(revoked.stdout).find((c: any) => c.check === "auth").detail, /UNAUTHORIZED/);

    // Logout clears the stored key but keeps the URL.
    const out = await cli(["logout", "--json"]);
    assert.equal(JSON.parse(out.stdout).removed, true);
    assert.ok(!readFileSync(cfg, "utf8").includes(key));
    assert.equal(JSON.parse((await cli(["list", "--cloud", "--json"])).stdout).logged_in, false);

    // The key never shows up in CLI output.
    assert.ok(!outputs.join("\n").includes(key), "CLI output leaked the device key");
  } finally {
    server.close();
  }
});
