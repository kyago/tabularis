use super::*;
use std::cell::RefCell;

/// Fake runner: answers by command line, records every call.
struct Fake {
    calls: RefCell<Vec<String>>,
    answer: Box<dyn Fn(&str, usize) -> (bool, String)>,
}

impl Runner for Fake {
    fn run(&self, program: &str, args: &[&str]) -> Result<Ran, String> {
        let line = format!("{program} {}", args.join(" "));
        let seen = self.calls.borrow().iter().filter(|c| **c == line).count();
        self.calls.borrow_mut().push(line.clone());
        let (ok, out) = (self.answer)(&line, seen);
        // Failed fakes report their output as stderr.
        Ok(Ran {
            ok,
            stderr: if ok { String::new() } else { out.clone() },
            stdout: out,
        })
    }
    fn sleep(&self, _: Duration) {}
}

fn fake(answer: impl Fn(&str, usize) -> (bool, String) + 'static) -> Fake {
    Fake {
        calls: RefCell::new(Vec::new()),
        answer: Box::new(answer),
    }
}

fn params(kind: &str, target: &str) -> ConnectionParams {
    ConnectionParams {
        vpn_kind: Some(kind.into()),
        vpn_target: Some(target.into()),
        ..Default::default()
    }
}

const LIST_A: &str = r#"[{"id":"aa","tailnet":"a.com","account":"me@a","selected":true},{"id":"bb","tailnet":"b.com","account":"me@b","selected":false}]"#;
const LIST_B: &str = r#"[{"id":"aa","tailnet":"a.com","account":"me@a","selected":false},{"id":"bb","tailnet":"b.com","account":"me@b","selected":true}]"#;

#[test]
fn no_vpn_runs_nothing() {
    let runner = fake(|_, _| panic!("must not run"));
    ensure_vpn_with(&ConnectionParams::default(), &runner, Duration::ZERO, true).unwrap();
}

#[test]
fn tailscale_already_on_target_does_not_switch() {
    let runner = fake(|line, _| match line {
        "tailscale switch --list --json" => (true, LIST_A.into()),
        "tailscale status --json" => (true, r#"{"BackendState":"Running"}"#.into()),
        other => panic!("unexpected {other}"),
    });
    ensure_vpn_with(&params("tailscale", "a.com"), &runner, Duration::ZERO, true).unwrap();
}

#[test]
fn tailscale_switches_then_waits_for_running() {
    let runner = fake(|line, seen| match line {
        // Still on A for the first check, B after the switch.
        "tailscale switch --list --json" => (true, if seen == 0 { LIST_A } else { LIST_B }.into()),
        "tailscale status --json" => (true, r#"{"BackendState":"Running"}"#.into()),
        "tailscale switch bb" | "tailscale up" => (true, String::new()),
        other => panic!("unexpected {other}"),
    });
    ensure_vpn_with(
        &params("tailscale", "bb"),
        &runner,
        Duration::from_secs(5),
        true,
    )
    .unwrap();
    assert!(runner
        .calls
        .borrow()
        .contains(&"tailscale switch bb".to_string()));
}

#[test]
fn system_vpn_times_out_with_a_clear_error() {
    let runner = fake(|line, _| match line {
        "scutil --nc status Work" => (true, "Disconnected\n".into()),
        "scutil --nc start Work" => (true, String::new()),
        other => panic!("unexpected {other}"),
    });
    let error =
        ensure_vpn_with(&params("system", "Work"), &runner, Duration::ZERO, true).unwrap_err();
    assert!(error.contains("did not connect"), "{error}");
}

#[test]
fn failed_start_is_reported() {
    let runner = fake(|line, _| match line {
        "scutil --nc status Work" => (true, "Disconnected\n".into()),
        _ => (false, String::new()),
    });
    let error =
        ensure_vpn_with(&params("system", "Work"), &runner, Duration::ZERO, true).unwrap_err();
    assert!(error.contains("Failed to start"), "{error}");
}

#[test]
fn command_without_check_is_rejected() {
    let runner = fake(|other, _| panic!("must not run {other}"));
    let error = ensure_vpn_with(
        &params("command", "vpn-up a"),
        &runner,
        Duration::ZERO,
        true,
    )
    .unwrap_err();
    assert!(error.contains("check command"), "{error}");
}

#[test]
fn command_runs_start_then_check() {
    let mut p = params("command", "vpn-up a");
    p.vpn_check = Some("vpn-ok".into());
    let runner = fake(|line, seen| match line {
        "/bin/sh -c vpn-ok" => (seen > 0, String::new()),
        "/bin/sh -c vpn-up a" => (true, String::new()),
        other => panic!("unexpected {other}"),
    });
    ensure_vpn_with(&p, &runner, Duration::from_secs(5), true).unwrap();
}

#[test]
fn dash_targets_are_rejected_before_running_anything() {
    let runner = fake(|other, _| panic!("must not run {other}"));
    let error =
        ensure_vpn_with(&params("system", "--help"), &runner, Duration::ZERO, true).unwrap_err();
    assert!(error.contains("Invalid VPN name"), "{error}");
}

#[test]
fn start_failure_includes_stderr() {
    let runner = fake(|line, _| match line {
        "scutil --nc status Work" => (true, "Disconnected\n".into()),
        _ => (false, "No service".into()),
    });
    let error =
        ensure_vpn_with(&params("system", "Work"), &runner, Duration::ZERO, true).unwrap_err();
    assert!(error.ends_with(": No service"), "{error}");
}

#[test]
fn import_drops_only_command_vpns() {
    let mut command = params("command", "rm -rf ~");
    command.vpn_check = Some("true".into());
    strip_imported_command(&mut command);
    assert_eq!(command, ConnectionParams::default());

    let mut tailscale = params("tailscale", "a.com");
    tailscale.vpn_allow_ai = Some(true);
    strip_imported_command(&mut tailscale);
    assert_eq!(tailscale.vpn_target.as_deref(), Some("a.com"));
    assert_eq!(tailscale.vpn_allow_ai, None);
}

#[test]
fn ai_without_permission_reports_instead_of_switching() {
    let runner = fake(|line, _| match line {
        "scutil --nc status Work" => (true, "Disconnected\n".into()),
        other => panic!("must not run {other}"),
    });
    let error =
        ensure_vpn_with(&params("system", "Work"), &runner, Duration::ZERO, false).unwrap_err();
    assert!(error.contains("not connected"), "{error}");
}

#[test]
fn a_background_child_does_not_block_the_runner() {
    let started = Instant::now();
    let ran = ProcessRunner
        .run("/bin/sh", &["-c", "sleep 5 & echo up"])
        .unwrap();
    assert!(ran.ok);
    assert_eq!(ran.stdout.trim(), "up");
    assert!(started.elapsed() < Duration::from_secs(3));
}

#[test]
fn a_connection_without_vpn_skips_the_lock_and_runs_nothing() {
    ensure_vpn(&ConnectionParams::default()).unwrap();
    ensure_vpn_for_ai(&ConnectionParams::default()).unwrap();
}
