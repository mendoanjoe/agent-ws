//! Colab through the official CLI (github.com/googlecolab/google-colab-cli), one
//! isolated profile per cloud account.
//!
//! The Colab CLI keeps its OAuth token in the OS keyring under a fixed name and its
//! sessions in `~/.config/colab-cli`, so two accounts on one device would share both.
//! Each account therefore runs it with its own HOME/XDG dirs, its own `--config`
//! sessions file, `--auth adc` reading Application Default Credentials from its own
//! `CLOUDSDK_CONFIG`, and the null keyring backend so no token reaches the shared
//! keychain. `colab ssh -s NAME` creates a runtime when NAME is missing, so callers
//! must check [`has_session`] against `colab sessions` first.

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

/// Whether `colab sessions` output lists `name` as a whole word.
// shortcut: matches a whole token on any line; switch to a JSON listing if the CLI adds one.
pub fn has_session(listing: &str, name: &str) -> bool {
    !name.is_empty()
        && listing.lines().any(|l| {
            l.split(|c: char| c.is_whitespace() || "|,[]()│".contains(c))
                .any(|t| t == name)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_listing_matches_whole_names_only() {
        let out = "NAME        ACCEL  STATUS\nmy-gpu      T4     running\n[?] orphan  -\n";
        assert!(has_session(out, "my-gpu"));
        assert!(has_session(out, "orphan"));
        assert!(!has_session(out, "my"));
        assert!(!has_session(out, "gpu"));
        assert!(!has_session("No active sessions.\n", "my-gpu"));
        assert!(!has_session("a  b\n", ""));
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
