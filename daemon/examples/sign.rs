//! Release tooling, so CI needs nothing but cargo.
//!   OVERWATCH_RELEASE_SIGNING_KEY=<base64 32-byte seed> sign sign <file> <version>   -> writes <file>.sig
//!   (<file> must be named overwatchd-<target>; the signature covers
//!    `overwatchd-release-v1\n{version}\n{target}\n{sha256}\n`, see src/update.rs)
//!   OVERWATCH_RELEASE_SIGNING_KEY=...                   cargo run --example sign -- pubkey            -> prints base64 public key
//!   cargo run --example sign -- manifest <version> <dir> [existing-manifest.json] > manifest.json
//! `manifest` lists every `<dir>/overwatchd-<target>` binary; entries in the existing manifest are kept
//! when the version matches (the macOS binaries are added after the CI run).
use base64::{engine::general_purpose::STANDARD, Engine};
use ed25519_compact::{KeyPair, Seed};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

const TARGETS: [&str; 4] = ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"];

fn keypair() -> Result<KeyPair, String> {
    let b = std::env::var("OVERWATCH_RELEASE_SIGNING_KEY").map_err(|_| "OVERWATCH_RELEASE_SIGNING_KEY not set")?;
    let raw = STANDARD.decode(b.trim()).map_err(|e| e.to_string())?;
    Ok(KeyPair::from_seed(Seed::from_slice(&raw).map_err(|_| "signing key must be a base64 32-byte seed")?))
}

fn run() -> Result<(), String> {
    let a: Vec<String> = std::env::args().skip(1).collect();
    match a.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["pubkey"] => println!("{}", STANDARD.encode(keypair()?.pk.as_ref())),
        ["sign", file, version] => {
            let data = std::fs::read(file).map_err(|e| format!("{file}: {e}"))?;
            if !version.split('.').all(|p| p.parse::<u64>().is_ok()) || version.split('.').count() != 3 {
                return Err("version must be x.y.z".into());
            }
            let name = std::path::Path::new(file).file_name().and_then(|n| n.to_str()).unwrap_or("");
            let target =
                name.strip_prefix("overwatchd-").filter(|t| TARGETS.contains(t)).ok_or("file must be named overwatchd-<known target>")?;
            let sha: String = Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect();
            let statement = format!("overwatchd-release-v1\n{version}\n{target}\n{sha}\n");
            let sig = STANDARD.encode(keypair()?.sk.sign(statement.as_bytes(), None).as_ref());
            std::fs::write(format!("{file}.sig"), format!("{sig}\n")).map_err(|e| e.to_string())?;
        }
        ["manifest", version, dir, rest @ ..] => {
            let mut targets = Map::new();
            if let Some(p) = rest.first() {
                let old: Value =
                    serde_json::from_str(&std::fs::read_to_string(p).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
                if old["version"] == *version {
                    if let Some(t) = old["targets"].as_object() {
                        targets = t.clone();
                    }
                }
            }
            for t in TARGETS {
                let file = format!("overwatchd-{t}");
                if let Ok(data) = std::fs::read(format!("{dir}/{file}")) {
                    let sha: String = Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect();
                    targets.insert(t.into(), json!({"file": file, "sha256": sha}));
                }
            }
            println!("{}", serde_json::to_string_pretty(&json!({"version": version, "targets": targets})).map_err(|e| e.to_string())?);
        }
        _ => return Err("usage: sign <sign FILE VERSION | pubkey | manifest VERSION DIR [EXISTING]>".into()),
    }
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("sign: {e}");
        std::process::exit(1);
    }
}
