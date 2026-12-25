//! Package updates of a Raspberry Pi itself: what is waiting (`osUpdates` section) and the `host.update` job that
//! installs them. The daemon's own service may not write to the system, so both run as a transient systemd unit, which
//! also lets an update that has started finish when the daemon restarts.
use super::Collected;
use crate::config::{Config, Role};
use crate::executor::{clean_command, execute, End, LOG_CAP};
use crate::util::{find_bin, iso_now, run_cmd};
use serde::Serialize;
use std::collections::BTreeMap;
use std::os::unix::fs::MetadataExt;
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const EVERY: Duration = Duration::from_secs(6 * 3600);
const UPDATE_UNIT: &str = "overwatch-os-update";
// The unit's output goes to a file: a pipe would break, and stop apt halfway, when the daemon restarts.
const LOG: &str = "/var/lib/overwatchd/os-update.log";

// Static script; prints key=value lines. A list that cannot be refreshed says little about what is waiting, so any
// failed source counts. The packages come first and are counted: of very long output only the end is kept. A package that is
// removed but left its settings behind (state "c") is not installed.
const CHECK: &str = r#"PATH=/usr/sbin:/usr/bin:/sbin:/bin; LC_ALL=C; export PATH LC_ALL
dpkg -l | awk '/^[a-z][^nc]/{print "p=" $2 "=" $3; n++} END{print "packages=" n+0}'
err=$(apt-get -qq -o APT::Update::Error-Mode=any update 2>&1) || echo "refresh=$(printf '%s\n' "$err" | grep '^E: ' | head -n 1 | cut -c 1-300)"
plan=$(apt-get -s -o Debug::NoLocking=1 dist-upgrade 2>/dev/null) || { echo "error=apt-get cannot plan an upgrade"; exit 0; }
echo "pending=$(printf '%s\n' "$plan" | grep -c '^Inst ')"
echo "security=$(printf '%s\n' "$plan" | grep '^Inst ' | grep -ci '(.*security')"
echo "removes=$(printf '%s\n' "$plan" | sed -n 's/^Remv \([^ ]*\).*/\1/p' | tr '\n' ' ')""#;

// Static script. A Pi that boots over the network gets its kernel from the server, so the kernel and firmware packages must
// stay as they are: they are held, and nothing is installed if one would still change.
const UPDATE: &str = r#"PATH=/usr/sbin:/usr/bin:/sbin:/bin; LC_ALL=C; DEBIAN_FRONTEND=noninteractive; export PATH LC_ALL DEBIAN_FRONTEND
keep="-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -o DPkg::Lock::Timeout=600 -o Dpkg::Use-Pty=0"
echo "== finish an earlier update that was cut off"
dpkg --force-confdef --force-confold --configure -a || exit 1
echo "== refresh the package lists"
apt-get -o APT::Update::Error-Mode=any update || exit 1
if stat -f -c %T / | grep -q '^nfs' || grep -qE '(^| )(nfsroot=|root=/dev/nfs)' /proc/cmdline; then
  for p in raspberrypi-kernel raspberrypi-kernel-headers raspberrypi-bootloader linux-image-rpi-2712 linux-image-rpi-v8 raspi-firmware \
    $(dpkg-query -W 'linux-image-*' 2>/dev/null | cut -f 1); do
    apt-mark hold "$p" 2>/dev/null
  done
  plan=$(apt-get -s $keep dist-upgrade) || { echo "apt-get cannot plan an upgrade"; exit 1; }
  if printf '%s\n' "$plan" | grep -E '^(Inst|Remv) (linux-image|linux-modules|linux-base-rpi|raspi-firmware|raspberrypi-(kernel|bootloader))'; then
    echo "Nothing was installed: this Pi gets its kernel from the network, and the packages above would no longer match it."; exit 1
  fi
fi
echo "== install the updates"
apt-get -y $keep dist-upgrade"#;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OsUpdatesSample {
    checked_at: String,
    pending: u32,
    security: u32,
    /// Packages the update removes, mostly because a newer one replaces them.
    removes: Vec<String>,
    /// Why the package lists could not be refreshed: the counts then come from old lists.
    refresh_error: Option<String>,
    /// Every installed package with its version; `None` when the list is not complete.
    #[serde(skip_serializing_if = "Option::is_none")]
    packages: Option<BTreeMap<String, String>>,
}

struct State {
    running: bool,
    last: Option<Instant>,
    ready: Option<Result<OsUpdatesSample, String>>,
}
static STATE: Mutex<State> = Mutex::new(State { running: false, last: None, ready: None });
/// One apt at a time: a check would hold the lock an update needs.
static APT: Mutex<()> = Mutex::new(());

/// This machine installs its own updates when asked: a Pi, run by systemd and apt, with the daemon as root.
pub fn allowed(cfg: &Config) -> bool {
    cfg.os_update.enabled
        && cfg.roles.contains(&Role::Pi)
        && std::fs::metadata("/proc/self").is_ok_and(|m| m.uid() == 0)
        && ["systemd-run", "systemd-inhibit", "apt-get"].iter().all(|b| find_bin(b).is_some())
}

/// Refreshing the lists takes longer than a report may wait: the check has its own thread, and the section is only
/// present when a new result is there.
pub fn collect() -> Collected<OsUpdatesSample> {
    let mut s = STATE.lock().ok()?;
    if s.ready.is_none() && !s.running && s.last.is_none_or(|t| t.elapsed() >= EVERY) && !updating() {
        // Set before the check starts, so an update that ends during it still gets a new one.
        s.last = Some(Instant::now());
        s.running = std::thread::Builder::new()
            .name("os-updates".into())
            .spawn(|| {
                let r = check();
                if let Ok(mut s) = STATE.lock() {
                    (s.running, s.ready) = (false, Some(r));
                }
            })
            .is_ok();
    }
    s.ready.take()
}

/// An update is being installed, perhaps started by a daemon that has been restarted since.
pub fn updating() -> bool {
    find_bin("systemctl").is_some_and(|b| run_cmd(&b, &["is-active", UPDATE_UNIT], None).is_ok())
}

fn unit(name: &str) -> Command {
    let mut c = clean_command("systemd-run");
    c.args(["--quiet", "--wait", "--collect", "--service-type=exec", "-p", "Nice=10"]).arg(format!("--unit={name}"));
    c
}

fn check() -> Result<OsUpdatesSample, String> {
    let _apt = APT.lock();
    let mut cmd = unit("overwatch-os-check");
    cmd.args(["--pipe", "-p", "RuntimeMaxSec=15min", "sh", "-c", CHECK]);
    match execute(cmd, None, |_| false) {
        (End::Exited(Some(0)), out) => parse(&out),
        (_, out) => Err(failure(&out)),
    }
}

/// Why the check ended early, without the package list that comes first.
fn failure(out: &str) -> String {
    let rest: Vec<_> = out.lines().filter(|l| !l.starts_with("p=") && !l.starts_with("packages=")).collect();
    format!("the check for updates failed: {}", rest.join("\n").trim().chars().take(300).collect::<String>())
}

fn parse(out: &str) -> Result<OsUpdatesSample, String> {
    let get = |k: &str| out.lines().find_map(|l| l.strip_prefix(k)?.strip_prefix('=')).map(str::trim);
    if let Some(e) = get("error") {
        return Err(e.into());
    }
    let n = |k: &str| get(k).and_then(|v| v.parse::<u32>().ok()).ok_or_else(|| format!("the check for updates gave no {k} count"));
    let refresh_error = get("refresh").map(|e| if e.is_empty() { "apt-get update failed".into() } else { e.to_string() });
    let removes = get("removes").unwrap_or_default().split_whitespace().map(String::from).collect();
    let lines: Vec<_> = out.lines().filter_map(|l| l.strip_prefix("p=")?.split_once('=')).collect();
    let complete = !lines.is_empty() && n("packages").is_ok_and(|c| c as usize == lines.len());
    let packages = complete.then(|| lines.into_iter().map(|(p, v)| (p.into(), v.into())).collect());
    Ok(OsUpdatesSample { checked_at: iso_now(), pending: n("pending")?, security: n("security")?, removes, refresh_error, packages })
}

fn update_command() -> Command {
    let mut c = unit(UPDATE_UNIT);
    c.arg("-p").arg(format!("StandardOutput=truncate:{LOG}"));
    // Half an update can leave a Pi that does not start: until it is done, a request to power off is refused.
    c.args(["-p", "StandardError=inherit", "systemd-inhibit", "--what=shutdown", "--mode=block"]);
    c.args(["--who=Overwatch", "--why=Installing package updates", "sh", "-c", UPDATE]);
    c
}

fn log_tail() -> String {
    let log = std::fs::read(LOG).unwrap_or_default();
    String::from_utf8_lossy(&log[log.len().saturating_sub(LOG_CAP - 1024)..]).into_owned()
}

/// Installs everything that is waiting. Nothing stops an update that has started: not a cancel, not the hub's deadline.
pub fn run(mut progress: impl FnMut(&str)) -> (End, String) {
    let _apt = APT.lock();
    let _ = std::fs::remove_file(LOG);
    let (end, out) = execute(update_command(), None, |_| {
        progress(&log_tail());
        false
    });
    // Only the command that waits was killed then; the unit goes on, and until it ends no other Pi may start.
    while matches!(end, End::TimedOut) && updating() {
        std::thread::sleep(Duration::from_secs(60));
    }
    if let Ok(mut s) = STATE.lock() {
        s.last = None;
    }
    let log = format!("{}{out}", log_tail());
    match end {
        End::TimedOut => (End::Exited(None), format!("{log}\nIt took longer than 2 hours. It has ended now, but nobody saw how.\n")),
        end => (end, log),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_check_and_never_calls_a_failure_up_to_date() {
        let s = parse("pending=42\nsecurity=12\nremoves=libcamera0.7 \n").unwrap();
        assert_eq!((s.pending, s.security, s.removes, s.refresh_error), (42, 12, vec!["libcamera0.7".to_string()], None));
        let s = parse("refresh=E: Failed to fetch http://deb.debian.org\npending=0\nsecurity=0\n").unwrap();
        assert_eq!(s.refresh_error.as_deref(), Some("E: Failed to fetch http://deb.debian.org"));
        assert!(parse("refresh=\npending=0\nsecurity=0\n").unwrap().refresh_error.is_some());
        assert!(parse("error=apt-get cannot plan an upgrade\n").is_err());
        assert!(parse("").is_err(), "no answer is not zero updates");
    }

    #[test]
    fn a_package_list_that_is_cut_short_is_no_list() {
        let packages = |out: &str| parse(&format!("{out}pending=0\nsecurity=0\n")).unwrap().packages;
        let all = packages("p=adduser=3.152\np=libc6:arm64=2.41-12+deb13u1\npackages=2\n").unwrap();
        assert_eq!(all["libc6:arm64"], "2.41-12+deb13u1");
        assert_eq!(packages("c6:arm64=2.41-12\np=adduser=3.152\npackages=2\n"), None);
        assert_eq!(packages("packages=0\n"), None);
    }

    #[test]
    fn a_failed_check_says_why_and_not_which_packages() {
        let out = "p=adduser=3.152\np=apt=3.0.3\npackages=2\nFinished with result: timeout\n";
        assert_eq!(failure(out), "the check for updates failed: Finished with result: timeout");
    }

    #[test]
    fn lists_installed_packages_and_not_removed_ones() {
        let line = CHECK.lines().find(|l| l.starts_with("dpkg -l")).unwrap().replacen("dpkg -l", "cat", 1);
        let file = std::env::temp_dir().join(format!("overwatchd-dpkg-{}", std::process::id()));
        std::fs::write(
            &file,
            "||/ Name Version\n+++-====\nii  apt 3.0.3 arm64 x\nhi  linux 6.18 arm64 x\niU  half 2 all x\nrc  gone 1 all x\n",
        )
        .unwrap();
        let out = Command::new("sh").args(["-c", &line]).stdin(std::fs::File::open(&file).unwrap()).output().unwrap();
        std::fs::remove_file(&file).unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "p=apt=3.0.3\np=linux=6.18\np=half=2\npackages=3\n");
    }

    #[test]
    fn scripts_survive_systemd() {
        // systemd replaces these in a command line before the shell sees them.
        for script in [CHECK, UPDATE] {
            assert!(!script.contains("${") && !script.contains("$$"), "{script}");
        }
    }

    #[test]
    fn only_a_pi_updates_itself() {
        for (toml, why) in
            [("roles = [\"pve\"]", "not a Pi"), ("roles = [\"pi\"]\n[os_update]\nenabled = false", "switched off on the machine")]
        {
            assert!(!allowed(&Config::parse(toml).unwrap()), "{why}");
        }
    }

    #[test]
    fn an_update_blocks_power_off_and_does_not_write_to_the_daemon() {
        let c = update_command();
        let args: Vec<_> = c.get_args().map(|a| a.to_string_lossy()).collect();
        let at = |x: &str| args.iter().position(|a| a == x).unwrap_or_else(|| panic!("no {x} in {args:?}"));
        assert!(at("systemd-inhibit") < at("--what=shutdown") && at("--mode=block") < at("sh"));
        assert!(args.contains(&"StandardOutput=truncate:/var/lib/overwatchd/os-update.log".into()));
        assert!(!args.contains(&"--pipe".into()));
    }
}
