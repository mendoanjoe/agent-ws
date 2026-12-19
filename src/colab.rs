//! Colab through the official CLI (github.com/googlecolab/google-colab-cli), one
//! isolated profile per cloud account.
//!
//! The Colab CLI keeps its OAuth token in the OS keyring under a fixed name and its
//! sessions in `~/.config/colab-cli`, so two accounts on one device would share both.
//! Each account therefore runs it with its own HOME/XDG dirs, its own `--config`
//! sessions file, `--auth adc` reading Application Default Credentials from its own
//! `CLOUDSDK_CONFIG`, and the null keyring backend so no token reaches the shared
//! keychain. Only `colab ssh -s NAME -- CMD` is used: with a command the CLI (0.8.0)
//! never creates a runtime (exit 2, see [`vanished`]); interactive and `--proxy-mode`
//! `colab ssh` can. Callers still check [`has_session`] against `colab sessions` first.

use crate::{ErrorCode, coded_err};
use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use std::process::Command;

/// Scopes the Colab CLI documents for `--auth adc`.
const ADC_SCOPES: &str = "openid,https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/userinfo.email,https://www.googleapis.com/auth/colaboratory";

/// `~/.agent-ws/colab/<account-id>`, created 0700.
pub fn profile(account_id: &str) -> Result<PathBuf> {
    let ok = !account_id.is_empty()
        && account_id.len() <= 64
        && account_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !ok {
        return Err(coded_err(
            ErrorCode::InvalidInput,
            format!("refusing account id {account_id:?} as a Colab profile name"),
        ));
    }
    let dir = crate::home()?.join("colab").join(account_id);
    std::fs::create_dir_all(dir.join("home"))
        .with_context(|| format!("create {}", dir.display()))?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    // The daily update check prints a banner into `colab sessions` stdout and calls out.
    let settings = dir.join("home/.config/colab-cli/settings.json");
    if !settings.exists() {
        std::fs::create_dir_all(settings.parent().context("settings dir")?)?;
        std::fs::write(&settings, "{\"enable_update_check\": false}\n")?;
    }
    Ok(dir)
}

/// Session names as `colab new NAME` makes them; never option-like.
pub fn check_session(name: &str) -> Result<()> {
    let ok = !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    if ok {
        Ok(())
    } else {
        Err(coded_err(
            ErrorCode::InvalidInput,
            format!("set config session to an existing Colab session name (got {name:?})"),
        ))
    }
}

/// The `colab` CLI confined to one profile. AGENT_WS_COLAB swaps the binary (tests use a fake).
pub fn command(dir: &Path, args: &[&str]) -> Command {
    let home = dir.join("home");
    let mut c = Command::new(std::env::var("AGENT_WS_COLAB").unwrap_or_else(|_| "colab".into()));
    c.env("HOME", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_DATA_HOME", home.join(".local/share"))
        .env("XDG_CACHE_HOME", home.join(".cache"))
        .env("CLOUDSDK_CONFIG", dir.join("gcloud"))
        .env("PYTHON_KEYRING_BACKEND", "keyring.backends.null.Keyring")
        // A shared service-account file would make every profile the same identity.
        .env_remove("GOOGLE_APPLICATION_CREDENTIALS")
        .args(["--auth", "adc", "--config"])
        .arg(dir.join("sessions.json"))
        .args(args);
    c
}

/// The one-time sign-in for a profile (the user runs it; it opens a browser flow).
pub fn login_command(dir: &Path) -> String {
    format!(
        "CLOUDSDK_CONFIG={} gcloud auth application-default login --scopes={ADC_SCOPES}",
        crate::cloud::shell_join(&[dir.join("gcloud").display().to_string()])
    )
}

/// Where this profile's ADC token lives (it exists once signed in).
pub fn token_path(dir: &Path) -> PathBuf {
    dir.join("gcloud/application_default_credentials.json")
}

/// Whether `colab sessions` lists exactly one session whose name cell is `name`.
///
/// google-colab-cli 0.8.0 (`commands/session.py`, `_format_session_line`) prints no
/// header: one row per assignment, `[NAME] ENDPOINT | Hardware: X | Shape: Y |
/// Variant: Z[ | Status: W]` (`?` = orphan). `[colab] ...` notices (no sessions,
/// pruned, update banner) and blank lines are skipped. Anything else, an empty
/// listing or the name twice is an error, so the caller never runs `colab ssh`.
pub fn has_session(listing: &str, name: &str) -> Result<bool> {
    let bad = |why: String| {
        coded_err(
            ErrorCode::Unavailable,
            format!("unrecognised `colab sessions` output ({why}); refusing to run"),
        )
    };
    let (mut rows, mut found) = (0, 0);
    for line in listing.lines().map(str::trim_end) {
        if line.is_empty() {
            continue;
        }
        let row = line.strip_prefix('[').and_then(|l| l.split_once("] "));
        let cells: Vec<&str> = row.map_or(Vec::new(), |(_, rest)| rest.split(" | ").collect());
        let is_row = matches!(cells.len(), 4 | 5)
            && !cells[0].is_empty()
            && !cells[0].contains(char::is_whitespace)
            && cells[1].starts_with("Hardware: ")
            && cells[2].starts_with("Shape: ")
            && cells[3].starts_with("Variant: ")
            && cells.get(4).is_none_or(|c| c.starts_with("Status: "));
        if is_row {
            rows += 1;
            found += usize::from(row.is_some_and(|(n, _)| n == name));
        } else if line.starts_with("[colab] ") {
            rows += 1; // a notice still proves this is the CLI's own output
        } else {
            return Err(bad(format!("line {line:?}")));
        }
    }
    match (rows, found) {
        (0, _) => Err(bad("empty".into())),
        (_, 0) => Ok(false),
        (_, 1) => Ok(true),
        _ => Err(bad(format!("session {name:?} listed {found} times"))),
    }
}

/// `colab ssh -s NAME -- CMD` on a session that is gone: the CLI resolves it with
/// `ignore_missing_session`, prints this on stderr and exits 2 without creating one.
pub fn vanished(code: i32, output: &str, name: &str) -> bool {
    code == 2
        && output
            .lines()
            .any(|l| l.starts_with(&format!("[colab] session '{name}' not found.")))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A row exactly as `_format_session_line` prints it.
    fn row(name: &str, endpoint: &str, hw: &str) -> String {
        format!("[{name}] {endpoint} | Hardware: {hw} | Shape: Standard | Variant: GPU\n")
    }

    #[test]
    fn session_name_cell_must_match_exactly() {
        let out = row("gpu-t4", "gpu-t4-s-abc", "T4") + &row("?", "m-orphan", "CPU");
        assert!(has_session(&out, "gpu-t4").unwrap());
        assert!(!has_session(&out, "gpu").unwrap(), "prefix of another name");
        assert!(
            !has_session(&row("gpu", "e1", "T4"), "gpu-t4").unwrap(),
            "longer than listed"
        );
        assert!(has_session(&row("gpu", "e1", "T4"), "gpu").unwrap());
        // The token only in other cells (endpoint, hardware, variant) never matches.
        let other = row("other", "gpu-endpoint", "gpu")
            + "[other2] e2 | Hardware: T4 | Shape: Standard | Variant: gpu | Status: gpu\n";
        assert!(!has_session(&other, "gpu").unwrap());
        assert!(
            check_session("?").is_err(),
            "the orphan marker can never be a target"
        );
        // Notices and the update banner are not rows; with them alone nothing matches.
        let notices = "[colab] A new version of Colab CLI is available: 0.8.1 (current: 0.8.0)\n\n[colab] Pruned 1 stale local session(s).\n";
        assert!(!has_session(notices, "gpu").unwrap());
        assert!(has_session(&(notices.to_owned() + &row("gpu", "e", "T4")), "gpu").unwrap());
        assert!(!has_session("[colab] No active sessions found on server.\n", "gpu").unwrap());
        // A session literally named "colab" is a row, not a notice.
        assert!(has_session(&row("colab", "e", "CPU"), "colab").unwrap());
    }

    #[test]
    fn unparseable_or_ambiguous_listings_fail_closed() {
        for bad in [
            "",
            "\n\n",
            "NAME  ACCEL  STATUS\ngpu   T4     running\n", // a table we do not know
            "gpu\n",
            "[gpu] e1 | Hardware: T4\n", // truncated row
            "[gpu] e 1 | Hardware: T4 | Shape: Standard | Variant: GPU\n",
            "[gpu] e1 | Hardware: T4 | Shape: Standard | Variant: GPU | Extra: x\n",
            "Traceback (most recent call last):\n",
        ] {
            assert!(has_session(bad, "gpu").is_err(), "{bad:?}");
        }
        let twice = row("gpu", "e1", "T4") + &row("gpu", "e2", "L4");
        let e = has_session(&twice, "gpu").unwrap_err();
        assert!(format!("{e:#}").contains("listed 2 times"));
        assert_eq!(crate::error_code(&e), ErrorCode::Unavailable);
    }

    #[test]
    fn vanished_session_is_the_clis_exit_2_message_only() {
        let msg =
            "[colab] session 'gpu' not found. Run `colab sessions` to list active sessions.\n";
        assert!(vanished(2, msg, "gpu"));
        assert!(!vanished(1, msg, "gpu"));
        assert!(!vanished(2, msg, "gpu-t4"));
        assert!(!vanished(2, "remote command failed\n", "gpu"));
    }

    #[test]
    fn names_are_never_option_like_or_paths() {
        for bad in ["", "-s", "--all", "a b", "../x", "a;b", "$(x)"] {
            assert!(check_session(bad).is_err(), "{bad:?}");
        }
        check_session("my-gpu_1.2").unwrap();
        for bad in ["", "../x", "a/b", "x y"] {
            assert!(profile(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn command_isolates_config_tokens_and_keyring() {
        let dir = Path::new("/p/colab/acc_1");
        let c = command(dir, &["sessions"]);
        let env: std::collections::HashMap<_, _> = c
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.map(|v| v.to_string_lossy().into_owned()),
                )
            })
            .collect();
        assert_eq!(env["HOME"].as_deref(), Some("/p/colab/acc_1/home"));
        assert_eq!(
            env["CLOUDSDK_CONFIG"].as_deref(),
            Some("/p/colab/acc_1/gcloud")
        );
        assert_eq!(
            env["PYTHON_KEYRING_BACKEND"].as_deref(),
            Some("keyring.backends.null.Keyring")
        );
        assert_eq!(env["GOOGLE_APPLICATION_CREDENTIALS"], None, "removed");
        let args: Vec<_> = c
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "--auth",
                "adc",
                "--config",
                "/p/colab/acc_1/sessions.json",
                "sessions"
            ]
        );
        assert!(login_command(dir).starts_with("CLOUDSDK_CONFIG=/p/colab/acc_1/gcloud gcloud auth application-default login --scopes=openid,"));
    }
}
