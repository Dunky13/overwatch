// Embeds the compile target and, when daemon/release-pubkey.txt exists, enables self-update.
fn main() {
    println!("cargo:rustc-env=OVERWATCH_TARGET={}", std::env::var("TARGET").unwrap_or_default());
    println!("cargo:rustc-check-cfg=cfg(has_pubkey)");
    println!("cargo:rerun-if-changed=release-pubkey.txt");
    if std::path::Path::new("release-pubkey.txt").exists() {
        println!("cargo:rustc-cfg=has_pubkey");
    }
}
