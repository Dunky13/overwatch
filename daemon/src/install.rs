//! `overwatchd install [--hub URL] [--roles a,b] [--start]`: writes config (no token needed; the service pairs
//! on first start), the launchd plist (macOS) or systemd unit (Linux), and prints or runs the start command.
use crate::config::{default_config_path, Role};
use crate::onboarding::{persist, toml_value};
use crate::util::{find_bin, home, run_cmd};
use std::path::{Path, PathBuf};

#[cfg(target_os = "macos")]
const TEMPLATE: &str = include_str!("../../deploy/launchd/com.example.overwatchd.plist");
#[cfg(not(target_os = "macos"))]
const TEMPLATE: &str = include_str!("../../deploy/systemd/overwatchd.service");

pub const LINUX_BIN: &str = "/var/lib/overwatchd/bin/overwatchd";

#[derive(Debug, Default, PartialEq)]
pub struct Opts {
    pub hub: Option<String>,
    pub roles: Option<Vec<Role>>,
    pub start: bool,
    pub insecure_http: bool,
}

pub fn parse_opts(args: &[&str]) -> Result<Opts, String> {
    let mut o = Opts::default();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match *a {
            "--start" => o.start = true,
            "--insecure-http" => o.insecure_http = true,
            "--hub" => {
                let u = it.next().ok_or("--hub needs a URL")?;
                o.hub = Some(u.trim_end_matches('/').to_string());
            }
            "--roles" => {
                let r = it.next().ok_or("--roles needs a list like pi,k3s")?;
                let roles = r
                    .split(',')
                    .filter(|x| !x.is_empty())
                    .map(|x| {
                        serde_json::from_str::<Role>(&format!("\"{x}\""))
                            .map_err(|_| format!("unknown role {x:?} (workstation|server|pve|pi|k3s)"))
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                o.roles = Some(roles);
            }
            other => return Err(format!("unknown install option {other:?}")),
        }
    }
    match &o.hub {
        Some(u) if u.starts_with("https://") => {}
        Some(u) if u.starts_with("http://") && o.insecure_http => {
            eprintln!("WARNING: --insecure-http: {u} will be used over plain http; tokens and reports are NOT encrypted. Dev only.");
        }
        Some(u) => return Err(format!("--hub must be an https:// URL (plain http needs --insecure-http, dev only), got {u:?}")),
        None => {}
    }
    Ok(o)
}

/// Where the installed service runs the binary from: macOS `~/.local/bin`, Linux the systemd StateDirectory.
pub fn binary_target(mac: bool, home: &Path) -> PathBuf {
    if mac {
        home.join(".local/bin/overwatchd")
    } else {
        PathBuf::from(LINUX_BIN)
    }
}

pub fn render(template: &str, bin: &str, home: &str, user: &str) -> String {
    template.replace("@BIN@", bin).replace("@HOME@", home).replace("@USER@", user)
}

pub fn run(config_path: Option<&str>, args: &[&str]) -> Result<(), String> {
    let opts = parse_opts(args)?;
    let cfg_path: PathBuf = config_path.map(PathBuf::from).unwrap_or_else(default_config_path);
    if let Some(h) = &opts.hub {
        persist(&cfg_path, "hub_url", &toml_value(h)?)?;
        if opts.insecure_http {
            persist(&cfg_path, "insecure_http", "true")?;
        }
    }
    if let Some(r) = &opts.roles {
        persist(&cfg_path, "roles", &toml_value(r)?)?;
    }
    if opts.hub.is_some() || opts.roles.is_some() {
        println!("wrote {}", cfg_path.display());
    }

    let mut exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let user = std::env::var("OVERWATCH_USER")
        .or_else(|_| std::env::var("SUDO_USER"))
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "root".into());
    let mac = cfg!(target_os = "macos");
    let (dest, enable): (PathBuf, String) = if mac {
        let d = home().join("Library/LaunchAgents/com.example.overwatchd.plist");
        let cmd = format!("launchctl bootstrap gui/$(id -u) {}", d.display());
        (d, cmd)
    } else {
        (PathBuf::from("/etc/systemd/system/overwatchd.service"), "systemctl daemon-reload && systemctl enable --now overwatchd".into())
    };
    {
        // The service must point at a permanent copy: install.sh runs us from a temp dir it deletes afterwards.
        // Self-update replaces this file, so it lives where the service user can write it.
        let target = binary_target(mac, &home());
        if exe != target {
            std::fs::create_dir_all(target.parent().unwrap_or(&exe)).map_err(|e| e.to_string())?;
            std::fs::copy(&exe, &target).map_err(|e| format!("{}: {e}", target.display()))?;
            println!("copied binary to {}", target.display());
        }
        exe = target;
    }
    let body = render(TEMPLATE, &exe.to_string_lossy(), &home().to_string_lossy(), &user);
    if let Some(p) = dest.parent() {
        std::fs::create_dir_all(p).map_err(|e| format!("{}: {e}", p.display()))?;
    }
    std::fs::write(&dest, body).map_err(|e| format!("{}: {e}", dest.display()))?;
    println!("wrote {}", dest.display());
    if opts.start {
        start(mac, &dest)?;
        println!("service started; it pairs with the hub on first start (look for the pairing code in the log)");
    } else {
        println!("start with:\n  {enable}");
    }
    Ok(())
}

fn start(mac: bool, plist: &Path) -> Result<(), String> {
    let run =
        |bin: &str, args: &[&str]| -> Result<String, String> { run_cmd(&find_bin(bin).ok_or(format!("{bin} not found"))?, args, None) };
    if mac {
        let uid = run("id", &["-u"])?.trim().to_string();
        let _ = run("launchctl", &["bootout", &format!("gui/{uid}/com.example.overwatchd")]);
        run("launchctl", &["bootstrap", &format!("gui/{uid}"), &plist.to_string_lossy()])?;
    } else {
        run("systemctl", &["daemon-reload"])?;
        run("systemctl", &["enable", "--now", "overwatchd"])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installs_to_a_permanent_location() {
        assert_eq!(binary_target(true, Path::new("/Users/x")), PathBuf::from("/Users/x/.local/bin/overwatchd"));
        assert_eq!(binary_target(false, Path::new("/root")), PathBuf::from(LINUX_BIN));
    }

    #[test]
    fn renders_placeholders() {
        let out = render("@BIN@ run @HOME@ @USER@", "/usr/local/bin/overwatchd", "/home/x", "x");
        assert_eq!(out, "/usr/local/bin/overwatchd run /home/x x");
        assert!(!TEMPLATE.contains("@UNKNOWN@"));
    }

    #[test]
    fn parses_install_options() {
        let o = parse_opts(&["--hub", "https://h.example/", "--roles", "pi,k3s", "--start"]).unwrap();
        assert_eq!(
            o,
            Opts { hub: Some("https://h.example".into()), roles: Some(vec![Role::Pi, Role::K3s]), start: true, insecure_http: false }
        );
        assert_eq!(toml_value(&[Role::Pi, Role::K3s]).unwrap(), "[\"pi\", \"k3s\"]");
        assert!(parse_opts(&["--hub", "http://h"]).is_err());
        assert!(parse_opts(&["--hub", "http://h", "--insecure-http"]).unwrap().insecure_http);
        assert!(parse_opts(&["--roles", "toaster"]).is_err());
        assert!(parse_opts(&["--hub", "ftp://x", "--insecure-http"]).is_err());
        assert!(parse_opts(&["--bogus"]).is_err());
    }
}
