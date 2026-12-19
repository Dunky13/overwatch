//! Signed self-update: sha256 + ed25519 verification against a compile-time embedded key.
use crate::hub::Hub;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::path::Path;

#[cfg(has_pubkey)]
const PUBKEY: Option<&str> = Some(include_str!("../release-pubkey.txt"));
#[cfg(not(has_pubkey))]
const PUBKEY: Option<&str> = None;

pub const TARGET: &str = env!("OVERWATCH_TARGET");
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_BINARY: u64 = 64 * 1024 * 1024;

#[derive(Deserialize, Debug)]
pub struct DaemonUpdate {
    pub version: String,
    pub sha256: String,
    pub signature: String,
    pub path: String,
}

pub enum Outcome {
    Disabled,
    UpToDate,
    Applied(String),
}

pub fn enabled() -> bool {
    PUBKEY.is_some()
}

fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let mut it = v.split('.').map(|p| p.parse::<u64>().ok());
    let t = (it.next()??, it.next()??, it.next()??);
    it.next().is_none().then_some(t)
}

/// Strictly newer x.y.z only: equal versions and downgrades are refused.
pub fn is_newer(candidate: &str, current: &str) -> bool {
    matches!((parse_version(candidate), parse_version(current)), (Some(a), Some(b)) if a > b)
}

/// The signed release statement. Binding version and target means a hostile hub cannot relabel an old
/// binary as a newer one, or hand out a different architecture's build.
pub fn statement(version: &str, target: &str, sha256: &str) -> String {
    format!("overwatchd-release-v1\n{version}\n{target}\n{sha256}\n")
}

/// All checks that gate replacing the binary; nothing is written before this passes.
/// The statement is rebuilt from our own `target`, the offered version and the sha256 we computed.
pub fn verify(bytes: &[u8], u: &DaemonUpdate, pubkey_b64: &str, current: &str, target: &str) -> Result<(), String> {
    if !is_newer(&u.version, current) {
        return Err(format!("refusing update to {} (current {current})", u.version));
    }
    let sha = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect::<String>();
    if !sha.eq_ignore_ascii_case(&u.sha256) {
        return Err("sha256 mismatch".into());
    }
    let pk = STANDARD.decode(pubkey_b64.trim()).map_err(|e| format!("bad public key: {e}"))?;
    let pk = ed25519_compact::PublicKey::from_slice(&pk).map_err(|e| format!("bad public key: {e}"))?;
    let sig = STANDARD.decode(u.signature.trim()).map_err(|e| format!("bad signature encoding: {e}"))?;
    let sig = ed25519_compact::Signature::from_slice(&sig).map_err(|e| format!("bad signature: {e}"))?;
    pk.verify(statement(&u.version, target, &sha).as_bytes(), &sig).map_err(|_| "signature verification failed".to_string())
}

/// Temp file next to `exe` (same filesystem), 0755, atomic rename over it.
pub fn replace_exe(bytes: &[u8], exe: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let tmp = exe.with_file_name(format!(".overwatchd.update.{}", std::process::id()));
    let r = std::fs::write(&tmp, bytes)
        .and_then(|_| std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)))
        .and_then(|_| std::fs::rename(&tmp, exe));
    if let Err(e) = r {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("replacing {}: {e}", exe.display()));
    }
    Ok(())
}

pub fn check_and_apply(hub: &Hub) -> Result<Outcome, String> {
    let Some(key) = PUBKEY else { return Ok(Outcome::Disabled) };
    let Some(body) = hub.get_update(TARGET, VERSION)? else { return Ok(Outcome::UpToDate) };
    let u: DaemonUpdate = serde_json::from_str(&body).map_err(|e| format!("bad update response: {e}"))?;
    if !u.path.starts_with("/api/daemon/v1/") || u.path.contains("..") {
        return Err(format!("unsafe update path {:?}", u.path));
    }
    if !is_newer(&u.version, VERSION) {
        return Ok(Outcome::UpToDate);
    }
    let bytes = hub.download(&u.path, MAX_BINARY)?;
    verify(&bytes, &u, key, VERSION, TARGET)?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    replace_exe(&bytes, &exe)?;
    Ok(Outcome::Applied(u.version))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_compact::{KeyPair, Seed};

    const T: &str = "aarch64-apple-darwin";

    fn signed(bytes: &[u8], version: &str, target: &str, seed: u8) -> (DaemonUpdate, String) {
        let kp = KeyPair::from_seed(Seed::new([seed; 32]));
        let sha: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
        let sig = STANDARD.encode(kp.sk.sign(statement(version, target, &sha).as_bytes(), None).as_ref());
        (
            DaemonUpdate { version: version.into(), sha256: sha, signature: sig, path: "/api/daemon/v1/x".into() },
            STANDARD.encode(kp.pk.as_ref()),
        )
    }

    #[test]
    fn accepts_valid_signed_update() {
        let (u, pk) = signed(b"binary", "0.2.0", T, 1);
        assert!(verify(b"binary", &u, &pk, "0.1.0", T).is_ok());
    }

    #[test]
    fn rejects_tampered_or_wrong_key() {
        let (u, pk) = signed(b"binary", "0.2.0", T, 1);
        assert!(verify(b"binarY", &u, &pk, "0.1.0", T).unwrap_err().contains("sha256"));
        let (_, other_pk) = signed(b"binary", "0.2.0", T, 2);
        assert!(verify(b"binary", &u, &other_pk, "0.1.0", T).unwrap_err().contains("signature"));
        let (mut forged, _) = signed(b"binary", "0.2.0", T, 2);
        forged.sha256 = u.sha256.clone();
        assert!(verify(b"binary", &forged, &pk, "0.1.0", T).is_err());
    }

    #[test]
    fn rejects_relabelled_version_and_wrong_target() {
        // An old release (0.1.5) signed legitimately, offered as 9.9.9 by a hostile hub.
        let (mut u, pk) = signed(b"old binary", "0.1.5", T, 1);
        u.version = "9.9.9".into();
        assert!(verify(b"old binary", &u, &pk, "0.1.0", T).unwrap_err().contains("signature"));
        // A genuine build for another architecture.
        let (u, pk) = signed(b"x86 binary", "0.2.0", "x86_64-unknown-linux-musl", 1);
        assert!(verify(b"x86 binary", &u, &pk, "0.1.0", T).unwrap_err().contains("signature"));
        // The old raw-bytes signature scheme no longer verifies.
        let kp = KeyPair::from_seed(Seed::new([1; 32]));
        let (mut u, pk) = signed(b"b", "0.2.0", T, 1);
        u.signature = STANDARD.encode(kp.sk.sign(b"b", None).as_ref());
        assert!(verify(b"b", &u, &pk, "0.1.0", T).is_err());
    }

    #[test]
    fn refuses_downgrade_and_equal() {
        let (u, pk) = signed(b"b", "0.1.0", T, 1);
        assert!(verify(b"b", &u, &pk, "0.1.0", T).is_err());
        assert!(verify(b"b", &u, &pk, "0.2.0", T).is_err());
        assert!(is_newer("0.10.0", "0.9.9"));
        assert!(!is_newer("1.0", "0.9.9"));
        assert!(!is_newer("0.1.0-rc1", "0.0.1"));
    }

    #[test]
    fn replaces_file_atomically() {
        let d = std::env::temp_dir().join(format!("ow-upd-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let exe = d.join("overwatchd");
        std::fs::write(&exe, "old").unwrap();
        replace_exe(b"new", &exe).unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"new");
        assert_eq!(std::fs::read_dir(&d).unwrap().count(), 1, "no temp file left");
        let _ = std::fs::remove_dir_all(&d);
    }
}
