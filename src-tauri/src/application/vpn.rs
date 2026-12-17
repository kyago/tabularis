//! Per-connection VPN: bring up the VPN a connection needs before it connects.
//!
//! Only one VPN is up at a time on macOS, so switching to a connection's VPN
//! drops whatever VPN other open connections use. The UI warns about that.

use crate::models::ConnectionParams;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// A single start or status command; a client that never exits must not hang the connect.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const POLL_INTERVAL: Duration = Duration::from_millis(500);

/// What a command left behind.
pub struct Ran {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Runs a program. Swapped out in tests.
pub trait Runner {
    fn run(&self, program: &str, args: &[&str]) -> Result<Ran, String>;
    fn sleep(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

pub struct ProcessRunner;

impl Runner for ProcessRunner {
    fn run(&self, program: &str, args: &[&str]) -> Result<Ran, String> {
        // Finder-launched apps and the MCP process lack Homebrew/usr-local dirs on PATH.
        let path = crate::ssm_tunnel::search_path();
        let resolved = std::env::current_dir()
            .ok()
            .and_then(|cwd| which::which_in(program, Some(&path), cwd).ok());
        // Output goes to files, not pipes: a VPN client that leaves a background
        // child holding a pipe open would otherwise block us forever.
        let stdout = tempfile::tempfile().map_err(|e| e.to_string())?;
        let stderr = tempfile::tempfile().map_err(|e| e.to_string())?;
        let mut command = Command::new(resolved.as_deref().unwrap_or(program.as_ref()));
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Own process group, so a timeout also stops what `sh -c` started.
            command.process_group(0);
        }
        let mut child = command
            .args(args)
            .env("PATH", &path)
            .stdin(Stdio::null())
            .stdout(stdout.try_clone().map_err(|e| e.to_string())?)
            .stderr(stderr.try_clone().map_err(|e| e.to_string())?)
            .spawn()
            .map_err(|error| format!("Failed to run {program}: {error}"))?;
        let read = |file: &std::fs::File| {
            use std::io::{Read, Seek};
            let mut file = file;
            let mut text = String::new();
            let _ = file.rewind();
            let _ = file.read_to_string(&mut text);
            text
        };
        let started = Instant::now();
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                break status;
            }
            if started.elapsed() >= COMMAND_TIMEOUT {
                #[cfg(unix)]
                // SAFETY: signals the process group this child leads.
                unsafe {
                    libc::kill(-(child.id() as i32), libc::SIGKILL);
                }
                let _ = child.kill();
                let _ = child.wait();
                // Keep what it printed: `tailscale up` waiting for login prints the URL.
                let output = format!("{}{}", read(&stdout), read(&stderr));
                let what = format!(
                    "{program} did not finish within {}s",
                    COMMAND_TIMEOUT.as_secs()
                );
                return Err(match output.trim() {
                    "" => what,
                    output => format!("{what}: {output}"),
                });
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        Ok(Ran {
            ok: status.success(),
            stdout: read(&stdout),
            stderr: read(&stderr),
        })
    }
}

fn configured(params: &ConnectionParams) -> Option<(&str, &str)> {
    let kind = params.vpn_kind.as_deref()?.trim();
    let target = params.vpn_target.as_deref()?.trim();
    (!kind.is_empty() && !target.is_empty()).then_some((kind, target))
}

/// Imported connections must not bring shell commands or a pre-granted AI
/// permission with them. Tailscale and system VPNs only name a profile.
pub fn strip_imported_command(params: &mut ConnectionParams) {
    params.vpn_allow_ai = None;
    if params.vpn_kind.as_deref() == Some("command") {
        params.vpn_kind = None;
        params.vpn_target = None;
        params.vpn_check = None;
    }
}

/// Make sure the connection's VPN is up. A connection without a VPN is a no-op.
pub fn ensure_vpn(params: &ConnectionParams) -> Result<(), String> {
    locked(params, || {
        ensure_vpn_with(params, &ProcessRunner, CONNECT_TIMEOUT, true)
    })
}

/// For AI (MCP) access: switch only when the connection allows it, otherwise
/// fail with a clear message instead of silently cutting off other connections.
pub fn ensure_vpn_for_ai(params: &ConnectionParams) -> Result<(), String> {
    let allowed = params.vpn_allow_ai == Some(true);
    locked(params, || {
        ensure_vpn_with(params, &ProcessRunner, CONNECT_TIMEOUT, allowed)
    })
}

/// Longest a connect waits for another process's VPN switch to finish.
const LOCK_WAIT: Duration = Duration::from_secs(150);

/// One VPN check or switch at a time across the app and MCP processes: an
/// exclusive lock on a file in the config dir both of them use (flock also
/// excludes threads that open it separately). Connections without a VPN skip it.
fn locked(
    params: &ConnectionParams,
    operation: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    use fs2::FileExt;
    if configured(params).is_none() {
        return Ok(());
    }
    let path = crate::paths::get_app_config_dir().join("vpn.lock");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(|error| format!("Failed to open VPN lock: {error}"))?;
    let started = Instant::now();
    while file.try_lock_exclusive().is_err() {
        if started.elapsed() >= LOCK_WAIT {
            return Err("Another VPN switch is still running; try again shortly".to_string());
        }
        std::thread::sleep(POLL_INTERVAL);
    }
    let result = operation();
    let _ = FileExt::unlock(&file);
    result
}

fn failure(what: &str, ran: &Ran) -> String {
    let detail = ran.stderr.trim();
    if detail.is_empty() {
        what.to_string()
    } else {
        format!("{what}: {detail}")
    }
}

pub fn ensure_vpn_with(
    params: &ConnectionParams,
    runner: &dyn Runner,
    timeout: Duration,
    may_switch: bool,
) -> Result<(), String> {
    let Some((kind, target)) = configured(params) else {
        return Ok(());
    };
    // A leading dash would be read as an option by `tailscale` or `scutil`.
    if kind != "command" && target.starts_with('-') {
        return Err(format!("Invalid VPN name \"{target}\""));
    }
    let check = params
        .vpn_check
        .as_deref()
        .map(str::trim)
        .filter(|check| !check.is_empty());
    if kind == "command" && check.is_none() {
        // Without a check every connect would re-run the start command.
        return Err("A custom-command VPN needs a check command".to_string());
    }
    let is_up = || -> Result<bool, String> {
        match kind {
            "tailscale" => tailscale_is_up(runner, target),
            "system" => Ok(runner
                .run("scutil", &["--nc", "status", target])?
                .stdout
                .lines()
                .next()
                == Some("Connected")),
            "command" => Ok(runner
                .run("/bin/sh", &["-c", check.unwrap_or_default()])?
                .ok),
            other => Err(format!("Unknown VPN type: {other}")),
        }
    };
    if is_up()? {
        return Ok(());
    }
    if !may_switch {
        return Err(format!(
            "This connection needs VPN \"{target}\", which is not connected. \
             Connect it in Tabularis, or allow AI to switch the VPN in the connection settings."
        ));
    }
    log::info!("Starting VPN ({kind}) for connection");
    let ran = match kind {
        "tailscale" => {
            let switched = runner.run("tailscale", &["switch", target])?;
            if !switched.ok {
                switched
            } else {
                // `switch` can leave the new profile stopped.
                runner.run("tailscale", &["up"])?
            }
        }
        "system" => runner.run("scutil", &["--nc", "start", target])?,
        _ => runner.run("/bin/sh", &["-c", target])?,
    };
    if !ran.ok {
        return Err(failure(&format!("Failed to start VPN \"{target}\""), &ran));
    }
    let started = Instant::now();
    loop {
        if is_up()? {
            return Ok(());
        }
        if started.elapsed() >= timeout {
            return Err(format!(
                "VPN \"{target}\" did not connect within {}s",
                timeout.as_secs()
            ));
        }
        runner.sleep(POLL_INTERVAL);
    }
}

fn tailscale_is_up(runner: &dyn Runner, target: &str) -> Result<bool, String> {
    let list = runner.run("tailscale", &["switch", "--list", "--json"])?;
    let profiles: Vec<serde_json::Value> = serde_json::from_str(&list.stdout)
        .map_err(|error| format!("Unexpected `tailscale switch --list` output: {error}"))?;
    let selected = profiles.iter().find(|p| p["selected"] == true);
    let matches = selected.is_some_and(|p| {
        ["id", "nickname", "tailnet", "account"]
            .iter()
            .any(|key| p[*key].as_str() == Some(target))
    });
    if !matches {
        return Ok(false);
    }
    let status = runner.run("tailscale", &["status", "--json"])?;
    let status: serde_json::Value = serde_json::from_str(&status.stdout).unwrap_or_default();
    Ok(status["BackendState"] == "Running")
}

#[cfg(test)]
#[path = "vpn_tests.rs"]
mod tests;
