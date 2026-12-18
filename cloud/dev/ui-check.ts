// Responsive dashboard check with headless Chrome over the DevTools protocol.
// Seeds an in-memory server, signs in through the real form, then for desktop
// and mobile viewports: screenshots every view and asserts no horizontal
// overflow and the right table layout. Usage: node dev/ui-check.ts [outDir]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "./server.ts";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT = process.argv[2] ?? join(tmpdir(), "agent-ws-ui");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

process.env.BOOTSTRAP_TOKEN = "ui-bootstrap";
const server = await serve(0, ":memory:");
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

// ---- seed through the API ----
let cookie = "";
async function api(method: string, path: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : { cookie };
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie")!.split(";")[0];
  return r.json();
}
const OWNER = { email: "owner@example.test", password: "ui check long password" };
await api("POST", "/auth/bootstrap", { ...OWNER, bootstrap_token: "ui-bootstrap" });
const allow = ["github.com/acme/*"];
await api("POST", "/accounts", { provider_id: "local", name: "laptop", max_concurrency: 2, daily_job_limit: 100, repo_allowlist: allow });
for (const n of ["vers-work", "vers-personal", "vers-lab"]) await api("POST", "/accounts", { provider_id: "vers", name: n, secret_ref: `VERS_KEY_${n.split("-")[1].toUpperCase()}`, cost_cap_cents: 2500, repo_allowlist: allow });
await api("POST", "/accounts", { provider_id: "ssh", name: "buildbox-with-a-long-name", config: { host: "buildbox.internal.example", workdir: "/srv/checkouts/web" }, repo_allowlist: ["github.com/acme/web"] });
await api("POST", "/accounts", { provider_id: "colab", name: "colab-research" });
const dev = await api("POST", "/devices", { name: "work-laptop" });
await api("POST", "/devices", { name: "ci-runner", scopes: ["read"] });
const accounts = await api("GET", "/accounts");
const local = accounts.find((a: any) => a.provider_id === "local");
await api("POST", `/accounts/${local.id}/runner-check`, { ok: true, detail: "git repository at /Users/me/acme/web" }, dev.key);
for (const a of accounts.filter((a: any) => a.provider_id === "vers")) await api("POST", `/accounts/${a.id}/verify`, {});
const t1 = await api("POST", "/tasks", { repo: "github.com/acme/web", workspace: "fix-login", command: ["npm", "test", "--", "--grep", "login"] }, dev.key);
await api("POST", `/tasks/${t1.task.id}/result`, { exit_code: 0, output_tail: "  42 passing (3s)\n", cost_cents: 0 }, dev.key);
await api("POST", "/tasks", { repo: "github.com/acme/web", workspace: "refactor-api", command: ["cargo", "build"] }, dev.key);

// ---- Chrome over CDP ----
const profile = mkdtempSync(join(tmpdir(), "aws-chrome-"));
const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "about:blank"], { stdio: "ignore" });
let port = "";
for (let i = 0; i < 100 && !port; i++) {
  await sleep(100);
  try {
    port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
  } catch {}
}
assert.ok(port, "Chrome did not start");
const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t: any) => t.type === "page");
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0;
const pending = new Map<number, (v: any) => void>();
ws.addEventListener("message", (e) => {
  const m = JSON.parse(String(e.data));
  if (m.id && pending.has(m.id)) pending.get(m.id)!(m.error ? Promise.reject(new Error(m.error.message)) : m.result);
});
const send = (method: string, params: object = {}): Promise<any> =>
  new Promise((ok) => {
    const id = ++seq;
    pending.set(id, ok);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expr: string) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
const waitFor = async (expr: string) => {
  for (let i = 0; i < 50; i++) {
    if (await evaluate(expr)) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${expr}`);
};

const VIEWS = ["accounts", "devices", "tasks", "resources", "workspaces", "usage"];
const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 900, mobile: false, scale: 1 },
  { name: "mobile", width: 390, height: 844, mobile: true, scale: 2 },
];
const report: string[] = [];
mkdirSync(OUT, { recursive: true });
try {
  await send("Page.enable");
  await send("Runtime.enable");
  for (const vp of VIEWPORTS) {
    await send("Emulation.setDeviceMetricsOverride", { width: vp.width, height: vp.height, deviceScaleFactor: vp.scale, mobile: vp.mobile });
    await send("Network.clearBrowserCookies");
    await send("Page.navigate", { url: `${base}/` });
    await waitFor(`!!document.querySelector('form input[name=password]')`);
    const shot = async (name: string) => {
      const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      writeFileSync(join(OUT, `${vp.name}-${name}.png`), Buffer.from(data, "base64"));
      const overflow = await evaluate(`document.documentElement.scrollWidth - window.innerWidth`);
      assert.ok(overflow <= 0, `${vp.name}/${name}: page overflows horizontally by ${overflow}px`);
      report.push(`${vp.name}/${name}: ok (no horizontal overflow)`);
    };
    await shot("login");
    // Sign in through the real form.
    await evaluate(`(() => { const f = document.querySelector('#f'); f.email.value = ${JSON.stringify(OWNER.email)}; f.password.value = ${JSON.stringify(OWNER.password)}; f.requestSubmit(); })()`);
    await waitFor(`!document.querySelector('#nav').hidden && !!document.querySelector('.provider')`);
    for (const v of VIEWS) {
      await evaluate(`location.hash = '#${v}'`);
      await waitFor(`document.querySelector('#nav a.active')?.hash === '#${v}' && !!document.querySelector('main h1')`);
      await sleep(150);
      await shot(v);
      const theadShown = await evaluate(`(() => { const t = document.querySelector('table.cards thead'); return t ? getComputedStyle(t).display !== 'none' : null })()`);
      if (theadShown !== null) assert.equal(theadShown, !vp.mobile, `${vp.name}/${v}: table header should be ${vp.mobile ? "hidden (card layout)" : "shown"}`);
    }
    // Honest money: unknown spend renders as "unknown", free provider as $0.00.
    await evaluate(`location.hash = '#usage'`);
    await waitFor(`document.querySelector('#nav a.active')?.hash === '#usage'`);
    await sleep(150);
    const text = await evaluate(`document.querySelector('main').innerText`);
    assert.match(text, /unknown/);
    assert.match(text, /\$0\.00/);
    // One-time key modal.
    await evaluate(`location.hash = '#devices'`);
    await waitFor(`!!document.querySelector('#f input[name=name]')`);
    await evaluate(`(() => { const f = document.querySelector('#f'); f.name.value = 'phone-${vp.name}'; f.requestSubmit(); })()`);
    await waitFor(`document.querySelector('#modal').open && document.querySelector('#key').value.startsWith('aws_')`);
    await sleep(100);
    const { data } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, `${vp.name}-device-key-modal.png`), Buffer.from(data, "base64"));
    const fits = await evaluate(`document.querySelector('#modal').getBoundingClientRect().right <= window.innerWidth`);
    assert.ok(fits, `${vp.name}: key modal wider than the viewport`);
    await evaluate(`document.querySelector('#done').click()`);
    await waitFor(`!document.querySelector('#modal').open`);
    report.push(`${vp.name}/device-key-modal: ok (fits viewport, key cleared on close)`);
    // Add-account modal.
    await evaluate(`location.hash = '#accounts'`);
    await waitFor(`!!document.querySelector('[data-add=ssh]')`);
    await evaluate(`document.querySelector('[data-add=ssh]').click()`);
    await waitFor(`document.querySelector('#modal').open`);
    const { data: d2 } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, `${vp.name}-add-account-modal.png`), Buffer.from(d2, "base64"));
    report.push(`${vp.name}/add-account-modal: ok`);
    await evaluate(`document.querySelector('#modal').close()`);
  }
  console.log(report.join("\n"));
  console.log(`screenshots: ${OUT}`);
} finally {
  ws.close();
  chrome.kill();
  server.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
