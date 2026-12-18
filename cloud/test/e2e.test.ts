// End to end: dashboard API (owner) -> device key -> real `agent-ws` binary ->
// cloud API -> local / ssh / colab execution -> result. Offline: a local dev server
// on node:sqlite, a fake ssh and a fake colab CLI. Needs a built CLI (cargo build);
// skipped otherwise.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "../dev/server.ts";

const BIN = process.env.AGENT_WS_BIN ?? new URL("../../target/debug/agent-ws", import.meta.url).pathname;
const SKIP = !existsSync(BIN) && `build the CLI first (${BIN})`;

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

/** `--json` stdout must be exactly one JSON document (`agent-ws ... --json | jq .` works). */
const pureJson = (r: Out) => {
  try {
    return JSON.parse(r.stdout);
  } catch {
    assert.fail(`stdout is not one JSON document:\n${r.stdout}`);
  }
};

/** A dev server, an owner session, a git repo with an origin, and the CLI wired to them. */
async function world() {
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
  mkdirSync(repo, { recursive: true });
  mkdirSync(remoteDir, { recursive: true });
  writeFileSync(join(repo, "README.md"), "demo\n");
  for (const a of [["init", "-q"], ["add", "."], ["-c", "user.email=e@x", "-c", "user.name=e", "commit", "-q", "-m", "init"], ["remote", "add", "origin", "git@github.com:Acme/Demo.git"]]) {
    assert.equal((await run("git", a, { cwd: repo })).code, 0);
  }
  const env: Record<string, string> = { AGENT_WS_HOME: home, AGENT_WS_NO_REFILL: "1", AGENT_WS_NO_AUTO_PRUNE: "1", AGENT_WS_SSH: fakeSsh, AGENT_WS_API_KEY: "", AGENT_WS_API_URL: "" };
  const outputs: string[] = [];
  const cli = async (args: string[], input?: string, extra: Record<string, string> = {}) => {
    const r = await run(BIN, args, { cwd: repo, env: { ...env, ...extra }, input });
    outputs.push(r.stdout, r.stderr);
    return r;
  };
  let cookie = "";
  const api = async (method: string, path: string, body?: unknown, key?: string) => {
    const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : { cookie };
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json(), setCookie: r.headers.get("set-cookie") };
  };
  const boot = await api("POST", "/auth/bootstrap", { email: "owner@example.test", password: "e2e long password", bootstrap_token: "e2e-bootstrap" });
  assert.equal(boot.status, 200);
  cookie = boot.setCookie!.split(";")[0];
  const device = async (name: string) => (await api("POST", "/devices", { name })).body as { key: string; device: { id: string } };
  const account = async (name: string) => (await api("GET", "/accounts")).body.find((a: any) => a.name === name);
  return { server, base, tmp, repo, home, remoteDir, env, outputs, cli, api, device, account };
}

test("dashboard -> device key -> CLI login/list/doctor/run -> result", { skip: SKIP }, async () => {
  const w = await world();
  const { cli, api } = w;
  try {
    // Local-only mode before login: nothing breaks.
    const pre = await cli(["list", "--cloud", "--json"]);
    assert.equal(pre.code, 0);
    assert.equal(pureJson(pre).logged_in, false);
    const preDoc = await cli(["doctor", "--json"]);
    assert.equal(preDoc.code, 0, preDoc.stderr);
    assert.equal(pureJson(preDoc).find((c: any) => c.check === "cloud").status, "skip");
    assert.equal((await cli(["list"])).code, 0, "local list still works");

    const local = (await api("POST", "/accounts", { provider_id: "local", name: "laptop", max_concurrency: 1, repo_allowlist: ["github.com/acme/*"] })).body;
    const ssh = (await api("POST", "/accounts", { provider_id: "ssh", name: "buildbox", priority: 200, config: { host: "buildbox", workdir: w.remoteDir }, repo_allowlist: ["github.com/acme/demo"] })).body;
    const dev = await w.device("e2e-laptop");
    const key = dev.key;
    assert.ok(key.startsWith("aws_"));

    // CLI login reads the key from stdin (hidden prompt on a terminal).
    const login = await cli(["login", "--url", w.base, "--json"], key + "\n");
    assert.equal(login.code, 0, login.stderr);
    assert.equal(pureJson(login).device.name, "e2e-laptop");
    const cfg = join(w.home, "cloud.json");
    assert.equal(statSync(cfg).mode & 0o777, 0o600);

    const list = await cli(["list", "--cloud", "--json"]);
    assert.deepEqual(pureJson(list).accounts.map((a: any) => a.name).sort(), ["buildbox", "laptop"]);
    assert.equal(pureJson(list).catalog.length, 7);

    // Doctor verifies local-runner accounts on the device and reports them.
    const doc = await cli(["doctor", "--json"]);
    assert.equal(doc.code, 0, doc.stdout + doc.stderr);
    const checks = pureJson(doc);
    assert.equal(checks.find((c: any) => c.check === "local/laptop").status, "ok");
    assert.equal(checks.find((c: any) => c.check === "ssh/buildbox").status, "ok");
    assert.ok((await api("GET", "/accounts")).body.every((a: any) => a.status === "ready"));

    // Run on the local provider: command output on stderr, stdout is only the task JSON.
    const r = await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--json", "--", "sh", "-c", "echo hello-from-task"]);
    assert.equal(r.code, 0, r.stderr);
    const task = pureJson(r);
    assert.match(r.stderr, /hello-from-task/);
    assert.equal(task.state, "succeeded");
    assert.match(task.output_tail, /hello-from-task/);
    assert.equal(task.cost_cents, 0);
    assert.equal(task.repo, "github.com/acme/demo");
    assert.equal(pureJson(await cli(["list", "--json"]))[0].name, "e2e-ws");
    // Without --json the output goes to stdout as usual.
    assert.match((await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--", "echo", "plain"])).stdout, /plain/);

    // Failing command: exit code passes through and is recorded; JSON stays clean.
    const f = await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--json", "--", "sh", "-c", "echo oops; exit 3"]);
    assert.equal(f.code, 3);
    assert.equal(pureJson(f).exit_code, 3);
    assert.equal(pureJson(f).state, "failed");

    // Unauthorized repo.
    const evil = await cli(["run", "--repo", "github.com/evil/x", "--json", "--", "true"]);
    assert.equal(evil.code, 1);
    assert.equal(evil.stdout, "", "errors never print to stdout");
    assert.equal(JSON.parse(evil.stderr).code, "FORBIDDEN");
    assert.match(evil.stderr, /REPO_NOT_ALLOWED/);

    // Contention: hold the only local slot, the CLI is refused, never spills to paid.
    const held = (await api("POST", "/tasks", { repo: "github.com/acme/demo", workspace: "held", command: ["sleep"], provider: "local" }, key)).body;
    const busy = await cli(["run", "--provider", "local", "--json", "--", "true"]);
    assert.equal(JSON.parse(busy.stderr).code, "LIMIT_EXCEEDED");
    const cancelled = await cli(["cancel", held.task.id, "--json"]);
    assert.equal(pureJson(cancelled).state, "cancelled");
    assert.equal((await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--", "true"])).code, 0, "slot is free again");

    // SSH via the device's ssh (faked): cost stays unknown, not 0.
    const s = await cli(["run", "--provider", "ssh", "--json", "--", "sh", "-c", "pwd"]);
    assert.equal(s.code, 0, s.stderr);
    const st = pureJson(s);
    assert.equal(st.state, "succeeded");
    assert.ok(st.output_tail.includes("remote-checkout"));
    assert.equal(st.cost_cents, null);
    assert.equal((await w.account("buildbox")).spent_cents, null);
    assert.equal((await w.account("laptop")).spent_cents, 0);
    assert.ok(ssh.id && local.id);

    // Disable an account: it is never picked; re-enable: it works again.
    await api("PATCH", `/accounts/${ssh.id}`, { enabled: false });
    assert.equal(JSON.parse((await cli(["run", "--account", "buildbox", "--json", "--", "true"])).stderr).code, "NOT_FOUND");
    await api("PATCH", `/accounts/${ssh.id}`, { enabled: true });
    assert.equal((await cli(["run", "--account", "buildbox", "--json", "--", "true"])).code, 0);

    // Connection failure is reported as UNAVAILABLE.
    const down = await cli(["run", "--json", "--", "true"], undefined, { AGENT_WS_API_URL: "http://127.0.0.1:9" });
    assert.equal(JSON.parse(down.stderr).code, "UNAVAILABLE");

    // No resource left reserved.
    const resources = (await api("GET", "/resources")).body;
    assert.ok(resources.every((x: any) => x.state === "released"), JSON.stringify(resources));

    // Revoke the device: CLI loses access, doctor says so (honestly: exit 1, auth fail).
    await api("POST", `/devices/${dev.device.id}/revoke`, {});
    const revoked = await cli(["doctor", "--json"]);
    assert.equal(revoked.code, 1);
    assert.match(pureJson(revoked).find((c: any) => c.check === "auth").detail, /UNAUTHORIZED/);
    assert.equal(JSON.parse((await cli(["run", "--json", "--", "true"])).stderr).code, "UNAUTHORIZED");

    // Reconnect with a new key, then log out: the stored key is removed, the URL kept.
    const dev2 = await w.device("e2e-laptop-2");
    assert.equal((await cli(["login", "--url", w.base, "--json"], dev2.key + "\n")).code, 0);
    assert.equal((await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--", "true"])).code, 0, "reconnected");
    const out = await cli(["logout", "--json"]);
    assert.equal(pureJson(out).removed, true);
    assert.ok(!readFileSync(cfg, "utf8").includes(dev2.key));
    assert.equal(pureJson(await cli(["list", "--cloud", "--json"])).logged_in, false);

    // Key from the environment (as `sv run -e dev -- agent-ws ...` provides it); never written to disk.
    const envKey = { AGENT_WS_API_KEY: dev2.key, AGENT_WS_API_URL: w.base };
    const envDoc = pureJson(await cli(["doctor", "--json"], undefined, envKey));
    assert.match(envDoc.find((c: any) => c.check === "config").detail, /key from env/);
    assert.equal((await cli(["run", "--provider", "local", "--workspace", "e2e-ws", "--", "true"], undefined, envKey)).code, 0);
    assert.ok(!readFileSync(cfg, "utf8").includes(dev2.key));

    // The keys never show up in CLI output.
    for (const k of [key, dev2.key]) assert.ok(!w.outputs.join("\n").includes(k), "CLI output leaked a device key");
  } finally {
    w.server.close();
  }
});

test("cost cap: two concurrent CLI runs that each fit but not together -> one LIMIT_EXCEEDED", { skip: SKIP }, async () => {
  const w = await world();
  try {
    const box = (await w.api("POST", "/accounts", { provider_id: "ssh", name: "capped", max_concurrency: 5, cost_cap_cents: 100, config: { host: "capped", workdir: w.remoteDir }, repo_allowlist: ["github.com/acme/*"] })).body;
    const dev = await w.device("racer");
    assert.equal((await w.cli(["login", "--url", w.base], dev.key + "\n")).code, 0);
    assert.equal((await w.cli(["doctor", "--json"])).code, 0);
    // No bound under a cap fails closed.
    assert.equal(JSON.parse((await w.cli(["run", "--account", "capped", "--json", "--", "true"])).stderr).code, "LIMIT_EXCEEDED");
    const go = () => w.cli(["run", "--account", "capped", "--estimated-cost-cents", "60", "--json", "--", "sh", "-c", "sleep 1"]);
    const rs = await Promise.all([go(), go()]);
    const codes = rs.map((r) => (r.code === 0 ? "ok" : JSON.parse(r.stderr).code)).sort();
    assert.deepEqual(codes, ["LIMIT_EXCEEDED", "ok"], rs.map((r) => r.stderr).join("\n"));
    assert.match(rs.find((r) => r.code !== 0)!.stderr, /exceeds cap/);
    const acc = await w.account("capped");
    assert.deepEqual([acc.spent_cents, acc.reserved_cents], [60, 0], "only the winner is charged its bound; nothing stays reserved");
    assert.ok(box.id);
  } finally {
    w.server.close();
  }
});

// Fake Colab CLI. Identity comes from whatever credentials it can see, in the order the
// real CLI could find them: GOOGLE_APPLICATION_CREDENTIALS, the shared OS keyring (unless
// the null backend is set), a legacy ~/.config/colab-cli/token.json, then ADC in
// $CLOUDSDK_CONFIG. Each identity has its own "backend" list of running sessions.
// `ssh -s NAME` on a missing session "creates a runtime" (a marker file) like the real one.
const FAKE_COLAB = `#!/bin/sh
echo "$*|HOME=$HOME|CLOUDSDK_CONFIG=$CLOUDSDK_CONFIG|KR=$PYTHON_KEYRING_BACKEND|GAC=$GOOGLE_APPLICATION_CREDENTIALS" >> "$FAKE_COLAB_LOG"
[ "$1" = --auth ] && [ "$2" = adc ] && [ "$3" = --config ] || { echo "bad global flags" >&2; exit 2; }
shift 4
who=""
if [ -n "$GOOGLE_APPLICATION_CREDENTIALS" ]; then who=$(cat "$GOOGLE_APPLICATION_CREDENTIALS")
elif [ "$PYTHON_KEYRING_BACKEND" != keyring.backends.null.Keyring ] && [ -f "$FAKE_KEYCHAIN" ]; then who=$(cat "$FAKE_KEYCHAIN")
elif [ -f "$HOME/.config/colab-cli/token.json" ]; then who=$(cat "$HOME/.config/colab-cli/token.json")
elif [ -f "$CLOUDSDK_CONFIG/application_default_credentials.json" ]; then who=$(cat "$CLOUDSDK_CONFIG/application_default_credentials.json")
fi
[ -n "$who" ] || { echo "Error: no credentials; run gcloud auth application-default login" >&2; exit 1; }
backend="$FAKE_COLAB_BACKEND/$who"
case "$1" in
  sessions) echo "NAME            ACCELERATOR  STATUS"; [ -f "$backend" ] && sed 's/$/   T4   running/' "$backend"; exit 0 ;;
  usage) echo "Compute units for $who: balance 42.5, rate 1.96/h"; exit 0 ;;
  ssh)
    [ "$2" = -s ] && [ "$4" = -- ] || { echo "usage: colab ssh -s NAME -- CMD" >&2; exit 2; }
    grep -qx "$3" "$backend" 2>/dev/null || { echo "$who:$3" >> "$FAKE_COLAB_BACKEND/CREATED"; echo "created runtime $3"; exit 0; }
    exec sh -c "$5" ;;
esac
echo "unknown command $1" >&2; exit 2
`;

test("colab: isolated per-account profiles, session gate, exit codes, usage, cancel", { skip: SKIP }, async () => {
  const w = await world();
  const backend = join(w.tmp, "colab-backend");
  const log = join(w.tmp, "colab.log");
  const keychain = join(w.tmp, "shared-keychain");
  const sharedSa = join(w.tmp, "shared-sa.json");
  const fake = join(w.tmp, "fake-colab");
  mkdirSync(backend);
  writeFileSync(fake, FAKE_COLAB);
  chmodSync(fake, 0o755);
  writeFileSync(join(backend, "alice"), "gpu-a\n");
  writeFileSync(join(backend, "bob"), "gpu-b\n");
  // Credentials an un-isolated CLI would pick up and share between both accounts.
  writeFileSync(keychain, "mallory");
  writeFileSync(sharedSa, "mallory");
  writeFileSync(join(backend, "mallory"), "gpu-a\ngpu-b\n");
  Object.assign(w.env, { AGENT_WS_COLAB: fake, FAKE_COLAB_LOG: log, FAKE_COLAB_BACKEND: backend, FAKE_KEYCHAIN: keychain, GOOGLE_APPLICATION_CREDENTIALS: sharedSa });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const signIn = (id: string, who: string) => {
    mkdirSync(join(w.home, "colab", id, "gcloud"), { recursive: true });
    writeFileSync(join(w.home, "colab", id, "gcloud", "application_default_credentials.json"), who);
  };
  try {
    const a = (await w.api("POST", "/accounts", { provider_id: "colab", name: "colab-a", config: { session: "gpu-a" }, repo_allowlist: ["github.com/acme/*"] })).body;
    const b = (await w.api("POST", "/accounts", { provider_id: "colab", name: "colab-b", config: { session: "gpu-b" }, repo_allowlist: ["github.com/acme/*"] })).body;
    const dev = await w.device("colab-laptop");
    assert.equal((await w.cli(["login", "--url", w.base], dev.key + "\n")).code, 0);

    // Not signed in: doctor is honest and prints the isolated login command.
    let doc = pureJson(await w.cli(["doctor", "--json"]));
    const docA = () => doc.find((c: any) => c.check === "colab/colab-a");
    assert.equal(docA().status, "warn");
    assert.match(docA().detail, new RegExp(`CLOUDSDK_CONFIG=${join(w.home, "colab", a.id, "gcloud")} gcloud auth application-default login`));
    assert.equal((await w.account("colab-a")).status, "needs_setup");

    signIn(a.id, "alice");
    signIn(b.id, "bob");
    doc = pureJson(await w.cli(["doctor", "--json"]));
    const docB = doc.find((c: any) => c.check === "colab/colab-b");
    assert.equal(docA().status, "ok", docA().detail);
    assert.match(docA().detail, /session gpu-a is running/);
    assert.match(docA().detail, /usage: Compute units for alice: balance 42\.5/, "colab usage shown as printed");
    assert.match(docB.detail, /Compute units for bob/);
    assert.ok(!docA().detail.includes("bob") && !docB.detail.includes("alice"), "usage never crosses accounts");
    assert.equal((await w.account("colab-a")).status, "ready");
    assert.equal((await w.account("colab-a")).balance_cents ?? null, null, "balance is not parsed or invented");

    // Every colab call was confined to its own profile, with the shared credentials removed.
    for (const line of calls()) {
      const id = line.includes(`/colab/${a.id}/`) ? a.id : b.id;
      assert.ok(line.includes(`HOME=${join(w.home, "colab", id, "home")}|`), line);
      assert.ok(line.includes(`CLOUDSDK_CONFIG=${join(w.home, "colab", id, "gcloud")}|`), line);
      assert.ok(line.includes("KR=keyring.backends.null.Keyring|GAC="), line);
      assert.ok(line.endsWith("GAC="), "GOOGLE_APPLICATION_CREDENTIALS is removed");
      assert.ok(line.startsWith(`--auth adc --config ${join(w.home, "colab", id, "sessions.json")} `), line);
    }
    assert.equal(statSync(join(w.home, "colab", a.id)).mode & 0o777, 0o700);

    // Paid: never without --allow-paid, never as a fallback.
    assert.equal(JSON.parse((await w.cli(["run", "--provider", "colab", "--json", "--", "true"])).stderr).code, "FORBIDDEN");

    // Exit code, stdout and stderr pass through; JSON stdout stays clean.
    const r = await w.cli(["run", "--account", "colab-a", "--allow-paid", "--json", "--", "sh", "-c", "echo out-$((1+1)); echo err >&2; exit 4"]);
    assert.equal(r.code, 4, r.stderr);
    const t = pureJson(r);
    assert.deepEqual([t.state, t.exit_code], ["failed", 4]);
    assert.match(t.output_tail, /out-2/);
    assert.match(t.output_tail, /err/);
    assert.match(r.stderr, /out-2/);
    assert.ok(calls().some((l) => l.startsWith(`--auth adc --config ${join(w.home, "colab", a.id, "sessions.json")} ssh -s gpu-a -- `)));
    const ok = await w.cli(["run", "--account", "colab-a", "--allow-paid", "--", "echo", "it's quoted"]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /it's quoted/);

    // Session gate: the session stopped after doctor passed (the account is still "ready"):
    // the run is refused before `colab ssh` runs, so it cannot create a runtime.
    writeFileSync(join(backend, "bob"), "");
    const before = calls().length;
    const gated = await w.cli(["run", "--account", "colab-b", "--allow-paid", "--json", "--", "true"]);
    assert.equal(gated.code, 1);
    assert.equal(gated.stdout, "");
    assert.equal(JSON.parse(gated.stderr).code, "NOT_FOUND");
    assert.match(gated.stderr, /never creates a runtime/);
    const after = calls().slice(before);
    assert.deepEqual(after.map((l) => l.split("|")[0].split(" ").at(4)), ["sessions"], "only `colab sessions` ran");
    assert.ok(!existsSync(join(backend, "CREATED")), "no runtime was created");
    assert.equal((await w.api("GET", "/tasks")).body[0].state, "cancelled", "a run that never started is released uncharged");
    writeFileSync(join(backend, "bob"), "gpu-b\n");

    // Poisoning A's profile (a legacy token for another identity) does not leak into B.
    mkdirSync(join(w.home, "colab", a.id, "home", ".config", "colab-cli"), { recursive: true });
    writeFileSync(join(w.home, "colab", a.id, "home", ".config", "colab-cli", "token.json"), "eve");
    assert.equal(JSON.parse((await w.cli(["run", "--account", "colab-a", "--allow-paid", "--json", "--", "true"])).stderr).code, "NOT_FOUND", "A now sees eve's (empty) sessions");
    const rb = await w.cli(["run", "--account", "colab-b", "--allow-paid", "--json", "--", "sh", "-c", "echo still-bob"]);
    assert.equal(rb.code, 0, rb.stderr);
    doc = pureJson(await w.cli(["doctor", "--json"]));
    assert.match(doc.find((c: any) => c.check === "colab/colab-b").detail, /Compute units for bob/);

    // Cancel from elsewhere stops the running command; nothing is charged.
    const spentBefore = (await w.account("colab-b")).spent_cents;
    const started = Date.now();
    const long = w.cli(["run", "--account", "colab-b", "--allow-paid", "--json", "--", "sleep", "30"]);
    let id = "";
    for (let i = 0; i < 100 && !id; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      id = (await w.api("GET", "/tasks")).body.find((x: any) => x.state === "reserved" && x.account_id === b.id)?.id ?? "";
    }
    assert.ok(id, "the long task was reserved");
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(pureJson(await w.cli(["cancel", id, "--json"])).state, "cancelled");
    const lr = await long;
    assert.equal(lr.code, 130, lr.stderr);
    assert.equal(pureJson(lr).state, "cancelled");
    assert.ok(Date.now() - started < 15_000, "the command was killed, not waited for");
    assert.equal((await w.account("colab-b")).spent_cents, spentBefore, "cancel charges nothing");
    assert.ok((await w.api("GET", "/resources")).body.every((x: any) => x.state === "released"));
    assert.ok(!existsSync(join(backend, "CREATED")), "no runtime was ever created");
    assert.ok(!w.outputs.join("\n").includes(dev.key));
  } finally {
    w.server.close();
  }
});
