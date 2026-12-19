//! Executor: pulls closed-set jobs from the hub and runs the matching community script.
//! Everything from the hub is re-validated here; nothing free-form ever reaches a shell.
use crate::hub::{Ack, Hub};
use crate::util::{iso_now, run_cmd};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const POLL: Duration = Duration::from_secs(10);
const LOG_CAP: usize = 64 * 1024;
const JOB_TIMEOUT: Duration = Duration::from_secs(2 * 3600);
const PROGRESS_EVERY: Duration = Duration::from_secs(5);

#[derive(Deserialize, Debug)]
#[serde(tag = "kind")]
pub enum Spec {
    #[serde(rename = "community-script.install")]
    CommunityScriptInstall { app: String, ctid: u32, hostname: String, mac: String },
}

#[derive(Debug, PartialEq)]
pub struct Install {
    pub app: String,
    pub ctid: u32,
    pub hostname: String,
    pub mac: String,
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn valid_app(app: &str) -> bool {
    !app.is_empty() && app.len() <= 64 && app.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn valid_hostname(h: &str) -> bool {
    let ok = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let (f, l) = (h.chars().next(), h.chars().last());
    !h.is_empty() && h.len() <= 63 && f.is_some_and(ok) && l.is_some_and(ok) && h.chars().all(|c| ok(c) || c == '-')
}

/// Same constraints as the Zod schema, plus the convention link CTID 6NN <-> MAC `02:ab:cd:00:06:NN`.
pub fn validate(spec: Spec) -> Result<Install, String> {
    let Spec::CommunityScriptInstall { app, ctid, hostname, mac } = spec;
    if !valid_app(&app) {
        return Err(format!("invalid app slug {app:?}"));
    }
    if !(604..=699).contains(&ctid) {
        return Err(format!("ctid {ctid} outside 604..=699"));
    }
    if !valid_hostname(&hostname) {
        return Err(format!("invalid hostname {hostname:?}"));
    }
    let want = format!("02:ab:cd:00:06:{:02}", ctid - 600);
    if !mac.is_ascii() || mac != want {
        return Err(format!("mac {mac:?} does not match ctid {ctid} (expected {want})"));
    }
    Ok(Install { app, ctid, hostname, mac })
}

/// `{scripts_dir}/ct/{app}.sh`, canonicalised and required to stay inside `scripts_dir`.
pub fn resolve_script(scripts_dir: &Path, app: &str) -> Result<PathBuf, String> {
    let root = scripts_dir.canonicalize().map_err(|e| format!("scripts_dir {}: {e}", scripts_dir.display()))?;
    let script = root.join("ct").join(format!("{app}.sh")).canonicalize().map_err(|e| format!("script for {app:?}: {e}"))?;
    if !script.starts_with(&root) || !script.is_file() {
        return Err(format!("script for {app:?} resolves outside scripts_dir"));
    }
    Ok(script)
}

pub struct Job {
    pub id: String,
    /// Raw `deadline` field if the hub sent one (RFC 3339).
    pub deadline: Option<String>,
    pub install: Result<Install, String>,
}

pub fn parse_job(body: &str) -> Result<Job, String> {
    let v: Value = serde_json::from_str(body).map_err(|e| format!("job is not JSON: {e}"))?;
    let id = v.get("id").and_then(Value::as_str).filter(|i| valid_id(i)).ok_or("job id missing or unsafe")?.to_string();
    let install = v
        .get("spec")
        .cloned()
        .ok_or_else(|| "job has no spec".to_string())
        .and_then(|s| serde_json::from_value::<Spec>(s).map_err(|e| format!("unsupported job spec: {e}")))
        .and_then(validate);
    // A present-but-not-a-string deadline is kept as garbage so `check_deadline` fails closed.
    let deadline = v.get("deadline").filter(|d| !d.is_null()).map(|d| d.as_str().map_or_else(|| d.to_string(), String::from));
    Ok(Job { id, deadline, install })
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

pub fn run_loop(hub: Hub, scripts_dir: PathBuf) {
    loop {
        match hub.next_job() {
            Ok(Some(body)) => handle(&hub, &scripts_dir, &body),
            Ok(None) => {}
            Err(e) => eprintln!("overwatchd: executor poll failed: {e}"),
        }
        std::thread::sleep(POLL);
    }
}

pub fn result(job: &str, status: &str, exit: Option<i32>, log: &str, finished: bool) -> Value {
    json!({"jobId": job, "status": status, "exitCode": exit, "logTail": log, "finishedAt": finished.then(iso_now)})
}

fn handle(hub: &Hub, scripts_dir: &Path, body: &str) {
    let Job { id, deadline, install } = match parse_job(body) {
        Ok(x) => x,
        Err(e) => return eprintln!("overwatchd: rejecting job: {e}"),
    };
    let post = |r: Value| {
        if let Err(e) = hub.post_result(&id, &r) {
            eprintln!("overwatchd: posting result for {id} failed: {e}");
        }
    };
    let outcome =
        check_deadline(deadline.as_deref(), now_unix()).and(install).and_then(|i| resolve_script(scripts_dir, &i.app).map(|s| (i, s)));
    let (i, script) = match outcome {
        Ok(x) => x,
        Err(e) => return post(result(&id, "failed", None, &format!("rejected: {e}\n"), true)),
    };
    match hub.post_result(&id, &result(&id, "running", None, "", false)) {
        Ok(Ack::Cancelled) => {
            return eprintln!("overwatchd: job {id} was cancelled by the hub before it started; not running it (CTID {})", i.ctid)
        }
        Err(e) => eprintln!("overwatchd: posting result for {id} failed: {e}"),
        Ok(Ack::Accepted) => {}
    }
    let deadline = deadline.as_deref().and_then(deadline_unix);
    let (end, log) = execute(&i, &script, scripts_dir, deadline, |tail| {
        matches!(hub.post_result(&id, &result(&id, "running", None, tail, false)), Ok(Ack::Cancelled))
    });
    match end {
        End::Exited(code) => post(result(&id, if code == Some(0) { "succeeded" } else { "failed" }, code, &log, true)),
        End::Stopped(Stop::Cancelled) => {
            // The hub already closed the job (409), so there is nothing to report and nothing to retry.
            eprintln!("overwatchd: job {id} cancelled by the hub: killed the install's process group. CTID {} may be partially created; check `pct status {}` and clean up", i.ctid, i.ctid);
        }
        End::Stopped(Stop::Deadline) => {
            eprintln!("overwatchd: job {id} passed its deadline: killed the install's process group. CTID {} may be partially created; check `pct status {}`", i.ctid, i.ctid);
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

/// Run `bash <script>` with a scrubbed environment; returns (exit code, log tail).
/// `progress` posts the log tail and returns true if the hub cancelled the job (HTTP 409).
fn execute(i: &Install, script: &Path, cwd: &Path, deadline: Option<i64>, mut progress: impl FnMut(&str) -> bool) -> (End, String) {
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new("bash");
    cmd.arg(script)
        .env_clear()
        .env("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")
        .env("HOME", std::env::var("HOME").unwrap_or_else(|_| "/root".into()))
        .env("TERM", "dumb")
        // build.func resets CHOICE from `$mode`/$1, so `mode` is what actually skips the whiptail menu.
        .env("CHOICE", "1")
        .env("mode", "default")
        .env("var_ctid", i.ctid.to_string())
        .env("var_hostname", &i.hostname)
        .env("var_mac", &i.mac)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return (End::Exited(None), format!("failed to start bash: {e}\n")),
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
        Spec::CommunityScriptInstall { app: app.into(), ctid, hostname: host.into(), mac: mac.into() }
    }

    #[test]
    fn accepts_valid_job() {
        let i = validate(job("docker", 604, "ow", "02:ab:cd:00:06:04")).unwrap();
        assert_eq!(i.ctid, 604);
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
        assert!(validate(job("docker", 604, "-ow", m)).is_err());
        assert!(validate(job("docker", 604, "o;w", m)).is_err());
        assert!(validate(job("docker", 604, "ow", "02:ab:cd:00:06:0x")).is_err());
    }

    #[test]
    fn rejects_mac_ctid_mismatch() {
        assert!(validate(job("docker", 605, "ow", "02:ab:cd:00:06:04")).is_err());
        assert!(validate(job("docker", 604, "ow", "02:ab:cd:00:06:5")).is_err());
        assert!(validate(job("docker", 604, "ow", "02:AB:CD:00:06:04")).is_err());
    }

    #[test]
    fn parses_hub_job_json() {
        let ok = r#"{"id":"j-1","createdAt":"2026-12-13T21:14:43Z","spec":{"kind":"community-script.install","app":"docker","ctid":604,"hostname":"ow","mac":"02:ab:cd:00:06:04"}}"#;
        assert!(parse_job(ok).unwrap().install.is_ok());
        let free = r#"{"id":"j-2","spec":{"kind":"shell","cmd":"id"}}"#;
        assert!(parse_job(free).unwrap().install.is_err());
        assert!(parse_job(r#"{"id":"../x","spec":{}}"#).is_err());
    }

    #[test]
    fn deadline_is_honoured() {
        let j = parse_job(r#"{"id":"j","deadline":"2026-12-14T10:00:00Z","spec":{"kind":"community-script.install","app":"docker","ctid":604,"hostname":"ow","mac":"02:ab:cd:00:06:04"}}"#).unwrap();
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
        let i = Install { app: "t".into(), ctid: 650, hostname: "t".into(), mac: "02:ab:cd:00:06:50".into() };
        let script = d.join("ct/t.sh");
        let (end, _) = execute(&i, &script, &d, None, |_| true);
        assert!(matches!(end, End::Stopped(Stop::Cancelled)));
        let (end, _) = execute(&i, &script, &d, Some(now_unix() - 1), |_| false);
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
        assert!(resolve_script(&root, "ok").is_ok());
        assert!(resolve_script(&root, "evil").is_err(), "symlink escape");
        assert!(resolve_script(&root, "../../outside").is_err(), "traversal");
        assert!(resolve_script(&root, "missing").is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
