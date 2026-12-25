//! Executor: pulls closed-set jobs from the hub: installs a community script, updates one container or this machine.
//! Everything from the hub is re-validated here; nothing free-form ever reaches a shell.
use crate::collectors::os_updates;
use crate::guest_update;
use crate::hub::{Ack, Hub};
use crate::util::{iso_now, run_cmd};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_secs(10);
// A machine that only updates itself is asked for that rarely.
const POLL_UPDATES: Duration = Duration::from_secs(60);
pub const LOG_CAP: usize = 64 * 1024;
const JOB_TIMEOUT: Duration = Duration::from_secs(2 * 3600);
const PROGRESS_EVERY: Duration = Duration::from_secs(5);

#[derive(Deserialize, Debug)]
#[serde(tag = "kind")]
pub enum Spec {
    #[serde(rename = "community-script.install")]
    CommunityScriptInstall { app: String, ctid: u32, hostname: String, mac: String, bridge: Option<String>, vlan: Option<u32> },
    #[serde(rename = "guest.update")]
    GuestUpdate { vmid: u32, scope: Scope },
    #[serde(rename = "host.update")]
    HostUpdate,
}

#[derive(Deserialize, Debug, PartialEq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Os,
    App,
}

#[derive(Debug, PartialEq)]
pub enum Task {
    Install(Install),
    Update { vmid: u32, scope: Scope },
    HostUpdate,
}

/// What this machine lets the hub start here. Decided by its own config only.
pub struct Allowed {
    /// `[executor]`: installs and container updates, with the scripts from this folder.
    pub scripts_dir: Option<PathBuf>,
    pub os_update: bool,
}

static JOBS: AtomicUsize = AtomicUsize::new(0);
static TAKING: Mutex<()> = Mutex::new(());
/// None while a job runs: the daemon must not replace itself then, nobody would hear how the job ended. No job is taken
/// while the caller holds the guard.
pub fn idle() -> Option<MutexGuard<'static, ()>> {
    let guard = TAKING.lock().unwrap_or_else(|e| e.into_inner());
    (JOBS.load(Ordering::Relaxed) == 0).then_some(guard)
}

/// Containers that are being updated now.
static UPDATING: Mutex<BTreeSet<u32>> = Mutex::new(BTreeSet::new());

const GUESTS_AT_ONCE: usize = 4;

/// Runs `f` when no other update of this container runs and there is room. The hub already sends them that way, but the ones
/// it gave up on (a hub restart) run on here.
fn one_per_guest<T>(vmid: u32, f: impl FnOnce() -> T) -> T {
    let updating = || UPDATING.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        let mut now = updating();
        if now.len() < GUESTS_AT_ONCE && now.insert(vmid) {
            break;
        }
        drop(now);
        std::thread::sleep(Duration::from_secs(1));
    }
    let r = f();
    updating().remove(&vmid);
    r
}

#[derive(Debug, PartialEq)]
pub struct Install {
    pub app: String,
    pub ctid: u32,
    pub hostname: String,
    pub mac: String,
    pub bridge: String,
    pub vlan: u32,
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub fn valid_app(app: &str) -> bool {
    !app.is_empty() && app.len() <= 64 && app.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn valid_hostname(h: &str) -> bool {
    let ok = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let (f, l) = (h.chars().next(), h.chars().last());
    !h.is_empty() && h.len() <= 63 && f.is_some_and(ok) && l.is_some_and(ok) && h.chars().all(|c| ok(c) || c == '-')
}

fn valid_bridge(b: &str) -> bool {
    b.len() <= 15
        && b.starts_with(|c: char| c.is_ascii_alphabetic())
        && b.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
}

/// Same constraints as the Zod schema, plus the convention link CTID LNN <-> MAC `02:ab:cd:00:0L:NN` <-> VLAN L.
pub fn validate(spec: Spec) -> Result<Task, String> {
    let (app, ctid, hostname, mac, bridge, vlan) = match spec {
        Spec::GuestUpdate { vmid, scope } if (100..=999_999_999).contains(&vmid) => return Ok(Task::Update { vmid, scope }),
        Spec::GuestUpdate { vmid, .. } => return Err(format!("invalid vmid {vmid}")),
        Spec::HostUpdate => return Ok(Task::HostUpdate),
        Spec::CommunityScriptInstall { app, ctid, hostname, mac, bridge, vlan } => (app, ctid, hostname, mac, bridge, vlan),
    };
    if !valid_app(&app) {
        return Err(format!("invalid app slug {app:?}"));
    }
    let (lane, n) = (ctid / 100, ctid % 100);
    if !(1..=9).contains(&lane) || n < 4 {
        return Err(format!("ctid {ctid} is outside the address plan (L04..L99, L 1..9)"));
    }
    if !valid_hostname(&hostname) {
        return Err(format!("invalid hostname {hostname:?}"));
    }
    let want = format!("02:ab:cd:00:0{lane}:{n:02}");
    if mac != want {
        return Err(format!("mac {mac:?} does not match ctid {ctid} (expected {want})"));
    }
    // Without them the scripts plug the container into vmbr0 untagged: the management network.
    let (Some(bridge), Some(vlan)) = (bridge, vlan) else {
        return Err("the job names no bridge and VLAN: update the hub".into());
    };
    if !valid_bridge(&bridge) || vlan != lane {
        return Err(format!("bridge {bridge:?} / VLAN {vlan} do not fit ctid {ctid}"));
    }
    Ok(Task::Install(Install { app, ctid, hostname, mac, bridge, vlan }))
}

/// `{scripts_dir}/{rel}`, canonicalised and required to stay inside `scripts_dir`.
pub fn resolve_script(scripts_dir: &Path, rel: &str) -> Result<PathBuf, String> {
    let root = scripts_dir.canonicalize().map_err(|e| format!("scripts_dir {}: {e}", scripts_dir.display()))?;
    let script = root.join(rel).canonicalize().map_err(|e| format!("script {rel:?}: {e}"))?;
    if !script.starts_with(&root) || !script.is_file() {
        return Err(format!("script {rel:?} resolves outside scripts_dir"));
    }
    Ok(script)
}

pub struct Job {
    pub id: String,
    /// Raw `deadline` field if the hub sent one (RFC 3339).
    pub deadline: Option<String>,
    pub task: Result<Task, String>,
}

pub fn parse_job(body: &str) -> Result<Job, String> {
    let v: Value = serde_json::from_str(body).map_err(|e| format!("job is not JSON: {e}"))?;
    let id = v.get("id").and_then(Value::as_str).filter(|i| valid_id(i)).ok_or("job id missing or unsafe")?.to_string();
    let task = v
        .get("spec")
        .cloned()
        .ok_or_else(|| "job has no spec".to_string())
        .and_then(|s| serde_json::from_value::<Spec>(s).map_err(|e| format!("unsupported job spec: {e}")))
        .and_then(validate);
    // A present-but-not-a-string deadline is kept as garbage so `check_deadline` fails closed.
    let deadline = v.get("deadline").filter(|d| !d.is_null()).map(|d| d.as_str().map_or_else(|| d.to_string(), String::from));
    Ok(Job { id, deadline, task })
}

fn deadline_unix(d: &str) -> Option<i64> {
    time::OffsetDateTime::parse(d, &time::format_description::well_known::Rfc3339).ok().map(|t| t.unix_timestamp())
}

fn now_unix() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

/// Refuse to start a job whose (optional) deadline has passed or cannot be parsed.
pub fn check_deadline(deadline: Option<&str>, now_unix: i64) -> Result<(), String> {
    let Some(d) = deadline else { return Ok(()) };
    let t = deadline_unix(d).ok_or_else(|| format!("unparseable deadline {d:?}"))?;
    if t < now_unix {
        return Err(format!("deadline {d} has passed"));
    }
    Ok(())
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Stop {
    /// The hub answered 409 to a progress POST: it gave up on the job.
    Cancelled,
    /// The job's deadline passed while it was running.
    Deadline,
}

/// Should a running job be killed now? A hub cancel wins over the deadline.
pub fn should_stop(cancelled: bool, deadline: Option<i64>, now: i64) -> Option<Stop> {
    if cancelled {
        Some(Stop::Cancelled)
    } else if deadline.is_some_and(|d| now >= d) {
        Some(Stop::Deadline)
    } else {
        None
    }
}

pub fn run_loop(hub: Hub, allowed: Allowed) {
    let work = |body: &str| {
        handle(&hub, &allowed, body);
        JOBS.fetch_sub(1, Ordering::Relaxed);
    };
    // The hub decides how many jobs run at the same time.
    std::thread::scope(|s| loop {
        // Asking for work tells the hub that this machine's update is over.
        if allowed.os_update && os_updates::updating() {
            std::thread::sleep(POLL_UPDATES);
            continue;
        }
        let next = {
            let _taking = TAKING.lock().unwrap_or_else(|e| e.into_inner());
            let next = hub.next_job();
            if matches!(next, Ok(Some(_))) {
                JOBS.fetch_add(1, Ordering::Relaxed);
            }
            next
        };
        match next {
            Ok(Some(body)) => {
                let b = body.clone();
                // An update of this machine itself is not run beside the loop: asking for work would say it is over.
                let alone = matches!(parse_job(&body), Ok(Job { task: Ok(Task::HostUpdate), .. }));
                let thread = std::thread::Builder::new().name("job".into()).stack_size(512 * 1024);
                if alone || thread.spawn_scoped(s, move || work(&b)).is_err() {
                    work(&body);
                }
            }
            Ok(None) => {}
            Err(e) => eprintln!("overwatchd: executor poll failed: {e}"),
        }
        std::thread::sleep(if allowed.scripts_dir.is_some() { POLL } else { POLL_UPDATES });
    })
}

/// The folder a job needs (none for a machine's own update), or why this machine refuses the job.
fn permit<'a>(task: &Task, allowed: &'a Allowed) -> Result<&'a Path, String> {
    match (task, &allowed.scripts_dir) {
        (Task::HostUpdate, _) if allowed.os_update => Ok(Path::new("")),
        (Task::HostUpdate, _) => {
            Err("this machine does not install its own updates ([os_update] in daemon.toml, Raspberry Pis only)".into())
        }
        (_, Some(dir)) => Ok(dir),
        (_, None) => Err("the executor is off on this machine ([executor] in daemon.toml)".into()),
    }
}

pub fn result(job: &str, status: &str, exit: Option<i32>, log: &str, finished: bool) -> Value {
    json!({"jobId": job, "status": status, "exitCode": exit, "logTail": log, "finishedAt": finished.then(iso_now)})
}

/// How a job ended. Retried: the work is done, and without its result the plan waits for hours and then reads as failed.
pub fn post_final(hub: &Hub, id: &str, body: &Value) {
    for attempt in 0..5u32 {
        match hub.post_result(id, body) {
            Ok(_) => return,
            Err(e) => eprintln!("overwatchd: posting the result of job {id} failed ({e}); attempt {}", attempt + 1),
        }
        std::thread::sleep(Duration::from_secs(2 << attempt));
    }
}

fn handle(hub: &Hub, allowed: &Allowed, body: &str) {
    let Job { id, deadline, task } = match parse_job(body) {
        Ok(x) => x,
        Err(e) => return eprintln!("overwatchd: rejecting job: {e}"),
    };
    let post = |r: Value| post_final(hub, &id, &r);
    let task = check_deadline(deadline.as_deref(), now_unix()).and(task).and_then(|t| permit(&t, allowed).map(|dir| (t, dir)));
    let (task, scripts_dir) = match task {
        Ok(t) => t,
        Err(e) => return post(result(&id, "failed", None, &format!("rejected: {e}\n"), true)),
    };
    let (what, ctid) = match &task {
        Task::Install(i) => ("install", i.ctid),
        Task::Update { vmid, .. } => ("update", *vmid),
        Task::HostUpdate => ("update of this machine", 0),
    };
    match hub.post_result(&id, &result(&id, "running", None, "", false)) {
        Ok(Ack::Cancelled) => {
            return eprintln!("overwatchd: job {id} was cancelled by the hub before it started; not running it (CTID {ctid})")
        }
        Err(e) => eprintln!("overwatchd: posting result for {id} failed: {e}"),
        Ok(Ack::Accepted) => {}
    }
    let deadline = deadline.as_deref().and_then(deadline_unix);
    let progress = |tail: &str| matches!(hub.post_result(&id, &result(&id, "running", None, tail, false)), Ok(Ack::Cancelled));
    let (end, log) = match &task {
        Task::Install(i) => match resolve_script(scripts_dir, &format!("ct/{}.sh", i.app)) {
            Ok(script) => execute(install_command(i, &script, scripts_dir), deadline, progress),
            Err(e) => return post(result(&id, "failed", None, &format!("rejected: {e}\n"), true)),
        },
        // Half an upgrade is worse than an unwanted one: neither a cancel nor the hub's deadline stops it. Only a step
        // that hangs for JOB_TIMEOUT is killed.
        Task::Update { vmid, scope } => {
            let r = one_per_guest(*vmid, || {
                // It may have waited here: is it still wanted?
                (!progress("")).then(|| {
                    guest_update::run(*vmid, *scope, scripts_dir, now_unix(), |cmd| {
                        execute(cmd, None, |tail| {
                            progress(tail);
                            false
                        })
                    })
                })
            });
            let Some(r) = r else {
                return eprintln!("overwatchd: job {id} was cancelled by the hub before its turn; not running it (CTID {ctid})");
            };
            crate::collectors::guest_updates::rescan();
            r
        }
        Task::HostUpdate => os_updates::run(|tail| {
            progress(tail);
        }),
    };
    match end {
        End::Exited(code) => post(result(&id, if code == Some(0) { "succeeded" } else { "failed" }, code, &log, true)),
        End::Stopped(Stop::Cancelled) => {
            // The hub already closed the job (409), so there is nothing to report and nothing to retry.
            eprintln!("overwatchd: job {id} cancelled by the hub: killed the {what}'s process group. CTID {ctid} may be partially created; check `pct status {ctid}` and clean up");
        }
        End::Stopped(Stop::Deadline) => {
            eprintln!("overwatchd: job {id} passed its deadline: killed the {what}'s process group. CTID {ctid} may be half done; check `pct status {ctid}`");
            post(result(&id, "failed", None, &format!("{log}\noverwatchd: deadline passed while running; killed\n"), true));
        }
        End::TimedOut => post(result(&id, "failed", None, &format!("{log}\noverwatchd: job timed out and was killed\n"), true)),
    }
}

pub enum End {
    Exited(Option<i32>),
    Stopped(Stop),
    TimedOut,
}

/// Kill the install's whole process group: the script spawns pct, apt, etc.
fn kill_group(child: &mut std::process::Child) {
    if let Some(bin) = crate::util::find_bin("kill") {
        let _ = run_cmd(&bin, &["-KILL", "--", &format!("-{}", child.id())], None);
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn pipe_into(mut r: impl Read + Send + 'static, tail: Arc<Mutex<Vec<u8>>>) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = r.read(&mut buf) {
            if n == 0 {
                break;
            }
            if let Ok(mut t) = tail.lock() {
                t.extend_from_slice(&buf[..n]);
                if t.len() > LOG_CAP {
                    let cut = t.len() - LOG_CAP;
                    t.drain(..cut);
                }
            }
        }
    });
}

fn tail_string(tail: &Mutex<Vec<u8>>) -> String {
    tail.lock().map(|t| String::from_utf8_lossy(&t).into_owned()).unwrap_or_default()
}

/// A command with a scrubbed environment.
pub fn clean_command(bin: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(bin);
    cmd.env_clear()
        .env("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
        .env("HOME", std::env::var("HOME").unwrap_or_else(|_| "/root".into()))
        .env("TERM", "dumb");
    cmd
}

fn install_command(i: &Install, script: &Path, cwd: &Path) -> Command {
    let mut cmd = clean_command("bash");
    cmd.arg(script)
        // build.func resets CHOICE from `$mode`/$1, so `mode` is what actually skips the whiptail menu.
        .env("CHOICE", "1")
        .env("mode", "default")
        .env("var_ctid", i.ctid.to_string())
        .env("var_hostname", &i.hostname)
        .env("var_mac", &i.mac)
        .env("var_brg", &i.bridge)
        .env("var_vlan", i.vlan.to_string())
        .current_dir(cwd);
    cmd
}

/// Run a command in its own process group; returns (exit code, log tail).
/// `progress` posts the log tail and returns true if the command must stop (the hub cancelled the job, HTTP 409).
pub fn execute(mut cmd: Command, deadline: Option<i64>, mut progress: impl FnMut(&str) -> bool) -> (End, String) {
    use std::os::unix::process::CommandExt;
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (End::Exited(None), format!("failed to start {}: {e}\n", cmd.get_program().to_string_lossy())),
    };
    let tail = Arc::new(Mutex::new(Vec::new()));
    if let Some(o) = child.stdout.take() {
        pipe_into(o, tail.clone());
    }
    if let Some(e) = child.stderr.take() {
        pipe_into(e, tail.clone());
    }
    let (start, mut last_post) = (Instant::now(), Instant::now());
    let code = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s.code(),
            Ok(None) => {}
            Err(_) => break None,
        }
        if start.elapsed() > JOB_TIMEOUT {
            kill_group(&mut child);
            return (End::TimedOut, tail_string(&tail));
        }
        let mut cancelled = false;
        std::thread::sleep(Duration::from_millis(250));
        if last_post.elapsed() >= PROGRESS_EVERY {
            cancelled = progress(&tail_string(&tail));
            last_post = Instant::now();
        }
        if let Some(stop) = should_stop(cancelled, deadline, now_unix()) {
            kill_group(&mut child);
            return (End::Stopped(stop), tail_string(&tail));
        }
    };
    std::thread::sleep(Duration::from_millis(100)); // let the pipe readers drain
    (End::Exited(code), tail_string(&tail))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(app: &str, ctid: u32, host: &str, mac: &str) -> Spec {
        let (bridge, vlan) = (Some("vmbr2".into()), Some(ctid / 100));
        Spec::CommunityScriptInstall { app: app.into(), ctid, hostname: host.into(), mac: mac.into(), bridge, vlan }
    }

    #[test]
    fn two_updates_of_one_container_never_overlap_and_others_do() {
        use std::sync::mpsc::channel;
        let ((started, starts), (release, released)) = (channel(), channel::<()>());
        std::thread::scope(|s| {
            let tx = started.clone();
            s.spawn(move || {
                one_per_guest(901, || {
                    tx.send("first").unwrap();
                    released.recv().unwrap();
                    tx.send("first done").unwrap();
                })
            });
            assert_eq!(starts.recv().unwrap(), "first");
            let tx = started.clone();
            s.spawn(move || one_per_guest(901, || tx.send("second").unwrap()));
            one_per_guest(902, || started.send("other").unwrap());
            assert_eq!(starts.recv().unwrap(), "other");
            release.send(()).unwrap();
            assert_eq!([starts.recv().unwrap(), starts.recv().unwrap()], ["first done", "second"]);
        });
    }

    #[test]
    fn accepts_valid_job() {
        let Task::Install(i) = validate(job("docker", 604, "ow", "02:ab:cd:00:06:04")).unwrap() else { panic!("not an install") };
        assert_eq!((i.ctid, i.bridge.as_str(), i.vlan), (604, "vmbr2", 6));
        let env: Vec<_> =
            install_command(&i, Path::new("x"), Path::new("/")).get_envs().map(|(k, v)| (k.to_owned(), v.map(|v| v.to_owned()))).collect();
        for (k, v) in [("var_brg", "vmbr2"), ("var_vlan", "6"), ("var_mac", "02:ab:cd:00:06:04"), ("var_ctid", "604")] {
            assert!(env.contains(&(k.into(), Some(v.into()))), "{k}");
        }
        assert!(validate(job("docker", 712, "ow", "02:ab:cd:00:07:12")).is_ok(), "any lane 1..9");
        assert!(validate(job("a-b-1", 699, "a", "02:ab:cd:00:06:99")).is_ok());
    }

    #[test]
    fn rejects_bad_fields() {
        let m = "02:ab:cd:00:06:04";
        assert!(validate(job("../etc", 604, "ow", m)).is_err());
        assert!(validate(job("Docker", 604, "ow", m)).is_err());
        assert!(validate(job("", 604, "ow", m)).is_err());
        assert!(validate(job("docker", 603, "ow", "02:ab:cd:00:06:03")).is_err());
        assert!(validate(job("docker", 700, "ow", "02:ab:cd:00:07:00")).is_err());
        assert!(validate(job("docker", 1012, "ow", "02:ab:cd:00:10:12")).is_err());
        assert!(validate(job("docker", 604, "-ow", m)).is_err());
        assert!(validate(job("docker", 604, "o;w", m)).is_err());
        assert!(validate(job("docker", 604, "ow", "02:ab:cd:00:06:0x")).is_err());
    }

    #[test]
    fn never_installs_on_the_management_network() {
        let with = |bridge: Option<&str>, vlan| {
            let (app, hostname, mac) = ("docker".into(), "ow".into(), "02:ab:cd:00:06:04".into());
            validate(Spec::CommunityScriptInstall { app, ctid: 604, hostname, mac, bridge: bridge.map(String::from), vlan })
        };
        assert!(with(Some("vmbr2"), Some(6)).is_ok());
        for (b, v) in
            [(None, Some(6)), (Some("vmbr2"), None), (Some("vmbr2"), Some(7)), (Some("vmbr2,tag=0"), Some(6)), (Some(""), Some(6))]
        {
            assert!(with(b, v).is_err(), "{b:?} {v:?}");
        }
    }

    #[test]
    fn guest_update_jobs() {
        let task = |spec: &str| parse_job(&format!(r#"{{"id":"j","spec":{spec}}}"#)).unwrap().task;
        assert_eq!(task(r#"{"kind":"guest.update","vmid":628,"scope":"os"}"#), Ok(Task::Update { vmid: 628, scope: Scope::Os }));
        assert_eq!(task(r#"{"kind":"guest.update","vmid":628,"scope":"app"}"#), Ok(Task::Update { vmid: 628, scope: Scope::App }));
        for bad in [
            r#"{"kind":"guest.update","vmid":1,"scope":"os"}"#,
            r#"{"kind":"guest.update","vmid":"628; id","scope":"os"}"#,
            r#"{"kind":"guest.update","vmid":628,"scope":"all"}"#,
        ] {
            assert!(task(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_machine_runs_only_what_its_own_config_allows() {
        let task = |spec: &str| parse_job(&format!(r#"{{"id":"j","spec":{spec}}}"#)).unwrap().task.unwrap();
        let (own, guest) = (task(r#"{"kind":"host.update"}"#), task(r#"{"kind":"guest.update","vmid":628,"scope":"os"}"#));
        let pi = Allowed { scripts_dir: None, os_update: true };
        let node = Allowed { scripts_dir: Some("/x".into()), os_update: false };
        assert!(permit(&own, &pi).is_ok() && permit(&guest, &pi).is_err());
        assert!(permit(&own, &node).is_err() && permit(&guest, &node).is_ok());
    }

    #[test]
    fn rejects_mac_ctid_mismatch() {
        assert!(validate(job("docker", 605, "ow", "02:ab:cd:00:06:04")).is_err());
        assert!(validate(job("docker", 604, "ow", "02:ab:cd:00:06:5")).is_err());
        assert!(validate(job("docker", 604, "ow", "02:AB:CD:00:06:04")).is_err());
    }

    #[test]
    fn parses_hub_job_json() {
        let ok = r#"{"id":"j-1","createdAt":"2026-12-13T21:14:43Z","spec":{"kind":"community-script.install","app":"docker","ctid":604,"hostname":"ow","mac":"02:ab:cd:00:06:04","bridge":"vmbr2","vlan":6}}"#;
        assert!(parse_job(ok).unwrap().task.is_ok());
        let free = r#"{"id":"j-2","spec":{"kind":"shell","cmd":"id"}}"#;
        assert!(parse_job(free).unwrap().task.is_err());
        assert!(parse_job(r#"{"id":"../x","spec":{}}"#).is_err());
    }

    #[test]
    fn deadline_is_honoured() {
        let j = parse_job(r#"{"id":"j","deadline":"2026-12-14T10:00:00Z","spec":{"kind":"community-script.install","app":"docker","ctid":604,"hostname":"ow","mac":"02:ab:cd:00:06:04","bridge":"vmbr2","vlan":6}}"#).unwrap();
        assert_eq!(j.deadline.as_deref(), Some("2026-12-14T10:00:00Z"));
        let t = |s: &str| time::OffsetDateTime::parse(s, &time::format_description::well_known::Rfc3339).unwrap().unix_timestamp();
        assert!(check_deadline(j.deadline.as_deref(), t("2026-12-14T09:59:59Z")).is_ok());
        assert!(check_deadline(j.deadline.as_deref(), t("2026-12-14T10:00:01Z")).unwrap_err().contains("passed"));
        assert!(check_deadline(None, i64::MAX).is_ok());
        assert!(check_deadline(Some("tomorrow"), 0).is_err(), "fail closed on garbage");
        let g = parse_job(r#"{"id":"j","deadline":42,"spec":{}}"#).unwrap();
        assert!(check_deadline(g.deadline.as_deref(), 0).is_err());
    }

    #[test]
    fn stop_decisions() {
        assert_eq!(should_stop(false, None, 100), None);
        assert_eq!(should_stop(false, Some(200), 100), None);
        assert_eq!(should_stop(false, Some(100), 100), Some(Stop::Deadline));
        assert_eq!(should_stop(false, Some(50), 100), Some(Stop::Deadline));
        assert_eq!(should_stop(true, None, 100), Some(Stop::Cancelled), "409 means stop");
        assert_eq!(should_stop(true, Some(50), 100), Some(Stop::Cancelled), "cancel wins over deadline");
    }

    #[test]
    fn kills_whole_process_group_on_cancel_and_deadline() {
        let d = std::env::temp_dir().join(format!("ow-kill-{}", std::process::id()));
        std::fs::create_dir_all(d.join("ct")).unwrap();
        let marker = d.join("child-alive");
        // The script backgrounds a grandchild that would touch a marker after 7 s (later than the 5 s cancel poll).
        std::fs::write(d.join("ct/t.sh"), format!("#!/bin/bash\n(sleep 7; touch {}) &\nsleep 30\n", marker.display())).unwrap();
        let run = |deadline, cancel: bool| {
            let mut cmd = clean_command("bash");
            cmd.arg(d.join("ct/t.sh"));
            execute(cmd, deadline, |_| cancel)
        };
        let (end, _) = run(None, true);
        assert!(matches!(end, End::Stopped(Stop::Cancelled)));
        let (end, _) = run(Some(now_unix() - 1), false);
        assert!(matches!(end, End::Stopped(Stop::Deadline)));
        std::thread::sleep(Duration::from_millis(3500));
        assert!(!marker.exists(), "grandchild must die with the process group");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn script_path_must_stay_inside() {
        let d = std::env::temp_dir().join(format!("ow-exec-{}", std::process::id()));
        std::fs::create_dir_all(d.join("scripts/ct")).unwrap();
        std::fs::write(d.join("scripts/ct/ok.sh"), "#!/bin/bash\n").unwrap();
        std::fs::write(d.join("outside.sh"), "#!/bin/bash\n").unwrap();
        std::os::unix::fs::symlink(d.join("outside.sh"), d.join("scripts/ct/evil.sh")).unwrap();
        let root = d.join("scripts");
        assert!(resolve_script(&root, "ct/ok.sh").is_ok());
        assert!(resolve_script(&root, "ct/evil.sh").is_err(), "symlink escape");
        assert!(resolve_script(&root, "ct/../../outside.sh").is_err(), "traversal");
        assert!(resolve_script(&root, "ct/missing.sh").is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
