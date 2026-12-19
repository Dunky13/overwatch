//! Pairing: find the hub (config or mDNS), request approval with a 6-digit code, receive the token.
use crate::config::Config;
use crate::host::HostInfo;
use crate::hub::Hub;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use serde_json::json;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::Path;
use std::time::{Duration, Instant};

const POLL_MIN: Duration = Duration::from_secs(5);
const POLL_MAX: Duration = Duration::from_secs(60);
const RETRY_AFTER_REJECT: Duration = Duration::from_secs(3600);
/// The hub expires pending requests after 1 h; give up locally a little later.
const PAIR_DEADLINE: Duration = Duration::from_secs(3900);

#[derive(Deserialize, Debug, PartialEq)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum PairStatus {
    Pending,
    Approved { token: String },
    Rejected,
    Expired,
}

pub fn parse_status(body: &str) -> Result<PairStatus, String> {
    serde_json::from_str(body).map_err(|e| format!("bad pair status: {e}"))
}

fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut b = [0u8; N];
    std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b)).map_err(|e| format!("OS RNG unavailable: {e}"))?;
    Ok(b)
}

/// 6 uniformly random digits (rejection sampling, no modulo bias).
pub fn new_code() -> Result<String, String> {
    loop {
        let n = u32::from_le_bytes(random_bytes::<4>()?);
        if n < 4_000_000_000 {
            return Ok(format!("{:06}", n % 1_000_000));
        }
    }
}

/// 32 random bytes, base64url without padding (43 chars).
pub fn new_secret() -> Result<String, String> {
    Ok(URL_SAFE_NO_PAD.encode(random_bytes::<32>()?))
}

pub fn group_code(code: &str) -> String {
    format!("{} {}", &code[..3], &code[3..])
}

fn private_dir(dir: &Path) -> Result<(), String> {
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|e| format!("{}: {e}", dir.display()))
}

/// Write via temp file + rename with the given mode.
fn write_file(path: &Path, content: &str, mode: u32) -> Result<(), String> {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    let r = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .open(&tmp)
        .and_then(|mut f| f.write_all(content.as_bytes()))
        .and_then(|_| std::fs::rename(&tmp, path));
    r.map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {e}", path.display())
    })
}

pub fn write_token(path: &Path, token: &str) -> Result<(), String> {
    if let Some(d) = path.parent() {
        private_dir(d)?;
    }
    write_file(path, &format!("{token}\n"), 0o600)
}

/// Set a top-level `key = literal` in TOML text, replacing an existing top-level line (and the
/// continuation lines of a multi-line array), or prepending it. Everything else is preserved.
pub fn set_top_level(text: &str, key: &str, literal: &str) -> String {
    let mut out = Vec::new();
    let (mut in_table, mut done, mut skip_depth) = (false, false, 0i32);
    let depth = |l: &str| l.matches('[').count() as i32 - l.matches(']').count() as i32;
    for line in text.lines() {
        if skip_depth > 0 {
            skip_depth += depth(line);
            continue;
        }
        let t = line.trim_start();
        if t.starts_with('[') {
            in_table = true;
        }
        let is_key = !in_table && !done && t.strip_prefix(key).is_some_and(|r| r.trim_start().starts_with('='));
        if is_key {
            out.push(format!("{key} = {literal}"));
            done = true;
            skip_depth = depth(line.split_once('=').map_or("", |(_, v)| v)).max(0);
        } else {
            out.push(line.to_string());
        }
    }
    let mut s = out.join("\n");
    if !s.is_empty() {
        s.push('\n');
    }
    if done {
        s
    } else {
        format!("{key} = {literal}\n{s}")
    }
}

/// Update (or create) the config file; existing content and permissions are kept.
pub fn persist(path: &Path, key: &str, literal: &str) -> Result<(), String> {
    let old = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    if let Some(d) = path.parent() {
        private_dir(d)?;
    }
    write_file(path, &set_top_level(&old, key, literal), 0o644)
}

/// A value as TOML text via the `toml` serializer (correct escaping for any string / list).
pub fn toml_value<T: serde::Serialize>(v: &T) -> Result<String, String> {
    let text = toml::Value::try_from(v).map_err(|e| e.to_string())?.to_string();
    // Control characters would make the serializer emit multi-line strings, which the line-based
    // config editor cannot replace safely; none of our values legitimately contain them.
    if text.contains('\n') {
        return Err("refusing a value containing control characters".into());
    }
    Ok(text)
}

/// Config hub_url, else browse mDNS (10 s per round, backoff 10 s .. 5 min) until a https hub answers.
fn locate(cfg: &Config) -> String {
    if let Some(u) = &cfg.hub_url {
        return u.trim_end_matches('/').to_string();
    }
    let mut wait = Duration::from_secs(10);
    loop {
        match crate::discover::discover(Duration::from_secs(10)) {
            Ok(Some(url)) => {
                eprintln!("overwatchd: found hub {url} via mDNS");
                return url;
            }
            Ok(None) => eprintln!("overwatchd: no hub found via mDNS; set hub_url or retry in {}s", wait.as_secs()),
            Err(e) => eprintln!("overwatchd: mDNS failed ({e}); retry in {}s", wait.as_secs()),
        }
        std::thread::sleep(wait);
        wait = (wait * 2).min(Duration::from_secs(300));
    }
}

enum Outcome {
    Approved(String),
    Rejected,
    Expired,
}

fn pair_once(hub: &Hub, host: &HostInfo, interactive: bool) -> Result<Outcome, String> {
    let (code, secret) = (new_code()?, new_secret()?);
    let id = hub.post_pair(&json!({"host": host, "code": code, "secret": secret}))?;
    let name = host.hostname();
    let line = format!("Pairing code {} — approve \"{name}\" in Overwatch at {}", group_code(&code), hub.base());
    if interactive {
        eprintln!("\n    {line}\n");
    } else {
        eprintln!("overwatchd: {line}");
    }
    // Poll with the secret as bearer; same Hub, new auth.
    let poller = hub.with_token(&secret);
    let (start, mut wait) = (Instant::now(), POLL_MIN);
    while start.elapsed() < PAIR_DEADLINE {
        std::thread::sleep(wait);
        match poller.get_pair_status(&id).and_then(|b| parse_status(&b)) {
            Ok(PairStatus::Pending) => wait = POLL_MIN,
            Ok(PairStatus::Approved { token }) => return Ok(Outcome::Approved(token)),
            Ok(PairStatus::Rejected) => return Ok(Outcome::Rejected),
            Ok(PairStatus::Expired) => return Ok(Outcome::Expired),
            Err(e) => {
                eprintln!("overwatchd: pairing poll failed: {e}");
                wait = (wait * 2).min(POLL_MAX);
            }
        }
    }
    Ok(Outcome::Expired)
}

/// Returns (hub_url, token), pairing first if there is no token. Blocks until approved.
pub fn ensure_credentials(cfg: &mut Config, host: &HostInfo, interactive: bool) -> Result<(String, String), String> {
    if let Some(token) = cfg.read_token()? {
        // The token is bound to the hub_url persisted when it was issued. It is never sent to a URL found
        // via mDNS: without a configured hub_url a leftover token is ignored and we pair again.
        if cfg.hub_url.is_some() {
            let (url, _) = cfg.hub()?;
            return Ok((url, token));
        }
        eprintln!("overwatchd: token present but no hub_url configured; ignoring it and pairing again");
    }
    let ca = cfg.ca_file.as_deref().map(crate::util::expand);
    let mut wait = POLL_MIN;
    loop {
        let url = locate(cfg);
        let attempt = Hub::new(url.clone(), "", ca.as_deref()).and_then(|h| pair_once(&h, host, interactive));
        match attempt {
            Ok(Outcome::Approved(token)) => {
                persist_url(cfg, &url)?;
                write_token(&cfg.token_path(), &token)?;
                eprintln!("overwatchd: paired with {url}");
                return Ok((url, token));
            }
            // Nobody approved in time: show a fresh code right away so the host stays visible in the hub.
            Ok(Outcome::Expired) => eprintln!("overwatchd: pairing code expired; requesting a new one"),
            Ok(Outcome::Rejected) => {
                eprintln!("overwatchd: pairing was rejected; retrying with a new code in 1 h");
                std::thread::sleep(RETRY_AFTER_REJECT);
                wait = POLL_MIN;
            }
            Err(e) => {
                eprintln!("overwatchd: pairing request failed: {e}; retrying in {}s", wait.as_secs());
                std::thread::sleep(wait);
                wait = (wait * 2).min(POLL_MAX);
            }
        }
    }
}

fn persist_url(cfg: &mut Config, url: &str) -> Result<(), String> {
    if let Some(p) = &cfg.path {
        persist(p, "hub_url", &toml_value(&url)?)?;
    }
    cfg.hub_url = Some(url.to_string());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_and_secret_formats() {
        for _ in 0..50 {
            let c = new_code().unwrap();
            assert!(c.len() == 6 && c.bytes().all(|b| b.is_ascii_digit()), "{c}");
        }
        let s = new_secret().unwrap();
        assert_eq!(s.len(), 43);
        assert!(s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'));
        assert_ne!(s, new_secret().unwrap());
        assert_eq!(group_code("482193"), "482 193");
    }

    #[test]
    fn parses_pair_status() {
        assert_eq!(parse_status(r#"{"status":"pending"}"#), Ok(PairStatus::Pending));
        assert_eq!(
            parse_status(r#"{"status":"approved","token":"t","hubUrl":"https://h"}"#),
            Ok(PairStatus::Approved { token: "t".into() })
        );
        assert_eq!(parse_status(r#"{"status":"rejected"}"#), Ok(PairStatus::Rejected));
        assert_eq!(parse_status(r#"{"status":"expired"}"#), Ok(PairStatus::Expired));
        assert!(parse_status(r#"{"status":"approved"}"#).is_err());
        assert!(parse_status("x").is_err());
    }

    #[test]
    fn config_persistence_preserves_content() {
        let src = "# my config\nroles = [\n  \"pi\",\n  \"k3s\",\n]\ntoken_file = \"~/t\"\n\n[intervals]\nsystem = 5\n# hub_url stays\n";
        let out = set_top_level(src, "hub_url", "\"https://h\"");
        assert!(out.starts_with("hub_url = \"https://h\"\n# my config\n"));
        assert!(out.contains("roles = [\n  \"pi\",") && out.contains("[intervals]\nsystem = 5\n# hub_url stays"));
        let again = set_top_level(&out, "hub_url", "\"https://new\"");
        assert_eq!(again.matches("hub_url").count(), 2);
        assert!(again.contains("hub_url = \"https://new\"") && !again.contains("https://h\""));
        let roles = set_top_level(src, "roles", "[\"server\"]");
        assert!(roles.contains("roles = [\"server\"]\ntoken_file") && !roles.contains("k3s"));
        // the result still parses as config
        assert!(Config::parse(&again).is_ok() && Config::parse(&roles).is_ok());
    }

    #[test]
    fn toml_values_escape_properly() {
        let tricky = "https://h/\"x\\y";
        let lit = toml_value(&tricky).unwrap();
        let parsed: toml::Value = toml::from_str(&format!("k = {lit}")).unwrap();
        assert_eq!(parsed["k"].as_str(), Some(tricky));
        assert!(toml_value(&"https://h/\nroles = []").is_err(), "newline injection refused");
        assert_eq!(toml_value(&["pi", "k3s"]).unwrap(), r#"["pi", "k3s"]"#);
    }

    #[test]
    fn persist_creates_and_updates_file() {
        let d = std::env::temp_dir().join(format!("ow-pair-{}", std::process::id()));
        let f = d.join("sub/daemon.toml");
        persist(&f, "hub_url", &toml_value(&"https://a").unwrap()).unwrap();
        persist(&f, "roles", &toml_value(&["pve"]).unwrap()).unwrap();
        let c = Config::parse(&std::fs::read_to_string(&f).unwrap()).unwrap();
        assert_eq!(c.hub_url.as_deref(), Some("https://a"));
        write_token(&d.join("sub/token"), "tok").unwrap();
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(d.join("sub/token")).unwrap().permissions().mode() & 0o777, 0o600);
        let _ = std::fs::remove_dir_all(&d);
    }
}
