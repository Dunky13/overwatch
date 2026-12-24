//! Pending package updates and the installed app version of every running container on a Proxmox node. Read-only: it
//! looks at the package lists each container already has, so `listsAt` says how old the answer is.
use super::Collected;
use crate::config::Config;
use crate::executor::{resolve_script, valid_app};
use crate::util::{expand, find_bin, iso_from_unix, iso_now, par_map, run_cmd};
use serde::Serialize;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const EVERY: Duration = Duration::from_secs(3600);

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GuestUpdatesSample {
    checked_at: String,
    guests: Vec<Guest>,
}

#[derive(Serialize, Debug, PartialEq)]
struct Guest {
    vmid: u32,
    os: Option<Os>,
    app: Option<App>,
    error: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Os {
    id: String,
    pending: u32,
    security: Option<u32>,
    lists_at: Option<String>,
    reboot_required: bool,
}

#[derive(Serialize, Debug, PartialEq)]
struct App {
    slug: String,
    version: Option<String>,
    repo: Option<String>,
}

struct State {
    running: bool,
    last: Option<Instant>,
    ready: Option<Result<GuestUpdatesSample, String>>,
}
static STATE: Mutex<State> = Mutex::new(State { running: false, last: None, ready: None });

/// A container was just updated: look again now instead of within the hour.
pub fn rescan() {
    if let Ok(mut s) = STATE.lock() {
        s.last = None;
    }
}

/// Entering twenty containers takes longer than a report may wait, so the scan runs on its own thread and the section
/// is only present when a new result is there.
pub fn collect(cfg: &Config) -> Collected<GuestUpdatesSample> {
    let pct = find_bin("pct")?;
    let mut s = STATE.lock().ok()?;
    if s.ready.is_none() && !s.running && s.last.is_none_or(|t| t.elapsed() >= EVERY) {
        let dir = expand(&cfg.executor.scripts_dir);
        // Set before the scan starts, so a rescan() during it is not lost.
        s.last = Some(Instant::now());
        s.running = std::thread::Builder::new()
            .name("guest-updates".into())
            .spawn(move || {
                let r = scan(&pct, &dir);
                if let Ok(mut s) = STATE.lock() {
                    (s.running, s.ready) = (false, Some(r));
                }
            })
            .is_ok();
    }
    s.ready.take()
}

fn scan(pct: &Path, scripts_dir: &Path) -> Result<GuestUpdatesSample, String> {
    // From before the first look: an update that ends during the scan must count as newer than what was read.
    let checked_at = iso_now();
    let vmids = running(&run_cmd(pct, &["list"], None)?);
    let guests = par_map(&vmids, 2, |id| probe(pct, *id, scripts_dir));
    Ok(GuestUpdatesSample { checked_at, guests })
}

/// `VMID Status [Lock] Name` lines of `pct list`.
fn running(list: &str) -> Vec<u32> {
    let row = |l: &str| {
        let mut w = l.split_whitespace();
        let id = w.next()?.parse().ok()?;
        (w.next() == Some("running")).then_some(id)
    };
    list.lines().filter_map(row).collect()
}

// Static script, run by the container's own shell; prints key=value lines. `apt-get -s` only simulates.
const PROBE: &str = r#"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; export PATH
. /etc/os-release 2>/dev/null; echo "id=$ID"
newest() { stat -c %Y "$@" 2>/dev/null | sort -n | tail -n 1; }
if command -v apt-get >/dev/null; then
  plan=$(LC_ALL=C apt-get -s -o Debug::NoLocking=1 dist-upgrade 2>/dev/null) || echo "error=apt-get cannot plan an upgrade"
  echo "pending=$(printf '%s\n' "$plan" | grep -c '^Inst ')"
  echo "security=$(printf '%s\n' "$plan" | grep '^Inst ' | grep -ci '(.*security')"
  echo "lists=$(newest /var/lib/apt/lists /var/lib/apt/lists/partial)"
elif command -v apk >/dev/null; then
  if ls /var/cache/apk/APKINDEX* >/dev/null 2>&1; then
    echo "pending=$(apk version -l '<' 2>/dev/null | grep -c ' < ')"
    echo "lists=$(newest /var/cache/apk/APKINDEX*)"
  else echo "error=no package lists in this container yet: update it once"; fi
else echo "error=no supported package manager (apt or apk)"; fi
[ -e /var/run/reboot-required ] && echo reboot=1
# The same order in which update-apps.sh looks for the app.
app=
for k in UPDATE_SCRIPT_NAME SCRIPT_SLUG; do
  [ -n "$app" ] || app=$(sed -nE "s/^[[:space:]]*export[[:space:]]+$k=[\"']?([A-Za-z0-9._-]+).*/\1/p" /usr/bin/update 2>/dev/null | head -n 1)
done
[ -n "$app" ] || app=$(grep -oE '/ct/[A-Za-z0-9._-]+\.sh' /usr/bin/update 2>/dev/null | head -n 1 | sed 's|^/ct/||; s|\.sh$||')
echo "app=$app"
exit 0"#;

fn probe(pct: &Path, vmid: u32, scripts_dir: &Path) -> Guest {
    let id = vmid.to_string();
    let out = match run_cmd(pct, &["exec", &id, "--", "sh", "-c", PROBE], None) {
        Ok(o) => o,
        Err(e) => return Guest { vmid, os: None, app: None, error: Some(printable(&e, 300)) },
    };
    let mut g = parse_probe(vmid, &out);
    if let Some(app) = &mut g.app {
        let script = resolve_script(scripts_dir, &format!("ct/{}.sh", app.slug)).ok().and_then(|p| std::fs::read_to_string(p).ok());
        if let Some((name, repo)) = script.as_deref().and_then(release_check) {
            app.version =
                run_cmd(pct, &["exec", &id, "--", "head", "-c", "100", &format!("/root/.{name}")], None).ok().and_then(|v| version(&v));
            app.repo = repo;
        }
    }
    g
}

/// ASCII only: the hub counts the length differently for other characters, and one text it finds too long would cost the
/// whole report.
fn printable(s: &str, max: usize) -> String {
    s.chars().map(|c| if c.is_ascii_graphic() { c } else { ' ' }).take(max).collect()
}

/// The container is not trusted: keep only what has the expected shape.
fn parse_probe(vmid: u32, out: &str) -> Guest {
    let get = |k: &str| out.lines().find_map(|l| l.strip_prefix(k)?.strip_prefix('=')).map(str::trim).filter(|v| !v.is_empty());
    let num = |k: &str| get(k).and_then(|v| v.parse::<u32>().ok());
    let error: Option<String> = get("error").map(|e| printable(e, 300));
    let os = num("pending").filter(|_| error.is_none()).map(|pending| Os {
        id: printable(get("id").unwrap_or("linux"), 40),
        pending,
        security: num("security"),
        lists_at: get("lists").and_then(|v| v.parse().ok()).map(iso_from_unix),
        reboot_required: get("reboot") == Some("1"),
    });
    let app = get("app").filter(|s| valid_app(s)).map(|s| App { slug: s.to_string(), version: None, repo: None });
    Guest { vmid, os, app, error }
}

/// From the app's script: the name of its version file (`/root/.<name>`) and, when it simply follows the latest GitHub
/// release, the repository. A third argument pins or prefixes the version, so "latest" would mislead there.
fn release_check(script: &str) -> Option<(String, Option<String>)> {
    let line = script.lines().map(str::trim).find(|l| !l.starts_with('#') && l.contains("check_for_gh_release \""))?;
    let args = line.split_once("check_for_gh_release \"")?.1;
    let (name, rest) = args.split_once('"')?;
    let (repo, rest) = rest.trim_start().strip_prefix('"')?.split_once('"')?;
    let safe = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    let name = name.to_lowercase().replace(' ', "");
    let pinned = rest.trim_start().starts_with(['"', '$', '\'']);
    let repo = repo.split_once('/').filter(|(o, r)| !pinned && safe(o) && safe(r)).map(|_| repo.to_string());
    safe(&name).then_some((name, repo))
}

fn version(raw: &str) -> Option<String> {
    let v = raw.lines().next()?.trim();
    (!v.is_empty() && v.len() <= 80 && v.chars().all(|c| c.is_ascii_graphic())).then(|| v.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_running_containers() {
        let out = "VMID       Status     Lock         Name\n200        running                 git\n604        stopped                 x\n605        running    backup       y\n";
        assert_eq!(running(out), vec![200, 605]);
    }

    #[test]
    fn parses_a_probe() {
        let g = parse_probe(641, "id=debian\npending=30\nsecurity=9\nlists=1766361600\nreboot=1\napp=linkding\n");
        let os = g.os.unwrap();
        assert_eq!((os.id.as_str(), os.pending, os.security, os.reboot_required), ("debian", 30, Some(9), true));
        assert_eq!(os.lists_at.as_deref(), Some("2025-12-22T00:00:00Z"));
        assert_eq!(g.app.unwrap().slug, "linkding");
        let slug = parse_probe(1, "id=alpine\npending=0\nlists=\napp=alpine-docker\n");
        assert_eq!(slug.app.unwrap().slug, "alpine-docker");
        assert_eq!(slug.os.unwrap().security, None);
    }

    #[test]
    fn a_failed_check_is_not_reported_as_up_to_date() {
        let g = parse_probe(1, "id=debian\nerror=apt-get cannot plan an upgrade\npending=0\nsecurity=0\napp=\n");
        assert_eq!((g.os, g.app), (None, None));
        assert!(g.error.unwrap().contains("cannot plan"));
        assert_eq!(parse_probe(1, "pending=-1\napp=../../x\n"), Guest { vmid: 1, os: None, app: None, error: None });
        assert_eq!(parse_probe(1, &format!("error={}", "\u{1f4a5}".repeat(400))).error.unwrap(), " ".repeat(300));
    }

    #[test]
    fn finds_the_version_file_and_repo() {
        let r = |l: &str| release_check(&format!("#!/bin/bash\n# check_for_gh_release \"no\" \"a/b\"\n  if {l}; then\n"));
        assert_eq!(
            r(r#"check_for_gh_release "Actual Budget" "actualbudget/actual""#),
            Some(("actualbudget".into(), Some("actualbudget/actual".into())))
        );
        assert_eq!(r(r#"check_for_gh_release "node" "a/b" "v1.2""#), Some(("node".into(), None)), "pinned");
        assert_eq!(r(r#"check_for_gh_release "node" "a/b" "" "" "server-""#), Some(("node".into(), None)), "prefixed");
        assert_eq!(r(r#"check_for_gh_release "../x" "a/b""#), None);
        assert_eq!(r(r#"check_for_gh_release "$APP" "a/b""#), None);
        assert_eq!(r("true"), None);
    }

    #[test]
    fn versions_are_one_printable_word() {
        assert_eq!(version("v1.2.3\n").as_deref(), Some("v1.2.3"));
        assert_eq!(version("\n"), None);
        assert_eq!(version("a b"), None);
    }
}
