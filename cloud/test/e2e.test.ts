// End to end: dashboard API (owner) -> device key -> real `agent-ws` binary ->
// cloud API -> local / ssh / colab execution -> result. Offline: a local dev server
// on node:sqlite, a fake ssh and a fake colab CLI. Needs a built CLI (cargo build);
// skipped otherwise.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/**
 * A dev server, an owner session, a git repo with an origin, and the CLI wired to them.
 * `env` adds Worker vars/secrets (fake ones); `fetcher` stands in for provider HTTP.
 */
async function world(o: { env?: Record<string, string>; fetcher?: typeof fetch } = {}) {
  process.env.BOOTSTRAP_TOKEN = "e2e-bootstrap";
  const saved = Object.fromEntries(Object.keys(o.env ?? {}).map((k) => [k, process.env[k]]));
  Object.assign(process.env, o.env);
  const server = await serve(0, ":memory:", o.fetcher);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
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
  // A hostile ~/.curlrc: if curl honored it, every API answer would go to a file instead of
  // the CLI (and a proxy would be used). `curl -q` must ignore it, in every test.
  const userHome = join(tmp, "user-home");
  const curlrcHonored = join(tmp, "curlrc-honored");
  mkdirSync(userHome);
  writeFileSync(join(userHome, ".curlrc"), `output = "${curlrcHonored}"\nproxy = "http://127.0.0.1:9"\nheader = "x-from-curlrc: 1"\n`);
  const env: Record<string, string> = { HOME: userHome, AGENT_WS_HOME: home, AGENT_WS_NO_REFILL: "1", AGENT_WS_NO_AUTO_PRUNE: "1", AGENT_WS_SSH: fakeSsh, AGENT_WS_API_KEY: "", AGENT_WS_API_URL: "" };
  const outputs: string[] = [];
  const cli = async (args: string[], input?: string, extra: Record<string, string> = {}) => {
    const r = await run(BIN, args, { cwd: repo, env: { ...env, ...extra }, input });
    outputs.push(r.stdout, r.stderr);
    return r;
  };
  let cookie = "";
  const api = async (method: string, path: string, body?: unknown, key?: string) => {
    // The dashboard's requests: same-origin, so they carry this Origin (the CSRF check).
    const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : { cookie, origin: base };
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: await r.json(), setCookie: r.headers.get("set-cookie") };
  };
  const boot = await api("POST", "/auth/bootstrap", { email: "owner@example.test", password: "e2e long password", bootstrap_token: "e2e-bootstrap" });
  assert.equal(boot.status, 200);
  cookie = boot.setCookie!.split(";")[0];
  /** A device key that may also report `agent-ws doctor` checks (once bound). */
  const device = async (name: string) => (await api("POST", "/devices", { name, scopes: ["read", "run", "doctor"] })).body as { key: string; device: { id: string } };
  const account = async (name: string) => (await api("GET", "/accounts")).body.find((a: any) => a.name === name);
  /** Makes this device the runner device of every local-runner account (who may report doctor checks). */
  const bind = async (deviceId: string) => {
    for (const a of (await api("GET", "/accounts")).body.filter((a: any) => ["local", "ssh", "colab"].includes(a.provider_id))) {
      assert.equal((await api("PATCH", `/accounts/${a.id}`, { runner_device_id: deviceId })).status, 200);
    }
  };
  /** The CLI as a live process (to signal it); `done` also gives the ms from `signal` to exit. */
  const start = (args: string[], extra: Record<string, string> = {}) => {
    const p = spawn(BIN, args, { cwd: repo, env: { ...process.env, ...env, ...extra } });
    let stdout = "";
    let stderr = "";
    let signalledAt = 0;
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.stdin.end();
    const done = new Promise<Out & { ms: number }>((ok) =>
      p.on("close", (code) => {
        outputs.push(stdout, stderr);
        ok({ code: code ?? -1, stdout, stderr, ms: Date.now() - signalledAt });
      }),
    );
    const signal = (sig: NodeJS.Signals) => {
      signalledAt = Date.now();
      p.kill(sig);
    };
    return { done, signal };
  };
  return { server, base, tmp, repo, home, remoteDir, env, outputs, cli, api, device, account, bind, start, curlrcHonored };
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
    await w.bind(dev.device.id);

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
    await w.bind(dev.device.id);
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

// Fake Colab CLI, modelled on google-colab-cli 0.8.0. Identity comes from whatever
// credentials it can see, in the order the real CLI could find them:
// GOOGLE_APPLICATION_CREDENTIALS, the shared OS keyring (unless the null backend is set),
// a legacy ~/.config/colab-cli/token.json, then ADC in $CLOUDSDK_CONFIG. Each identity's
// backend file is printed verbatim by `sessions` (tests write real-format rows, or junk).
// `ssh -s NAME -- CMD` resolves NAME from "<who>.live" (default: the listed names) and,
// like the real CLI, exits 2 with "session 'NAME' not found." when it is gone. Any other
// ssh form (interactive, --proxy-mode) would auto-create: it leaves a CREATED marker.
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
  sessions) [ -n "$FAKE_COLAB_DELAY" ] && sleep "$FAKE_COLAB_DELAY"
    if [ -f "$backend" ]; then cat "$backend"; else echo "[colab] No active sessions found on server."; fi; exit 0 ;;
  usage) echo "Compute units for $who: balance 42.5, rate 1.96/h"; exit 0 ;;
  ssh)
    if [ "$2" = -s ] && [ "$4" = -- ] && [ $# = 5 ]; then
      if [ -f "$backend.live" ]; then live=$(cat "$backend.live"); else live=$(sed -n 's/^\\[\\([^]]*\\)\\] .*/\\1/p' "$backend" 2>/dev/null); fi
      printf '%s\\n' "$live" | grep -qx -- "$3" || { echo "[colab] session '$3' not found. Run \\\`colab sessions\\\` to list active sessions." >&2; exit 2; }
      exec sh -c "$5"
    fi
    echo "$who:$*" >> "$FAKE_COLAB_BACKEND/CREATED"; echo "created runtime"; exit 0 ;;
esac
echo "unknown command $1" >&2; exit 2
`;

/** `colab sessions` rows exactly as google-colab-cli 0.8.0 `_format_session_line` prints them. */
const rows = (...names: string[]) => names.map((n) => `[${n}] ${n}-s-7f3a | Hardware: T4 | Shape: Standard | Variant: GPU\n`).join("");
const NO_SESSIONS = "[colab] No active sessions found on server.\n";
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
async function until<T>(f: () => Promise<T> | T, what: string, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await f();
    if (v) return v;
  }
  assert.fail(`timed out waiting for ${what}`);
}
/** Whether a pid is gone (killed and reaped). */
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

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
  writeFileSync(join(backend, "alice"), rows("gpu-a"));
  writeFileSync(join(backend, "bob"), rows("gpu-b"));
  writeFileSync(join(backend, "carol"), rows("gpu"));
  // Credentials an un-isolated CLI would pick up and share between both accounts.
  writeFileSync(keychain, "mallory");
  writeFileSync(sharedSa, "mallory");
  writeFileSync(join(backend, "mallory"), rows("gpu-a", "gpu-b"));
  Object.assign(w.env, { AGENT_WS_COLAB: fake, FAKE_COLAB_LOG: log, FAKE_COLAB_BACKEND: backend, FAKE_KEYCHAIN: keychain, GOOGLE_APPLICATION_CREDENTIALS: sharedSa });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const signIn = (id: string, who: string) => {
    mkdirSync(join(w.home, "colab", id, "gcloud"), { recursive: true });
    writeFileSync(join(w.home, "colab", id, "gcloud", "application_default_credentials.json"), who);
  };
  try {
    const a = (await w.api("POST", "/accounts", { provider_id: "colab", name: "colab-a", config: { session: "gpu-a" }, repo_allowlist: ["github.com/acme/*"] })).body;
    const b = (await w.api("POST", "/accounts", { provider_id: "colab", name: "colab-b", config: { session: "gpu-b" }, repo_allowlist: ["github.com/acme/*"] })).body;
    // Capped, so "uncharged" is a number to compare, not unknown.
    const c = (await w.api("POST", "/accounts", { provider_id: "colab", name: "colab-c", config: { session: "gpu" }, cost_cap_cents: 1000, repo_allowlist: ["github.com/acme/*"] })).body;
    const dev = await w.device("colab-laptop");
    await w.bind(dev.device.id);
    assert.equal((await w.cli(["login", "--url", w.base], dev.key + "\n")).code, 0);

    // Not signed in: doctor is honest and prints the isolated login command.
    let doc = pureJson(await w.cli(["doctor", "--json"]));
    const docA = () => doc.find((c: any) => c.check === "colab/colab-a");
    assert.equal(docA().status, "warn");
    assert.match(docA().detail, new RegExp(`CLOUDSDK_CONFIG=${join(w.home, "colab", a.id, "gcloud")} gcloud auth application-default login`));
    assert.equal((await w.account("colab-a")).status, "needs_setup");

    signIn(a.id, "alice");
    signIn(b.id, "bob");
    signIn(c.id, "carol");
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
      const id = [a.id, b.id, c.id].find((x) => line.includes(`/colab/${x}/`))!;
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
    // Output several times OUTPUT_TAIL: printed and stored tail are exactly its last 64 KiB.
    const big = await w.cli(["run", "--account", "colab-a", "--allow-paid", "--json", "--", "seq", "1", "30000"]);
    assert.equal(big.code, 0, big.stderr);
    const bigTail = Array.from({ length: 30000 }, (_, i) => `${i + 1}\n`).join("").slice(-65536);
    assert.equal(pureJson(big).output_tail, bigTail);
    assert.equal((await w.api("GET", `/tasks/${pureJson(big).id}`, undefined, dev.key)).body.output_tail, bigTail);

    // Session gate: the session stopped after doctor passed (the account is still "ready"):
    // the run is refused before `colab ssh` runs, so it cannot create a runtime.
    writeFileSync(join(backend, "bob"), NO_SESSIONS);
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
    writeFileSync(join(backend, "bob"), rows("gpu-b"));

    // Exact session-name cell matching on the capped account C (session "gpu"). Each refused
    // run calls only `colab sessions`, never `colab ssh`, and is released uncharged.
    const cAcc = async () => w.account("colab-c");
    const runC = (...cmd: string[]) => w.cli(["run", "--account", "colab-c", "--allow-paid", "--estimated-cost-cents", "7", "--json", "--", ...cmd]);
    const refused = async (listing: string, code: string, why: RegExp, label: string) => {
      writeFileSync(join(backend, "carol"), listing);
      const mark = calls().length;
      const before = await cAcc();
      const r = await runC("true");
      assert.equal(r.code, 1, `${label}: ${r.stderr}`);
      assert.equal(r.stdout, "", `${label}: no JSON on stdout for an error`);
      assert.equal(JSON.parse(r.stderr).code, code, label);
      assert.match(r.stderr, why, label);
      assert.deepEqual(calls().slice(mark).map((l) => l.split("|")[0].split(" ")[4]), ["sessions"], `${label}: colab ssh never ran`);
      assert.equal((await w.api("GET", "/tasks")).body[0].state, "cancelled", label);
      const after = await cAcc();
      assert.deepEqual([after.spent_cents, after.reserved_cents], [before.spent_cents, 0], `${label}: uncharged, nothing reserved`);
    };
    await refused(rows("gpu-t4", "gpu-a"), "NOT_FOUND", /not running for this account/, "overlapping names: gpu vs gpu-t4");
    await refused("[other] gpu-s-1 | Hardware: gpu | Shape: Standard | Variant: gpu | Status: gpu\n", "NOT_FOUND", /not running/, "token only in other columns");
    await refused(NO_SESSIONS, "NOT_FOUND", /not running/, "missing session");
    await refused("NAME  ACCELERATOR  STATUS\ngpu   T4           running\n", "UNAVAILABLE", /unrecognised `colab sessions` output/, "unknown table format");
    await refused("[gpu] gpu-s-1 | Hardware: T4\n", "UNAVAILABLE", /unrecognised/, "truncated row");
    await refused("", "UNAVAILABLE", /empty/, "empty listing");
    await refused(rows("gpu", "gpu"), "UNAVAILABLE", /listed 2 times/, "duplicate name");
    // The update banner and notices around a real row are fine; gpu-t4 next to it does not confuse it.
    writeFileSync(join(backend, "carol"), "[colab] A new version of Colab CLI is available: 0.8.1 (current: 0.8.0)\n\n" + rows("gpu-t4", "gpu"));
    const okC = await runC("echo", "on-gpu");
    assert.equal(okC.code, 0, okC.stderr);
    assert.match(pureJson(okC).output_tail, /on-gpu/);
    assert.equal((await cAcc()).spent_cents, 7, "a run that ran is charged its bound once");

    // Vanishing session: listed by `colab sessions`, gone when `colab ssh -- CMD` resolves it.
    // The CLI exits 2 without creating anything; agent-ws reports it. The session was checked
    // before /start, but this one vanished after the server recorded the start, so the server
    // refuses never_ran and the task is cancelled at its bound, once (a device cannot prove a
    // started command never ran). A session that is missing at the pre-start check is uncharged.
    writeFileSync(join(backend, "carol"), rows("gpu"));
    writeFileSync(join(backend, "carol.live"), "");
    const v = await runC("touch", join(w.tmp, "should-not-run"));
    assert.equal(v.code, 1, v.stderr);
    assert.equal(v.stdout, "");
    assert.match(v.stderr, /^\[colab\] session 'gpu' not found\./m, "the CLI's own refusal passes through");
    assert.equal(JSON.parse(v.stderr.trim().split("\n").at(-1)!).code, "NOT_FOUND");
    assert.match(v.stderr, /was gone when `colab ssh` ran, after the task had started; no runtime was created, and the task is cancelled at its estimate/);
    assert.doesNotMatch(v.stderr, /nothing ran/, "it does not claim what it cannot prove");
    assert.ok(!existsSync(join(w.tmp, "should-not-run")));
    const vt = (await w.api("GET", "/tasks")).body[0];
    assert.deepEqual([vt.state, vt.cost_cents], ["cancelled", 7]);
    assert.deepEqual([(await cAcc()).spent_cents, (await cAcc()).reserved_cents], [14, 0], "a run that vanished after start is charged its bound once");
    assert.ok(!existsSync(join(backend, "CREATED")), "no runtime was created");
    rmSync(join(backend, "carol.live"));

    // Poisoning A's profile (a legacy token for another identity) does not leak into B.
    mkdirSync(join(w.home, "colab", a.id, "home", ".config", "colab-cli"), { recursive: true });
    writeFileSync(join(w.home, "colab", a.id, "home", ".config", "colab-cli", "token.json"), "eve");
    assert.equal(JSON.parse((await w.cli(["run", "--account", "colab-a", "--allow-paid", "--json", "--", "true"])).stderr).code, "NOT_FOUND", "A now sees eve's (empty) sessions");
    const rb = await w.cli(["run", "--account", "colab-b", "--allow-paid", "--json", "--", "sh", "-c", "echo still-bob"]);
    assert.equal(rb.code, 0, rb.stderr);
    doc = pureJson(await w.cli(["doctor", "--json"]));
    assert.match(doc.find((c: any) => c.check === "colab/colab-b").detail, /Compute units for bob/);

    // Cancel from elsewhere stops the running command. It had started, so its estimate is
    // charged; colab-b has none (uncapped), so its spend stays unknown, never a made-up 0.
    const spentBefore = (await w.account("colab-b")).spent_cents;
    assert.equal(spentBefore, null);
    const started = Date.now();
    const long = w.cli(["run", "--account", "colab-b", "--allow-paid", "--json", "--", "sleep", "30"]);
    let id = "";
    for (let i = 0; i < 100 && !id; i++) {
      await new Promise((ok) => setTimeout(ok, 100));
      id = (await w.api("GET", "/tasks")).body.find((x: any) => x.state === "running" && x.account_id === b.id)?.id ?? "";
    }
    assert.ok(id, "the long task was reserved");
    await new Promise((ok) => setTimeout(ok, 300));
    assert.equal(pureJson(await w.cli(["cancel", id, "--json"])).state, "cancelled");
    const lr = await long;
    assert.equal(lr.code, 130, lr.stderr);
    assert.equal(pureJson(lr).state, "cancelled");
    assert.ok(Date.now() - started < 15_000, "the command was killed, not waited for");
    assert.equal((await w.account("colab-b")).spent_cents, null, "unknown stays unknown");
    assert.ok((await w.api("GET", "/resources")).body.every((x: any) => x.state === "released"));
    assert.ok(!existsSync(join(backend, "CREATED")), "no runtime was ever created");

    // Interrupted after the reservation, before the command: SIGTERM while the session gate
    // (`colab sessions`, slowed to 3 s) runs. Nothing starts, the task is cancelled
    // uncharged, exit 130, and `colab ssh` never runs.
    const spentGate = (await cAcc()).spent_cents;
    const markGate = calls().length;
    const gate = w.start(["run", "--account", "colab-c", "--allow-paid", "--estimated-cost-cents", "7", "--json", "--", "touch", join(w.tmp, "gate-should-not-run")], { FAKE_COLAB_DELAY: "3" });
    await until(() => calls().slice(markGate).some((l) => l.includes(` sessions|`) && l.includes(`/colab/${c.id}/`)), "the session gate to run");
    gate.signal("SIGTERM");
    const g = await gate.done;
    assert.equal(g.code, 130, g.stderr);
    assert.ok(g.ms < 6000, `exited ${g.ms} ms after SIGTERM`);
    const jg = pureJson(g);
    assert.deepEqual([jg.state, jg.started_at, jg.interrupted], ["cancelled", null, "SIGTERM"]);
    assert.match(jg.note, /stopped before the command started; reservation released, nothing charged/);
    assert.deepEqual(calls().slice(markGate).map((l) => l.split("|")[0].split(" ")[4]), ["sessions"], "colab ssh never ran");
    assert.ok(!existsSync(join(w.tmp, "gate-should-not-run")));
    assert.deepEqual([(await cAcc()).spent_cents, (await cAcc()).reserved_cents], [spentGate, 0]);

    // SIGTERM during a Colab run: the local process group is stopped and reaped, the task
    // cancelled (it had started: its estimate is charged once), exit 130, stdout one JSON document.
    const pidC = join(w.tmp, "colab-sleep.pid");
    const spentC = (await cAcc()).spent_cents;
    const live = w.start(["run", "--account", "colab-c", "--allow-paid", "--estimated-cost-cents", "7", "--json", "--", "sh", "-c", `echo $$ > ${pidC}; exec sleep 30`]);
    await until(() => existsSync(pidC) && readFileSync(pidC, "utf8").trim(), "the colab command to start");
    const sleeper = Number(readFileSync(pidC, "utf8"));
    assert.equal((await cAcc()).reserved_cents, 7, "the bound is reserved while it runs");
    live.signal("SIGTERM");
    const lt = await live.done;
    assert.equal(lt.code, 130, lt.stderr);
    assert.ok(lt.ms < 5000, `exited ${lt.ms} ms after SIGTERM`);
    const jt = pureJson(lt);
    assert.deepEqual([jt.state, jt.interrupted], ["cancelled", "SIGTERM"]);
    assert.match(lt.stderr, /SIGTERM: task \S+: command stopped after it started; task cancelled and its estimate charged \(7 cents\)/);
    await until(() => gone(sleeper), "the colab command to be killed");
    assert.deepEqual([(await cAcc()).spent_cents, (await cAcc()).reserved_cents], [spentC + 7, 0]);
    assert.ok(!existsSync(join(backend, "CREATED")), "no runtime was ever created");
    assert.ok(!w.outputs.join("\n").includes(dev.key));
  } finally {
    w.server.close();
  }
});

test("Ctrl-C during ssh runs: stop + reap, charged its estimate once (it started), exit 130, races, offline API", { skip: SKIP }, async () => {
  const w = await world();
  try {
    await w.api("POST", "/accounts", { provider_id: "ssh", name: "box", max_concurrency: 3, cost_cap_cents: 1000, config: { host: "box", workdir: w.remoteDir }, repo_allowlist: ["github.com/acme/*"] });
    const dev = await w.device("ctrl-c");
    await w.bind(dev.device.id);
    assert.equal((await w.cli(["login", "--url", w.base], dev.key + "\n")).code, 0);
    assert.equal((await w.cli(["doctor", "--json"])).code, 0);
    const box = () => w.account("box");
    let n = 0;
    /** Starts a 30 s ssh run (bound 50) and waits until it is running; returns its task id and remote pid. */
    const longRun = async (json: boolean) => {
      const pidfile = join(w.tmp, `sleep-${++n}.pid`);
      const run = w.start(["run", "--account", "box", "--estimated-cost-cents", "50", ...(json ? ["--json"] : []), "--", "sh", "-c", `echo $$ > ${pidfile}; exec sleep 30`]);
      await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8").trim(), "the ssh command to start");
      const id = (await w.api("GET", "/tasks")).body.find((t: any) => t.state === "running").id as string;
      return { ...run, id, pid: Number(readFileSync(pidfile, "utf8")) };
    };
    const settled = async (spent: number) => {
      const a = await box();
      assert.deepEqual([a.spent_cents, a.reserved_cents], [spent, 0]);
      assert.ok((await w.api("GET", "/resources")).body.every((x: any) => x.state === "released"), "no leaked reservation");
    };

    // Ctrl-C with --json: child group stopped and reaped, cancelled with its estimate charged
    // once (the command had started), pure JSON, exit 130.
    const r1 = await longRun(true);
    assert.equal((await box()).reserved_cents, 50);
    r1.signal("SIGINT");
    const o1 = await r1.done;
    assert.equal(o1.code, 130, o1.stderr);
    assert.ok(o1.ms < 5000, `exited ${o1.ms} ms after Ctrl-C`);
    const j1 = pureJson(o1);
    assert.deepEqual([j1.id, j1.state, j1.interrupted, j1.cost_cents], [r1.id, "cancelled", "Ctrl-C", 50]);
    assert.ok(j1.started_at, "it had started");
    assert.match(o1.stderr, /Ctrl-C: task \S+: command stopped after it started; task cancelled and its estimate charged \(50 cents\)/);
    await until(() => gone(r1.pid), "the ssh command to be killed");
    await settled(50);

    // Race: cancelled server-side (charged once), then Ctrl-C before the CLI noticed. Idempotent, no hang.
    const r2 = await longRun(false);
    assert.equal((await w.api("POST", `/tasks/${r2.id}/cancel`, {}, dev.key)).body.state, "cancelled");
    r2.signal("SIGINT");
    const o2 = await r2.done;
    assert.equal(o2.code, 130, o2.stderr);
    assert.ok(o2.ms < 5000);
    assert.equal(o2.stdout, "", "human mode prints nothing on stdout");
    assert.match(o2.stderr, /already ended \(cancelled\)|was cancelled; command stopped/);
    await until(() => gone(r2.pid), "the ssh command to be killed");
    await settled(100);

    // Race: the task already completed (result settled once: max(reported 30, bound 50)),
    // then Ctrl-C. If the CLI's 2 s poll saw the finish first, it stops the command itself.
    const r3 = await longRun(true);
    const fin = await w.api("POST", `/tasks/${r3.id}/result`, { exit_code: 0, output_tail: "done", cost_cents: 30 }, dev.key);
    assert.deepEqual([fin.body.state, fin.body.cost_cents], ["succeeded", 50]);
    r3.signal("SIGINT");
    const o3 = await r3.done;
    if (o3.code === 130) {
      const j3 = pureJson(o3);
      assert.deepEqual([j3.state, j3.interrupted], ["succeeded", "Ctrl-C"]);
      assert.match(j3.note, /already ended \(succeeded\), nothing more released or charged/);
    } else {
      assert.equal(o3.code, 1, o3.stderr);
      assert.match(o3.stderr, /command stopped: the task is already succeeded/);
    }
    await until(() => gone(r3.pid), "the ssh command to be killed");
    await settled(150);

    // Cloud API unreachable during Ctrl-C: still stopped and reaped, exit 130 promptly,
    // and the output says the reservation state is uncertain and how to reconcile.
    const r4 = await longRun(true);
    w.server.close();
    w.server.closeAllConnections();
    r4.signal("SIGINT");
    const o4 = await r4.done;
    assert.equal(o4.code, 130, o4.stderr);
    assert.ok(o4.ms < 15_000, `exited ${o4.ms} ms after Ctrl-C with the API down`);
    const j4 = pureJson(o4);
    assert.deepEqual([j4.id, j4.state, j4.interrupted], [r4.id, "unknown", "Ctrl-C"]);
    assert.match(o4.stderr, /could not be reached/);
    assert.match(o4.stderr, new RegExp(`agent-ws cancel ${r4.id}`));
    assert.match(o4.stderr, /lease \(15 min without heartbeats\) expires it and charges its estimate, since the command had started/);
    await until(() => gone(r4.pid), "the ssh command to be killed");
    assert.ok(!w.outputs.join("\n").includes(dev.key));
  } finally {
    if (w.server.listening) w.server.close();
  }
});

test("request ids: idempotent retry, lookup/cancel by id, Ctrl-C in flight, no body or key in curl argv, https only", { skip: SKIP }, async () => {
  // A fake managed provider whose exec takes up to 4 s (released early by the test).
  let execs = 0;
  let release = () => {};
  const fetcher = (async (u: string | URL | Request) => {
    if (String(u).endsWith("/exec-await")) {
      execs++;
      await new Promise<void>((ok) => {
        release = ok;
        setTimeout(ok, 4000);
      });
      return Response.json({ state: "running", statusCode: 0, stdout: "managed ran\n", stderr: "" });
    }
    return Response.json({ state: "running" });
  }) as typeof fetch;
  const w = await world({ env: { FREESTYLE_KEY: "e2e-fake-provider-value" }, fetcher });
  // curl that logs its argv, then runs the real one (fd 3 and stdin pass through exec).
  const bin = join(w.tmp, "bin");
  const curlLog = join(w.tmp, "curl-argv.log");
  mkdirSync(bin);
  const realCurl = execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${curlLog}"\nexec "${realCurl}" "$@"\n`);
  chmodSync(join(bin, "curl"), 0o755);
  const viaFake = { PATH: `${bin}:${process.env.PATH}` };
  const cli = (args: string[], input?: string, extra: Record<string, string> = {}) => w.cli(args, input, { ...viaFake, ...extra });
  const argv = () => (existsSync(curlLog) ? readFileSync(curlLog, "utf8") : "");
  try {
    await w.api("POST", "/accounts", { provider_id: "local", name: "loc", repo_allowlist: ["github.com/acme/*"] });
    const fs = (await w.api("POST", "/accounts", { provider_id: "freestyle", name: "fs", secret_ref: "FREESTYLE_KEY", config: { vm_id: "vm1" }, repo_allowlist: ["github.com/acme/*"] })).body;
    assert.equal((await w.api("POST", `/accounts/${fs.id}/verify`, {})).body.status, "ready");
    const dev = await w.device("ids");
    await w.bind(dev.device.id);
    const li = await cli(["login", "--url", w.base], dev.key + "\n");
    assert.equal(li.code, 0, li.stderr);
    const doc = await cli(["doctor", "--json"]);
    assert.equal(doc.code, 0, doc.stdout + doc.stderr);

    // Retrying a run with its request id never runs the command twice.
    const counter = join(w.tmp, "ran.count");
    const RID = "req_e2e_retry_0001";
    const once = ["run", "--provider", "local", "--workspace", "idem", "--request-id", RID, "--json", "--", "sh", "-c", `echo BODY-MARKER-run >> ${counter}`];
    const first = await cli(once);
    assert.equal(first.code, 0, first.stderr);
    const t1 = pureJson(first);
    assert.deepEqual([t1.state, t1.client_request_id], ["succeeded", RID]);
    const again = await cli(once);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(pureJson(again).id, t1.id);
    assert.match(again.stderr, new RegExp(`request ${RID} already made task ${t1.id} \\(succeeded\\); not running it again`));
    assert.equal(readFileSync(counter, "utf8").trim().split("\n").length, 1, "ran once");
    const reused = await cli(["run", "--provider", "local", "--request-id", RID, "--json", "--", "echo", "other"]);
    assert.equal(JSON.parse(reused.stderr).code, "CONFLICT");
    assert.match(reused.stderr, /already used for a different request/);
    const none = await cli(["cancel", "--request-id", "req_never_sent_01", "--json"]);
    assert.equal(JSON.parse(none.stderr).code, "NOT_FOUND");
    assert.match(none.stderr, /nothing to cancel/);
    assert.equal(JSON.parse((await cli(["cancel", "--request-id", "bad id!", "--json"])).stderr).code, "INVALID_INPUT");

    // Ctrl-C while POST /tasks is in flight (the managed exec is still running server-side):
    // exit 130 at once with the request id; the task settles once on the server and a retry
    // with the same id (and no --workspace: the default derives from the id) returns it
    // without running the provider again.
    const RID2 = "req_e2e_inflight_02";
    const live = w.start(["run", "--account", "fs", "--allow-paid", "--request-id", RID2, "--json", "--", "echo", "BODY-MARKER-managed"], viaFake);
    await until(() => execs === 1, "the managed exec to start");
    live.signal("SIGINT");
    const lo = await live.done;
    assert.equal(lo.code, 130, lo.stderr);
    assert.ok(lo.ms < 2000, `exited ${lo.ms} ms after Ctrl-C`);
    const jl = pureJson(lo);
    assert.deepEqual([jl.client_request_id, jl.state, jl.interrupted], [RID2, "unknown", "Ctrl-C"]);
    assert.match(lo.stderr, new RegExp(`agent-ws cancel --request-id ${RID2}`));
    release();
    const settledTask = await until(async () => {
      const [t] = (await w.api("GET", `/tasks?client_request_id=${RID2}`)).body;
      return t?.state === "succeeded" && t;
    }, "the in-flight managed task to settle");
    const retry = await cli(["run", "--account", "fs", "--allow-paid", "--request-id", RID2, "--json", "--", "echo", "BODY-MARKER-managed"]);
    assert.equal(retry.code, 0, retry.stderr);
    assert.deepEqual([pureJson(retry).id, pureJson(retry).output_tail], [settledTask.id, "managed ran\n"]);
    assert.equal(execs, 1, "the provider ran it once");

    // Neither the request body nor the key was ever in curl's argv (ps shows argv).
    const log = argv();
    assert.ok(log.includes("--data-binary @-") && log.includes("-H @/dev/fd/3"), log);
    assert.ok(!log.includes("BODY-MARKER"), "a request body leaked into argv");
    assert.ok(!log.includes(dev.key) && !log.includes("Bearer"), "the key leaked into argv");

    // http:// to anything but exact loopback is refused before curl runs.
    const before = argv().length;
    for (const url of ["http://localhost.evil.com", "http://example.com", "http://localhost@evil.com"]) {
      const r = await cli(["run", "--json", "--", "true"], undefined, { AGENT_WS_API_URL: url, AGENT_WS_API_KEY: dev.key });
      assert.equal(JSON.parse(r.stderr).code, "INVALID_INPUT", url);
      assert.equal(JSON.parse((await cli(["login", "--url", url, "--json"], "never-sent\n")).stderr).code, "INVALID_INPUT", url);
    }
    assert.equal(argv().length, before, "curl never ran for an http:// non-loopback URL");
    assert.ok(!w.outputs.join("\n").includes(dev.key));
  } finally {
    release();
    w.server.close();
  }
});

test("heartbeats keep a long run alive past its lease; key revocation and server-side expiry stop it", { skip: SKIP }, async () => {
  const w = await world({ env: { RUNNER_LEASE_MS: "1500" } });
  try {
    await w.api("POST", "/accounts", { provider_id: "ssh", name: "box", max_concurrency: 3, cost_cap_cents: 1000, config: { host: "box", workdir: w.remoteDir }, repo_allowlist: ["github.com/acme/*"] });
    const dev = await w.device("hb");
    await w.bind(dev.device.id);
    assert.equal((await w.cli(["login", "--url", w.base], dev.key + "\n")).code, 0);
    assert.equal((await w.cli(["doctor", "--json"])).code, 0);
    const spent = async () => (await w.account("box")).spent_cents;

    // Heartbeats every 300 ms carry a 4 s command past its 1.5 s lease.
    const ok = await w.cli(["run", "--account", "box", "--estimated-cost-cents", "20", "--json", "--", "sh", "-c", "sleep 4; echo survived"], undefined, { AGENT_WS_HEARTBEAT_MS: "300" });
    assert.equal(ok.code, 0, ok.stderr);
    assert.deepEqual([pureJson(ok).state, pureJson(ok).output_tail.trim()], ["succeeded", "survived"]);
    assert.equal(await spent(), 20);

    let n = 0;
    const longRun = async (heartbeatMs: string) => {
      const pidfile = join(w.tmp, `hb-${++n}.pid`);
      const run = w.start(["run", "--account", "box", "--estimated-cost-cents", "20", "--json", "--", "sh", "-c", `echo $$ > ${pidfile}; exec sleep 30`], { AGENT_WS_HEARTBEAT_MS: heartbeatMs });
      await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8").trim(), "the ssh command to start");
      return { ...run, pid: Number(readFileSync(pidfile, "utf8")) };
    };

    // Server-side expiry: heartbeats too rare for the lease. The CLI's poll sees the task
    // failed (lease expired, charged its estimate) and stops the command.
    const ex = await longRun("600000");
    const oe = await ex.done;
    assert.equal(oe.code, 1, oe.stderr);
    const ee = JSON.parse(oe.stderr.trim().split("\n").at(-1)!);
    assert.equal(ee.code, "CONFLICT");
    assert.match(ee.error, /command stopped: the task is already failed \(lease expired after the command started/);
    await until(() => gone(ex.pid), "the expired command to be killed");
    assert.equal(await spent(), 40, "a started run that expired is charged its estimate once");

    // Device key revoked mid-run: the next heartbeat/poll gets 401 and the command is killed.
    const rv = await longRun("300");
    const at = Date.now();
    await w.api("POST", `/devices/${dev.device.id}/revoke`, {});
    const or = await rv.done;
    assert.equal(or.code, 1, or.stderr);
    const er = JSON.parse(or.stderr.trim().split("\n").at(-1)!);
    assert.equal(er.code, "UNAUTHORIZED");
    assert.match(er.error, /command stopped: the device key was rejected/);
    assert.ok(Date.now() - at < 5000, "stopped within a poll or two");
    await until(() => gone(rv.pid), "the command of a revoked device to be killed");
    assert.ok(!w.outputs.join("\n").includes(dev.key));
  } finally {
    w.server.close();
  }
});

test("local provider: heartbeats keep a run alive past its lease; expiry, Ctrl-C and success all clean up", { skip: SKIP }, async () => {
  // The 15 min lease scaled down to 1.5 s: a 4 s run outlives it ~2.7x, like a 40 min run would.
  const w = await world({ env: { RUNNER_LEASE_MS: "1500" } });
  try {
    await w.api("POST", "/accounts", { provider_id: "local", name: "here", max_concurrency: 3, repo_allowlist: ["github.com/acme/*"] });
    const dev = await w.device("local-hb");
    await w.bind(dev.device.id);
    assert.equal((await w.cli(["login", "--url", w.base], dev.key + "\n")).code, 0);
    assert.equal((await w.cli(["doctor", "--json"])).code, 0);
    const active = async () => (await w.api("GET", "/resources")).body.filter((r: any) => r.state !== "released").length;

    const ok = await w.cli(["run", "--account", "here", "--json", "--", "sh", "-c", "sleep 4; echo survived"], undefined, { AGENT_WS_HEARTBEAT_MS: "300" });
    assert.equal(ok.code, 0, ok.stderr);
    const t = pureJson(ok);
    assert.deepEqual([t.state, t.output_tail.trim(), t.cost_cents], ["succeeded", "survived", 0]);
    assert.ok(t.finished_at - t.started_at >= 4000, "it ran past the lease");
    assert.equal(await active(), 0, "slot released after success");

    let n = 0;
    const longRun = async (heartbeatMs: string) => {
      const pidfile = join(w.tmp, `local-${++n}.pid`);
      const run = w.start(["run", "--account", "here", "--json", "--", "sh", "-c", `echo $$ > ${pidfile}; exec sleep 30`], { AGENT_WS_HEARTBEAT_MS: heartbeatMs });
      await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8").trim(), "the local command to start");
      return { ...run, pid: Number(readFileSync(pidfile, "utf8")) };
    };

    // Lease expiry (heartbeats too rare): the server fails the task, the CLI stops and reaps
    // the command and exits non-zero with the server's state.
    const ex = await longRun("600000");
    const oe = await ex.done;
    assert.equal(oe.code, 1, oe.stderr);
    const ee = JSON.parse(oe.stderr.trim().split("\n").at(-1)!);
    assert.equal(ee.code, "CONFLICT");
    assert.match(ee.error, /command stopped: the task is already failed \(lease expired after the command started/);
    await until(() => gone(ex.pid), "the expired local command to be killed");
    assert.equal(await active(), 0);

    // Ctrl-C: the command's group is stopped and reaped, the task cancelled, exit 130.
    const ic = await longRun("300");
    ic.signal("SIGINT");
    const oi = await ic.done;
    assert.equal(oi.code, 130, oi.stderr);
    assert.ok(oi.ms < 5000, `exited ${oi.ms} ms after Ctrl-C`);
    assert.deepEqual([pureJson(oi).state, pureJson(oi).interrupted], ["cancelled", "Ctrl-C"]);
    await until(() => gone(ic.pid), "the interrupted local command to be killed");
    assert.equal(await active(), 0, "no lease left dangling");
    assert.ok(!existsSync(w.curlrcHonored), "~/.curlrc was ignored (curl -q)");
  } finally {
    w.server.close();
  }
});

test("supervision: bounded output tail, leftover children killed after the leader exits, SIGHUP like Ctrl-C", { skip: SKIP }, async () => {
  const w = await world();
  try {
    await w.api("POST", "/accounts", { provider_id: "local", name: "here", max_concurrency: 3, repo_allowlist: ["github.com/acme/*"] });
    await w.api("POST", "/accounts", { provider_id: "ssh", name: "box", max_concurrency: 3, config: { host: "box", workdir: w.remoteDir }, repo_allowlist: ["github.com/acme/*"] });
    const dev = await w.device("supervise");
    await w.bind(dev.device.id);
    assert.equal((await w.cli(["login", "--url", w.base], dev.key + "\n")).code, 0);
    assert.equal((await w.cli(["doctor", "--json"])).code, 0);
    const active = async () => (await w.api("GET", "/resources")).body.filter((r: any) => r.state !== "released").length;
    const stored = async (id: string) => (await w.api("GET", `/tasks/${id}`, undefined, dev.key)).body;

    // ~169 KB of output, several times OUTPUT_TAIL (64 KiB): only its last 64 KiB is kept.
    const full = Array.from({ length: 30000 }, (_, i) => `${i + 1}\n`).join("");
    const last = full.slice(-65536);
    assert.ok(full.length > 2 * 65536);
    for (const account of ["here", "box"]) {
      const j = await w.cli(["run", "--account", account, "--json", "--", "seq", "1", "30000"]);
      assert.equal(j.code, 0, j.stderr);
      const t = pureJson(j);
      assert.equal(t.output_tail, last, `${account}: the printed tail is exactly the last 64 KiB`);
      assert.equal((await stored(t.id)).output_tail, last, `${account}: the stored tail is exactly the last 64 KiB`);
      const plain = await w.cli(["run", "--account", account, "--", "seq", "1", "30000"]);
      assert.equal(plain.code, 0, plain.stderr);
      assert.equal(plain.stdout, full, `${account}: the live output still streams in full`);
    }

    // The leader exits 3 while a background child it started keeps the pipes open: the CLI
    // stops the leftover group and settles with the leader's exit code at once.
    for (const account of ["here", "box"]) {
      const pidfile = join(w.tmp, `leftover-${account}.pid`);
      const t0 = Date.now();
      const r = await w.cli(["run", "--account", account, "--json", "--", "sh", "-c", `sleep 300 & echo $! > ${pidfile}; echo leader done; exit 3`]);
      assert.equal(r.code, 3, r.stderr);
      assert.ok(Date.now() - t0 < 8000, `${account}: finished in ${Date.now() - t0} ms, not after the 300 s child`);
      const t = pureJson(r);
      assert.deepEqual([t.state, t.exit_code], ["failed", 3]);
      assert.match(t.output_tail, /leader done/);
      await until(() => gone(Number(readFileSync(pidfile, "utf8"))), `${account}: the leftover child to be killed`);
      assert.equal(await active(), 0);
    }

    // SIGHUP (terminal closed) does what Ctrl-C does: stop and reap the group, cancel, exit 130.
    const pidfile = join(w.tmp, "hup.pid");
    const hup = w.start(["run", "--account", "here", "--json", "--", "sh", "-c", `echo $$ > ${pidfile}; exec sleep 300`]);
    await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8").trim(), "the command to start");
    hup.signal("SIGHUP");
    const oh = await hup.done;
    assert.equal(oh.code, 130, oh.stderr);
    assert.ok(oh.ms < 5000, `exited ${oh.ms} ms after SIGHUP`);
    const th = pureJson(oh);
    assert.deepEqual([th.state, th.interrupted, th.cost_cents], ["cancelled", "SIGHUP", 0]);
    await until(() => gone(Number(readFileSync(pidfile, "utf8"))), "the hung-up command to be killed");
    assert.equal(await active(), 0);

    // A signal already ignored (nohup, trap '' HUP/INT/TERM) stays ignored: it does not
    // stop the run; it finishes and settles with the command's own exit code.
    const args = (tag: string) => ["run", "--account", "here", "--json", "--", "sh", "-c", `echo $$ > ${join(w.tmp, tag)}; sleep 2; echo finished-${tag}; exit 4`];
    const protectedRuns: [string, string, string[], NodeJS.Signals][] = [
      ["nohup", "nohup", [BIN, ...args("nohup.pid")], "SIGHUP"],
      ["trap", "sh", ["-c", `trap '' HUP; exec "$0" "$@"`, BIN, ...args("trap.pid")], "SIGHUP"],
      ["trapint", "sh", ["-c", `trap '' INT; exec "$0" "$@"`, BIN, ...args("trapint.pid")], "SIGINT"],
      ["trapterm", "sh", ["-c", `trap '' TERM; exec "$0" "$@"`, BIN, ...args("trapterm.pid")], "SIGTERM"],
    ];
    for (const [tag, cmd, argv, sig] of protectedRuns) {
      const p = spawn(cmd, argv, { cwd: w.repo, env: { ...process.env, ...w.env } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.stdin.end();
      const code = new Promise<number>((ok) => p.on("close", (c) => ok(c ?? -1)));
      await until(() => existsSync(join(w.tmp, `${tag}.pid`)), `${tag}: the command to start`);
      p.kill(sig); // e.g. SIGHUP: what the shell does to its jobs when the terminal closes
      assert.equal(await code, 4, `${tag}: ${stderr}`);
      const t = pureJson({ code: 4, stdout, stderr });
      assert.deepEqual([t.state, t.exit_code, t.interrupted], ["failed", 4, undefined], tag);
      assert.match(t.output_tail, new RegExp(`finished-${tag}\\.pid`));
      assert.equal(await active(), 0);
    }

    // A child that escaped the group (setsid) keeps printing after the leader exits: with
    // --json, stdout is still exactly one JSON document, the rest is on stderr, and the
    // stored tail is exactly what was printed (nothing is added after it was taken).
    const escaped = `perl -MPOSIX -e 'POSIX::setsid(); $|=1; for (1..40) { print "escaped $_\\n"; select(undef,undef,undef,0.1) }' & sleep 0.3; echo leader; exit 0`;
    const e = await w.cli(["run", "--account", "here", "--json", "--", "sh", "-c", escaped]);
    assert.equal(e.code, 0, e.stderr);
    assert.equal(e.stdout.trim().split("\n").length, 1, `one line on stdout:\n${e.stdout}`);
    const te = pureJson(e);
    assert.ok(e.stdout.startsWith("{") && e.stdout.endsWith("}\n"), "nothing printed around the document");
    assert.match(e.stderr, /escaped 1\n/);
    assert.match(te.output_tail, /leader\n/);
    assert.equal(te.output_tail, e.stderr, "the stored tail is exactly the output that was printed");
    assert.equal((await stored(te.id)).output_tail, te.output_tail);
    await sleep(1500); // the escaped child's later lines are dropped, not written anywhere
    assert.equal(await active(), 0);

    // Plain mode says when background processes were stopped; it says nothing otherwise.
    const bg = await w.cli(["run", "--account", "here", "--", "sh", "-c", "sleep 300 & echo hi"]);
    assert.equal(bg.code, 0, bg.stderr);
    assert.match(bg.stderr, /the background processes it left running were stopped/);
    const plain = await w.cli(["run", "--account", "here", "--", "echo", "hi"]);
    assert.doesNotMatch(plain.stderr, /background processes/);
  } finally {
    w.server.close();
  }
});

test("a failed run after /start: cancel without never_ran when started, never_ran only before; cost exactly once", { skip: SKIP }, async () => {
  const w = await world();
  // curl that misbehaves only for /start: "uncertain" = the server got it but the CLI sees a
  // timeout; "reject" = a 409 answer without reaching the server.
  const bin = join(w.tmp, "bin");
  mkdirSync(bin);
  const realCurl = execFileSync("sh", ["-c", "command -v curl"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh\nfor a; do last="$a"; done\ncase "$FAKE_START:$last" in\n  uncertain:*/start) "${realCurl}" "$@" >/dev/null 2>&1; echo "curl: (28) Operation timed out" >&2; exit 28;;\n  reject:*/start) printf '{"code":"CONFLICT","error":"task is cancelled"}\\n409'; exit 0;;\n  down:*/cancel) echo "curl: (7) Failed to connect" >&2; exit 7;;\nesac\nexec "${realCurl}" "$@"\n`,
  );
  chmodSync(join(bin, "curl"), 0o755);
  try {
    await w.api("POST", "/accounts", { provider_id: "ssh", name: "box", max_concurrency: 3, cost_cap_cents: 1000, config: { host: "box", workdir: w.remoteDir }, repo_allowlist: ["github.com/acme/*"] });
    const dev = await w.device("n3");
    await w.bind(dev.device.id);
    assert.equal((await w.cli(["login", "--url", w.base], dev.key + "\n")).code, 0);
    assert.equal((await w.cli(["doctor", "--json"])).code, 0);
    const spent = async () => (await w.account("box")).spent_cents;
    const go = (rid: string, extra: Record<string, string>) =>
      w.cli(["run", "--account", "box", "--estimated-cost-cents", "50", "--request-id", rid, "--json", "--", "echo", "hi"], undefined, { PATH: `${bin}:${process.env.PATH}`, ...extra });
    const task = async (rid: string) => (await w.api("GET", `/tasks?client_request_id=${rid}`)).body[0];

    // The ssh binary is missing: refused before /start, released uncharged.
    for (const [rid, missing] of [["req_n3_no_ssh", join(w.tmp, "no-such-ssh")], ["req_n3_no_ssh_on_path", "no-such-ssh-anywhere"]]) {
      const m = await go(rid, { AGENT_WS_SSH: missing });
      assert.equal(m.code, 1, m.stderr);
      assert.equal(JSON.parse(m.stderr.trim().split("\n").at(-1)!).code, "NOT_FOUND");
      assert.match(m.stderr, /not found or not executable; nothing was started or charged/);
      const tm = await task(rid);
      assert.deepEqual([tm.state, tm.cost_cents, tm.started_at], ["cancelled", null, null]);
    }
    assert.equal(await spent(), 0);

    // Start confirmed, then the spawn fails for a reason the check cannot see (the file is
    // there and executable, its interpreter is not): charged once, plain cancel.
    const broken = join(w.tmp, "broken-ssh");
    writeFileSync(broken, "#!/nonexistent/interpreter\n");
    chmodSync(broken, 0o755);
    const a = await go("req_n3_exec_fails", { AGENT_WS_SSH: broken });
    assert.equal(a.code, 1, a.stderr);
    const ta = await task("req_n3_exec_fails");
    assert.deepEqual([ta.state, ta.cost_cents, ta.started_at != null], ["cancelled", 50, true]);
    assert.match(ta.error, /after the command started: charged its estimate/);
    assert.equal(await spent(), 50);

    // Start recorded but its answer lost: never_ran is refused by the server, then a plain
    // cancel charges once.
    const b = await go("req_n3_start_lost", { FAKE_START: "uncertain" });
    assert.equal(b.code, 1, b.stderr);
    const tb = await task("req_n3_start_lost");
    assert.deepEqual([tb.state, tb.cost_cents, tb.started_at != null], ["cancelled", 50, true]);
    assert.equal(await spent(), 100);

    // Start rejected (never recorded): never_ran, uncharged.
    const c = await go("req_n3_start_rejected", { FAKE_START: "reject" });
    assert.equal(c.code, 1, c.stderr);
    const tc = await task("req_n3_start_rejected");
    assert.deepEqual([tc.state, tc.cost_cents, tc.started_at], ["cancelled", null, null]);
    assert.match(tc.error, /before start: the runner reported the command never ran/);
    assert.equal(await spent(), 100);
    assert.equal((await w.account("box")).reserved_cents, 0);

    // The spawn fails after the start and the API is unreachable for the cancel: --json says
    // so in the error document, machine-readably, and stdout stays empty.
    const broken2 = join(w.tmp, "broken-ssh-2");
    writeFileSync(broken2, "#!/nonexistent/interpreter\n");
    chmodSync(broken2, 0o755);
    const h = await go("req_n3_release_down", { AGENT_WS_SSH: broken2, FAKE_START: "down" });
    assert.equal(h.code, 1, h.stderr);
    assert.equal(h.stdout, "");
    const doc = JSON.parse(h.stderr.trim().split("\n").at(-1)!);
    const th = await task("req_n3_release_down");
    assert.deepEqual([doc.ok, doc.reservation_held, doc.task_id], [false, true, th.id]);
    assert.equal(th.state, "running", "the reservation is still held");
    assert.equal((await w.cli(["cancel", th.id, "--json"])).code, 0);
    assert.equal((await w.account("box")).reserved_cents, 0);
  } finally {
    w.server.close();
  }
});
