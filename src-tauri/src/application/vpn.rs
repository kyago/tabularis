//! Per-connection VPN: bring up the VPN a connection needs before it connects.
//!
//! Only one VPN is up at a time on macOS, so switching to a connection's VPN
//! drops whatever VPN other open connections use. The UI warns about that.

use crate::models::ConnectionParams;
use std::process::Command;
use std::time::{Duration, Instant};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const POLL_INTERVAL: Duration = Duration::from_millis(500);

/// Runs a program and returns (success, stdout). Swapped out in tests.
pub trait Runner {
    fn run(&self, program: &str, args: &[&str]) -> Result<(bool, String), String>;
    fn sleep(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

pub struct ProcessRunner;

impl Runner for ProcessRunner {
    fn run(&self, program: &str, args: &[&str]) -> Result<(bool, String), String> {
        let output = Command::new(program)
            .args(args)
            .output()
            .map_err(|error| format!("Failed to run {program}: {error}"))?;
        Ok((
            output.status.success(),
            String::from_utf8_lossy(&output.stdout).into_owned(),
        ))
    }
}

fn has_check(params: &ConnectionParams) -> bool {
    params
        .vpn_check
        .as_deref()
        .is_some_and(|c| !c.trim().is_empty())
}

fn configured(params: &ConnectionParams) -> Option<(&str, &str)> {
    let kind = params.vpn_kind.as_deref()?.trim();
    let target = params.vpn_target.as_deref()?.trim();
    (!kind.is_empty() && !target.is_empty()).then_some((kind, target))
}

/// An imported connection must not bring shell commands with it: drop a
/// "command" VPN so the user re-enters it. Tailscale and system VPNs only name
/// a profile, so they are kept.
pub fn strip_imported_command(params: &mut ConnectionParams) {
    if params.vpn_kind.as_deref() == Some("command") {
        params.vpn_kind = None;
        params.vpn_target = None;
        params.vpn_check = None;
    }
}

/// Make sure the connection's VPN is up. A connection without a VPN is a no-op.
pub fn ensure_vpn(params: &ConnectionParams) -> Result<(), String> {
    ensure_vpn_with(params, &ProcessRunner, CONNECT_TIMEOUT, true)
}

/// For AI (MCP) access: switch only when the connection allows it, otherwise
/// fail with a clear message instead of silently cutting off other connections.
pub fn ensure_vpn_for_ai(params: &ConnectionParams) -> Result<(), String> {
    let allowed = params.vpn_allow_ai == Some(true);
    ensure_vpn_with(params, &ProcessRunner, CONNECT_TIMEOUT, allowed)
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
    let is_up = || -> Result<bool, String> {
        match kind {
            "tailscale" => tailscale_is_up(runner, target),
            "system" => Ok(runner
                .run("scutil", &["--nc", "status", target])?
                .1
                .lines()
                .next()
                == Some("Connected")),
            "command" => match params.vpn_check.as_deref().map(str::trim) {
                Some(check) if !check.is_empty() => Ok(runner.run("/bin/sh", &["-c", check])?.0),
                // Without a check the start command alone has to be trusted.
                _ => Ok(false),
            },
            other => Err(format!("Unknown VPN type: {other}")),
        }
    };
    if is_up()? {
        return Ok(());
    }
    if !may_switch {
        if kind == "command" && !has_check(params) {
            // No check command: we cannot tell, so let the query try.
            return Ok(());
        }
        return Err(format!(
            "This connection needs VPN \"{target}\", which is not connected. \
             Connect it in Tabularis, or allow AI to switch the VPN in the connection settings."
        ));
    }
    log::info!("Starting VPN ({kind}) for connection");
    let (ok, _) = match kind {
        "tailscale" => {
            let (ok, out) = runner.run("tailscale", &["switch", target])?;
            if !ok {
                (ok, out)
            } else {
                // `switch` can leave the new profile stopped.
                runner.run("tailscale", &["up"])?
            }
        }
        "system" => runner.run("scutil", &["--nc", "start", target])?,
        _ => runner.run("/bin/sh", &["-c", target])?,
    };
    if !ok {
        return Err(format!("Failed to start VPN \"{target}\""));
    }
    if kind == "command" && !has_check(params) {
        return Ok(());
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
    let (_, list) = runner.run("tailscale", &["switch", "--list", "--json"])?;
    let profiles: Vec<serde_json::Value> = serde_json::from_str(&list)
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
    let (_, status) = runner.run("tailscale", &["status", "--json"])?;
    let status: serde_json::Value = serde_json::from_str(&status).unwrap_or_default();
    Ok(status["BackendState"] == "Running")
}

#[cfg(test)]
#[path = "vpn_tests.rs"]
mod tests;
