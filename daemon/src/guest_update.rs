//! `guest.update` job: snapshot one container, then update its packages or its community-scripts app.
use crate::executor::{clean_command, resolve_script, End, Scope, LOG_CAP};
use std::path::Path;
use std::process::Command;

// Followed by the time, so a new snapshot never has to replace the one an earlier, failed update left behind.
const SNAPSHOT: &str = "overwatch-preupdate-";

// Static script, run by the container's own shell. Keeps local config files when a package ships a new one.
const OS_UPDATE: &str = r#"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH
if command -v apt-get >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update && apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold dist-upgrade
elif command -v apk >/dev/null; then
  apk -U upgrade
else
  echo "no supported package manager (apt or apk) in this container"; exit 1
fi"#;

fn pct(args: &[&str]) -> Command {
    let mut c = clean_command("pct");
    c.args(args);
    c
}

/// `exec` runs one command and returns how it ended with its output. The first step that fails ends the job.
pub fn run(vmid: u32, scope: Scope, scripts_dir: &Path, now: i64, mut exec: impl FnMut(Command) -> (End, String)) -> (End, String) {
    let id = vmid.to_string();
    let snapshot = format!("{SNAPSHOT}{now}");
    let mut log = String::new();
    let mut step = |title: &str, cmd: Command, log: &mut String| -> Result<String, End> {
        let (end, out) = exec(cmd);
        log.push_str(&format!("== {title}\n{out}\n"));
        match end {
            End::Exited(Some(0)) => Ok(out),
            End::Exited(code) => {
                log.push_str(&format!("{title}: failed\n"));
                Err(End::Exited(code.or(Some(1))))
            }
            stopped => Err(stopped),
        }
    };
    let mut older = Vec::new();
    let mut made = false;
    let mut all = || -> Result<(), End> {
        let updater = match scope {
            Scope::App => Some(resolve_script(scripts_dir, "tools/pve/update-apps.sh").map_err(|e| {
                log.push_str(&format!("{e}\n"));
                End::Exited(Some(1))
            })?),
            Scope::Os => None,
        };
        // No update without a way back.
        let list = step("list snapshots", pct(&["listsnapshot", &id]), &mut log)?;
        older.extend(list.split_whitespace().filter(|w| w.starts_with(SNAPSHOT)).map(String::from));
        step("snapshot", pct(&["snapshot", &id, &snapshot, "--description", "Before an update from Overwatch"]), &mut log)?;
        made = true;
        let Some(script) = updater else {
            return step("update packages", pct(&["exec", &id, "--", "sh", "-c", OS_UPDATE]), &mut log).map(|_| ());
        };
        let mut cmd = clean_command("bash");
        cmd.arg(script)
            .env("var_container", &id)
            .env("var_unattended", "yes")
            .env("var_skip_confirm", "yes")
            .env("var_backup", "no")
            .env("var_auto_reboot", "no")
            .current_dir(scripts_dir);
        let out = step("update the app", cmd, &mut log)?;
        // The updater also exits 0 when it skipped the container or its update failed.
        match app_status(&out, vmid) {
            Some(s) if s == "OK" => Ok(()),
            s => {
                log.push_str(&format!("the updater reported {}\n", s.as_deref().unwrap_or("no result for this container")));
                Err(End::Exited(Some(1)))
            }
        }
    };
    let end = all().err().unwrap_or(End::Exited(Some(0)));
    if matches!(end, End::Exited(Some(0))) {
        // Only now: after a failed update an older snapshot can be the only one of a working container.
        for old in &older {
            // The update itself succeeded; one that stays is in the log, and the next update tries again.
            let _ = step("delete an older snapshot", pct(&["delsnapshot", &id, old]), &mut log);
        }
    } else if !older.is_empty() {
        log.push_str(&format!("Older snapshots are kept: {}\n", older.join(", ")));
    }
    if made {
        log.push_str(&format!("To go back: pct rollback {vmid} {snapshot}\n"));
    }
    // The hub keeps 64 KiB; the end of the log says what went wrong.
    let cut = (log.len().saturating_sub(LOG_CAP)..log.len()).find(|i| log.is_char_boundary(*i)).unwrap_or(0);
    (end, log.split_off(cut))
}

/// STATUS from the updater's summary table: `  <ctid>  <service>  <STATUS>  <details>`, with colour codes.
fn app_status(out: &str, vmid: u32) -> Option<String> {
    let id = vmid.to_string();
    out.lines().rev().find_map(|l| {
        let plain = strip_ansi(l);
        let mut w = plain.split_whitespace();
        (w.next() == Some(id.as_str())).then(|| w.nth(1).map(String::from)).flatten()
    })
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            chars.by_ref().find(|c| c.is_ascii_alphabetic());
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scripts() -> tempdir::Dir {
        let d = tempdir::Dir::new();
        std::fs::create_dir_all(d.0.join("tools/pve")).unwrap();
        std::fs::write(d.0.join("tools/pve/update-apps.sh"), "").unwrap();
        d
    }
    mod tempdir {
        pub struct Dir(pub std::path::PathBuf);
        impl Dir {
            pub fn new() -> Dir {
                static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
                let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let p = std::env::temp_dir().join(format!("ow-gu-{}-{n}", std::process::id()));
                std::fs::create_dir_all(&p).unwrap();
                Dir(p)
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    /// Runs an update against scripted (exit code, output) answers; returns the end code, the calls and the log.
    fn run_with(scope: Scope, answers: &[(i32, &str)]) -> (Option<i32>, Vec<String>, String) {
        let d = scripts();
        let mut calls = Vec::new();
        let mut answers = answers.iter();
        let (end, log) = run(641, scope, &d.0, 1766361600, |cmd| {
            let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
            calls.push(format!("{} {}", cmd.get_program().to_string_lossy(), args.join(" ")));
            let (code, out) = answers.next().expect("an unexpected extra command");
            (End::Exited(Some(*code)), out.to_string())
        });
        let End::Exited(code) = end else { panic!("not an exit") };
        (code, calls, log)
    }

    #[test]
    fn deletes_older_snapshots_only_after_the_update_worked() {
        let list = "`-> overwatch-preupdate-1766 2026\n `-> mine 2026\n  `-> current";
        let (code, calls, log) = run_with(Scope::Os, &[(0, list), (0, ""), (0, ""), (0, "")]);
        assert_eq!((code, calls.len()), (Some(0), 4));
        assert!(calls[1].starts_with("pct snapshot 641 overwatch-preupdate-1766361600"));
        assert!(calls[2].starts_with("pct exec 641 -- sh -c "));
        assert_eq!(calls[3], "pct delsnapshot 641 overwatch-preupdate-1766");
        assert!(log.contains("pct rollback 641 overwatch-preupdate-1766361600"), "{log}");
        // A failed update, or no new snapshot: the older one stays.
        let (code, calls, log) = run_with(Scope::Os, &[(0, list), (0, ""), (100, "E: broken")]);
        assert_eq!((code, calls.len()), (Some(100), 3));
        assert!(log.contains("kept: overwatch-preupdate-1766\n"), "{log}");
        assert_eq!(run_with(Scope::Os, &[(0, list), (255, "no space")]).1.len(), 2);
        // A snapshot that cannot be deleted does not make the update a failure.
        assert_eq!(run_with(Scope::Os, &[(0, list), (0, ""), (0, ""), (1, "busy")]).0, Some(0));
    }

    #[test]
    fn does_not_update_without_a_snapshot() {
        let (code, calls, log) = run_with(Scope::App, &[(0, "`-> current"), (255, "snapshot feature is not available")]);
        assert_eq!((code, calls.len()), (Some(255), 2));
        assert!(log.contains("not available") && log.contains("snapshot: failed") && !log.contains("rollback"), "{log}");
    }

    #[test]
    fn an_app_update_counts_only_when_the_updater_says_ok() {
        let run = |table: &str| run_with(Scope::App, &[(0, "current"), (0, ""), (0, table)]);
        assert_eq!(run("  641       linkding                \u{1b}[1;92mOK        \u{1b}[m  updated\n").0, Some(0));
        let (code, _, log) = run("  641       linkding                \u{1b}[33mSKIPPED   \u{1b}[m  no update script\n");
        assert_eq!(code, Some(1));
        assert!(log.contains("reported SKIPPED") && log.contains("pct rollback 641"), "{log}");
        assert_eq!(run("  629       other   OK\n").0, Some(1), "another container's line");
        assert_eq!(run("").0, Some(1));
    }
}
