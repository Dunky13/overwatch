//! Security checks of this machine: the repeatable part of a manual homelab audit. Read-only and a closed list; an entry
//! in the report is a check that applies here. Only names, settings and dates leave the host, never a key or token.
use super::Collected;
use crate::util::{find_bin, home, iso_from_system, run_cmd};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

#[derive(Serialize, Debug, PartialEq)]
pub struct SecuritySample {
    checks: Vec<Check>,
}

#[derive(Serialize, Debug, PartialEq)]
struct Check {
    id: &'static str,
    state: State,
    /// What was found (`bad`) or why the check could not run (`unknown`).
    items: Vec<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
enum State {
    Ok,
    Bad,
    Unknown,
}

/// `None`: does not apply to this machine. `Ok(vec![])`: fine. `Ok(items)`: a problem. `Err`: could not tell.
type Outcome = Option<Result<Vec<String>, String>>;

pub fn collect() -> Collected<SecuritySample> {
    let (root, home) = (Path::new("/"), home());
    let mut found: Vec<(&'static str, Outcome)> = vec![
        ("ssh-key-passphrase", ssh_keys(&home)),
        ("kube-credentials", file_mentions(&home, ".kube/config", &["client-key-data:", "token:"])),
        ("aws-credentials", file_mentions(&home, ".aws/credentials", &["aws_secret_access_key"])),
        ("github-token", github_token()),
        ("agent-bypass", claude_settings(&home, bypass)),
        ("agent-secrets", claude_settings(&home, |s| open_folders(s, &home))),
    ];
    if cfg!(target_os = "linux") {
        found.extend([
            ("ssh-password", ssh_password(root)),
            ("ssh-root", ssh_root(root)),
            ("patches", patches(root, SystemTime::now())),
            ("reboot", reboot(root)),
            ("open-ports", open_ports(root)),
            ("k3s-kubeconfig", world_readable(root, "etc/rancher/k3s/k3s.yaml")),
        ]);
    }
    let checks = found
        .into_iter()
        .filter_map(|(id, r)| {
            Some(match r? {
                Ok(items) if items.is_empty() => Check { id, state: State::Ok, items },
                Ok(items) => Check { id, state: State::Bad, items },
                Err(why) => Check { id, state: State::Unknown, items: vec![why] },
            })
        })
        .collect();
    Some(Ok(SecuritySample { checks }))
}

const MAX_FILE: u64 = 1024 * 1024;

/// `None` when the file does not exist, `Err` when it cannot be read. Regular files only: opening a pipe would hang the
/// report loop.
fn read(p: &Path) -> Option<Result<String, String>> {
    let text = || {
        let meta = fs::metadata(p)?;
        if !meta.is_file() || meta.len() > MAX_FILE {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
        }
        let mut b = Vec::new();
        fs::File::open(p)?.take(MAX_FILE).read_to_end(&mut b)?;
        Ok(String::from_utf8_lossy(&b).into_owned())
    };
    match text() {
        Ok(t) => Some(Ok(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => Some(Err(format!("{}: {}", p.display(), e.kind()))),
    }
}

// ---- the owner's home ----

fn ssh_keys(home: &Path) -> Outcome {
    let dir = home.join(".ssh");
    if !dir.is_dir() {
        return None;
    }
    let mut out = BTreeSet::new();
    let walked = walk_keys(&dir, home, 0, &mut out);
    // Proxmox nodes log in to each other with this one; it cannot have a passphrase.
    if Path::new("/etc/pve").is_dir() {
        out.remove("~/.ssh/id_rsa");
    }
    Some(walked.map(|()| out.into_iter().collect()))
}

fn walk_keys(dir: &Path, home: &Path, depth: usize, out: &mut BTreeSet<String>) -> Result<(), String> {
    for e in fs::read_dir(dir).map_err(|e| format!("{}: {}", dir.display(), e.kind()))?.flatten() {
        let (p, Ok(t)) = (e.path(), e.file_type()) else { continue };
        if t.is_dir() && depth < 3 {
            walk_keys(&p, home, depth + 1, out)?;
        } else if t.is_file() && e.metadata().is_ok_and(|m| m.len() < 64 * 1024) {
            match read(&p) {
                Some(Ok(text)) if unprotected_key(&text) => {
                    out.insert(format!("~/{}", p.strip_prefix(home).unwrap_or(&p).display()));
                }
                Some(Err(why)) => return Err(why),
                _ => {}
            }
        }
    }
    Ok(())
}

/// A private key stored without a passphrase.
fn unprotected_key(text: &str) -> bool {
    let Some((_, rest)) = text.split_once("-----BEGIN ") else { return false };
    let Some((kind, body)) = rest.split_once("-----") else { return false };
    match kind {
        // The header names the cipher first; this is "openssh-key-v1", then the cipher "none", in base64.
        "OPENSSH PRIVATE KEY" => body.trim_start().starts_with("b3BlbnNzaC1rZXktdjEAAAAABG5vbmU"),
        "ENCRYPTED PRIVATE KEY" => false,
        k => k.ends_with("PRIVATE KEY") && !body.contains("ENCRYPTED"),
    }
}

fn file_mentions(home: &Path, file: &str, words: &[&str]) -> Outcome {
    Some(read(&home.join(file))?.map(|text| {
        let hit = text.lines().map(str::trim_start).any(|l| words.iter().any(|w| l.trim_start_matches("- ").starts_with(w)));
        if hit {
            vec![format!("~/{file}")]
        } else {
            vec![]
        }
    }))
}

fn github_token() -> Outcome {
    let gh = find_bin("gh")?;
    match run_cmd(&gh, &["auth", "status"], None) {
        Ok(out) => Some(broad_scopes(&out)),
        Err(e) if e.contains("not logged in") => None,
        // Its first line is often only the host name.
        Err(_) => Some(Err("gh auth status failed; run it to see which login is broken".into())),
    }
}

/// Scopes that let a stolen token add its own key, take over an organisation or delete repositories.
fn broad_scopes(status: &str) -> Result<Vec<String>, String> {
    let lines: Vec<_> = status.lines().filter_map(|l| l.split_once("Token scopes:")).collect();
    if lines.is_empty() {
        return Err("gh did not list the token's scopes".into());
    }
    let scopes = lines.iter().flat_map(|(_, s)| s.split(',')).map(|s| s.trim().trim_matches('\''));
    let broad: BTreeSet<_> = scopes.filter(|s| s.starts_with("admin:") || *s == "delete_repo").collect();
    Ok(broad.into_iter().map(String::from).collect())
}

fn claude_settings(home: &Path, look: impl Fn(&[Value]) -> Vec<String>) -> Outcome {
    let load = |file: &str| {
        let text = read(&home.join(file))?;
        Some(text.and_then(|t| serde_json::from_str(&t).map_err(|_| format!("~/{file} is not valid JSON"))))
    };
    let first = load(".claude/settings.json")?;
    let all: Result<Vec<Value>, String> = std::iter::once(first).chain(load(".claude/settings.local.json")).collect();
    Some(all.map(|v| look(&v)))
}

fn bypass(settings: &[Value]) -> Vec<String> {
    let key = "skipDangerousModePermissionPrompt";
    if settings.iter().any(|s| s.get(key) == Some(&Value::Bool(true))) {
        vec![key.into()]
    } else {
        vec![]
    }
}

/// Folders with credentials that exist here and that no deny rule keeps agents out of.
fn open_folders(settings: &[Value], home: &Path) -> Vec<String> {
    let deny = settings.iter().filter_map(|s| s.pointer("/permissions/deny")?.as_array()).flatten();
    let rules: Vec<&str> = deny.filter_map(|r| r.as_str()?.strip_prefix("Read(")).collect();
    // `Read(~/.ssh)`, `Read(~/.ssh/**)`, or the same with `//` and the full path. A rule for one file covers one file.
    let covers = |rule: &str, dir: &str| {
        let full = format!("/{}/", home.display());
        let rest = rule.strip_prefix("~/").or_else(|| rule.strip_prefix(full.as_str())).and_then(|r| r.strip_prefix(dir));
        rest.is_some_and(|r| [")", "/)", "/**)"].contains(&r))
    };
    [".ssh", ".kube", ".aws", ".gnupg", ".config/gh", ".docker"]
        .iter()
        .filter(|d| home.join(d).is_dir() && !rules.iter().any(|r| covers(r, d)))
        .map(|d| format!("~/{d}"))
        .collect()
}

// ---- the system ----

/// An sshd option as it applies to everyone, or its default. `None`: no SSH server here.
fn sshd(root: &Path, option: &str, default: &str) -> Option<Result<String, String>> {
    let main = root.join("etc/ssh/sshd_config");
    main.is_file().then(|| Ok(sshd_option(root, &main, option, 0)?.unwrap_or_else(|| default.into()).to_ascii_lowercase()))
}

/// The settings that let a password in: the plain one, or PAM asking for it.
fn ssh_password(root: &Path) -> Outcome {
    let is_yes = |option, default| sshd(root, option, default).map(|v| v.map(|v| v == "yes"));
    let (plain, asked, pam) =
        (is_yes("PasswordAuthentication", "yes")?, is_yes("KbdInteractiveAuthentication", "yes")?, is_yes("UsePAM", "no")?);
    Some(plain.and_then(|plain| {
        let (asked, pam) = (asked?, pam?);
        let found = [(plain, "PasswordAuthentication yes"), (asked && pam, "KbdInteractiveAuthentication yes")];
        Ok(found.iter().filter(|(on, _)| *on).map(|(_, s)| s.to_string()).collect())
    }))
}

/// `PermitRootLogin yes` adds nothing to key login while passwords are off.
fn ssh_root(root: &Path) -> Outcome {
    let (login, passwords) = (sshd(root, "PermitRootLogin", "prohibit-password")?, ssh_password(root)?);
    Some(login.and_then(|v| Ok(if v == "yes" && !passwords?.is_empty() { vec!["PermitRootLogin yes".into()] } else { vec![] })))
}

fn sshd_option(root: &Path, file: &Path, option: &str, depth: usize) -> Result<Option<String>, String> {
    let text = read(file).unwrap_or_else(|| Ok(String::new()))?;
    for line in text.lines() {
        let mut words = line.split(|c: char| c.is_whitespace() || c == '=').filter(|w| !w.is_empty());
        let Some(key) = words.next() else { continue };
        if key.eq_ignore_ascii_case("match") {
            break; // the rest only applies to some connections
        }
        if key.eq_ignore_ascii_case(option) {
            return Ok(words.next().map(|v| v.trim_matches('"').to_string()));
        }
        if key.eq_ignore_ascii_case("include") && depth < 4 {
            for w in words {
                for f in included(root, w)? {
                    if let Some(v) = sshd_option(root, &f, option, depth + 1)? {
                        return Ok(Some(v));
                    }
                }
            }
        }
    }
    Ok(None)
}

/// `Include` takes a path, relative to /etc/ssh, with at most one `*` in the file name here; matches are read in name
/// order. Other patterns are an error, not a guess.
fn included(root: &Path, pattern: &str) -> Result<Vec<PathBuf>, String> {
    let pattern = pattern.trim_matches('"');
    let p = match pattern.strip_prefix('/') {
        Some(rest) => root.join(rest),
        None => root.join("etc/ssh").join(pattern),
    };
    let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let dir = p.parent().unwrap_or(root);
    let Some((start, end)) = name.split_once('*') else {
        return if pattern.contains(['*', '?', '[']) {
            Err(format!("sshd_config: Include {pattern} is not understood"))
        } else {
            Ok(vec![p])
        };
    };
    if end.contains(['*', '?', '[']) || start.contains(['?', '[']) || dir.to_string_lossy().contains(['*', '?', '[']) {
        return Err(format!("sshd_config: Include {pattern} is not understood"));
    }
    let entries = match fs::read_dir(dir) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("{}: {}", dir.display(), e.kind())),
    };
    let fits = |n: &str| n.len() >= start.len() + end.len() && n.starts_with(start) && n.ends_with(end) && !n.starts_with('.');
    let mut files: Vec<PathBuf> = entries.flatten().filter(|e| fits(&e.file_name().to_string_lossy())).map(|e| e.path()).collect();
    files.sort();
    Ok(files)
}

const PATCH_AGE: Duration = Duration::from_secs(45 * 86_400);

/// The day dpkg last installed anything, when that is long ago.
fn patches(root: &Path, now: SystemTime) -> Outcome {
    let changed = fs::metadata(root.join("var/lib/dpkg/status")).and_then(|m| m.modified()).ok()?;
    let old = now.duration_since(changed).is_ok_and(|age| age > PATCH_AGE);
    Some(Ok(if old { vec![iso_from_system(changed)[..10].to_string()] } else { vec![] }))
}

/// Kernels in /boot. `changed` is when the file was put there; `built` is the package's date.
struct Kernel {
    version: String,
    built: i64,
    changed: i64,
}

fn reboot(root: &Path) -> Outcome {
    let running = fs::read_to_string(root.join("proc/sys/kernel/osrelease")).ok()?;
    if root.join("run/reboot-required").exists() {
        return Some(Ok(vec![format!("kernel {}", running.trim())]));
    }
    let kernels: Vec<Kernel> = fs::read_dir(root.join("boot"))
        .ok()?
        .flatten()
        .filter_map(|e| {
            use std::os::unix::fs::MetadataExt;
            let version = e.file_name().to_string_lossy().strip_prefix("vmlinuz-")?.to_string();
            let m = e.metadata().ok()?;
            Some(Kernel { version, built: m.mtime(), changed: m.ctime() })
        })
        .collect();
    let stat = fs::read_to_string(root.join("proc/stat")).ok()?;
    let booted = stat.lines().find_map(|l| l.strip_prefix("btime ")?.trim().parse().ok())?;
    if kernels.is_empty() {
        None
    } else {
        Some(waiting_kernel(running.trim(), &kernels, booted))
    }
}

/// The kernel a restart would bring: a newer one of the same flavour (`-amd64`, `-pve`), or the same version replaced
/// since the start.
fn waiting_kernel(running: &str, installed: &[Kernel], booted: i64) -> Result<Vec<String>, String> {
    let flavour = |v: &str| {
        let words = v.split('-').skip(1).filter(|w| !w.starts_with(|c: char| c.is_ascii_digit()));
        words.collect::<Vec<_>>().join("-")
    };
    let Some(now) = installed.iter().find(|k| k.version == running) else {
        return Err(format!("the running kernel {running} is not in /boot, so a newer one cannot be told"));
    };
    let newer = installed.iter().filter(|k| flavour(&k.version) == flavour(running) && k.built > now.built);
    Ok(match newer.max_by_key(|k| k.built) {
        Some(k) => vec![format!("kernel {running}, {} installed", k.version)],
        None if now.changed > booted => vec![format!("kernel {running}, replaced since the last start")],
        None => vec![],
    })
}

/// Services that have no login by default, listening on every address.
const RISKY: &[(u16, &str)] = &[
    (2375, "Docker API"),
    (6379, "Redis"),
    (9200, "Elasticsearch"),
    (10255, "Kubelet (read-only port)"),
    (11211, "Memcached"),
    (19999, "Netdata"),
    (27017, "MongoDB"),
];

fn open_ports(root: &Path) -> Outcome {
    let mut open = BTreeSet::new();
    for file in ["proc/net/tcp", "proc/net/tcp6"] {
        let f = match fs::File::open(root.join(file)) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue, // no IPv6
            Err(e) => return Some(Err(format!("/{file}: {}", e.kind()))),
        };
        // One line at a time: a busy node has thousands of connections.
        open.extend(BufReader::new(f).lines().map_while(Result::ok).filter_map(|l| listener(&l)));
    }
    Some(Ok(RISKY.iter().filter(|(p, _)| open.contains(p)).map(|(p, name)| format!("{name} on port {p}")).collect()))
}

/// The port of a /proc/net/tcp line, when something listens there on every address.
fn listener(line: &str) -> Option<u16> {
    let mut f = line.split_whitespace().skip(1);
    let (addr, port) = f.next()?.split_once(':')?;
    let everywhere = f.nth(1)? == "0A" && addr.bytes().all(|b| b == b'0');
    everywhere.then(|| u16::from_str_radix(port, 16).ok())?
}

fn world_readable(root: &Path, file: &str) -> Outcome {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(root.join(file)).ok()?.permissions().mode();
    Some(Ok(if mode & 0o004 != 0 { vec![format!("/{file}")] } else { vec![] }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct Tmp(PathBuf);
    impl Tmp {
        fn new(name: &str) -> Tmp {
            let p = std::env::temp_dir().join(format!("overwatchd-security-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&p);
            fs::create_dir_all(&p).unwrap();
            Tmp(p)
        }
        fn put(&self, file: &str, text: &str) {
            let p = self.0.join(file);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn bad(items: &[&str]) -> Outcome {
        Some(Ok(items.iter().map(|s| s.to_string()).collect()))
    }

    #[test]
    fn finds_keys_without_a_passphrase() {
        let t = Tmp::new("keys");
        assert_eq!(ssh_keys(&t.0), None);
        t.put(".ssh/open", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAE\n");
        t.put(".ssh/locked", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHI\n");
        t.put(".ssh/sub/old.pem", "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n");
        t.put(".ssh/sub/old-locked.pem", "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n");
        t.put(".ssh/locked8.pem", "-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIE\n");
        t.put(".ssh/open.pub", "ssh-ed25519 AAAA me\n");
        assert_eq!(ssh_keys(&t.0), bad(&["~/.ssh/open", "~/.ssh/sub/old.pem"]));
    }

    #[test]
    fn finds_stored_credentials_and_broad_tokens() {
        let t = Tmp::new("creds");
        let kube = |t: &Tmp| file_mentions(&t.0, ".kube/config", &["client-key-data:", "token:"]);
        assert_eq!(kube(&t), None);
        t.put(".kube/config", "users:\n- name: x\n  user:\n    exec:\n      command: kubelogin\n      # token: no\n");
        assert_eq!(kube(&t), bad(&[]));
        t.put(".kube/config", "users:\n- name: x\n  user:\n    token: abc\n");
        assert_eq!(kube(&t), bad(&["~/.kube/config"]));
        let status = "  - Token: gho_***\n  - Token scopes: 'admin:public_key', 'gist', 'repo'\n";
        assert_eq!(broad_scopes(status), Ok(vec!["admin:public_key".into()]));
        assert_eq!(broad_scopes("Token scopes: 'repo'"), Ok(vec![]));
        assert!(broad_scopes("logged in").is_err());
    }

    #[test]
    fn reads_what_agents_may_do() {
        let t = Tmp::new("agent");
        assert_eq!(claude_settings(&t.0, bypass), None);
        for d in [".ssh", ".kube", ".aws", ".docker"] {
            fs::create_dir_all(t.0.join(d)).unwrap();
        }
        let full = format!("Read(/{}/.aws/**)", t.0.display());
        let deny =
            |rules: &[&str]| serde_json::json!({"skipDangerousModePermissionPrompt": true, "permissions": {"deny": rules}}).to_string();
        t.put(".claude/settings.json", &deny(&["Read(~/.ssh/**)", &full, "Read(~/.docker/config.json)"]));
        assert_eq!(claude_settings(&t.0, bypass), bad(&["skipDangerousModePermissionPrompt"]));
        assert_eq!(claude_settings(&t.0, |s| open_folders(s, &t.0)), bad(&["~/.kube", "~/.docker"]));
        t.put(".claude/settings.local.json", r#"{"permissions":{"deny":["Read(~/.kube)"]}}"#);
        assert_eq!(claude_settings(&t.0, |s| open_folders(s, &t.0)), bad(&["~/.docker"]));
        t.put(".claude/settings.json", "{");
        assert!(matches!(claude_settings(&t.0, bypass), Some(Err(_))));
    }

    #[test]
    fn reads_only_regular_files() {
        let t = Tmp::new("pipe");
        assert!(matches!(read(&t.0), Some(Err(_))), "a folder");
        assert!(matches!(read(Path::new("/dev/zero")), Some(Err(_))), "a device");
        t.put("big", &"x".repeat(MAX_FILE as usize + 1));
        assert!(matches!(read(&t.0.join("big")), Some(Err(_))));
    }

    #[test]
    fn sshd_uses_the_first_value_and_its_defaults() {
        let t = Tmp::new("sshd");
        assert_eq!(ssh_password(&t.0), None);
        // Proxmox: nothing set but root, so passwords are allowed.
        t.put("etc/ssh/sshd_config", "Include /etc/ssh/sshd_config.d/*.conf\nPermitRootLogin yes\n#PasswordAuthentication no\nKbdInteractiveAuthentication no\nUsePAM yes\n");
        assert_eq!(ssh_password(&t.0), bad(&["PasswordAuthentication yes"]));
        assert_eq!(ssh_root(&t.0), bad(&["PermitRootLogin yes"]));
        // Raspberry Pi OS: switched off in an included file, which is read first.
        t.put("etc/ssh/sshd_config.d/50-cloud-init.conf", "passwordauthentication no\n");
        t.put("etc/ssh/sshd_config.d/60-late.conf", "PasswordAuthentication=yes\n");
        assert_eq!(ssh_password(&t.0), bad(&[]));
        assert_eq!(ssh_root(&t.0), bad(&[]), "root with a key only");
        t.put("etc/ssh/sshd_config", "PasswordAuthentication no\nUsePAM yes\nMatch User git\n  PasswordAuthentication yes\n");
        assert_eq!(ssh_password(&t.0), bad(&["KbdInteractiveAuthentication yes"]));
        t.put("etc/ssh/sshd_config", "Include \"/etc/ssh/sshd_config.d/50-*.conf\"\nUsePAM no\n");
        assert_eq!(ssh_password(&t.0), bad(&[]));
        t.put("etc/ssh/sshd_config", "Include /etc/ssh/sshd_config.d/[0-9]*.conf\n");
        assert!(matches!(ssh_password(&t.0), Some(Err(_))), "not understood is not fine");
    }

    #[test]
    fn notices_old_patches() {
        let t = Tmp::new("patch");
        t.put("var/lib/dpkg/status", "");
        let now = SystemTime::now();
        assert_eq!(patches(&t.0, now), bad(&[]));
        assert_eq!(patches(&t.0, now + PATCH_AGE * 2).unwrap().unwrap().len(), 1);
    }

    #[test]
    fn notices_a_waiting_kernel() {
        let k = |v: &str, built, changed| Kernel { version: v.into(), built, changed };
        let pve = [k("6.8.12-19-pve", 1, 5), k("6.8.12-34-pve", 3, 20), k("6.8.12-32-pve", 2, 15)];
        assert_eq!(waiting_kernel("6.8.12-19-pve", &pve, 10), Ok(vec!["kernel 6.8.12-19-pve, 6.8.12-34-pve installed".into()]));
        assert_eq!(waiting_kernel("6.8.12-34-pve", &pve, 30), Ok(vec![]));
        let pi = [k("6.6.62+rpt-rpi-2712", 1, 5), k("6.6.62+rpt-rpi-v8", 2, 5)];
        assert_eq!(waiting_kernel("6.6.62+rpt-rpi-2712", &pi, 10), Ok(vec![]), "the other Pi's kernel");
        let deb = [k("6.12.9-amd64", 1, 20), k("6.12.9-cloud-amd64", 2, 5)];
        assert_eq!(waiting_kernel("6.12.9-amd64", &deb, 10), Ok(vec!["kernel 6.12.9-amd64, replaced since the last start".into()]));
        assert!(waiting_kernel("6.1.21-v8+", &pi, 10).is_err(), "a kernel from elsewhere is unknown, not fine");
    }

    #[test]
    fn lists_risky_services_open_to_every_address() {
        let row = |addr: &str, state: &str| format!("   0: {addr} 00000000:0000 {state} 00000000:00000000 00:00000000 0 0 1\n");
        let t = Tmp::new("ports");
        t.put(
            "proc/net/tcp",
            &[
                "  sl  local_address rem_address   st\n".into(),
                row("00000000:0947", "0A"),
                row("0100007F:18EB", "0A"),
                row("00000000:4E1F", "01"),
                row("00000000:0016", "0A"),
            ]
            .concat(),
        );
        // 2375 everywhere, 6379 on loopback, a connection on 19999, 22
        assert_eq!(open_ports(&t.0), bad(&["Docker API on port 2375"]));
        t.put("proc/net/tcp6", &row("00000000000000000000000000000000:6989", "0A"));
        assert_eq!(open_ports(&t.0), bad(&["Docker API on port 2375", "MongoDB on port 27017"]));
    }

    #[test]
    fn notices_a_kubeconfig_everyone_can_read() {
        let t = Tmp::new("mode");
        assert_eq!(world_readable(&t.0, "k3s.yaml"), None);
        t.put("k3s.yaml", "x");
        fs::set_permissions(t.0.join("k3s.yaml"), fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(world_readable(&t.0, "k3s.yaml"), bad(&["/k3s.yaml"]));
        fs::set_permissions(t.0.join("k3s.yaml"), fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(world_readable(&t.0, "k3s.yaml"), bad(&[]));
    }
}
