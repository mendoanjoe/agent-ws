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
// A Worker "secret" for one Boat account, and a stub for every outbound provider call:
// it answers 401 so that account lands in `error`. Nothing is sent over the network.
process.env.BOAT_KEY_UICHECK = "stub-value-not-a-key";
const outbound: string[] = [];
// Flipped late in the run to show a Reconnect that recovers (stub answers "ready").
let boatOk = false;
// Set to slow one Verify down, to check focus stays where the user moved it meanwhile.
let stubDelayMs = 0;
// Encrypts the Vers key pasted through the Add form; the stub plays Vers for that key only.
process.env.PROVIDER_KEY_ENCRYPTION_KEY = "ui-check-master-key-not-a-secret-0123456789";
const VERS_UI_KEY = "vers_ui_check_stub_key_9876";
const stub = (async (u: string | URL, init?: RequestInit) => {
  outbound.push(String(u));
  if (stubDelayMs) await sleep(stubDelayMs);
  const url = String(u);
  if (url.startsWith("https://api.vers.sh/") && (init?.headers as Record<string, string>)?.authorization === `Bearer ${VERS_UI_KEY}`) {
    if (url.includes("/whoami")) return Response.json({ org: { name: "acme-ui" }, user: { email: "owner@example.test" }, api_key: { label: "dashboard" } });
    if (url.includes("/computers?")) return Response.json({ computers: [{ computer_id: "c_ui", state: "running" }], next_cursor: null });
    if (url.includes("/usage")) return Response.json({ vm_count: 1, active_totals: { vm_count: 1, vcpus: 2, memory_mib: 2048 } });
    if (url.endsWith("/computers/c_ui")) return Response.json({ computer_id: "c_ui", state: "running" });
  }
  return boatOk ? Response.json({ sandbox: { state: "ready" } }) : Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
}) as typeof fetch;
const server = await serve(0, ":memory:", stub);
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

// ---- seed through the API ----
let cookie = "";
async function api(method: string, path: string, body?: unknown, key?: string) {
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : { cookie, origin: base };
  if (body !== undefined) headers["content-type"] = "application/json";
  const r = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie")!.split(";")[0];
  return r.json();
}
const OWNER = { email: "owner@example.test", password: "ui check long password" };
await api("POST", "/auth/bootstrap", { ...OWNER, bootstrap_token: "ui-bootstrap" });
const allow = ["github.com/acme/*"];
await api("POST", "/accounts", { provider_id: "local", name: "laptop", max_concurrency: 2, daily_job_limit: 100, repo_allowlist: allow });
// No Worker secrets are set here, so managed verify stops at "secret missing": no network.
for (const n of ["vers-work", "vers-personal", "vers-lab"])
  await api("POST", "/accounts", { provider_id: "vers", name: n, secret_ref: `VERS_KEY_${n.split("-")[1].toUpperCase()}`, cost_cap_cents: 2500, config: n === "vers-lab" ? {} : { computer_id: `c_${n.split("-")[1]}` }, repo_allowlist: allow });
await api("POST", "/accounts", { provider_id: "ssh", name: "buildbox-with-a-long-name", cost_cap_cents: 2000, config: { host: "buildbox.internal.example", workdir: "/srv/checkouts/web" }, repo_allowlist: ["github.com/acme/web"] });
await api("POST", "/accounts", { provider_id: "colab", name: "colab-research", config: { session: "gpu-t4" }, repo_allowlist: allow });
// Uncapped (spend unknown), then capped: spend stays unknown and runs are refused until the
// owner sets a baseline (recovered through the Edit form in the mobile pass).
const legacy = await api("POST", "/accounts", { provider_id: "ssh", name: "legacy-box", config: { host: "legacy.internal.example", workdir: "/srv/web" }, repo_allowlist: allow });
assert.equal(legacy.spent_cents, null);
assert.equal((await api("PATCH", `/accounts/${legacy.id}`, { cost_cap_cents: 500 })).spent_cents, null, "adding a cap never turns unknown into 0");
const dev = await api("POST", "/devices", { name: "work-laptop", scopes: ["read", "run", "doctor"] });
await api("POST", "/devices", { name: "ci-runner", scopes: ["read"] });
const accounts = await api("GET", "/accounts");
const byName = (n: string) => accounts.find((a: any) => a.name === n);
for (const n of ["laptop", "buildbox-with-a-long-name", "colab-research"]) await api("PATCH", `/accounts/${byName(n).id}`, { runner_device_id: dev.device.id });
await api("POST", `/accounts/${byName("laptop").id}/runner-check`, { ok: true, detail: "git repository at /Users/me/acme/web" }, dev.key);
await api("POST", `/accounts/${byName("buildbox-with-a-long-name").id}/runner-check`, { ok: true, detail: "ssh buildbox.internal.example works and /srv/checkouts/web exists" }, dev.key);
for (const a of accounts.filter((a: any) => a.provider_id === "vers")) await api("POST", `/accounts/${a.id}/verify`, {});
await api("PATCH", `/accounts/${byName("vers-personal").id}`, { enabled: false });
const boat = await api("POST", "/accounts", { provider_id: "boat", name: "boat-revoked", secret_ref: "BOAT_KEY_UICHECK", config: { sandbox_id: "bx_uicheck" }, repo_allowlist: allow });
assert.equal((await api("POST", `/accounts/${boat.id}/verify`, {})).status, "error");
assert.deepEqual(outbound, ["https://boat.dev/api/v1/sandboxes/bx_uicheck"], "only the stubbed read-only verify call");
const t1 = await api("POST", "/tasks", { repo: "github.com/acme/web", workspace: "fix-login", provider: "local", command: ["npm", "test", "--", "--grep", "login"] }, dev.key);
await api("POST", `/tasks/${t1.task.id}/result`, { exit_code: 0, output_tail: "  42 passing (3s)\n", cost_cents: 0 }, dev.key);
await api("POST", "/tasks", { repo: "github.com/acme/web", workspace: "refactor-api", provider: "local", command: ["cargo", "build"] }, dev.key);
// A running job on the capped ssh box holds a $1.50 cost bound.
// An account with task history and nothing running: Delete disables it (QA N6).
const retired = await api("POST", "/accounts", { provider_id: "ssh", name: "retired-box", runner_device_id: dev.device.id, config: { host: "retired.internal.example", workdir: "/srv/web" }, repo_allowlist: allow });
await api("POST", `/accounts/${retired.id}/runner-check`, { ok: true, detail: "checked" }, dev.key);
const old = await api("POST", "/tasks", { repo: "github.com/acme/web", workspace: "old-job", account: "retired-box", command: ["true"] }, dev.key);
await api("POST", `/tasks/${old.task.id}/result`, { exit_code: 0, output_tail: "", cost_cents: 0 }, dev.key);
const held = await api("POST", "/tasks", { repo: "github.com/acme/web", workspace: "e2e-suite", provider: "ssh", estimated_cost_cents: 150, command: ["make", "e2e"] }, dev.key);
assert.equal(held.task?.estimated_cost_cents, 150, JSON.stringify(held));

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
    // F1: a wrong password says so (generically), keeps the email, clears only the password.
    await evaluate(`(() => { const f = document.querySelector('#f'); f.email.value = ${JSON.stringify(OWNER.email)}; f.password.value = 'not the password'; f.requestSubmit(); })()`);
    await waitFor(`!!document.querySelector('[data-login-error]')`);
    assert.equal(await evaluate(`document.querySelector('[data-login-error]').innerText`), "Wrong email or password.");
    assert.equal(await evaluate(`document.querySelector('[data-login-error]').getAttribute('role')`), "alert");
    assert.equal(await evaluate(`document.querySelector('#f').email.value`), OWNER.email, "email kept");
    assert.equal(await evaluate(`document.querySelector('#f').password.value`), "", "password cleared");
    assert.equal(await evaluate(`document.activeElement?.name`), "password", "focus back in the password field");
    await shot("login-error");
    // Sign in through the real form.
    await evaluate(`(() => { const f = document.querySelector('#f'); f.password.value = ${JSON.stringify(OWNER.password)}; f.requestSubmit(); })()`);
    await waitFor(`!document.querySelector('#nav').hidden && !!document.querySelector('.provider')`);
    report.push(`${vp.name}/login-error: ok (generic alert, email kept, password cleared and focused)`);
    for (const v of VIEWS) {
      await evaluate(`location.hash = '#${v}'`);
      await waitFor(`document.querySelector('#nav a.active')?.hash === '#${v}' && !!document.querySelector('main h1')`);
      await sleep(150);
      await shot(v);
      const theadShown = await evaluate(`(() => { const t = document.querySelector('table.cards thead'); return t ? getComputedStyle(t).display !== 'none' : null })()`);
      if (theadShown !== null) assert.equal(theadShown, !vp.mobile, `${vp.name}/${v}: table header should be ${vp.mobile ? "hidden (card layout)" : "shown"}`);
      if (v === "resources") {
        const intro = await evaluate(`document.querySelector('main p.muted').innerText`);
        assert.match(intro, /a managed task's lease lasts 15 min\./, `${vp.name}/resources: managed lease text`);
        assert.doesNotMatch(intro, /hour/, `${vp.name}/resources: no stale 2-hour lease`);
        report.push(`${vp.name}/resources-lease-text: ok (managed lease 15 min)`);
      }
    }
    // One short line per provider card, no capability chips; readiness per account.
    await evaluate(`location.hash = '#accounts'`);
    await waitFor(`!!document.querySelector('[data-provider=vers] .blurb')`);
    const card = (id: string) => evaluate(`document.querySelector('[data-provider=${id}]').innerText`);
    assert.match(await card("vers"), /Paste an API key; it is checked with Vers and stored encrypted\. Paid: runs need --allow-paid\./);
    assert.match(await card("colab"), /signed in with Google/);
    assert.equal(await evaluate(`document.querySelectorAll('.provider .blurb').length`), 6, "exactly one line per provider, no Local card");
    assert.equal(await evaluate(`document.querySelectorAll('.tag, .reqs').length`), 0, "no capability chips or requirement lists");
    assert.equal(await evaluate(`!!document.querySelector('[data-provider=local], [data-account=laptop]')`), false, "no Local card (Local is made automatically)");
    const row = (n: string) => `document.querySelector('[data-account="${n}"]')`;
    const state = (n: string) => evaluate(`${row(n)}.dataset.readiness`);
    assert.equal(await state("buildbox-with-a-long-name"), "ready");
    assert.equal(await state("vers-personal"), "disabled");
    assert.equal(await state("boat-revoked"), "error");
    assert.match(await evaluate(`${row("boat-revoked")}.innerText`), /HTTP 401.*credentials rejected; reconnect with a new key/s);
    assert.equal(await evaluate(`${row("boat-revoked")}.querySelector('[data-verify]').innerText`), "Reconnect");
    assert.equal(await evaluate(`getComputedStyle(${row("boat-revoked")}.querySelector('.badge.error')).borderTopStyle`), "solid");
    // The row the eye lands on: screenshot the error account on its own.
    await evaluate(`${row("boat-revoked")}.scrollIntoView({ block: 'center' })`);
    await sleep(100);
    writeFileSync(join(OUT, `${vp.name}-account-error.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    assert.equal(await state("vers-work"), "needs_setup");
    assert.match(await evaluate(`${row("vers-work")}.innerText`), /VERS_KEY_WORK/, "says which secret is missing");
    assert.match(await evaluate(`${row("vers-lab")}.innerText`), /missing: computer_id/);
    assert.match(await evaluate(`${row("colab-research")}.innerText`), /not checked yet: run agent-ws doctor/);
    assert.match(await evaluate(`${row("colab-research")}.querySelector('details code').textContent`), /^CLOUDSDK_CONFIG=~\/\.agent-ws\/colab\/acc_\w+\/gcloud gcloud auth application-default login --scopes=openid,/);
    assert.equal(await evaluate(`${row("buildbox-with-a-long-name")}.querySelector('[data-cost]').innerText`), "$0.00 spent · $1.50 reserved · cap $20.00", "a capped account counts spend from $0");
    assert.equal(await evaluate(`${row("colab-research")}.querySelector('[data-cost]').innerText`), "unknown spent · $0.00 reserved · cap none", "uncapped paid spend is unknown, not $0");
    assert.equal(await evaluate(`${row("vers-work")}.querySelector('[data-cost]').innerText`), "$0.00 spent · $0.00 reserved · cap $25.00");
    report.push(`${vp.name}/accounts: one line per provider, readiness (ready/needs_setup/disabled/error), reserved vs cap: ok`);
    assert.match(await evaluate(`${row("buildbox-with-a-long-name")}.innerText`), /runner device: work-laptop/);

    // F3 + F5: Reconnect feedback survives the re-render, and focus returns to the button.
    const boatId = await evaluate(`${row("boat-revoked")}.dataset.row`);
    await evaluate(`document.querySelector('[data-focus-key="verify:${boatId}"]').click()`);
    await waitFor(`[...document.querySelectorAll('#flash .flash')].some((f) => f.innerText.startsWith('boat-revoked: error'))`);
    await sleep(400);
    assert.ok(await evaluate(`[...document.querySelectorAll('#flash .flash')].some((f) => f.innerText.startsWith('boat-revoked: error') && f.getAttribute('role') === 'status')`), "the verify result is still shown after the view re-rendered");
    assert.equal(await evaluate(`document.activeElement?.dataset.focusKey`), `verify:${boatId}`, "focus back on Reconnect");
    // QA: a slow Verify does not pull focus back once the user has moved on (here: to Edit).
    stubDelayMs = 600;
    await evaluate(`document.querySelector('[data-focus-key="verify:${boatId}"]').click()`);
    await evaluate(`document.querySelector('[data-focus-key="edit:${boatId}"]').focus()`);
    await sleep(stubDelayMs + 800); // the Verify answers, then the view re-renders
    stubDelayMs = 0;
    assert.equal(await evaluate(`document.activeElement?.dataset.focusKey`), `edit:${boatId}`, "focus stays where the user moved it during a slow Verify");
    // Disable/Enable: focus stays on the (relabelled) toggle.
    const versId = await evaluate(`${row("vers-work")}.dataset.row`);
    await evaluate(`document.querySelector('[data-focus-key="toggle:${versId}"]').click()`);
    await waitFor(`${row("vers-work")}?.dataset.readiness === 'disabled'`);
    await sleep(100);
    assert.equal(await evaluate(`document.activeElement?.dataset.focusKey`), `toggle:${versId}`, "focus back on the toggle after Disable");
    await evaluate(`document.querySelector('[data-focus-key="toggle:${versId}"]').click()`);
    await waitFor(`${row("vers-work")}?.dataset.readiness !== 'disabled'`);
    await sleep(100);
    assert.equal(await evaluate(`document.activeElement?.dataset.focusKey`), `toggle:${versId}`, "focus back on the toggle after Enable");
    report.push(`${vp.name}/accounts: verify feedback persists after re-render, focus restored after Verify and Disable/Enable: ok`);

    // F2: a cap with unknown spend is flagged; the Edit form offers an explicit baseline.
    assert.match(await evaluate(`${row("legacy-box")}.querySelector('[data-spend-unknown]')?.innerText ?? ''`), /every run is refused \(COST_UNKNOWN\)/);
    if (vp.name === "mobile") {
      const legacyId = await evaluate(`${row("legacy-box")}.dataset.row`);
      await evaluate(`document.querySelector('[data-edit="${legacyId}"]').click()`);
      await waitFor(`document.querySelector('#modal').open && !!document.querySelector('[data-spend-baseline]')`);
      assert.match(await evaluate(`document.querySelector('[data-spend-baseline]').innerText`), /cap is set but spend is unknown/);
      writeFileSync(join(OUT, `${vp.name}-spend-baseline.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
      // Without the confirmation nothing is saved.
      await evaluate(`(() => { const f = document.querySelector('#acc'); f.spent_baseline.value = '120'; f.requestSubmit(); })()`);
      await waitFor(`!!document.querySelector('#acc .err')`);
      assert.match(await evaluate(`document.querySelector('#acc .err').innerText`), /Tick the confirmation/);
      assert.equal((await api("GET", "/accounts")).find((a: any) => a.id === legacyId).spent_cents, null, "unconfirmed: still unknown");
      await evaluate(`(() => { const f = document.querySelector('#acc'); f.confirm_baseline.checked = true; f.requestSubmit(); })()`);
      await waitFor(`!document.querySelector('#modal').open`);
      await waitFor(`!!${row("legacy-box")} && !${row("legacy-box")}.querySelector('[data-spend-unknown]')`);
      assert.match(await evaluate(`${row("legacy-box")}.querySelector('[data-cost]').innerText`), /^\$1\.20 spent/);
      report.push(`${vp.name}/accounts: cap with unknown spend flagged; explicit confirmed baseline recovers it: ok`);
      // F3, recovery: a Reconnect that succeeds also keeps its message after the re-render.
      boatOk = true;
      await evaluate(`document.querySelector('[data-focus-key="verify:${boatId}"]').click()`);
      await waitFor(`${row("boat-revoked")}?.dataset.readiness === 'ready'`);
      await sleep(400);
      assert.ok(await evaluate(`[...document.querySelectorAll('#flash .flash.ok')].some((f) => f.innerText.startsWith('boat-revoked: ready'))`), "the recovery message stays visible");
      assert.equal(await evaluate(`document.activeElement?.dataset.focusKey`), `verify:${boatId}`);
      writeFileSync(join(OUT, `${vp.name}-reconnect-ok.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
      report.push(`${vp.name}/accounts: Reconnect recovery message persists, focus restored: ok`);
    }

    // QA N1 + N2: Edit → Save of a safe field keeps a verified ssh account ready (no doctor
    // needed), and focus returns to that row's Edit button.
    const bbId = await evaluate(`${row("buildbox-with-a-long-name")}.dataset.row`);
    await evaluate(`document.querySelector('[data-focus-key="edit:${bbId}"]').click()`);
    await waitFor(`document.querySelector('#modal').open && !!document.querySelector('#acc')`);
    await evaluate(`(() => { const f = document.querySelector('#acc'); f.priority.value = '${vp.name === "mobile" ? 160 : 150}'; f.requestSubmit(); })()`);
    await waitFor(`!document.querySelector('#modal').open`);
    await waitFor(`document.activeElement?.dataset.focusKey === 'edit:${bbId}'`);
    assert.equal(await state("buildbox-with-a-long-name"), "ready", "a priority-only save keeps it verified");
    report.push(`${vp.name}/accounts: Edit → Save keeps a verified account ready; focus back on its Edit button: ok`);

    // QA: a form opened before another change is refused with a clear error, not saved over it.
    await evaluate(`document.querySelector('[data-focus-key="edit:${bbId}"]').click()`);
    await waitFor(`document.querySelector('#modal').open && !!document.querySelector('#acc')`);
    await api("PATCH", `/accounts/${bbId}`, { priority: 170 });
    // Submitted from the bottom of the form (scrolled to Save, as on a phone).
    await evaluate(`(() => { const f = document.querySelector('#acc'); f.priority.value = '180'; f.querySelector('button:not([type])').scrollIntoView({ block: 'end' }); f.requestSubmit(); })()`);
    await waitFor(`!!document.querySelector('#acc .err')`);
    assert.match(await evaluate(`document.querySelector('#acc .err').innerText`), /changed since the form was opened/);
    // QA M1: the error is focused and on screen, not left above the scrolled dialog.
    await waitFor(`document.activeElement === document.querySelector('#acc .err')`);
    assert.ok(
      await evaluate(`(() => { const r = document.querySelector('#acc .err').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`),
      `${vp.name}: the conflict error is in view`,
    );
    writeFileSync(join(OUT, `${vp.name}-stale-edit-conflict.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    assert.equal((await api("GET", "/accounts")).find((a: any) => a.id === bbId).priority, 170, "the other change stays");
    await evaluate(`document.querySelector('#cancel').click()`);
    await waitFor(`!document.querySelector('#modal').open`);
    // QA N4: the list re-rendered behind the dialog; Cancel still returns focus to the row's Edit.
    await waitFor(`document.activeElement?.dataset.focusKey === 'edit:${bbId}'`);
    // The list was refreshed behind the modal: Edit again opens at the current version and saves.
    await evaluate(`document.querySelector('[data-focus-key="edit:${bbId}"]').click()`);
    await waitFor(`document.querySelector('#modal').open && !!document.querySelector('#acc')`);
    assert.equal(await evaluate(`document.querySelector('#acc').priority.value`), "170");
    await evaluate(`(() => { const f = document.querySelector('#acc'); f.priority.value = '180'; f.requestSubmit(); })()`);
    await waitFor(`!document.querySelector('#modal').open`);
    assert.equal((await api("GET", "/accounts")).find((a: any) => a.id === bbId).priority, 180, "the second Edit saves");
    report.push(`${vp.name}/accounts: a stale Edit form is refused with a focused, visible conflict error; Cancel returns focus to Edit; Edit again saves: ok`);

    // QA N3 + N7: an action far below the fold still shows its feedback on screen, clear of the
    // sticky header; scrolled-to rows are not hidden under the header.
    const headerBottom = await evaluate(`document.querySelector('header').getBoundingClientRect().bottom`);
    assert.ok((await evaluate(`parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)`)) >= headerBottom, "scroll-padding-top covers the sticky header");
    await evaluate(`${row("vers-lab")}.querySelector('[data-verify]').scrollIntoView({ block: 'start' })`);
    await sleep(100);
    assert.ok((await evaluate(`${row("vers-lab")}.querySelector('[data-verify]').getBoundingClientRect().top`)) >= headerBottom, "the scrolled-to button is below the header");
    const scrolled = await evaluate(`window.scrollY`);
    await evaluate(`${row("vers-lab")}.querySelector('[data-verify]').click()`);
    await waitFor(`[...document.querySelectorAll('#flash .flash')].some((f) => f.innerText.startsWith('vers-lab: needs_setup'))`);
    await sleep(200);
    const box = await evaluate(`(() => { const r = [...document.querySelectorAll('#flash .flash')].find((f) => f.innerText.startsWith('vers-lab: needs_setup')).getBoundingClientRect(); return { top: r.top, bottom: r.bottom }; })()`);
    assert.ok(box.top >= headerBottom - 1 && box.bottom <= vp.height, `${vp.name}: feedback visible at scrollY ${scrolled}: ${JSON.stringify(box)}`);
    assert.equal(await evaluate(`document.querySelector('#flash').getAttribute('role')`), "status");
    writeFileSync(join(OUT, `${vp.name}-flash-below-fold.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    report.push(`${vp.name}/accounts: feedback visible for an action at scrollY ${scrolled}, rows clear of the sticky header: ok`);

    // QA N6: Delete of an account with history says it was disabled instead.
    await evaluate(`window.confirm = () => true`);
    const retiredId = await evaluate(`${row("retired-box")}.dataset.row`);
    await evaluate(`document.querySelector('[data-focus-key="del:${retiredId}"]').click()`);
    await waitFor(`[...document.querySelectorAll('#flash .flash')].some((f) => f.innerText === 'retired-box has task history, so it was disabled instead of deleted.')`);
    assert.equal(await state("retired-box"), "disabled");
    report.push(`${vp.name}/accounts: Delete with history says it disabled the account: ok`);
    // Honest money: unknown spend renders as "unknown", free provider as $0.00, reserved shown.
    await evaluate(`location.hash = '#usage'`);
    await waitFor(`document.querySelector('#nav a.active')?.hash === '#usage'`);
    await sleep(150);
    const text = await evaluate(`document.querySelector('main').innerText`);
    assert.match(text, /unknown/);
    assert.match(text, /\$0\.00/);
    assert.match(text, /Reserved/);
    assert.match(text, /A cap gates estimated upper bounds when a job is reserved\. It cannot limit or guarantee what a provider actually bills/);
    assert.match(text, /\$1\.50/);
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
    await waitFor(`!!document.querySelector('[data-device="phone-${vp.name}"]')`);
    assert.ok(await evaluate(`!document.querySelector('#modal #key') && !document.querySelector('#modal').innerHTML.includes('aws_')`), "Done: the key is gone from the DOM");
    // QA N4 + N5: focus back in the (emptied) device-name field.
    await waitFor(`document.activeElement?.name === 'name' && document.activeElement.closest('#f') !== null`);
    assert.equal(await evaluate(`document.querySelector('#f').name.value`), "", "device name cleared");
    report.push(`${vp.name}/device-key-modal: ok (fits viewport, key cleared on Done, new device listed, focus back on an empty name field)`);

    // F4: Escape also wipes the key from the DOM and lists the new device without a reload.
    await evaluate(`(() => { const f = document.querySelector('#f'); f.name.value = 'esc-${vp.name}'; f.doctor.checked = true; f.requestSubmit(); })()`);
    await waitFor(`document.querySelector('#modal').open && document.querySelector('#key').value.startsWith('aws_')`);
    const escKey = await evaluate(`document.querySelector('#key').value`);
    await evaluate(`document.querySelector('#key').focus()`);
    for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
    await waitFor(`!document.querySelector('#modal').open`);
    await waitFor(`!!document.querySelector('[data-device="esc-${vp.name}"]')`);
    assert.equal(await evaluate(`document.querySelector('#key')?.value ?? ''`), "", "no key value left after Escape");
    assert.ok(!(await evaluate(`document.documentElement.outerHTML`)).includes(escKey), "no plaintext key anywhere in the DOM");
    assert.match(await evaluate(`document.querySelector('[data-device="esc-${vp.name}"]').innerText`), /read, run, doctor/);
    await waitFor(`document.activeElement?.name === 'name' && document.activeElement.closest('#f') !== null`);
    assert.equal(await evaluate(`document.querySelector('#f').name.value`), "", "device name cleared");
    report.push(`${vp.name}/device-key-modal: Escape clears the key from the DOM and lists the device at once: ok`);

    // F5: after Revoke the button is gone; focus lands on the view heading, not <body>.
    await evaluate(`window.confirm = () => true`);
    const escId = await evaluate(`document.querySelector('[data-device="esc-${vp.name}"]').dataset.row`);
    await evaluate(`document.querySelector('[data-focus-key="revoke:${escId}"]').click()`);
    await waitFor(`!!document.querySelector('[data-device="esc-${vp.name}"] .badge.revoked')`);
    await sleep(100);
    assert.equal(await evaluate(`document.activeElement?.tagName`), "H1", "focus on the Devices heading after Revoke");
    report.push(`${vp.name}/devices: focus restored after Revoke: ok`);
    // Add-account modals: only Name and API key show; the rest is under a closed Advanced.
    await evaluate(`location.hash = '#accounts'`);
    const visibleFields = `[...document.querySelectorAll('#acc input:not([type=hidden]), #acc select, #acc textarea')].filter((e) => e.checkVisibility()).map((e) => e.name).join(',')`;
    for (const p of ["vers", "boat", "instabox", "freestyle"]) {
      await waitFor(`!!document.querySelector('[data-add=${p}]')`);
      await evaluate(`document.querySelector('[data-add=${p}]').click()`);
      await waitFor(`document.querySelector('#modal').open && !!document.querySelector('#acc')`);
      assert.equal(await evaluate(visibleFields), "name,api_key", `${vp.name}/${p}: Name and API key only`);
      assert.equal(await evaluate(`document.querySelector('#acc details.advanced').open`), false);
      if (p === "vers") writeFileSync(join(OUT, `${vp.name}-add-vers-modal.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
      if (p !== "vers") {
        // Esc / Cancel: a typed key is gone from the page once the dialog closes.
        await evaluate(`(() => { document.querySelector('#acc').api_key.value = 'typed-then-cancelled-key'; document.querySelector('#modal').close(); })()`);
        assert.equal(await evaluate(`document.querySelector('#modal').innerHTML.trim() + [...document.querySelectorAll('input')].map((i) => i.value).join('')`).then((x: string) => x.includes("typed-then-cancelled-key")), false, `${vp.name}/${p}: key wiped on close`);
      }
    }
    // Vers: paste a key, nothing else; the Worker names it and picks the only computer.
    const versName = `acme-ui${vp.name === "mobile" ? "-m" : ""}`;
    await evaluate(`(() => { const f = document.querySelector('#acc'); f.name.value = '${vp.name === "mobile" ? versName : ""}'; f.api_key.value = '${VERS_UI_KEY}'; f.requestSubmit(); })()`);
    await waitFor(`!document.querySelector('#modal').open && !!${row(versName)}`);
    assert.equal(await state(versName), "ready");
    assert.equal(await evaluate(`document.querySelectorAll('#modal input[name=api_key]').length`), 0, "the pasted key's input is gone after Save");
    const versRow = await evaluate(`${row(versName)}.innerText`);
    assert.match(versRow, /org acme-ui · owner@example\.test · key "dashboard"/);
    assert.match(versRow, /API key …9876/);
    assert.match(versRow, /computer_id: c_ui/);
    assert.ok(!versRow.includes(VERS_UI_KEY) && !(await evaluate(`document.body.innerHTML`)).includes(VERS_UI_KEY), "the key is never shown");
    assert.ok(!JSON.stringify(await api("GET", "/accounts")).includes(VERS_UI_KEY), "nor returned by the API");
    report.push(`${vp.name}/add-vers: key only → named from Vers, computer picked, ready, key never shown: ok`);
    // Colab: a name, then the one Google sign-in command for the device.
    await evaluate(`document.querySelector('[data-add=colab]').click()`);
    await waitFor(`document.querySelector('#modal').open && !!document.querySelector('#acc')`);
    assert.equal(await evaluate(visibleFields), "name", `${vp.name}/colab: Name only`);
    await evaluate(`(() => { const f = document.querySelector('#acc'); f.name.value = 'colab-${vp.name}'; f.requestSubmit(); })()`);
    await waitFor(`!!document.querySelector('[data-colab-login]')`);
    assert.match(await evaluate(`document.querySelector('[data-colab-login]').innerText`), /^CLOUDSDK_CONFIG=~\/\.agent-ws\/colab\/acc_\w+\/gcloud gcloud auth application-default login --scopes=/);
    writeFileSync(join(OUT, `${vp.name}-add-colab-signin.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    await evaluate(`document.querySelector('#cancel').click()`);
    await waitFor(`!document.querySelector('#modal').open`);
    // SSH keeps host and directory up front (no API to read them from).
    await evaluate(`document.querySelector('[data-add=ssh]').click()`);
    await waitFor(`document.querySelector('#modal').open && !!document.querySelector('#acc')`);
    assert.equal(await evaluate(visibleFields), "name,cfg.host,cfg.workdir", `${vp.name}/ssh: Name, host, directory`);
    const { data: d2 } = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, `${vp.name}-add-account-modal.png`), Buffer.from(d2, "base64"));
    report.push(`${vp.name}/add-account-modals: keyed = Name + API key, Colab = Name then sign-in command, SSH = Name + host + dir: ok`);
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
