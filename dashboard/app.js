// agent-ws cloud dashboard. Plain ES module, no build step.
// Types: see contracts/v1/api.ts.

const $ = (s) => document.querySelector(s);
const main = $("#main");
const modal = $("#modal");

/** Escapes interpolated values; nest with raw() for trusted markup. */
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const RAW = Symbol("raw");
const raw = (s) => ({ [RAW]: s });
const h = (strs, ...vals) => raw(strs.reduce((o, s, i) => o + s + (i < vals.length ? fmt(vals[i]) : ""), ""));
const fmt = (v) => (Array.isArray(v) ? v.map(fmt).join("") : v?.[RAW] ?? esc(v));
const render = (el, tpl) => (el.innerHTML = tpl[RAW]);

async function api(method, path, body) {
  const res = await fetch(`/api/v1${path}`, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { code: data.code, status: res.status });
  return data;
}

const money = (c) => (c == null ? h`<span class="unknown" title="The provider does not report this">unknown</span>` : `$${(c / 100).toFixed(2)}`);
const when = (t) => (t ? new Date(t).toLocaleString() : "—");
const badge = (s) => h`<span class="badge ${s}">${s.replace("_", " ")}</span>`;

// The sticky header's height, for the sticky #flash and scroll-padding-top (style.css).
const header = document.querySelector("header");
new ResizeObserver(() => document.documentElement.style.setProperty("--header-h", `${header.offsetHeight}px`)).observe(header);

/** Feedback in #flash, outside #main, so it survives the re-render after an action. */
function flash(msg, kind = "error") {
  const el = document.createElement("div");
  el.className = `flash ${kind}`;
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  el.textContent = msg;
  $("#flash").prepend(el);
  // Sticky over the content: keep only the newest two.
  while ($("#flash").children.length > 2) $("#flash").lastElementChild.remove();
  setTimeout(() => el.remove(), 8000);
}

/** After a re-render: focus the same control again, else its row's first control, else the view heading. */
function restoreFocus(key) {
  const row = key.split(":")[1] ?? "";
  const el =
    main.querySelector(`[data-focus-key="${CSS.escape(key)}"]`) ??
    main.querySelector(`[data-row="${CSS.escape(row)}"] button`) ??
    main.querySelector("h1");
  if (!el) return;
  if (el.tagName === "H1") el.tabIndex = -1;
  el.focus();
}

/** Runs an action, shows its error, re-renders the current view, puts focus back. */
const act = (fn) => async (e) => {
  e?.preventDefault?.();
  const focusKey = e?.currentTarget?.dataset?.focusKey; // read now: currentTarget is gone after an await
  const before = document.activeElement;
  // Where focus goes after the re-render: back to the trigger, unless the user moved it
  // while a slow action ran; then it stays there (re-found by its key if inside #main).
  const target = () => {
    const at = document.activeElement;
    if (!at || at === before || at === document.body) return focusKey;
    return main.contains(at) ? at.dataset.focusKey : undefined;
  };
  let key = null;
  try {
    await fn(e);
    key = target();
    await route();
  } catch (err) {
    if (key === null) key = target();
    if (err.status === 401) return route();
    flash(err.message);
  }
  if (key) restoreFocus(key);
};

function form(el) {
  return Object.fromEntries(new FormData(el).entries());
}

// ---------- sign-in ----------

async function authView() {
  const st = await api("GET", "/auth/state");
  $("#nav").hidden = true;
  if (!st.initialized) {
    render(main, h`<section class="auth card">
      <h1>Create the owner</h1>
      ${st.bootstrap_enabled
        ? h`<p>One-time setup. Paste the bootstrap token from Studio Vault (<code>sv get BOOTSTRAP_TOKEN</code>). There is no public signup.</p>
          <form id="f"><label>Email <input name="email" type="email" required autocomplete="username"></label>
          <label>Password (12+ characters) <input name="password" type="password" minlength="12" required autocomplete="new-password"></label>
          <label>Bootstrap token <input name="bootstrap_token" type="password" required autocomplete="off"></label>
          <button>Create owner</button></form>`
        : h`<p>Bootstrap is disabled. Set the <code>BOOTSTRAP_TOKEN</code> Worker secret (<code>sv gen BOOTSTRAP_TOKEN -e production</code>, then <code>sv push cf -e production</code>) and reload.</p>`}
    </section>`);
    $("#f")?.addEventListener("submit", act(async (e) => api("POST", "/auth/bootstrap", form(e.target))));
    return;
  }
  render(main, h`<section class="auth card">
    <h1>Sign in</h1>
    <form id="f"><label>Email <input name="email" type="email" required autocomplete="username"></label>
    <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
    <button>Sign in</button></form></section>`);
  // Not act(): a 401 here is a wrong password, not an expired session, so the form stays
  // (email kept), says so, and only the password is cleared.
  $("#f").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api("POST", "/auth/login", form(f));
      await route();
    } catch (err) {
      f.querySelector(".err")?.remove();
      // Generic on purpose: never says whether the email or the password was wrong.
      const msg = err.status === 429 ? "Too many failed sign-ins. Try again in 15 minutes." : err.status === 401 ? "Wrong email or password." : err.message;
      f.insertAdjacentHTML("afterbegin", `<p class="err" role="alert" data-login-error>${esc(msg)}</p>`);
      f.password.value = "";
      f.password.focus();
    }
  });
}

// ---------- providers & accounts ----------

/** A provider's secret_ref prefix, as the API requires it (VERS_ for vers). */
const secretPrefix = (id) => id.toUpperCase().replace(/[^A-Z0-9]/g, "_") + "_";

function accountForm(m, a = {}, devices = []) {
  const cfg = a.config ?? {};
  const p = secretPrefix(m.id);
  const active = devices.filter((d) => !d.revoked_at);
  return h`<form id="acc" class="grid">
    <input type="hidden" name="provider_id" value="${m.id}">
    <label>Name <input name="name" required maxlength="60" value="${a.name ?? ""}" placeholder="${m.id}-work"></label>
    <label>Priority (lower first) <input name="priority" type="number" min="0" value="${a.priority ?? 100}"></label>
    ${m.needs_secret ? h`<label>Secret name <input name="secret_ref" pattern="${p}[A-Z0-9_]{1,${64 - p.length}}" title="Starts with ${p}; uppercase letters, digits and _" value="${a.secret_ref ?? ""}" placeholder="${p}KEY_WORK">
      <small>Must start with <code>${p}</code> (A-Z, 0-9, _), e.g. <code>${p}KEY_WORK</code>. The Worker secret's name, never the key. Set it with <code>sv set NAME -e production && sv push cf -e production</code>.</small></label>` : ""}
    ${m.runner === "local" ? h`<label>Runner device <select name="runner_device_id">
        <option value="">none (only the owner can mark it checked)</option>
        ${active.map((d) => h`<option value="${d.id}" ${d.id === a.runner_device_id ? "selected" : ""}>${d.name} (${d.scopes.join(", ")})</option>`)}</select>
      <small>The one device whose <code>agent-ws doctor</code> may report this account's readiness. Its key needs the <code>doctor</code> scope.</small></label>` : ""}
    ${m.config_fields.map((f) => h`<label>${f.label} <input name="cfg.${f.key}" ${f.required ? "required" : ""} value="${cfg[f.key] ?? ""}"></label>`)}
    <label>Max concurrent jobs <input name="max_concurrency" type="number" min="1" max="100" value="${a.max_concurrency ?? 1}"></label>
    <label>Daily job limit <input name="daily_job_limit" type="number" min="1" value="${a.daily_job_limit ?? ""}" placeholder="none"></label>
    <label>Cost cap (cents) <input name="cost_cap_cents" type="number" min="0" value="${a.cost_cap_cents ?? ""}" placeholder="none"></label>
    ${a.id ? h`<fieldset class="wide" data-spend-baseline><legend>Tracked spend: ${money(a.spent_cents)}</legend>
      ${a.cost_cap_cents != null && a.spent_cents == null ? h`<p class="warn">The cap is set but spend is unknown, so every run is refused (COST_UNKNOWN). Set a baseline to start tracking.</p>` : ""}
      <label>New baseline (cents) <input name="spent_baseline" type="number" min="0" placeholder="leave empty to keep"></label>
      <label class="check"><input type="checkbox" name="confirm_baseline"> I confirm this replaces the tracked spend (e.g. what the provider shows as spent this period)</label>
    </fieldset>` : ""}
    <label class="wide">Repo allowlist, one per line (empty allows nothing)
      <textarea name="repo_allowlist" rows="3" placeholder="github.com/acme/web&#10;github.com/acme/*">${(a.repo_allowlist ?? []).join("\n")}</textarea></label>
    <div class="wide row"><button>${a.id ? "Save" : "Add account"}</button><button type="button" class="secondary" id="cancel">Cancel</button></div>
  </form>`;
}

function readAccountForm(el, a = {}) {
  const f = form(el);
  const num = (k) => (f[k] === "" || f[k] == null ? null : Number(f[k]));
  const out = {
    name: f.name,
    priority: num("priority"),
    max_concurrency: num("max_concurrency"),
    daily_job_limit: num("daily_job_limit"),
    cost_cap_cents: num("cost_cap_cents"),
    repo_allowlist: f.repo_allowlist.split(/[\s,]+/).filter(Boolean),
    config: Object.fromEntries(Object.entries(f).filter(([k, v]) => k.startsWith("cfg.") && v).map(([k, v]) => [k.slice(4), v])),
  };
  // The version this form was opened at: the API refuses the save (409) if the account changed since.
  if (a.id) out.settings_version = a.settings_version;
  if ("secret_ref" in f) out.secret_ref = f.secret_ref || null;
  // Sent only when changed: a new runner device resets the account's verification.
  if ("runner_device_id" in f && (f.runner_device_id || null) !== (a.runner_device_id ?? null)) out.runner_device_id = f.runner_device_id || null;
  // Spend is never zeroed on its own (unknown stays unknown); a baseline is an explicit, confirmed act.
  if (f.spent_baseline) {
    if (!f.confirm_baseline) throw new Error("Tick the confirmation to replace the tracked spend.");
    out.spent_cents = Number(f.spent_baseline);
  }
  return out;
}

/** `opener`: focus key of the control that opened it (a row's Edit); focus returns there after Save's re-render. */
function openModal(tpl, onSubmit, opener = document.activeElement?.dataset?.focusKey) {
  render(modal, tpl);
  modal.showModal();
  // The opener may have been re-rendered while open (a 409 refreshes the list): find it again.
  modal.querySelector("#cancel")?.addEventListener("click", () => {
    modal.close();
    const at = document.activeElement;
    if (opener && (!at || at === document.body || modal.contains(at))) restoreFocus(opener);
  });
  modal.querySelector("form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await onSubmit(e.target);
      modal.close();
      await route();
      restoreFocus(opener ?? "");
    } catch (err) {
      modal.querySelector(".err")?.remove();
      e.target.insertAdjacentHTML("afterbegin", `<p class="err" role="alert" tabindex="-1">${esc(err.message)}</p>`);
      // On a small screen the dialog is scrolled to Save, so the error at the top is off screen.
      const shown = e.target.querySelector(".err");
      shown.focus();
      shown.scrollIntoView({ block: "nearest" });
      // Stale form: refresh the list behind it, so the next Edit opens at the current version.
      if (err.status === 409) await route().catch(() => {});
    }
  });
}

/** What an account of this provider needs before it can run anything. */
function requirements(m) {
  const target = m.config_fields.filter((f) => f.required);
  return h`<ul class="reqs" data-reqs="${m.id}">
    <li><strong>Runs:</strong> ${m.runner === "managed" ? "Worker calls the provider's HTTP API" : h`local runner: <code>agent-ws run</code> on your device`}</li>
    <li><strong>Target:</strong> ${target.length ? h`${target.map((f, i) => h`${i ? ", " : ""}<code>${f.key}</code>`)} (an existing one; agent-ws never creates it)` : "this device's repository"}</li>
    <li><strong>Needs:</strong> ${m.needs_secret ? h`Worker secret named by <em>Secret name</em> (<code>sv push cf</code>); the key never enters D1` : m.id === "colab" ? h`Colab CLI on the device; profile <code>~/.agent-ws/colab/&lt;account-id&gt;/</code>, token <code>…/gcloud/application_default_credentials.json</code>` : m.id === "ssh" ? h`<code>ssh -o BatchMode=yes</code> to the host from the device` : "git and agent-ws on the device"}</li>
    <li><strong>Cost:</strong> ${m.cost_model === "free" ? "no provider bill (counted as $0)" : m.paid ? h`paid: needs <code>--allow-paid</code>; with a cap, each run reserves <code>--estimated-cost-cents</code> (≥1) and is refused without it. The cap gates estimates, not what the provider actually bills` : h`not reported (spend <em>unknown</em>); with a cap, each run needs <code>--estimated-cost-cents</code>. The cap gates estimates, not actual charges`}</li>
  </ul>`;
}

/** ready / needs_setup / disabled / error, plus what is missing. */
function readiness(a, m) {
  const missing = m.config_fields.filter((f) => f.required && !a.config?.[f.key]).map((f) => f.key);
  if (m.needs_secret && !a.secret_ref) missing.push("secret name");
  if (m.runner === "local" && !a.runner_device_id && a.status !== "ready") missing.push("runner device (Edit)");
  const state = !a.enabled ? "disabled" : a.status === "error" ? "error" : a.status === "ready" && !missing.length ? "ready" : "needs_setup";
  const how = m.runner === "managed" ? "Verify" : "run agent-ws doctor on the device";
  const hint = state === "needs_setup" ? (missing.length ? `missing: ${missing.join(", ")}` : a.status === "unverified" ? `not checked yet: ${how}` : "") : "";
  return { state, hint };
}

/** Spent (or unknown) + reserved for running jobs, against the cap. */
const costLine = (a) =>
  h`<span data-cost>${money(a.spent_cents)} spent · ${money(a.reserved_cents ?? 0)} reserved · cap ${a.cost_cap_cents == null ? "none" : money(a.cost_cap_cents)}</span>
  ${a.cost_cap_cents != null && a.spent_cents == null ? h`<div class="detail warn" data-spend-unknown>Cap set but spend unknown: every run is refused (COST_UNKNOWN). Edit → set a spend baseline.</div>` : ""}`;

async function accountsView() {
  const [catalog, accounts, devices] = await Promise.all([api("GET", "/catalog"), api("GET", "/accounts"), api("GET", "/devices")]);
  const deviceName = (id) => devices.find((d) => d.id === id)?.name ?? id;
  render(main, h`<h1>Providers</h1>
    <p class="muted">Accounts are rows in D1: add or change them here without a redeploy. Paid accounts only run with <code>--allow-paid</code>.</p>
    ${catalog.map((m) => {
      const mine = accounts.filter((a) => a.provider_id === m.id);
      return h`<section class="card provider">
        <div class="row between"><h2>${m.name} <small class="muted">${m.id}</small></h2>
          <button data-add="${m.id}">Add account</button></div>
        <p class="tags">
          <span class="tag">${m.runner === "managed" ? "runs via provider API" : "runs on your device"}</span>
          <span class="tag ${m.paid ? "paid" : ""}">${m.paid ? "paid" : "no provider bill"}</span>
          <span class="tag">cost: ${m.cost_model}</span>
          ${Object.entries(m.capabilities).map(([k, v]) => h`<span class="tag ${v ? "yes" : "no"}">${k} ${v ? "✓" : "✗"}</span>`)}
        </p>
        ${requirements(m)}
        <details><summary>Setup${m.unverified.length ? " and unverified parts" : ""}</summary>
          <ol>${m.setup.map((s) => h`<li>${s}</li>`)}</ol>
          ${m.unverified.length ? h`<p class="warn">Not yet checked against a live account:</p><ul>${m.unverified.map((s) => h`<li>${s}</li>`)}</ul>` : ""}
          ${m.docs_url ? h`<p><a href="${m.docs_url}" target="_blank" rel="noopener">Provider docs</a></p>` : ""}
        </details>
        ${mine.length ? h`<table class="cards"><thead><tr><th>Account</th><th>Readiness</th><th>Prio</th><th>Limits</th><th>Cost</th><th>Repos</th><th></th></tr></thead><tbody>
          ${mine.map((a) => {
            const r = readiness(a, m);
            return h`<tr class="${a.enabled ? "" : "off"}" data-account="${a.name}" data-readiness="${r.state}" data-row="${a.id}">
            <td data-label="Account"><strong>${a.name}</strong>
              ${m.config_fields.filter((f) => a.config?.[f.key]).map((f) => h`<div class="detail">${f.key}: <code>${a.config[f.key]}</code></div>`)}
              ${m.runner === "local" ? h`<div class="detail">runner device: ${a.runner_device_id ? deviceName(a.runner_device_id) : "none"}</div>` : ""}
              ${m.id === "colab" ? h`<div class="detail">profile <code>~/.agent-ws/colab/${a.id}/</code></div>` : ""}</td>
            <td data-label="Readiness">${badge(r.state)}${r.hint ? h`<div class="detail warn">${r.hint}</div>` : ""}<div class="detail">${a.status_detail}</div></td>
            <td data-label="Priority">${a.priority}</td>
            <td data-label="Limits">${a.max_concurrency} at once · ${a.daily_job_limit ?? "∞"}/day</td>
            <td data-label="Cost">${costLine(a)}</td>
            <td data-label="Repos">${a.repo_allowlist.length ? a.repo_allowlist.join(", ") : h`<span class="warn">none allowed</span>`}</td>
            <td class="actions"><button data-verify="${a.id}" data-focus-key="verify:${a.id}">${a.status === "error" ? "Reconnect" : "Verify"}</button>
              <button class="secondary" data-toggle="${a.id}" data-on="${a.enabled ? 0 : 1}" data-focus-key="toggle:${a.id}">${a.enabled ? "Disable" : "Enable"}</button>
              <button class="secondary" data-edit="${a.id}" data-focus-key="edit:${a.id}">Edit</button>
              <button class="danger" data-del="${a.id}" data-focus-key="del:${a.id}">Delete</button></td></tr>`;
          })}
          </tbody></table>` : h`<p class="muted">No accounts yet.</p>`}
      </section>`;
    })}`);

  const byId = Object.fromEntries(accounts.map((a) => [a.id, a]));
  const manifest = (id) => catalog.find((m) => m.id === id);
  main.querySelectorAll("[data-add]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = manifest(b.dataset.add);
      openModal(h`<h2>Add ${m.name} account</h2>${accountForm(m, {}, devices)}`, (el) => api("POST", "/accounts", { provider_id: m.id, ...readAccountForm(el) }));
    }),
  );
  main.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => {
      const a = byId[b.dataset.edit];
      openModal(h`<h2>Edit ${a.name}</h2>${accountForm(manifest(a.provider_id), a, devices)}`, (el) => api("PATCH", `/accounts/${a.id}`, readAccountForm(el, a)), b.dataset.focusKey);
    }),
  );
  main.querySelectorAll("[data-verify]").forEach((b) =>
    b.addEventListener("click", act(async () => {
      const a = await api("POST", `/accounts/${b.dataset.verify}/verify`, {});
      if (!a.saved) flash(`${a.name}: not saved, its settings changed during the check; verify again`, "info");
      else flash(`${a.name}: ${a.status} — ${a.status_detail}`, a.status === "ready" ? "ok" : "info");
    })),
  );
  main.querySelectorAll("[data-toggle]").forEach((b) =>
    b.addEventListener("click", act(() => api("PATCH", `/accounts/${b.dataset.toggle}`, { enabled: b.dataset.on === "1" }))),
  );
  main.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", act(async () => {
      const a = byId[b.dataset.del];
      if (!confirm(`Delete ${a.name}? Accounts with task history are disabled instead.`)) return;
      const r = await api("DELETE", `/accounts/${a.id}`);
      flash(r.deleted ? `${a.name} deleted.` : `${a.name} has task history, so it was disabled instead of deleted.`, r.deleted ? "ok" : "info");
    })),
  );
}

// ---------- devices ----------

async function devicesView() {
  const devices = await api("GET", "/devices");
  render(main, h`<h1>Devices</h1>
    <section class="card"><h2>New device key</h2>
      <form id="f" class="row wrap"><label>Device name <input name="name" required maxlength="80" placeholder="work-laptop" data-focus-key="new-device"></label>
        <label class="check"><input type="checkbox" name="read" checked> read</label>
        <label class="check"><input type="checkbox" name="run" checked> run</label>
        <label class="check" title="May report agent-ws doctor checks for accounts that name this device as their runner device"><input type="checkbox" name="doctor"> doctor</label>
        <button>Create key</button></form>
      <p class="muted">The key is shown once. On the device: <code>agent-ws login --url ${location.origin}</code> and paste it.</p></section>
    <table class="cards"><thead><tr><th>Name</th><th>Key</th><th>Scopes</th><th>Created</th><th>Last used</th><th>State</th><th></th></tr></thead><tbody>
    ${devices.map((d) => h`<tr class="${d.revoked_at ? "off" : ""}" data-device="${d.name}" data-row="${d.id}"><td data-label="Name"><strong>${d.name}</strong></td><td data-label="Key"><code>${d.key_prefix}…</code></td>
      <td data-label="Scopes">${d.scopes.join(", ")}</td><td data-label="Created">${when(d.created_at)}</td><td data-label="Last used">${when(d.last_used_at)}</td>
      <td data-label="State">${d.revoked_at ? badge("revoked") : badge("active")}</td>
      <td class="actions">${d.revoked_at ? "" : h`<button class="danger" data-revoke="${d.id}" data-focus-key="revoke:${d.id}">Revoke</button>`}</td></tr>`)}
    </tbody></table>`);
  $("#f").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = form(e.target);
    try {
      const r = await api("POST", "/devices", { name: f.name, scopes: ["read", "run", "doctor"].filter((s) => f[s]) });
      e.target.reset();
      render(modal, h`<h2>Key for ${r.device.name}</h2>
        <p class="warn">Copy it now. It is stored only as a hash and cannot be shown again.</p>
        <div class="row"><input id="key" readonly value="${r.key}" aria-label="Device key"><button id="copy">Copy</button></div>
        <p class="muted">On the device: <code>agent-ws login --url ${location.origin}</code></p>
        <div class="row"><button id="done">Done</button></div>`);
      r.key = "";
      // Every way out (Done, Escape, form/programmatic close) wipes the key from the DOM and
      // shows the new device in the list.
      let wiped = false;
      const wipe = () => {
        if (wiped) return;
        wiped = true;
        const k = modal.querySelector("#key");
        if (k) k.value = "";
        render(modal, h``);
        if (modal.open) modal.close();
        // Back to the form that opened it (its re-rendered name input), else the heading.
        route().then(() => restoreFocus("new-device"));
      };
      modal.addEventListener("close", wipe, { once: true });
      modal.addEventListener("cancel", wipe, { once: true });
      modal.showModal();
      $("#copy").addEventListener("click", () => navigator.clipboard.writeText($("#key").value).then(() => ($("#copy").textContent = "Copied")));
      $("#done").addEventListener("click", wipe);
    } catch (err) {
      flash(err.message);
    }
  });
  main.querySelectorAll("[data-revoke]").forEach((b) =>
    b.addEventListener("click", act(async () => {
      if (confirm("Revoke this device? Its key stops working at once; other devices are unaffected.")) await api("POST", `/devices/${b.dataset.revoke}/revoke`, {});
    })),
  );
}

// ---------- tasks, reservations, workspaces, usage ----------

async function tasksView() {
  const tasks = await api("GET", "/tasks");
  render(main, h`<h1>Tasks</h1>
    ${tasks.length ? h`<table class="cards"><thead><tr><th>Task</th><th>Repo / workspace</th><th>Provider</th><th>State</th><th>Exit</th><th>Cost</th><th>Started</th><th></th></tr></thead><tbody>
    ${tasks.map((t) => h`<tr><td data-label="Task"><code>${t.command.join(" ")}</code></td><td data-label="Repo">${t.repo} / ${t.workspace}</td>
      <td data-label="Provider">${t.provider_id} (${t.runner})</td><td data-label="State">${badge(t.state)}${t.error ? h`<div class="detail">${t.error}</div>` : ""}</td>
      <td data-label="Exit">${t.exit_code ?? "—"}</td><td data-label="Cost">${money(t.cost_cents)}</td><td data-label="Started">${when(t.created_at)}</td>
      <td class="actions">${["reserved", "running"].includes(t.state) ? h`<button class="danger" data-cancel="${t.id}" data-focus-key="cancel:${t.id}">Cancel</button>` : ""}</td></tr>
      ${t.output_tail ? h`<tr class="out"><td colspan="8"><details><summary>Output</summary><pre>${t.output_tail}</pre></details></td></tr>` : ""}`)}
    </tbody></table>` : h`<p class="muted">No tasks yet. Start one from a device with <code>agent-ws run -- &lt;command&gt;</code>.</p>`}`);
  main.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", act(() => api("POST", `/tasks/${b.dataset.cancel}/cancel`, {}))));
}

async function resourcesView() {
  const rows = await api("GET", "/resources");
  render(main, h`<h1>Reservations</h1><p class="muted">One row per concurrency slot taken. A device's running command renews its lease (15 min) with heartbeats; a managed task's lease lasts 15 min. An expired lease frees the slot: uncharged if the command never started, its estimate charged if it had.</p>
    <table class="cards"><thead><tr><th>Account</th><th>Task</th><th>State</th><th>Reserved</th><th>Released</th></tr></thead><tbody>
    ${rows.map((r) => h`<tr><td data-label="Account">${r.provider_id}/${r.account_name}</td><td data-label="Task"><code>${r.task_id}</code></td>
      <td data-label="State">${badge(r.expired ? "expired" : r.state)}</td><td data-label="Reserved">${when(r.created_at)}</td><td data-label="Released">${when(r.released_at)}</td></tr>`)}
    </tbody></table>`);
}

async function workspacesView() {
  const rows = await api("GET", "/workspaces");
  render(main, h`<h1>Workspaces</h1><table class="cards"><thead><tr><th>Repo</th><th>Workspace</th><th>Device</th><th>Tasks</th><th>Last task</th></tr></thead><tbody>
    ${rows.map((w) => h`<tr><td data-label="Repo">${w.repo}</td><td data-label="Workspace">${w.name}</td><td data-label="Device">${w.device_name ?? "—"}</td>
      <td data-label="Tasks">${w.tasks}</td><td data-label="Last task">${when(w.last_task_at)}</td></tr>`)}
    </tbody></table>`);
}

async function usageView() {
  const rows = await api("GET", "/usage");
  render(main, h`<h1>Usage</h1><p class="muted"><em>unknown</em> means the provider does not report spend; it is not $0.</p>
    <p class="muted">Reserved = cost bounds held by running jobs. A job starts only if spent + reserved + its bound fits the cap.</p>
    <p class="warn" data-cap-note>A cap gates <em>estimated upper bounds</em> when a job is reserved. It cannot limit or guarantee what a provider actually bills; set a budget at the provider too.</p>
    <table class="cards"><thead><tr><th>Account</th><th>Jobs (24h)</th><th>Active</th><th>Spent</th><th>Reserved</th><th>Cap</th></tr></thead><tbody>
    ${rows.map((u) => h`<tr><td data-label="Account">${u.provider_id}/${u.name}</td><td data-label="Jobs (24h)">${u.jobs_24h}</td><td data-label="Active">${u.active}</td>
      <td data-label="Spent">${money(u.spent_cents)}</td><td data-label="Reserved">${money(u.reserved_cents ?? 0)}</td><td data-label="Cap">${u.cost_cap_cents == null ? "none" : money(u.cost_cap_cents)}</td></tr>`)}
    </tbody></table>`);
}

// ---------- routing ----------

const VIEWS = { accounts: accountsView, devices: devicesView, tasks: tasksView, resources: resourcesView, workspaces: workspacesView, usage: usageView };

// One render at a time, in call order: an older, slower route can never paint over a newer one.
let routing = Promise.resolve();
function route() {
  return (routing = routing.then(renderRoute, renderRoute));
}

async function renderRoute() {
  try {
    await api("GET", "/me");
  } catch {
    return authView();
  }
  $("#nav").hidden = false;
  const view = location.hash.slice(1) || "accounts";
  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.hash === `#${view}`));
  try {
    await (VIEWS[view] ?? accountsView)();
  } catch (err) {
    flash(err.message);
  }
}

$("#logout").addEventListener("click", act(() => api("POST", "/auth/logout", {})));
window.addEventListener("hashchange", route);
route();
