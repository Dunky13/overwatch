//! Small shared helpers: timeouts for external commands, ISO time, paths.
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

pub const CMD_TIMEOUT: Duration = Duration::from_secs(10);
const OUTPUT_CAP: u64 = 8 * 1024 * 1024;

pub fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/root"))
}

/// `~` / `~/x` expansion.
pub fn expand(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => home().join(rest),
        None if p == "~" => home(),
        None => PathBuf::from(p),
    }
}

/// `items.iter().map(f).collect()` on up to `threads` scoped threads; results keep the order of `items`.
pub fn par_map<T: Sync, R: Send>(items: &[T], threads: usize, f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = std::sync::atomic::AtomicUsize::new(0);
    let worker = || {
        let mut got = Vec::new();
        loop {
            let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let Some(item) = items.get(i) else { return got };
            got.push((i, f(item)));
        }
    };
    let mut all: Vec<(usize, R)> = std::thread::scope(|s| {
        // If a helper cannot be spawned the remaining threads (at least this one) simply do all the work.
        let handles: Vec<_> =
            (1..threads.clamp(1, items.len().max(1))).filter_map(|_| std::thread::Builder::new().spawn_scoped(s, worker).ok()).collect();
        let mut all = worker();
        for h in handles {
            // A panicking worker would abort the process anyway (panic = "abort"); in tests re-raise it.
            all.extend(h.join().unwrap_or_else(|e| std::panic::resume_unwind(e)));
        }
        all
    });
    all.sort_unstable_by_key(|(i, _)| *i);
    all.into_iter().map(|(_, r)| r).collect()
}

/// Look a binary up on PATH, then in the usual install dirs (launchd/systemd run with a tiny PATH).
pub fn find_bin(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let extras = ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/usr/sbin", "/bin"];
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
    dirs.insert(0, home().join(".local/bin"));
    dirs.extend(extras.iter().map(PathBuf::from));
    dirs.into_iter().map(|d| d.join(name)).find(|p| p.is_file())
}

/// Run `bin args…` directly (never via a shell) with a 10 s timeout; returns stdout.
/// Non-zero exit or timeout becomes an error carrying the first stderr line.
pub fn run_cmd(bin: &Path, args: &[&str], cwd: Option<&Path>) -> Result<String, String> {
    let mut cmd = Command::new(bin);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.env("GIT_OPTIONAL_LOCKS", "0").env("LC_ALL", "C");
    if let Some(c) = cwd {
        cmd.current_dir(c);
    }
    let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", bin.display()))?;
    let drain = |r: Option<Box<dyn Read + Send>>| {
        std::thread::Builder::new().spawn(move || {
            let mut s = Vec::new();
            if let Some(r) = r {
                let _ = r.take(OUTPUT_CAP).read_to_end(&mut s);
            }
            s
        })
    };
    // No thread to read the pipes (resource exhaustion): give up on this command instead of aborting the daemon.
    let (out, err) = match (drain(child.stdout.take().map(|r| Box::new(r) as _)), drain(child.stderr.take().map(|r| Box::new(r) as _))) {
        (Ok(o), Ok(e)) => (o, e),
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("{}: cannot start output reader threads", bin.display()));
        }
    };
    let start = Instant::now();
    let mut poll = Duration::from_millis(1);
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() > CMD_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{} timed out after {}s", bin.display(), CMD_TIMEOUT.as_secs()));
            }
            Ok(None) => {
                // Short git commands finish in a few ms: poll fast first, then back off to 15 ms.
                std::thread::sleep(poll);
                poll = (poll * 2).min(Duration::from_millis(15));
            }
            Err(e) => return Err(format!("{}: {e}", bin.display())),
        }
    };
    let stdout = String::from_utf8_lossy(&out.join().unwrap_or_default()).into_owned();
    if status.success() {
        return Ok(stdout);
    }
    let stderr = String::from_utf8_lossy(&err.join().unwrap_or_default()).into_owned();
    let line = stderr.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    Err(format!("{} exited with {status}: {line}", bin.display()))
}

pub fn iso_from_unix(secs: i64) -> String {
    OffsetDateTime::from_unix_timestamp(secs).ok().and_then(|t| t.format(&Rfc3339).ok()).unwrap_or_else(|| "1970-01-01T00:00:00Z".into())
}

pub fn iso_from_system(t: SystemTime) -> String {
    let secs = t.duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    iso_from_unix(secs)
}

pub fn iso_now() -> String {
    iso_from_system(SystemTime::now())
}

/// Normalise any RFC 3339 string (fractional seconds, offsets) to second precision; None if invalid.
pub fn iso_normalise(s: &str) -> Option<String> {
    let t = OffsetDateTime::parse(s, &Rfc3339).ok()?;
    Some(iso_from_unix(t.unix_timestamp()))
}

pub fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expands_tilde() {
        assert_eq!(expand("/a/b"), PathBuf::from("/a/b"));
        assert_eq!(expand("~/x"), home().join("x"));
    }

    #[test]
    fn normalises_iso() {
        assert_eq!(iso_normalise("2026-12-13T22:26:58.943558Z").as_deref(), Some("2026-12-13T22:26:58Z"));
        assert_eq!(iso_normalise("2026-12-13T23:26:58+01:00").as_deref(), Some("2026-12-13T22:26:58Z"));
        assert_eq!(iso_normalise("nope"), None);
    }

    #[test]
    fn par_map_keeps_order_and_runs_everything() {
        let items: Vec<u32> = (0..100).collect();
        for threads in [0, 1, 4, 64] {
            let out = par_map(&items, threads, |i| {
                if i % 7 == 0 {
                    std::thread::sleep(Duration::from_millis(2)); // let later items finish first
                }
                i * 2
            });
            assert_eq!(out, items.iter().map(|i| i * 2).collect::<Vec<_>>(), "threads={threads}");
        }
        assert!(par_map(&[] as &[u32], 4, |i| *i).is_empty());
    }

    #[test]
    fn nonzero_exit_errors() {
        let r = run_cmd(Path::new("/bin/sh"), &["-c", "exit 3"], None);
        assert!(r.is_err());
    }
}

#[cfg(test)]
pub mod test_support {
    use std::path::PathBuf;

    /// A temp directory removed on drop, holding one executable `/bin/sh` script.
    pub struct Script {
        dir: PathBuf,
        pub bin: PathBuf,
    }

    impl Drop for Script {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    pub fn script(name: &str, body: &str) -> Script {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("overwatchd-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bin = dir.join("agent-heavy");
        std::fs::write(&bin, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        Script { dir, bin }
    }
}
