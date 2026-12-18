//! `login`, `logout`, `list --cloud`, `doctor`, `run`, `cancel`.

use crate::print;
use agent_ws::cloud::{self, Session};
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
            match cloud::ssh_cmd()
                .args([
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=5",
                    &host,
                    &probe,
                ])
                .output()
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
            let id = a["id"].as_str().unwrap_or("");
            let dir = cloud::config_path()
                .ok()
                .and_then(|p| p.parent().map(|d| d.join("colab").join(id)));
            match dir {
                Some(d) if d.is_dir() => (
                    true,
                    format!(
                        "isolated profile {} present (sign-in itself is not checked; Colab cannot run tasks)",
                        d.display()
                    ),
                ),
                Some(d) => (
                    false,
                    format!(
                        "create the isolated profile dir {} and sign in with that profile only",
                        d.display()
                    ),
                ),
                None => (false, "no home directory".into()),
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
                        Some(&json!({ "ok": ok, "detail": detail })),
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
    pub repo: Option<String>,
    pub workspace: Option<String>,
    pub command: Vec<String>,
}

/// Runs the command for a local-runner task; returns (exit code, output tail).
fn execute(
    created: &Value,
    repo: Option<&Repo>,
    ws: &str,
    command: &[String],
) -> Result<(i32, String)> {
    let account = &created["account"];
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
            ))
        }
        "ssh" => {
            let cfg = |k: &str| account["config"][k].as_str().unwrap_or("").to_string();
            let remote = format!(
                "cd {} && {}",
                cloud::shell_join(&[cfg("workdir")]),
                cloud::shell_join(command)
            );
            let out = cloud::ssh_cmd()
                .args(["-o", "BatchMode=yes", &cfg("host"), &remote])
                .output()
                .context("run ssh")?;
            use std::io::Write;
            std::io::stdout().write_all(&out.stdout)?;
            std::io::stderr().write_all(&out.stderr)?;
            let text = String::from_utf8_lossy(&out.stdout).into_owned()
                + &String::from_utf8_lossy(&out.stderr);
            Ok((out.status.code().unwrap_or(255), text))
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
        print!("{}", task["output_tail"].as_str().unwrap_or(""));
        task.clone()
    } else {
        let (code, output, err) = match execute(&created, repo.as_ref(), &ws, &o.command) {
            Ok((c, out)) => (c, out, None),
            Err(e) => (-1, format!("agent-ws: {e:#}\n"), Some(e)),
        };
        let cost = if created["account"]["provider_id"] == "local" {
            json!(0)
        } else {
            Value::Null
        };
        let body = json!({ "exit_code": code.clamp(-1, 255), "output_tail": cloud::tail(&output, cloud::OUTPUT_TAIL as usize), "cost_cents": cost });
        let posted = cloud::call(&s, "POST", &format!("/tasks/{id}/result"), Some(&body));
        if let Some(e) = err {
            return Err(e);
        }
        posted.with_context(|| format!("report result of task {id}"))?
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
