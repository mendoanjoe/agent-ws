//! Client for the agent-ws cloud API (`contracts/v1`). Optional: without a
//! device key every local command works as before.
//!
//! HTTP goes through the system `curl`, so the crate gains no TLS stack. The
//! key reaches curl on fd 3 (`-H @/dev/fd/3`) and a JSON body on stdin
//! (`--data-binary @-`): neither is ever in argv, where `ps` shows it.
//! The key comes from `AGENT_WS_API_KEY` (e.g. `sv run -- agent-ws ...`) or
//! from `~/.agent-ws/cloud.json`, written 0600 by `agent-ws login`.

use crate::{ErrorCode, coded_err};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub const API_PREFIX: &str = "/api/v1";
/// Output kept per task, like the server's limit.
pub const OUTPUT_TAIL: u64 = 64 * 1024;

#[derive(Serialize, Deserialize, Clone)]
pub struct Session {
    pub url: String,
    #[serde(skip_serializing_if = "String::is_empty", default)]
    pub key: String,
    /// `env` or `file`; not stored.
    #[serde(skip, default)]
    pub source: &'static str,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print the key.
        write!(
            f,
            "Session {{ url: {:?}, source: {:?} }}",
            self.url, self.source
        )
    }
}

pub fn config_path() -> Result<PathBuf> {
    Ok(crate::home()?.join("cloud.json"))
}

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

/// The URL the user configured last, even when logged out.
pub fn saved_url() -> Option<String> {
    env("AGENT_WS_API_URL").or_else(|| {
        let s: Session = serde_json::from_slice(&std::fs::read(config_path().ok()?).ok()?).ok()?;
        Some(s.url)
    })
}

/// The active session: env key first, then the login file. None = local-only.
pub fn load() -> Result<Option<Session>> {
    let file: Option<Session> = match std::fs::read(config_path()?) {
        Ok(b) => Some(serde_json::from_slice(&b).context("read ~/.agent-ws/cloud.json")?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    // Every source is checked before any request can carry the key over plain http.
    let url = env("AGENT_WS_API_URL")
        .or_else(|| file.as_ref().map(|f| f.url.clone()))
        .map(|u| normalize_url(&u))
        .transpose()?;
    if let (Some(key), Some(url)) = (env("AGENT_WS_API_KEY"), url.clone()) {
        return Ok(Some(Session {
            url,
            key,
            source: "env",
        }));
    }
    Ok(file
        .filter(|f| !f.key.is_empty())
        .zip(url)
        .map(|(f, url)| Session {
            url,
            key: f.key,
            source: "file",
        }))
}

pub fn require() -> Result<Session> {
    load()?.ok_or_else(|| {
        coded_err(
            ErrorCode::Unauthorized,
            "not logged in (local-only mode): run `agent-ws login --url <API>` or set AGENT_WS_API_KEY",
        )
    })
}

/// Writes the session with mode 0600 (atomically, via rename).
pub fn save(s: &Session) -> Result<PathBuf> {
    use std::os::unix::fs::OpenOptionsExt;
    let path = config_path()?;
    std::fs::create_dir_all(path.parent().context("config dir")?)?;
    let tmp = path.with_extension("json.tmp");
    let _ = std::fs::remove_file(&tmp);
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    f.write_all(&serde_json::to_vec_pretty(s)?)?;
    f.sync_all()?;
    std::fs::rename(&tmp, &path)?;
    Ok(path)
}

/// Removes the stored key; keeps the URL so the next login needs no --url.
/// Returns whether a key was stored.
pub fn clear() -> Result<bool> {
    let path = config_path()?;
    let had = matches!(load_file(&path), Some(s) if !s.key.is_empty());
    if let Some(s) = load_file(&path) {
        save(&Session {
            url: s.url,
            key: String::new(),
            source: "file",
        })?;
    }
    Ok(had)
}

fn load_file(path: &Path) -> Option<Session> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// The API base URL, trimmed. `https://` for any host; plain `http://` only for the exact
/// loopback hosts `localhost`, `127.0.0.1` and `[::1]` (optional port), so a device key is
/// never sent in clear text: `http://localhost.evil.com` or `http://localhost@evil.com` fail.
pub fn normalize_url(url: &str) -> Result<String> {
    let u = url.trim().trim_end_matches('/');
    let bad = || {
        coded_err(
            ErrorCode::InvalidInput,
            format!(
                "API URL {u:?} must be https://HOST (plain http:// only for localhost, 127.0.0.1 or [::1])"
            ),
        )
    };
    let (scheme, rest) = u.split_once("://").ok_or_else(bad)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty()
        || authority.contains('@')
        || authority
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(bad());
    }
    match scheme {
        "https" => {}
        "http" => {
            let (host, port) = match authority.find(']') {
                Some(i) if authority.starts_with('[') => authority.split_at(i + 1),
                _ => authority.split_at(authority.find(':').unwrap_or(authority.len())),
            };
            let port_ok = port.is_empty()
                || port
                    .strip_prefix(':')
                    .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
            if !matches!(host, "localhost" | "127.0.0.1" | "[::1]") || !port_ok {
                return Err(bad());
            }
        }
        _ => return Err(bad()),
    }
    Ok(u.to_string())
}

/// A fresh `client_request_id` for `POST /tasks` (128 random bits).
pub fn request_id() -> Result<String> {
    use std::io::Read;
    let mut b = [0u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut b))
        .context("read /dev/urandom")?;
    Ok(format!(
        "req_{}",
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    ))
}

/// A request id the server accepts (also safe to put in a query string as is).
pub fn check_request_id(id: &str) -> Result<()> {
    let ok = (8..=80).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok {
        Ok(())
    } else {
        Err(coded_err(
            ErrorCode::InvalidInput,
            format!("request id {id:?} must be 8-80 of A-Z a-z 0-9 _ -"),
        ))
    }
}

/// One API call. Errors carry the server's code in the message and a mapped ErrorCode.
pub fn call(s: &Session, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
    call_within(s, method, path, body, 120)
}

/// [`call`] that gives up after `max_secs` (cleanup paths must not hang).
pub fn call_within(
    s: &Session,
    method: &str,
    path: &str,
    body: Option<&Value>,
    max_secs: u32,
) -> Result<Value> {
    Ok(call_until(s, method, path, body, max_secs, &|| false)?.unwrap_or(Value::Null))
}

/// [`call_within`] that also gives up as soon as `stop()` is true (checked every 20 ms):
/// then curl is killed and the answer is `None`; the request may or may not have arrived.
/// curl runs in its own process group, so a terminal Ctrl-C reaches only agent-ws, which
/// decides what to stop (a cleanup request is not killed by a second Ctrl-C).
pub fn call_until(
    s: &Session,
    method: &str,
    path: &str,
    body: Option<&Value>,
    max_secs: u32,
    stop: &dyn Fn() -> bool,
) -> Result<Option<Value>> {
    use std::io::Read;
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;
    let base = normalize_url(&s.url)?;
    let url = format!("{base}{API_PREFIX}{path}");
    // The key goes in on fd 3 through a pipe; it is far below the pipe buffer, so it is
    // written and closed before curl starts.
    let (header, mut header_w) = std::io::pipe().context("pipe for curl")?;
    header_w.write_all(format!("authorization: Bearer {}\n", s.key).as_bytes())?;
    drop(header_w);
    let mut cmd = Command::new("curl");
    cmd.args([
        // First argument, or curl reads ~/.curlrc (a proxy, --insecure, headers).
        "-q",
        "-sS",
        "--max-time",
        &max_secs.to_string(),
        "-X",
        method,
        "-H",
        "@/dev/fd/3",
        "-H",
        "accept: application/json",
    ]);
    if body.is_some() {
        cmd.args([
            "-H",
            "content-type: application/json",
            "--data-binary",
            "@-",
        ]);
    }
    cmd.args(["-w", "\n%{http_code}", &url])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let fd = header.as_raw_fd();
    // SAFETY: only async-signal-safe dup2/fcntl between fork and exec. dup2 leaves the new
    // fd 3 without close-on-exec; if the pipe already is fd 3, clear the flag instead.
    unsafe {
        cmd.pre_exec(move || {
            let r = if fd == 3 {
                libc::fcntl(3, libc::F_SETFD, 0)
            } else {
                libc::dup2(fd, 3)
            };
            if r < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut child = cmd
        .spawn()
        .context("run curl (needed for cloud commands)")?;
    drop(header);
    let mut stdin = child.stdin.take().context("curl stdin")?;
    if let Some(b) = body {
        // A curl that exits early (cannot connect) closes the pipe: its own error says why.
        let _ = stdin.write_all(b.to_string().as_bytes());
    }
    drop(stdin);
    let read = |mut r: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut v = Vec::new();
            let _ = r.read_to_end(&mut v);
            v
        })
    };
    let out = read(Box::new(child.stdout.take().context("curl stdout")?));
    let err = read(Box::new(child.stderr.take().context("curl stderr")?));
    let status = loop {
        if let Some(st) = child.try_wait()? {
            break st;
        }
        if stop() {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(None);
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    let (stdout, stderr) = (
        out.join().unwrap_or_default(),
        err.join().unwrap_or_default(),
    );
    if !status.success() {
        let why = String::from_utf8_lossy(&stderr);
        return Err(coded_err(
            ErrorCode::Unavailable,
            format!("cannot reach {}: {}", s.url, why.trim()),
        ));
    }
    let text = String::from_utf8_lossy(&stdout);
    let (body, status) = text.rsplit_once('\n').unwrap_or(("", &text));
    let status: u16 = status.trim().parse().unwrap_or(0);
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        return Ok(Some(v));
    }
    let code = v["code"].as_str().unwrap_or("INTERNAL");
    let msg = v["error"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| format!("HTTP {status} from {url}"));
    Err(coded_err(map_code(code, status), format!("{code}: {msg}")))
}

fn map_code(code: &str, status: u16) -> ErrorCode {
    match code {
        "UNAUTHORIZED" => ErrorCode::Unauthorized,
        "FORBIDDEN" | "REPO_NOT_ALLOWED" | "PAID_NOT_ALLOWED" | "BOOTSTRAP_DISABLED" => {
            ErrorCode::Forbidden
        }
        "NO_CAPACITY" | "COST_CAP_REACHED" | "COST_UNKNOWN" | "RATE_LIMITED" => {
            ErrorCode::LimitExceeded
        }
        "PROVIDER_UNREACHABLE" => ErrorCode::Unavailable,
        "NOT_FOUND" => ErrorCode::NotFound,
        "CONFLICT" | "CANCELLED" | "ALREADY_STARTED" => ErrorCode::Conflict,
        "INVALID_INPUT" | "UNSUPPORTED" => ErrorCode::InvalidInput,
        _ if status >= 500 => ErrorCode::Unavailable,
        _ => ErrorCode::Internal,
    }
}

/// Reads a secret without echoing it on a terminal; from a pipe, reads one line.
pub fn read_secret(prompt: &str) -> Result<String> {
    use std::io::{BufRead, IsTerminal};
    let stdin = std::io::stdin();
    let _echo_off = if stdin.is_terminal() {
        eprint!("{prompt}");
        Some(EchoOff::new()?)
    } else {
        None
    };
    let mut line = String::new();
    stdin.lock().read_line(&mut line)?;
    if _echo_off.is_some() {
        eprintln!();
    }
    Ok(line.trim().to_string())
}

/// Turns terminal echo off until dropped.
struct EchoOff(libc::termios);

impl EchoOff {
    fn new() -> Result<EchoOff> {
        // SAFETY: tcgetattr fills the struct; fd 0 is a terminal (checked by the caller).
        unsafe {
            let mut t: libc::termios = std::mem::zeroed();
            if libc::tcgetattr(0, &mut t) != 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            let old = t;
            t.c_lflag &= !libc::ECHO;
            t.c_lflag |= libc::ECHONL;
            libc::tcsetattr(0, libc::TCSANOW, &t);
            Ok(EchoOff(old))
        }
    }
}

impl Drop for EchoOff {
    fn drop(&mut self) {
        // SAFETY: restores the attributes read in `new`.
        unsafe {
            libc::tcsetattr(0, libc::TCSANOW, &self.0);
        }
    }
}

/// `git@github.com:Acme/Web.git` -> `github.com/acme/web` (the server's repo id).
pub fn repo_id(remote: &str) -> Option<String> {
    let mut s = remote.trim().to_ascii_lowercase();
    if let Some(i) = s.find("://") {
        s = s[i + 3..].to_string();
    }
    if let Some(i) = s.find('@').filter(|&i| !s[..i].contains('/')) {
        s = s[i + 1..].to_string();
    }
    if let Some(i) = s.find(':').filter(|&i| !s[..i].contains('/')) {
        s.replace_range(i..=i, "/");
    }
    let s = s.trim_end_matches('/').trim_end_matches(".git").to_string();
    let parts: Vec<&str> = s.split('/').collect();
    (parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && *p != "..")).then_some(s)
}

/// Quotes argv for a POSIX shell (for ssh, which takes one command string).
pub fn shell_join(argv: &[String]) -> String {
    argv.iter()
        .map(|a| {
            let plain = !a.is_empty()
                && a.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "@%+=:,./-_".contains(c));
            if plain {
                a.clone()
            } else {
                format!("'{}'", a.replace('\'', r"'\''"))
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// `ssh <opts> -- <host> <remote>`; AGENT_WS_SSH swaps the binary (tests use a fake).
/// The host comes from the server, so it is checked here: a value like
/// `-oProxyCommand=...` would otherwise run code on this device.
pub fn ssh(host: &str, opts: &[&str], remote: &str) -> Result<Command> {
    let ok = !host.is_empty()
        && !host.starts_with('-')
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._@:[]-".contains(c));
    if !ok {
        return Err(coded_err(
            ErrorCode::InvalidInput,
            format!("refusing ssh host {host:?}: use a hostname, user@host or ssh config alias"),
        ));
    }
    let mut cmd = Command::new(std::env::var("AGENT_WS_SSH").unwrap_or_else(|_| "ssh".into()));
    cmd.args(opts).args(["--", host, remote]);
    Ok(cmd)
}

/// Last `max` bytes of `s`, on a char boundary.
pub fn tail(s: &str, max: usize) -> &str {
    let mut i = s.len().saturating_sub(max);
    while !s.is_char_boundary(i) {
        i += 1;
    }
    &s[i..]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_ids_match_the_server() {
        for (input, want) in [
            ("git@github.com:Acme/Web.git", Some("github.com/acme/web")),
            ("https://github.com/acme/web", Some("github.com/acme/web")),
            ("https://user@gitlab.com/a/b.git/", Some("gitlab.com/a/b")),
            (
                "ssh://git@github.com/acme/web.git",
                Some("github.com/acme/web"),
            ),
            ("/local/path/repo", None),
            ("github.com/../x", None),
        ] {
            assert_eq!(repo_id(input).as_deref(), want, "{input}");
        }
    }

    #[test]
    fn shell_join_quotes() {
        let argv = ["echo", "it's", "a b", ""].map(String::from);
        assert_eq!(shell_join(&argv), r#"echo 'it'\''s' 'a b' ''"#);
    }

    #[test]
    fn ssh_rejects_option_like_hosts() {
        for bad in ["-oProxyCommand=touch /tmp/x", "a b", "", "host;rm", "-p22"] {
            assert!(ssh(bad, &[], "true").is_err(), "{bad}");
        }
        let cmd = ssh("me@build-box.local", &["-o", "BatchMode=yes"], "true").unwrap();
        let args: Vec<_> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            ["-o", "BatchMode=yes", "--", "me@build-box.local", "true"]
        );
    }

    #[test]
    fn urls_need_https_except_exact_loopback() {
        assert_eq!(normalize_url(" https://x.dev/ ").unwrap(), "https://x.dev");
        for ok in [
            "https://agent-ws.example.workers.dev",
            "https://x.dev:8443/base",
            "http://127.0.0.1:8787",
            "http://localhost",
            "http://localhost:8787/",
            "http://[::1]:8787",
            "http://[::1]",
        ] {
            assert!(normalize_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "http://example.com",
            "http://localhost.evil.com",
            "http://localhost.evil.com:8787",
            "http://127.0.0.1.nip.io",
            "http://127.0.0.10",
            "http://localhost@evil.com",
            "http://evil.com@localhost",
            "https://user:pw@x.dev",
            "http://[::1].evil.com",
            "http://localhost:80x",
            "http://localhost:",
            "http://",
            "https://",
            "ftp://localhost",
            "HTTP://localhost",
            "localhost:8787",
            "http://local host",
        ] {
            let e = normalize_url(bad).unwrap_err();
            assert_eq!(crate::error_code(&e), ErrorCode::InvalidInput, "{bad}");
        }
    }

    #[test]
    fn a_bad_url_is_refused_before_curl_runs() {
        // An unroutable https host would be a network error; the http one must fail first.
        let s = Session {
            url: "http://localhost.evil.com".into(),
            key: "aws_k".into(),
            source: "env",
        };
        let e = call(&s, "GET", "/me", None).unwrap_err();
        assert_eq!(crate::error_code(&e), ErrorCode::InvalidInput);
    }

    #[test]
    fn request_ids_are_random_and_accepted() {
        let (a, b) = (request_id().unwrap(), request_id().unwrap());
        assert_ne!(a, b);
        assert!(a.starts_with("req_") && a.len() == 36);
        check_request_id(&a).unwrap();
        for bad in ["short", "has space x", "a/b/c/d/e", "x?y=1&z=2"] {
            assert!(check_request_id(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn session_debug_hides_key() {
        let s = Session {
            url: "https://x".into(),
            key: "aws_secret".into(),
            source: "env",
        };
        assert!(!format!("{s:?}").contains("aws_secret"));
    }

    #[test]
    fn fixtures_have_the_fields_the_cli_reads() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("contracts/v1/fixtures");
        if !dir.exists() {
            return; // the published crate ships without contracts/
        }
        let read = |n: &str| -> Value {
            serde_json::from_slice(&std::fs::read(dir.join(n)).unwrap()).unwrap()
        };
        let t = read("task-created.json");
        for p in [
            "/task/id",
            "/task/runner",
            "/task/state",
            "/task/output_tail",
            "/task/exit_code",
            "/account/provider_id",
            "/account/name",
            "/account/config",
        ] {
            assert!(t.pointer(p).is_some(), "task-created.json lacks {p}");
        }
        let w = read("whoami.json");
        assert!(w.pointer("/device/name").is_some() && w.pointer("/device/scopes").is_some());
        let e = read("error.json");
        assert_eq!(
            map_code(e["code"].as_str().unwrap(), 403),
            ErrorCode::Forbidden
        );
        let a = read("account.json");
        for k in [
            "id",
            "provider_id",
            "name",
            "status",
            "status_detail",
            "enabled",
            "config",
            "spent_cents",
        ] {
            assert!(a.get(k).is_some(), "account.json lacks {k}");
        }
    }

    #[test]
    fn tail_respects_char_boundaries() {
        assert_eq!(tail("héllo", 4), "llo");
        assert_eq!(tail("ab", 10), "ab");
    }
}
