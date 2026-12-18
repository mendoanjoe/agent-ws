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
                let reported = scopes.iter().any(|s| s == "run")
                    && cloud::call(
                        &s,
                        "POST",
                        &format!("/accounts/{id}/runner-check"),
                        // The API keeps 500 chars; the full detail is printed here.
                        Some(
                            &json!({ "ok": ok, "detail": detail.chars().take(500).collect::<String>() }),
                        ),
                    )
                    .is_ok();
                let note = if reported {
                    ""
                } else {
                    " (not reported: key lacks run scope)"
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

/// Runs a runner child, copying its output through and capturing it. Every
/// CANCEL_POLL it reads the task and kills the child once the task is cancelled.
/// Returns (exit code, output, cancelled).
fn supervise(
    mut cmd: std::process::Command,
    what: &str,
    s: &Session,
    id: &str,
) -> Result<(i32, String, bool)> {
    use std::io::{Read, Write};
    use std::os::unix::process::ExitStatusExt;
    use std::process::Stdio;
    use std::sync::{Arc, Mutex};
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().with_context(|| format!("run {what}"))?;
    let captured = Arc::new(Mutex::new(Vec::new()));
    let pump = |mut src: Box<dyn Read + Send>, to_stdout: bool| {
        let captured = captured.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = src.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let _ = if to_stdout {
                    std::io::stdout().write_all(&buf[..n])
                } else {
                    std::io::stderr().write_all(&buf[..n])
                };
                if let Ok(mut c) = captured.lock() {
                    c.extend_from_slice(&buf[..n]);
                }
            }
        })
    };
    let pumps = [
        pump(Box::new(child.stdout.take().context("stdout")?), true),
        pump(Box::new(child.stderr.take().context("stderr")?), false),
    ];
    let mut cancelled = false;
    let mut last = std::time::Instant::now();
    let status = loop {
        if let Some(st) = child.try_wait()? {
            break st;
        }
        if !cancelled && last.elapsed() >= CANCEL_POLL {
            last = std::time::Instant::now();
            if let Ok(t) = cloud::call(s, "GET", &format!("/tasks/{id}"), None)
                && t["state"] == "cancelled"
            {
                cancelled = true;
                let _ = child.kill();
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    // A killed child's own children may still hold the pipes: don't wait on them.
    if !cancelled {
        for p in pumps {
            let _ = p.join();
        }
    }
    let code = status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
    let text = String::from_utf8_lossy(&captured.lock().map(|c| c.clone()).unwrap_or_default())
        .into_owned();
    Ok((code, text, cancelled))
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
    if !colab::has_session(&String::from_utf8_lossy(&out.stdout), &session) {
        return Err(coded_err(
            ErrorCode::NotFound,
            format!(
                "Colab session {session:?} is not running for this account; start it yourself (agent-ws never creates a runtime)"
            ),
        ));
    }
    Ok((dir, session))
}

/// Runs the command for a local-runner task; returns (exit code, output, cancelled).
fn execute(
    s: &Session,
    created: &Value,
    repo: Option<&Repo>,
    ws: &str,
    command: &[String],
) -> Result<(i32, String, bool)> {
    let account = &created["account"];
    let id = created["task"]["id"].as_str().unwrap_or("");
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
            let code = repo.exec(ws, command, true)?;
            Ok((
                code,
                repo.run_log(ws, cloud::OUTPUT_TAIL)?.unwrap_or_default(),
                false,
            ))
        }
        "ssh" => {
            let cfg = |k: &str| account["config"][k].as_str().unwrap_or("").to_string();
            let remote = format!(
                "cd {} && {}",
                cloud::shell_join(&[cfg("workdir")]),
                cloud::shell_join(command)
            );
            let cmd = cloud::ssh(&cfg("host"), &["-o", "BatchMode=yes"], &remote)?;
            supervise(cmd, "ssh", s, id)
        }
        "colab" => {
            let (dir, session) = colab_target(account)?;
            // One argument after `--` is a remote shell line (Colab CLI README), so quote argv into it.
            let mut cmd = colab::command(&dir, &["ssh", "-s", &session, "--"]);
            cmd.arg(cloud::shell_join(command));
            supervise(cmd, "colab ssh", s, id)
        }
        other => Err(coded_err(
            ErrorCode::InvalidInput,
            format!("this CLI cannot run {other} tasks"),
        )),
    }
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
    let ws = o.workspace.unwrap_or_else(|| {
        format!(
            "cloud-{:06x}",
            std::process::id()
                ^ (std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0, |d| d.subsec_nanos())
                    & 0xffffff)
        )
    });
    let req = json!({
        "repo": repo_id, "workspace": ws, "command": o.command,
        "provider": o.provider, "account": o.account, "allow_paid": o.allow_paid,
        "estimated_cost_cents": o.estimated_cost_cents,
    });
    let created = cloud::call(&s, "POST", "/tasks", Some(&req))?;
    let task = &created["task"];
    let id = task["id"].as_str().unwrap_or("").to_string();
    let label = format!(
        "{}/{}",
        created["account"]["provider_id"].as_str().unwrap_or(""),
        created["account"]["name"].as_str().unwrap_or("")
    );

    let done = if task["runner"] == "managed" {
        if !json {
            print!("{}", task["output_tail"].as_str().unwrap_or(""));
        }
        task.clone()
    } else {
        let ran = {
            let _guard = json.then(StdoutToStderr::new);
            execute(&s, &created, repo.as_ref(), &ws, &o.command)
        };
        let (code, output) = match ran {
            Ok((_, _, true)) => {
                // Cancelled elsewhere: the reservation is already released; nothing to report.
                let t = cloud::call(&s, "GET", &format!("/tasks/{id}"), None)?;
                if json {
                    println!("{}", serde_json::to_string(&t)?);
                } else {
                    eprintln!("agent-ws: task {id} was cancelled; command stopped");
                }
                return Ok(130);
            }
            Ok((c, out, false)) => (c, out),
            Err(e) => {
                // It never started (gate, missing tool, bad config): release it uncharged.
                let _ = cloud::call(&s, "POST", &format!("/tasks/{id}/cancel"), Some(&json!({})));
                return Err(e);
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

pub fn cancel(json: bool, task: &str) -> Result<i32> {
    let s = cloud::require()?;
    let t = cloud::call(
        &s,
        "POST",
        &format!("/tasks/{task}/cancel"),
        Some(&json!({})),
    )?;
    print(json, &t, |t| {
        println!(
            "task {} {}",
            t["id"].as_str().unwrap_or(task),
            t["state"].as_str().unwrap_or("")
        )
    })
}
