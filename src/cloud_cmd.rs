//! `login`, `logout`, `list --cloud`, `doctor`, `run`, `cancel`.

use crate::print;
use agent_ws::cloud::{self, Session};
use agent_ws::colab;
use agent_ws::{ErrorCode, Repo, SpawnOpts, coded_err};
use anyhow::{Context, Result};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;

fn money(v: &Value) -> String {
    v.as_i64()
        .map_or("unknown".into(), |c| format!("${:.2}", c as f64 / 100.0))
}

fn here() -> Option<Repo> {
    Repo::discover(&std::env::current_dir().ok()?).ok()
}

fn origin_id(repo: &Repo) -> Option<String> {
    cloud::repo_id(&agent_ws::git::line(&repo.root, &["remote", "get-url", "origin"]).ok()?)
}

pub fn login(json: bool, url: Option<String>) -> Result<i32> {
    let url = url.or_else(cloud::saved_url).ok_or_else(|| {
        coded_err(
            ErrorCode::InvalidInput,
            "pass --url https://<your agent-ws cloud>",
        )
    })?;
    let url = cloud::normalize_url(&url)?;
    let key = cloud::read_secret("Device key (input hidden): ")?;
    if key.is_empty() {
        return Err(coded_err(ErrorCode::InvalidInput, "no key given"));
    }
    let s = Session {
        url,
        key,
        source: "file",
    };
    let who = cloud::call(&s, "GET", "/me", None)?;
    if who["device"].is_null() {
        return Err(coded_err(
            ErrorCode::Forbidden,
            "that is not a device key: create one under Devices in the dashboard",
        ));
    }
    let path = cloud::save(&s)?;
    let out = json!({ "ok": true, "url": s.url, "device": who["device"], "config": path });
    print(json, &out, |v| {
        let d = &v["device"];
        println!(
            "logged in as device {} (scopes: {}) at {}",
            d["name"].as_str().unwrap_or("?"),
            d["scopes"],
            s.url
        );
    })
}

pub fn logout(json: bool) -> Result<i32> {
    let removed = cloud::clear()?;
    let env_key = std::env::var_os("AGENT_WS_API_KEY").is_some();
    print(
        json,
        &json!({ "ok": true, "removed": removed, "env_key_set": env_key }),
        |_| {
            println!(
                "{}",
                if removed {
                    "logged out: stored device key removed"
                } else {
                    "no stored device key"
                }
            );
            if env_key {
                println!("note: AGENT_WS_API_KEY is still set in this environment");
            }
            println!("to disable the key everywhere, revoke the device in the dashboard");
        },
    )
}

pub fn list(json: bool) -> Result<i32> {
    let Some(s) = cloud::load()? else {
        return print(
            json,
            &json!({ "logged_in": false, "catalog": [], "accounts": [] }),
            |_| {
                println!(
                    "local-only mode: not logged in (agent-ws login). Local workspaces: agent-ws list"
                );
            },
        );
    };
    let catalog = cloud::call(&s, "GET", "/catalog", None)?;
    let accounts = cloud::call(&s, "GET", "/accounts", None)?;
    let out = json!({ "logged_in": true, "catalog": catalog, "accounts": accounts });
    print(json, &out, |v| {
        let names: HashMap<&str, &Value> = v["catalog"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| (m["id"].as_str().unwrap_or(""), m))
            .collect();
        for a in v["accounts"].as_array().into_iter().flatten() {
            let m = names
                .get(a["provider_id"].as_str().unwrap_or(""))
                .copied()
                .unwrap_or(&Value::Null);
            println!(
                "{:10} {:18} {:12} {:8} {:5} spent {:>8}  {}{}",
                a["provider_id"].as_str().unwrap_or(""),
                a["name"].as_str().unwrap_or(""),
                a["status"].as_str().unwrap_or(""),
                m["runner"].as_str().unwrap_or(""),
                if m["paid"] == true { "paid" } else { "free" },
                money(&a["spent_cents"]),
                if a["enabled"] == true {
                    ""
                } else {
                    "[disabled] "
                },
                a["status_detail"].as_str().unwrap_or(""),
            );
        }
        let ids: Vec<&str> = names.keys().copied().collect();
        println!("providers: {}", ids.join(", "));
    })
}

#[derive(Serialize)]
struct Check {
    check: String,
    status: &'static str,
    detail: String,
}

/// What `doctor` can check on this device for a local-runner account.
fn device_check(a: &Value, repo: Option<&Repo>) -> (bool, String) {
    let cfg = |k: &str| a["config"][k].as_str().unwrap_or("").to_string();
    match a["provider_id"].as_str().unwrap_or("") {
        "local" => match repo {
            Some(r) => (true, format!("git repository at {}", r.root.display())),
            None => (false, "not inside a git repository on this device".into()),
        },
        "ssh" => {
            let (host, dir) = (cfg("host"), cfg("workdir"));
            if host.is_empty() || dir.is_empty() {
                return (false, "set config host and workdir".into());
            }
            let probe = format!("test -d {}", cloud::shell_join(std::slice::from_ref(&dir)));
            let cmd = cloud::ssh(
                &host,
                &["-o", "BatchMode=yes", "-o", "ConnectTimeout=5"],
                &probe,
            );
            match cmd
                .map_err(|e| std::io::Error::other(e.to_string()))
                .and_then(|mut c| c.output())
            {
                Ok(o) if o.status.success() => (true, format!("ssh {host} works and {dir} exists")),
                Ok(o) => (
                    false,
                    format!(
                        "ssh {host}: {}",
                        String::from_utf8_lossy(&o.stderr)
                            .trim()
                            .lines()
                            .last()
                            .unwrap_or("workdir missing")
                    ),
                ),
                Err(e) => (false, format!("cannot run ssh: {e}")),
            }
        }
        "colab" => {
            let dir = match colab::profile(a["id"].as_str().unwrap_or("")) {
                Ok(d) => d,
                Err(e) => return (false, format!("{e:#}")),
            };
            let token = colab::token_path(&dir);
            let signed_in = if token.is_file() {
                format!("ADC token {}", token.display())
            } else {
                format!("not signed in: {}", colab::login_command(&dir))
            };
            match colab_target(a) {
                Ok((_, session)) => {
                    // Shown as printed: agent-ws does not parse a balance out of it.
                    let usage = colab::command(&dir, &["usage"])
                        .stdin(std::process::Stdio::null())
                        .output();
                    let usage = match usage {
                        Ok(o) if o.status.success() => {
                            let t = String::from_utf8_lossy(&o.stdout);
                            format!(
                                "usage: {}",
                                t.split_whitespace().collect::<Vec<_>>().join(" ")
                            )
                        }
                        Ok(o) => {
                            format!("usage unavailable (exit {})", o.status.code().unwrap_or(-1))
                        }
                        Err(e) => format!("usage unavailable ({e})"),
                    };
                    (
                        true,
                        format!(
                            "session {session} is running in profile {}; {signed_in}; {usage}",
                            dir.display()
                        ),
                    )
                }
                Err(e) => (
                    false,
                    format!("{e:#}; profile {}; {signed_in}", dir.display()),
                ),
            }
        }
        other => (
            false,
            format!("this CLI cannot check provider {other} yet; update agent-ws"),
        ),
    }
}

pub fn doctor(json: bool) -> Result<i32> {
    let mut checks = Vec::new();
    let mut add = |check: &str, status: &'static str, detail: String| {
        checks.push(Check {
            check: check.into(),
            status,
            detail,
        })
    };
    match std::process::Command::new("git").arg("--version").output() {
        Ok(o) if o.status.success() => add(
            "git",
            "ok",
            String::from_utf8_lossy(&o.stdout).trim().into(),
        ),
        _ => add("git", "fail", "git is not installed".into()),
    }
    let repo = here();
    match &repo {
        Some(r) => add(
            "repo",
            "ok",
            format!(
                "{} (id {})",
                r.root.display(),
                origin_id(r).unwrap_or_else(|| "none: no origin remote".into())
            ),
        ),
        None => add(
            "repo",
            "warn",
            "not inside a git repository: local runs need one".into(),
        ),
    }
    let result = (|| -> Result<()> {
        let Some(s) = cloud::load()? else {
            add(
                "cloud",
                "skip",
                "not logged in: local-only mode (every local command works)".into(),
            );
            return Ok(());
        };
        add("config", "ok", format!("{} (key from {})", s.url, s.source));
        let who = match cloud::call(&s, "GET", "/me", None) {
            Ok(w) => w,
            Err(e) => {
                add("auth", "fail", format!("{e:#}"));
                return Ok(());
            }
        };
        let scopes: Vec<String> =
            serde_json::from_value(who["device"]["scopes"].clone()).unwrap_or_default();
        add(
            "auth",
            "ok",
            format!(
                "device {} (scopes: {})",
                who["device"]["name"].as_str().unwrap_or("?"),
                scopes.join(", ")
            ),
        );
        let accounts = cloud::call(&s, "GET", "/accounts", None)?;
        let catalog = cloud::call(&s, "GET", "/catalog", None)?;
        let runner: HashMap<String, String> = catalog
            .as_array()
            .into_iter()
            .flatten()
            .map(|m| {
                (
                    m["id"].as_str().unwrap_or("").into(),
                    m["runner"].as_str().unwrap_or("").into(),
                )
            })
            .collect();
        for a in accounts
            .as_array()
            .into_iter()
            .flatten()
            .filter(|a| a["enabled"] == true)
        {
            let label = format!(
                "{}/{}",
                a["provider_id"].as_str().unwrap_or(""),
                a["name"].as_str().unwrap_or("")
            );
            if runner
                .get(a["provider_id"].as_str().unwrap_or(""))
                .map(String::as_str)
                == Some("local")
            {
                let (ok, detail) = device_check(a, repo.as_ref());
                let id = a["id"].as_str().unwrap_or("");
                // Only a key with the doctor scope, bound to this account as its runner
                // device, may change the account's readiness (the API enforces both).
                let note = if !scopes.iter().any(|s| s == "doctor") {
                    " (not reported: this device key lacks the doctor scope)".to_string()
                } else {
                    match cloud::call(
                        &s,
                        "POST",
                        &format!("/accounts/{id}/runner-check"),
                        // The API keeps 500 chars; the full detail is printed here.
                        Some(
                            &json!({ "ok": ok, "detail": detail.chars().take(500).collect::<String>() }),
                        ),
                    ) {
                        // false: the account's settings changed during the check; it was dropped.
                        Ok(r) if r["saved"] == false => {
                            " (not saved: the account's settings changed during the check; run agent-ws doctor again)".to_string()
                        }
                        Ok(_) => String::new(),
                        Err(e) => format!(" (not reported: {e:#})"),
                    }
                };
                add(
                    &label,
                    if ok { "ok" } else { "warn" },
                    format!("{detail}{note}"),
                );
            } else {
                let st = a["status"].as_str().unwrap_or("");
                add(
                    &label,
                    if st == "ready" { "ok" } else { "warn" },
                    format!("{st}: {}", a["status_detail"].as_str().unwrap_or("")),
                );
            }
        }
        Ok(())
    })();
    if let Err(e) = result {
        add("cloud", "fail", format!("{e:#}"));
    }
    let failed = checks.iter().any(|c| c.status == "fail");
    print(json, &checks, |cs| {
        for c in cs {
            println!("{:5} {:24} {}", c.status, c.check, c.detail);
        }
    })?;
    Ok(i32::from(failed))
}

pub struct RunOpts {
    pub provider: Option<String>,
    pub account: Option<String>,
    pub allow_paid: bool,
    pub estimated_cost_cents: Option<u64>,
    pub repo: Option<String>,
    pub workspace: Option<String>,
    /// Reuse the `client_request_id` of a run whose request timed out: the server answers
    /// with the task that request made, so the command never runs twice.
    pub request_id: Option<String>,
    pub command: Vec<String>,
}

/// While alive, fd 1 points at stderr, so `--json` stdout carries only the final JSON
/// even when a runner writes the command's output to "stdout".
struct StdoutToStderr(i32);

impl StdoutToStderr {
    fn new() -> Self {
        use std::io::Write;
        let _ = std::io::stdout().flush();
        // SAFETY: plain fd syscalls on our own stdio descriptors.
        unsafe {
            let saved = libc::dup(1);
            libc::dup2(2, 1);
            Self(saved)
        }
    }
}

impl Drop for StdoutToStderr {
    fn drop(&mut self) {
        use std::io::Write;
        let _ = std::io::stdout().flush();
        if self.0 >= 0 {
            // SAFETY: restores the descriptor saved in `new`.
            unsafe {
                libc::dup2(self.0, 1);
                libc::close(self.0);
            }
        }
    }
}

/// How often a running command checks whether its task was cancelled.
const CANCEL_POLL: std::time::Duration = std::time::Duration::from_secs(2);

/// `POST /tasks` may run a managed command for up to the Worker's 300 s exec timeout
/// (`EXEC_TIMEOUT_S`), so the CLI waits longer than that, with margin.
const CREATE_TIMEOUT_S: u32 = 360;

/// How often a running command renews its task's lease (the server's lease lasts 15 min).
/// `AGENT_WS_HEARTBEAT_MS` overrides it (tests).
fn heartbeat_every() -> std::time::Duration {
    std::env::var("AGENT_WS_HEARTBEAT_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .map_or(
            std::time::Duration::from_secs(60),
            std::time::Duration::from_millis,
        )
}

/// The signal that interrupted `run` (SIGINT/SIGTERM/SIGHUP), 0 if none.
static INTERRUPTED: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);

extern "C" fn on_interrupt(sig: libc::c_int) {
    // Only an atomic store: async-signal-safe. The supervise loop does the rest.
    INTERRUPTED.store(sig, std::sync::atomic::Ordering::SeqCst);
}

fn interrupted() -> bool {
    INTERRUPTED.load(std::sync::atomic::Ordering::SeqCst) != 0
}

/// The signals [`InterruptGuard`] handles. SIGHUP: the terminal or ssh session closed (it goes
/// to agent-ws's group, not the command's). SIGKILL cannot be handled (see docs/cloud.md).
const GUARDED: [libc::c_int; 3] = [libc::SIGINT, libc::SIGTERM, libc::SIGHUP];

/// While alive, Ctrl-C, SIGTERM and SIGHUP set [`INTERRUPTED`] instead of killing agent-ws,
/// so it can stop the command, release the reservation and exit 130. A signal that was
/// already ignored (`nohup`, `trap '' HUP INT TERM`, a background job) stays ignored: it
/// must not stop a run its user protected. `None` = left untouched, nothing to restore.
struct InterruptGuard([Option<libc::sighandler_t>; 3]);

impl InterruptGuard {
    fn new() -> Self {
        INTERRUPTED.store(0, std::sync::atomic::Ordering::SeqCst);
        let h = on_interrupt as extern "C" fn(libc::c_int) as libc::sighandler_t;
        // SAFETY: sigaction with a null new action only reads the disposition; signal()
        // installs a handler that only stores to an atomic.
        Self(GUARDED.map(|sig| unsafe {
            let mut cur: libc::sigaction = std::mem::zeroed();
            let ignored = libc::sigaction(sig, std::ptr::null(), &mut cur) == 0
                && cur.sa_sigaction == libc::SIG_IGN;
            (!ignored).then(|| libc::signal(sig, h))
        }))
    }
}

impl Drop for InterruptGuard {
    fn drop(&mut self) {
        for (sig, old) in GUARDED.iter().zip(self.0) {
            if let Some(old) = old {
                // SAFETY: restores the handlers saved in `new`.
                unsafe { libc::signal(*sig, old) };
            }
        }
    }
}

/// How a supervised command ended.
#[derive(PartialEq, Debug)]
enum Ended {
    Ran,
    /// The task was cancelled elsewhere; the command was stopped.
    Cancelled,
    /// Ctrl-C / SIGTERM / SIGHUP here; the command was stopped.
    Interrupted,
    /// The device lost the task: key revoked (401/403), lease expired or the task
    /// finished on the server (409), or it is gone (404). The command was stopped.
    Lost(ErrorCode, String),
}

/// What a poll or heartbeat error means for the running command: stop it, or keep it
/// running (a network blip or a 5xx is no reason to kill a command).
fn lost(e: &anyhow::Error) -> Option<Ended> {
    let code = agent_ws::error_code(e);
    let msg = format!("{e:#}");
    match code {
        ErrorCode::Unauthorized | ErrorCode::Forbidden => Some(Ended::Lost(
            code,
            format!("the device key was rejected ({msg})"),
        )),
        ErrorCode::NotFound => Some(Ended::Lost(code, format!("the task is gone ({msg})"))),
        ErrorCode::Conflict if msg.starts_with("CANCELLED") => Some(Ended::Cancelled),
        ErrorCode::Conflict => Some(Ended::Lost(
            code,
            format!("the task ended on the server ({msg})"),
        )),
        _ => None,
    }
}

/// Stops the child's whole process group (SIGTERM, then SIGKILL after 2 s) and reaps it.
fn stop_group(child: &mut std::process::Child) -> std::io::Result<std::process::ExitStatus> {
    let pg = -(child.id() as libc::pid_t);
    // SAFETY: signals only the process group created for this child.
    unsafe { libc::kill(pg, libc::SIGTERM) };
    let until = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while std::time::Instant::now() < until {
        if let Some(st) = child.try_wait()? {
            unsafe { libc::kill(pg, libc::SIGKILL) }; // stragglers that ignored SIGTERM
            return Ok(st);
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    unsafe { libc::kill(pg, libc::SIGKILL) };
    child.wait()
}

/// Runs a runner child in its own process group, copying its output through and
/// capturing it. Every CANCEL_POLL it reads the task and stops the child once the
/// task is cancelled; Ctrl-C/SIGTERM/SIGHUP (see [`InterruptGuard`]) stops it at once.
fn supervise(
    mut cmd: std::process::Command,
    what: &str,
    s: &Session,
    id: &str,
    json: bool,
) -> Result<(i32, String, Ended)> {
    use std::io::{Read, Write};
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    use std::process::Stdio;
    use std::sync::{Arc, Mutex};
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let mut child = cmd.spawn().with_context(|| format!("run {what}"))?;
    let pg = -(child.id() as libc::pid_t);
    // The tail, and whether output is closed. A pump captures under the lock, only while open,
    // then prints outside it, so a stalled reader (`| less`) never blocks `supervise`. Once
    // closed (before it returns), a pump prints at most the one chunk it already captured, and
    // never to a restored fd 1: with `--json` the pumps write to stderr directly.
    let captured = Arc::new(Mutex::new((Vec::new(), false)));
    // Closes output on every return, including an early `?` from try_wait/stop_group.
    struct Close(Arc<Mutex<(Vec<u8>, bool)>>);
    impl Drop for Close {
        fn drop(&mut self) {
            if let Ok(mut c) = self.0.lock() {
                c.1 = true;
            }
        }
    }
    let _close = Close(captured.clone());
    let pump = |mut src: Box<dyn Read + Send>, to_stdout: bool| {
        let captured = captured.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = src.read(&mut buf) {
                {
                    let Ok(mut c) = captured.lock() else { break };
                    if n == 0 || c.1 {
                        break;
                    }
                    keep_tail(&mut c.0, &buf[..n], cloud::OUTPUT_TAIL as usize);
                }
                let _ = if to_stdout {
                    std::io::stdout().write_all(&buf[..n])
                } else {
                    std::io::stderr().write_all(&buf[..n])
                };
            }
        })
    };
    let pumps = [
        pump(Box::new(child.stdout.take().context("stdout")?), !json),
        pump(Box::new(child.stderr.take().context("stderr")?), false),
    ];
    let hb_every = heartbeat_every();
    let mut ended = Ended::Ran;
    let (mut last_poll, mut last_hb) = (std::time::Instant::now(), std::time::Instant::now());
    let status = loop {
        if interrupted() {
            ended = Ended::Interrupted;
            break stop_group(&mut child)?;
        }
        if let Some(st) = child.try_wait()? {
            break st;
        }
        // Renew the lease when due, else read the task every CANCEL_POLL. Either answer can
        // say the command must stop: cancelled, ended or expired on the server, key revoked.
        let check = if last_hb.elapsed() >= hb_every {
            last_hb = std::time::Instant::now();
            Some(("POST", format!("/tasks/{id}/heartbeat")))
        } else if last_poll.elapsed() >= CANCEL_POLL {
            last_poll = std::time::Instant::now();
            Some(("GET", format!("/tasks/{id}")))
        } else {
            None
        };
        if let Some((method, path)) = check {
            let body = (method == "POST").then(|| json!({}));
            // Ok(None) = a Ctrl-C came mid-request: the next turn of the loop handles it.
            let stop = match cloud::call_until(s, method, &path, body.as_ref(), 10, &interrupted) {
                Ok(Some(t)) => match t["state"].as_str() {
                    Some("cancelled") => Some(Ended::Cancelled),
                    Some("reserved" | "running") | None => None,
                    Some(other) => Some(Ended::Lost(
                        ErrorCode::Conflict,
                        format!(
                            "the task is already {other}{}",
                            t["error"]
                                .as_str()
                                .map(|e| format!(" ({e})"))
                                .unwrap_or_default()
                        ),
                    )),
                },
                Ok(None) => None,
                Err(e) => lost(&e),
            };
            if let Some(why) = stop {
                ended = why;
                break stop_group(&mut child)?;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    if ended == Ended::Ran {
        // The command (the group leader) exited. Whatever it left in its group (`server &`)
        // would hold the pipes open with no heartbeat: end the group (TERM, KILL after 2 s),
        // then give the pumps a moment to drain. Escaped children (setsid) are not waited on.
        if end_group(pg) {
            BACKGROUND_STOPPED.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        let until = std::time::Instant::now() + std::time::Duration::from_secs(1);
        while pumps.iter().any(|p| !p.is_finished()) && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    let code = status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
    let mut bytes = match captured.lock() {
        Ok(mut c) => {
            c.1 = true;
            std::mem::take(&mut c.0)
        }
        Err(_) => Vec::new(),
    };
    keep_tail(&mut bytes, &[], cloud::OUTPUT_TAIL as usize);
    Ok((code, String::from_utf8_lossy(&bytes).into_owned(), ended))
}

/// Appends `data` to `buf`, keeping at most the last `max` bytes once trimmed. Trims in
/// chunks (when `buf` passes 2 × `max`), so memory stays under 2 × `max` + one read, however
/// much a command prints; a final call with no data cuts it to exactly the last `max`.
fn keep_tail(buf: &mut Vec<u8>, data: &[u8], max: usize) {
    buf.extend_from_slice(data);
    if buf.len() > 2 * max || (data.is_empty() && buf.len() > max) {
        buf.drain(..buf.len() - max);
    }
}

/// Set when [`end_group`] stopped background processes the command left behind, so `run`
/// can say so (plain mode).
static BACKGROUND_STOPPED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Ends what is left of a process group whose leader already exited and was reaped:
/// SIGTERM, then SIGKILL if anything is still there after 2 s. Nothing left: a no-op.
/// True if something was left to stop.
fn end_group(pg: libc::pid_t) -> bool {
    // SAFETY: signals only the process group created for the command (kill(pg, 0) probes it).
    unsafe {
        if libc::kill(pg, libc::SIGTERM) != 0 {
            return false;
        }
        let until = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < until {
            if libc::kill(pg, 0) != 0 {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        libc::kill(pg, libc::SIGKILL);
        true
    }
}

/// The Colab account's existing session, checked with `colab sessions` in its own
/// profile, so `colab ssh` can never create a runtime.
fn colab_target(account: &Value) -> Result<(std::path::PathBuf, String)> {
    let session = account["config"]["session"]
        .as_str()
        .unwrap_or("")
        .to_string();
    colab::check_session(&session)?;
    let dir = colab::profile(account["id"].as_str().unwrap_or(""))?;
    let out = colab::command(&dir, &["sessions"])
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| {
            coded_err(
                ErrorCode::Unavailable,
                format!("cannot run the colab CLI ({e}): install google-colab-cli"),
            )
        })?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(coded_err(
            ErrorCode::Unavailable,
            format!(
                "`colab sessions` failed (exit {}): {}; sign in with: {}",
                out.status.code().unwrap_or(-1),
                err.trim().lines().last().unwrap_or(""),
                colab::login_command(&dir)
            ),
        ));
    }
    if !colab::has_session(&String::from_utf8_lossy(&out.stdout), &session)? {
        return Err(coded_err(
            ErrorCode::NotFound,
            format!(
                "Colab session {session:?} is not running for this account; start it yourself (agent-ws never creates a runtime)"
            ),
        ));
    }
    Ok((dir, session))
}

/// Tells the API the command starts now, after every pre-flight check passed (from here a
/// cancel or lease expiry charges the estimate), the last one being that `cmd`'s program
/// resolves. False: a Ctrl-C/SIGTERM/SIGHUP came after the reservation, so nothing is started and
/// the caller cancels it uncharged.
fn begin(
    s: &Session,
    id: &str,
    started: &std::cell::Cell<bool>,
    cmd: &std::process::Command,
) -> Result<bool> {
    if interrupted() {
        return Ok(false);
    }
    resolve_program(cmd)?;
    cloud::call_within(
        s,
        "POST",
        &format!("/tasks/{id}/start"),
        Some(&json!({})),
        30,
    )
    .context("start the task")?;
    started.set(true);
    Ok(true)
}

/// The file `cmd` will execute, found the way spawning finds it: a program with a `/` as
/// given, otherwise the first executable regular file on PATH (`cmd`'s own PATH if it sets
/// one). Checked before /start so a missing ssh/colab/command binary is refused uncharged.
/// shortcut: a file removed or broken (bad #! interpreter) after this check still fails
/// at spawn, after start; that is charged, and docs/cloud.md says so.
fn resolve_program(cmd: &std::process::Command) -> Result<std::path::PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let prog = std::path::Path::new(cmd.get_program());
    // A regular file this user may execute (access X_OK, so an execute bit for another
    // user only does not count).
    let runnable = |p: &std::path::Path| {
        std::fs::metadata(p).is_ok_and(|m| m.is_file())
            && std::ffi::CString::new(p.as_os_str().as_bytes())
                // SAFETY: a NUL-terminated path; access() only reads it.
                .is_ok_and(|c| unsafe { libc::access(c.as_ptr(), libc::X_OK) } == 0)
    };
    let found = if prog.as_os_str().as_encoded_bytes().contains(&b'/') {
        runnable(prog).then(|| prog.to_path_buf())
    } else {
        let path = cmd
            .get_envs()
            .find(|(k, _)| *k == "PATH")
            .and_then(|(_, v)| v.map(|v| v.to_os_string()))
            .or_else(|| std::env::var_os("PATH"))
            .unwrap_or_default();
        std::env::split_paths(&path)
            .map(|d| d.join(prog))
            .find(|p| runnable(p))
    };
    found.ok_or_else(|| {
        coded_err(
            ErrorCode::NotFound,
            format!(
                "{} not found or not executable; nothing was started or charged",
                prog.display()
            ),
        )
    })
}

/// Runs the command for a local-runner task; returns (exit code, output, how it ended).
/// `started` says whether the API was told the command started.
fn execute(
    s: &Session,
    created: &Value,
    repo: Option<&Repo>,
    ws: &str,
    command: &[String],
    started: &std::cell::Cell<bool>,
    json: bool,
) -> Result<(i32, String, Ended)> {
    let account = &created["account"];
    let id = created["task"]["id"].as_str().unwrap_or("");
    let not_started = || Ok((130, String::new(), Ended::Interrupted));
    match account["provider_id"].as_str().unwrap_or("") {
        "local" => {
            let repo = repo.context(
                "the local provider runs in a workspace of the current repository: cd into it",
            )?;
            repo.spawn(&SpawnOpts {
                name: ws.into(),
                ensure: true,
                use_pool: true,
                ..Default::default()
            })?;
            let cmd = repo.command(ws, command)?;
            if !begin(s, id, started, &cmd)? {
                return not_started();
            }
            // Supervised like ssh/colab: heartbeats keep the 15 min lease alive for as long
            // as the command runs; cancel, expiry, key loss and Ctrl-C stop its group.
            supervise(cmd, "the command", s, id, json)
        }
        "ssh" => {
            let cfg = |k: &str| account["config"][k].as_str().unwrap_or("").to_string();
            let remote = format!(
                "cd {} && {}",
                cloud::shell_join(&[cfg("workdir")]),
                cloud::shell_join(command)
            );
            let cmd = cloud::ssh(&cfg("host"), &["-o", "BatchMode=yes"], &remote)?;
            if !begin(s, id, started, &cmd)? {
                return not_started();
            }
            supervise(cmd, "ssh", s, id, json)
        }
        "colab" => {
            let (dir, session) = colab_target(account)?;
            // One argument after `--` is a remote shell line (Colab CLI README), so quote argv into it.
            // Always with `-- CMD` (never interactive or --proxy-mode): that path only
            // resolves an existing session and exits 2 when it is gone; it never creates one.
            let mut cmd = colab::command(&dir, &["ssh", "-s", &session, "--"]);
            cmd.arg(cloud::shell_join(command));
            if !begin(s, id, started, &cmd)? {
                return not_started();
            }
            let (code, text, ended) = supervise(cmd, "colab ssh", s, id, json)?;
            if ended == Ended::Ran && colab::vanished(code, &text, &session) {
                return Err(coded_err(
                    ErrorCode::NotFound,
                    format!(
                        "Colab session {session:?} was gone when `colab ssh` ran, after the task had started; no runtime was created, and the task is cancelled at its estimate (the server recorded the start, so agent-ws cannot prove the command never ran)"
                    ),
                ));
            }
            Ok((code, text, ended))
        }
        other => Err(coded_err(
            ErrorCode::InvalidInput,
            format!("this CLI cannot run {other} tasks"),
        )),
    }
}

fn signal_name() -> &'static str {
    match INTERRUPTED.load(std::sync::atomic::Ordering::SeqCst) {
        libc::SIGTERM => "SIGTERM",
        libc::SIGHUP => "SIGHUP",
        _ => "Ctrl-C",
    }
}

/// Ctrl-C/SIGTERM/SIGHUP while `POST /tasks` was in flight: no task id yet, so print the request
/// id that finds (and cancels) whatever the request made, and exit 130 at once.
fn report_unsent(request_id: &str, json: bool) -> Result<i32> {
    let how = signal_name();
    let note = format!(
        "stopped while the task request was in flight; if the API received it, a task exists (a managed command may still be running at its provider). Check or cancel it with `agent-ws cancel --request-id {request_id}`; a reservation that never starts expires with its lease, uncharged"
    );
    if json {
        let out = json!({ "client_request_id": request_id, "state": "unknown", "interrupted": how, "note": note });
        println!("{}", serde_json::to_string(&out)?);
    }
    eprintln!("agent-ws: {how}: request {request_id}: {note}");
    Ok(130)
}

/// What a cancel answer means for the bill.
fn cancel_note(t: &Value) -> String {
    if t["started_at"].is_null() {
        return "stopped before the command started; reservation released, nothing charged".into();
    }
    match t["cost_cents"].as_i64() {
        Some(0) => "command stopped; reservation released, nothing charged".into(),
        c => format!(
            "command stopped after it started; task cancelled and its estimate charged ({})",
            c.map_or("unknown".into(), |c| format!("{c} cents"))
        ),
    }
}

/// After Ctrl-C/SIGTERM/SIGHUP (the command stopped, or never started): cancel the task (bounded
/// wait; uncharged unless the command had started), say what is known, exit 130.
fn report_interrupt(s: &Session, id: &str, started: bool, json: bool) -> Result<i32> {
    let how = signal_name();
    let get = || cloud::call_within(s, "GET", &format!("/tasks/{id}"), None, 10);
    let unreachable = |e: anyhow::Error| {
        let expiry = if started {
            "otherwise its lease (15 min without heartbeats) expires it and charges its estimate, since the command had started"
        } else {
            "otherwise its lease expires it, uncharged (the command never started)"
        };
        (
            json!({ "id": id, "state": "unknown" }),
            format!(
                "command stopped, but the cloud API could not be reached ({e:#}), so the task may still hold its reservation; run `agent-ws cancel {id}` once it is reachable, {expiry}"
            ),
        )
    };
    let cancel = cloud::call_within(
        s,
        "POST",
        &format!("/tasks/{id}/cancel"),
        Some(&json!({})),
        10,
    );
    let (mut task, note) = match cancel {
        Ok(t) => {
            let note = cancel_note(&t);
            (t, note)
        }
        // Already finished or cancelled elsewhere: settled once by the server, nothing to release.
        Err(e)
            if matches!(
                agent_ws::error_code(&e),
                ErrorCode::Conflict | ErrorCode::NotFound
            ) =>
        {
            match get() {
                Ok(t) => {
                    let note = format!(
                        "command stopped; the task had already ended ({}), nothing more released or charged",
                        t["state"].as_str().unwrap_or("?")
                    );
                    (t, note)
                }
                Err(e) => unreachable(e),
            }
        }
        Err(e) => unreachable(e),
    };
    task["interrupted"] = json!(how);
    task["note"] = json!(note);
    if json {
        println!("{}", serde_json::to_string(&task)?);
    }
    eprintln!("agent-ws: {how}: task {id}: {note}");
    Ok(130)
}

/// What to say about a managed task the API answered with before it ended (a replayed request).
/// `running`: the provider has the command; it settles when that returns. `reserved`: not
/// handed to the provider yet; either the request that made it is about to (it may still
/// run), or it was cut off and never will. A cancel now wins either way, uncharged.
fn managed_note(state: &str, id: &str, request_id: &str) -> Option<String> {
    match state {
        "running" => Some(format!(
            "task {id} (request {request_id}) is still running at the provider and cannot be cancelled; check it again with the same --request-id, it settles when the provider returns"
        )),
        "reserved" => Some(format!(
            "task {id} (request {request_id}) is reserved but not yet handed to the provider: the original request may still start it, or it was cut off and never will; check again with the same --request-id, or stop it with `agent-ws cancel --request-id {request_id}` (uncharged while it is still reserved), otherwise its lease expires it uncharged"
        )),
        _ => None,
    }
}

/// The body of the cancel that releases a task after `execute` failed: `never_ran` only
/// while no start was confirmed. The server has the last word: it refuses `never_ran`
/// (409) once it recorded a start whose answer got lost, and then a plain cancel follows.
fn release_body(started: bool) -> Value {
    if started {
        json!({})
    } else {
        json!({ "never_ran": true })
    }
}

/// Releases a task whose `execute` failed. Confirmed start: a plain cancel (the estimate is
/// charged once). Otherwise `never_ran` (uncharged); if the server answers 409 because it
/// did record the start (the /start answer was lost), a plain cancel settles it, charged.
/// A task that already ended answers 409 twice and nothing changes. Says what was charged,
/// or how to release it if the API could not be reached, on stderr, unless `json` (there
/// stderr carries only the error document, which gets `reservation_held`). True if the
/// reservation is still held (the cancel did not reach the server).
fn release_after_error(s: &Session, id: &str, request_id: &str, started: bool, json: bool) -> bool {
    let cancel = |body: Value| {
        cloud::call_within(s, "POST", &format!("/tasks/{id}/cancel"), Some(&body), 10)
    };
    let mut done = cancel(release_body(started));
    if !started && matches!(&done, Err(e) if refused_as_started(e)) {
        done = cancel(release_body(true));
    }
    let held = matches!(&done, Err(e) if agent_ws::error_code(e) != ErrorCode::Conflict);
    if !json {
        match &done {
            Ok(t) => eprintln!("agent-ws: task {id}: {}", cancel_note(t)),
            // 409: it already ended (settled once by the server); nothing to release.
            Err(_) if !held => {}
            Err(e) => eprintln!(
                "agent-ws: task {id} could not be released ({e:#}); run `agent-ws cancel {id}` (or `agent-ws cancel --request-id {request_id}`) once the API is reachable, otherwise its lease expires it"
            ),
        }
    }
    held
}

/// In the error chain (`--json` only) of a failed `run` whose task could not be released: it adds
/// `"reservation_held": true` and `task_id` to the error document (see `main`).
#[derive(Debug)]
pub struct ReservationHeld {
    pub task_id: String,
}

impl std::fmt::Display for ReservationHeld {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "task {} still holds its reservation until it is cancelled or its lease expires",
            self.task_id
        )
    }
}

/// The server's machine-readable "the start was recorded, never_ran refused" answer.
fn refused_as_started(e: &anyhow::Error) -> bool {
    format!("{e:#}").contains("ALREADY_STARTED:")
}

pub fn run(json: bool, o: RunOpts) -> Result<i32> {
    let s = cloud::require()?;
    let repo = here();
    let repo_id = match o.repo.or_else(|| repo.as_ref().and_then(origin_id)) {
        Some(r) => r,
        None => {
            return Err(coded_err(
                ErrorCode::InvalidInput,
                "no origin remote to name the repo: pass --repo github.com/owner/name",
            ));
        }
    };
    let request_id = match o.request_id {
        Some(r) => {
            cloud::check_request_id(&r)?;
            r
        }
        None => cloud::request_id()?,
    };
    // Derived from the request id, so a retry with the same --request-id is the same request.
    let ws = o.workspace.unwrap_or_else(|| {
        let tag: String = request_id
            .trim_start_matches("req_")
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .take(12)
            .collect();
        format!("cloud-{tag}")
    });
    let req = json!({
        "repo": repo_id, "workspace": ws, "command": o.command,
        "provider": o.provider, "account": o.account, "allow_paid": o.allow_paid,
        "estimated_cost_cents": o.estimated_cost_cents, "client_request_id": request_id,
    });
    // Installed before the request, so a Ctrl-C/SIGTERM/SIGHUP from here on is always handled:
    // never a silent exit between the reservation and the command. Held until this function
    // returns, so a second Ctrl-C during cleanup is also caught.
    let _interrupts = InterruptGuard::new();
    let created = match cloud::call_until(
        &s,
        "POST",
        "/tasks",
        Some(&req),
        CREATE_TIMEOUT_S,
        &interrupted,
    ) {
        Ok(Some(v)) => v,
        Ok(None) => return report_unsent(&request_id, json),
        // Timeout, dropped connection or 5xx: the task may exist. Say how to find it.
        Err(e) if agent_ws::error_code(&e) == ErrorCode::Unavailable => {
            return Err(e.context(format!(
                "task request {request_id} may have reached the API: check or cancel what it made with `agent-ws cancel --request-id {request_id}`, or retry the same run with `--request-id {request_id}` (it never runs twice)"
            )));
        }
        Err(e) => return Err(e),
    };
    let task = &created["task"];
    let id = task["id"].as_str().unwrap_or("").to_string();
    let label = format!(
        "{}/{}",
        created["account"]["provider_id"].as_str().unwrap_or(""),
        created["account"]["name"].as_str().unwrap_or("")
    );
    // Interrupted after the reservation, before anything started: cancel it uncharged.
    if interrupted() {
        return report_interrupt(&s, &id, false, json);
    }
    let state = task["state"].as_str().unwrap_or("");

    let done = if task["runner"] == "managed" {
        if !json {
            print!("{}", task["output_tail"].as_str().unwrap_or(""));
        }
        if let Some(note) = managed_note(state, &id, &request_id) {
            eprintln!("agent-ws: {note}");
        }
        task.clone()
    } else if state != "reserved" {
        // A retried request whose task already started or ended: never run it twice.
        eprintln!(
            "agent-ws: request {request_id} already made task {id} ({state}); not running it again"
        );
        task.clone()
    } else {
        let started = std::cell::Cell::new(false);
        let ran = {
            let _guard = json.then(StdoutToStderr::new);
            execute(&s, &created, repo.as_ref(), &ws, &o.command, &started, json)
        };
        if interrupted() {
            return report_interrupt(&s, &id, started.get(), json);
        }
        let (code, output) = match ran {
            Ok((_, _, Ended::Cancelled | Ended::Interrupted)) => {
                // Cancelled elsewhere: the server already released (and charged) it once.
                let t = cloud::call(&s, "GET", &format!("/tasks/{id}"), None)?;
                if json {
                    println!("{}", serde_json::to_string(&t)?);
                } else {
                    eprintln!("agent-ws: task {id} was cancelled; command stopped");
                }
                return Ok(130);
            }
            Ok((_, _, Ended::Lost(code, why))) => {
                return Err(coded_err(
                    code,
                    format!("command stopped: {why}; task {id}"),
                ));
            }
            Ok((c, out, Ended::Ran)) => {
                if !json && BACKGROUND_STOPPED.load(std::sync::atomic::Ordering::SeqCst) {
                    eprintln!(
                        "agent-ws: the command exited and the background processes it left running were stopped"
                    );
                }
                (c, out)
            }
            Err(e) => {
                let held = release_after_error(&s, &id, &request_id, started.get(), json);
                // Plain mode already said so on stderr (release_after_error): report it once.
                return Err(if held && json {
                    e.context(ReservationHeld {
                        task_id: id.clone(),
                    })
                } else {
                    e
                });
            }
        };
        let cost = if created["account"]["provider_id"] == "local" {
            json!(0)
        } else {
            Value::Null
        };
        let body = json!({ "exit_code": code.clamp(-1, 255), "output_tail": cloud::tail(&output, cloud::OUTPUT_TAIL as usize), "cost_cents": cost });
        cloud::call(&s, "POST", &format!("/tasks/{id}/result"), Some(&body))
            .with_context(|| format!("report result of task {id}"))?
    };
    let code = done["exit_code"].as_i64().unwrap_or(1) as i32;
    if json {
        // One line, after any command output.
        println!("{}", serde_json::to_string(&done)?);
    } else {
        eprintln!(
            "agent-ws: task {id} {} on {label} (exit {code})",
            done["state"].as_str().unwrap_or("?")
        );
    }
    Ok(code)
}

/// Cancels a task by id, or the task a request made (`--request-id`, e.g. after a timeout).
pub fn cancel(json: bool, task: Option<&str>, request_id: Option<&str>) -> Result<i32> {
    let s = cloud::require()?;
    let task = match (task, request_id) {
        (Some(t), None) => t.to_string(),
        (None, Some(r)) => {
            cloud::check_request_id(r)?;
            let found = cloud::call(&s, "GET", &format!("/tasks?client_request_id={r}"), None)?;
            found[0]["id"].as_str().map(str::to_string).ok_or_else(|| {
                coded_err(
                    ErrorCode::NotFound,
                    format!(
                        "no task was made for request {r}: nothing to cancel, and retrying the run with --request-id {r} is safe"
                    ),
                )
            })?
        }
        _ => {
            return Err(coded_err(
                ErrorCode::InvalidInput,
                "pass a TASK_ID or --request-id ID",
            ));
        }
    };
    let t = cloud::call(
        &s,
        "POST",
        &format!("/tasks/{task}/cancel"),
        Some(&json!({})),
    )?;
    print(json, &t, |t| {
        println!(
            "task {} {}",
            t["id"].as_str().unwrap_or(&task),
            t["state"].as_str().unwrap_or("")
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_definite_answers_stop_a_running_command() {
        let e = |code, msg: &str| coded_err(code, msg.to_string());
        let stops = |code, msg: &str| lost(&e(code, msg));
        assert!(matches!(
            stops(ErrorCode::Unauthorized, "UNAUTHORIZED: sign in"),
            Some(Ended::Lost(ErrorCode::Unauthorized, _))
        ));
        assert!(matches!(
            stops(ErrorCode::Forbidden, "FORBIDDEN: x"),
            Some(Ended::Lost(..))
        ));
        assert!(matches!(
            stops(
                ErrorCode::Conflict,
                "CONFLICT: task is failed (lease expired)"
            ),
            Some(Ended::Lost(ErrorCode::Conflict, _))
        ));
        assert_eq!(
            stops(ErrorCode::Conflict, "CANCELLED: task is cancelled"),
            Some(Ended::Cancelled)
        );
        assert!(matches!(
            stops(ErrorCode::NotFound, "NOT_FOUND: no task"),
            Some(Ended::Lost(..))
        ));
        // A network blip or a 5xx keeps the command running.
        assert_eq!(stops(ErrorCode::Unavailable, "cannot reach"), None);
        assert_eq!(stops(ErrorCode::Internal, "INTERNAL"), None);
    }

    #[test]
    fn cancel_notes_say_what_was_charged() {
        let note = |t: Value| cancel_note(&t);
        assert!(
            note(json!({ "started_at": null, "cost_cents": null })).contains("nothing charged")
        );
        assert!(note(json!({ "started_at": 1, "cost_cents": 0 })).contains("nothing charged"));
        assert!(note(json!({ "started_at": 1, "cost_cents": 50 })).contains("charged (50 cents)"));
        assert!(note(json!({ "started_at": 1, "cost_cents": null })).contains("charged (unknown)"));
    }

    #[test]
    fn never_ran_only_before_a_confirmed_start() {
        assert_eq!(release_body(false), json!({ "never_ran": true }));
        assert_eq!(release_body(true), json!({}));
    }

    #[test]
    fn a_replayed_managed_task_says_whether_it_will_run() {
        let running = managed_note("running", "tsk_1", "req_abcdefgh").unwrap();
        assert!(
            running.contains("still running at the provider")
                && running.contains("cannot be cancelled")
        );
        let reserved = managed_note("reserved", "tsk_1", "req_abcdefgh").unwrap();
        assert!(
            reserved.contains("not yet handed to the provider")
                && reserved.contains("may still start it")
                && reserved.contains("agent-ws cancel --request-id req_abcdefgh")
        );
        assert!(!reserved.contains("will not run") && !reserved.contains("still running"));
        assert_eq!(managed_note("succeeded", "tsk_1", "req_abcdefgh"), None);
    }

    #[test]
    fn the_output_tail_stays_bounded_and_exact() {
        let max = 10;
        let mut buf = Vec::new();
        let mut all = Vec::new();
        for i in 0..1000u32 {
            let chunk = format!("{i},");
            all.extend_from_slice(chunk.as_bytes());
            keep_tail(&mut buf, chunk.as_bytes(), max);
            assert!(buf.len() <= 2 * max + chunk.len(), "bounded while running");
        }
        keep_tail(&mut buf, &[], max);
        assert_eq!(buf, all[all.len() - max..]);
        // Short output is kept whole; one read larger than the limit still ends exact.
        let mut short = Vec::new();
        keep_tail(&mut short, b"abc", max);
        keep_tail(&mut short, &[], max);
        assert_eq!(short, b"abc");
        let mut big = Vec::new();
        keep_tail(&mut big, &[7u8; 100], max);
        keep_tail(&mut big, &[], max);
        assert_eq!(big, vec![7u8; max]);
    }

    #[test]
    fn programs_resolve_like_spawn_does() {
        let sh = std::process::Command::new("sh");
        assert!(resolve_program(&sh).is_ok(), "found on PATH");
        let mut own_path = std::process::Command::new("sh");
        own_path.env("PATH", "/nonexistent-dir");
        assert!(
            resolve_program(&own_path).is_err(),
            "the command's own PATH wins"
        );
        assert!(resolve_program(&std::process::Command::new("/bin/sh")).is_ok());
        let missing = resolve_program(&std::process::Command::new("/no/such/ssh")).unwrap_err();
        assert_eq!(agent_ws::error_code(&missing), ErrorCode::NotFound);
        assert!(format!("{missing:#}").contains("nothing was started or charged"));
        // A directory or a non-executable file is not a program.
        assert!(resolve_program(&std::process::Command::new("/tmp")).is_err());
        let f = std::env::temp_dir().join(format!("aws-noexec-{}", std::process::id()));
        std::fs::write(&f, "#!/bin/sh\n").unwrap();
        assert!(resolve_program(&std::process::Command::new(&f)).is_err());
        // Executable for the group and others but not for its owner (this user): refused.
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o655)).unwrap();
        let others_only = resolve_program(&std::process::Command::new(&f));
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(resolve_program(&std::process::Command::new(&f)).is_ok());
        std::fs::remove_file(&f).unwrap();
        // Root may execute any file with an execute bit, so only check as a normal user.
        if unsafe { libc::geteuid() } != 0 {
            assert!(
                others_only.is_err(),
                "an execute bit for others only is refused"
            );
        }
    }

    #[test]
    fn the_started_refusal_is_read_from_its_code() {
        let e = |msg: &str| coded_err(ErrorCode::Conflict, msg.to_string());
        assert!(refused_as_started(&e("ALREADY_STARTED: any wording")));
        assert!(!refused_as_started(&e(
            "CONFLICT: task is already cancelled"
        )));
    }
}
