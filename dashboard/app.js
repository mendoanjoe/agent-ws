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

function flash(msg, kind = "error") {
  const el = document.createElement("div");
  el.className = `flash ${kind}`;
  el.setAttribute("role", kind === "error" ? "alert" : "status");
  el.textContent = msg;
  main.prepend(el);
  setTimeout(() => el.remove(), 6000);
}

/** Runs an action, shows its error, re-renders the current view. */
const act = (fn) => async (e) => {
  e?.preventDefault?.();
  try {
    await fn(e);
    await route();
  } catch (err) {
    if (err.status === 401) return route();
    flash(err.message);
  }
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
  $("#f").addEventListener("submit", act(async (e) => api("POST", "/auth/login", form(e.target))));
}

// ---------- providers & accounts ----------

function accountForm(m, a = {}) {
  const cfg = a.config ?? {};
  return h`<form id="acc" class="grid">
    <input type="hidden" name="provider_id" value="${m.id}">
    <label>Name <input name="name" required maxlength="60" value="${a.name ?? ""}" placeholder="${m.id}-work"></label>
    <label>Priority (lower first) <input name="priority" type="number" min="0" value="${a.priority ?? 100}"></label>
    ${m.needs_secret ? h`<label>Secret name <input name="secret_ref" pattern="[A-Z][A-Z0-9_]{2,63}" value="${a.secret_ref ?? ""}" placeholder="${m.id.toUpperCase()}_KEY_WORK">
      <small>The Worker secret's name, never the key. Set it with <code>sv set NAME -e production && sv push cf -e production</code>.</small></label>` : ""}
    ${m.config_fields.map((f) => h`<label>${f.label} <input name="cfg.${f.key}" ${f.required ? "required" : ""} value="${cfg[f.key] ?? ""}"></label>`)}
    <label>Max concurrent jobs <input name="max_concurrency" type="number" min="1" max="100" value="${a.max_concurrency ?? 1}"></label>
    <label>Daily job limit <input name="daily_job_limit" type="number" min="1" value="${a.daily_job_limit ?? ""}" placeholder="none"></label>
    <label>Cost cap (cents) <input name="cost_cap_cents" type="number" min="0" value="${a.cost_cap_cents ?? ""}" placeholder="none"></label>
    <label class="wide">Repo allowlist, one per line (empty allows nothing)
      <textarea name="repo_allowlist" rows="3" placeholder="github.com/acme/web&#10;github.com/acme/*">${(a.repo_allowlist ?? []).join("\n")}</textarea></label>
    <div class="wide row"><button>${a.id ? "Save" : "Add account"}</button><button type="button" class="secondary" id="cancel">Cancel</button></div>
  </form>`;
}

function readAccountForm(el) {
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
  if ("secret_ref" in f) out.secret_ref = f.secret_ref || null;
  return out;
}

function openModal(tpl, onSubmit) {
  render(modal, tpl);
  modal.showModal();
  modal.querySelector("#cancel")?.addEventListener("click", () => modal.close());
  modal.querySelector("form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await onSubmit(e.target);
      modal.close();
      await route();
    } catch (err) {
      modal.querySelector(".err")?.remove();
      e.target.insertAdjacentHTML("afterbegin", `<p class="err" role="alert">${esc(err.message)}</p>`);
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
  const state = !a.enabled ? "disabled" : a.status === "error" ? "error" : a.status === "ready" && !missing.length ? "ready" : "needs_setup";
  const how = m.runner === "managed" ? "Verify" : "run agent-ws doctor on the device";
  const hint = state === "needs_setup" ? (missing.length ? `missing: ${missing.join(", ")}` : a.status === "unverified" ? `not checked yet: ${how}` : "") : "";
  return { state, hint };
}

/** Spent (or unknown) + reserved for running jobs, against the cap. */
const costLine = (a) =>
  h`<span data-cost>${money(a.spent_cents)} spent · ${money(a.reserved_cents ?? 0)} reserved · cap ${a.cost_cap_cents == null ? "none" : money(a.cost_cap_cents)}</span>`;

async function accountsView() {
  const [catalog, accounts] = await Promise.all([api("GET", "/catalog"), api("GET", "/accounts")]);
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
            return h`<tr class="${a.enabled ? "" : "off"}" data-account="${a.name}" data-readiness="${r.state}">
            <td data-label="Account"><strong>${a.name}</strong>
              ${m.config_fields.filter((f) => a.config?.[f.key]).map((f) => h`<div class="detail">${f.key}: <code>${a.config[f.key]}</code></div>`)}
              ${m.id === "colab" ? h`<div class="detail">profile <code>~/.agent-ws/colab/${a.id}/</code></div>` : ""}</td>
            <td data-label="Readiness">${badge(r.state)}${r.hint ? h`<div class="detail warn">${r.hint}</div>` : ""}<div class="detail">${a.status_detail}</div></td>
            <td data-label="Priority">${a.priority}</td>
            <td data-label="Limits">${a.max_concurrency} at once · ${a.daily_job_limit ?? "∞"}/day</td>
            <td data-label="Cost">${costLine(a)}</td>
            <td data-label="Repos">${a.repo_allowlist.length ? a.repo_allowlist.join(", ") : h`<span class="warn">none allowed</span>`}</td>
            <td class="actions"><button data-verify="${a.id}">${a.status === "error" ? "Reconnect" : "Verify"}</button>
              <button class="secondary" data-toggle="${a.id}" data-on="${a.enabled ? 0 : 1}">${a.enabled ? "Disable" : "Enable"}</button>
              <button class="secondary" data-edit="${a.id}">Edit</button>
              <button class="danger" data-del="${a.id}">Delete</button></td></tr>`;
          })}
          </tbody></table>` : h`<p class="muted">No accounts yet.</p>`}
      </section>`;
    })}`);

  const byId = Object.fromEntries(accounts.map((a) => [a.id, a]));
  const manifest = (id) => catalog.find((m) => m.id === id);
  main.querySelectorAll("[data-add]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = manifest(b.dataset.add);
      openModal(h`<h2>Add ${m.name} account</h2>${accountForm(m)}`, (el) => api("POST", "/accounts", { provider_id: m.id, ...readAccountForm(el) }));
    }),
  );
  main.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => {
      const a = byId[b.dataset.edit];
      openModal(h`<h2>Edit ${a.name}</h2>${accountForm(manifest(a.provider_id), a)}`, (el) => api("PATCH", `/accounts/${a.id}`, readAccountForm(el)));
    }),
  );
  main.querySelectorAll("[data-verify]").forEach((b) =>
    b.addEventListener("click", act(async () => {
      const a = await api("POST", `/accounts/${b.dataset.verify}/verify`, {});
      flash(`${a.name}: ${a.status} — ${a.status_detail}`, a.status === "ready" ? "ok" : "info");
    })),
  );
  main.querySelectorAll("[data-toggle]").forEach((b) =>
    b.addEventListener("click", act(() => api("PATCH", `/accounts/${b.dataset.toggle}`, { enabled: b.dataset.on === "1" }))),
  );
  main.querySelectorAll("[data-del]").forEach((b) =>
    b.addEventListener("click", act(async () => {
      if (confirm(`Delete ${byId[b.dataset.del].name}? Accounts with task history are disabled instead.`)) await api("DELETE", `/accounts/${b.dataset.del}`);
    })),
  );
}

// ---------- devices ----------

async function devicesView() {
  const devices = await api("GET", "/devices");
  render(main, h`<h1>Devices</h1>
    <section class="card"><h2>New device key</h2>
      <form id="f" class="row wrap"><label>Device name <input name="name" required maxlength="80" placeholder="work-laptop"></label>
        <label class="check"><input type="checkbox" name="read" checked> read</label>
        <label class="check"><input type="checkbox" name="run" checked> run</label>
        <button>Create key</button></form>
      <p class="muted">The key is shown once. On the device: <code>agent-ws login --url ${location.origin}</code> and paste it.</p></section>
    <table class="cards"><thead><tr><th>Name</th><th>Key</th><th>Scopes</th><th>Created</th><th>Last used</th><th>State</th><th></th></tr></thead><tbody>
    ${devices.map((d) => h`<tr class="${d.revoked_at ? "off" : ""}"><td data-label="Name"><strong>${d.name}</strong></td><td data-label="Key"><code>${d.key_prefix}…</code></td>
      <td data-label="Scopes">${d.scopes.join(", ")}</td><td data-label="Created">${when(d.created_at)}</td><td data-label="Last used">${when(d.last_used_at)}</td>
      <td data-label="State">${d.revoked_at ? badge("revoked") : badge("active")}</td>
      <td class="actions">${d.revoked_at ? "" : h`<button class="danger" data-revoke="${d.id}">Revoke</button>`}</td></tr>`)}
    </tbody></table>`);
  $("#f").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = form(e.target);
    try {
      const r = await api("POST", "/devices", { name: f.name, scopes: ["read", "run"].filter((s) => f[s]) });
      render(modal, h`<h2>Key for ${r.device.name}</h2>
        <p class="warn">Copy it now. It is stored only as a hash and cannot be shown again.</p>
        <div class="row"><input id="key" readonly value="${r.key}" aria-label="Device key"><button id="copy">Copy</button></div>
        <p class="muted">On the device: <code>agent-ws login --url ${location.origin}</code></p>
        <div class="row"><button id="done">Done</button></div>`);
      modal.showModal();
      $("#copy").addEventListener("click", () => navigator.clipboard.writeText($("#key").value).then(() => ($("#copy").textContent = "Copied")));
      $("#done").addEventListener("click", () => {
        $("#key").value = "";
        modal.close();
        route();
      });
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
      <td class="actions">${["reserved", "running"].includes(t.state) ? h`<button class="danger" data-cancel="${t.id}">Cancel</button>` : ""}</td></tr>
      ${t.output_tail ? h`<tr class="out"><td colspan="8"><details><summary>Output</summary><pre>${t.output_tail}</pre></details></td></tr>` : ""}`)}
    </tbody></table>` : h`<p class="muted">No tasks yet. Start one from a device with <code>agent-ws run -- &lt;command&gt;</code>.</p>`}`);
  main.querySelectorAll("[data-cancel]").forEach((b) => b.addEventListener("click", act(() => api("POST", `/tasks/${b.dataset.cancel}/cancel`, {}))));
}

async function resourcesView() {
  const rows = await api("GET", "/resources");
  render(main, h`<h1>Reservations</h1><p class="muted">One row per concurrency slot taken. Leases expire after 2 hours if a runner disappears.</p>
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

async function route() {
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
