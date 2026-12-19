//! Content fingerprints of the agent config files (rules, commands, agent prompts). Only the path, sha256,
//! size and mtime leave the host, never file content, so hubs can tell which workstation carries a stale copy.
//! Entries outside home are refused at config load, so no absolute path leaves the host.
use super::Collected;
use crate::util::{expand, home, iso_from_system, path_str};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::Path;

const MAX_FILE_BYTES: u64 = 1024 * 1024;
const MAX_FILES: usize = 500;
const MAX_DEPTH: usize = 4;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigSample {
    files: Vec<ConfigFile>,
    truncated: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigFile {
    path: String,
    /// `None`: the file could not be read, so the hub cannot tell whether it differs.
    sha256: Option<String>,
    size: u64,
    modified_at: String,
}

#[derive(Default)]
struct Walk {
    files: BTreeMap<String, ConfigFile>,
    truncated: bool,
}

pub fn collect(entries: &[String]) -> Collected<AgentConfigSample> {
    collect_in(entries, &home())
}

fn collect_in(entries: &[String], home: &Path) -> Collected<AgentConfigSample> {
    let mut w = Walk::default();
    for e in entries {
        if let Err(msg) = scan_entry(&expand(e), home, &mut w) {
            return Some(Err(msg));
        }
    }
    // Always a section once the collector runs: ingest keeps a stored section the report omits, which would go stale.
    Some(Ok(AgentConfigSample { files: w.files.into_values().collect(), truncated: w.truncated }))
}

fn scan_entry(entry: &Path, home: &Path, w: &mut Walk) -> Result<(), String> {
    let name = entry.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // Last segment `*.ext`: top-level files of that folder with that suffix, no recursion.
    if let Some(suffix) = name.strip_prefix('*') {
        let Some(dir) = entry.parent() else { return Ok(()) };
        for p in list_dir(dir)? {
            if p.file_name().is_some_and(|n| n.to_string_lossy().ends_with(suffix)) {
                add_file(&p, home, w)?;
            }
        }
        return Ok(());
    }
    walk(entry, home, 0, w)
}

fn is_hidden(p: &Path) -> bool {
    p.file_name().is_some_and(|n| n.to_string_lossy().starts_with('.'))
}

/// Sorted children, so the 500-file cap cuts the same files on every run. A missing folder is not an error.
fn list_dir(dir: &Path) -> Result<Vec<std::path::PathBuf>, String> {
    let rd = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory) => return Ok(vec![]),
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    let mut v = rd.filter_map(|e| e.ok()).map(|e| e.path()).collect::<Vec<_>>();
    v.sort();
    Ok(v)
}

fn walk(p: &Path, home: &Path, depth: usize, w: &mut Walk) -> Result<(), String> {
    // A configured entry may be a symlink (stow-managed folders); deeper symlinked directories are never followed.
    let Ok(lmd) = (if depth == 0 { fs::metadata(p) } else { fs::symlink_metadata(p) }) else { return Ok(()) };
    if lmd.is_dir() {
        if depth >= MAX_DEPTH {
            return Ok(());
        }
        // Below the configured entry an unreadable folder makes the list incomplete, like the cap: the hub then does not
        // judge this host for files it may simply not have listed.
        let children = match list_dir(p) {
            Ok(c) => c,
            Err(_) if depth > 0 => {
                w.truncated = true;
                return Ok(());
            }
            Err(e) => return Err(e),
        };
        for c in children {
            if w.truncated {
                return Ok(());
            }
            // Editor swap files and `.DS_Store` are noise, not config.
            if !is_hidden(&c) {
                walk(&c, home, depth + 1, w)?;
            }
        }
    } else if lmd.is_file() || (lmd.is_symlink() && fs::metadata(p).is_ok_and(|m| m.is_file())) {
        add_file(p, home, w)?;
    }
    Ok(())
}

fn add_file(p: &Path, home: &Path, w: &mut Walk) -> Result<(), String> {
    let Ok(md) = fs::metadata(p) else { return Ok(()) };
    if !md.is_file() || md.len() > MAX_FILE_BYTES {
        return Ok(());
    }
    let path = display_path(p, home);
    if w.files.contains_key(&path) {
        return Ok(());
    }
    if w.files.len() >= MAX_FILES {
        w.truncated = true;
        return Ok(());
    }
    let (sha256, size) = match hash_file(p) {
        Ok((h, n)) => (Some(h), n),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => (None, md.len()),
    };
    let modified_at = iso_from_system(md.modified().unwrap_or(std::time::UNIX_EPOCH) /* Unix targets always provide mtime */);
    w.files.insert(path.clone(), ConfigFile { path, sha256, size, modified_at });
    Ok(())
}

fn display_path(p: &Path, home: &Path) -> String {
    p.strip_prefix(home).map(|r| format!("~/{}", path_str(r))).unwrap_or_else(|_| path_str(p))
}

/// Streams through the hasher in small chunks; a file growing past the cap while read is cut off by `take`.
fn hash_file(p: &Path) -> std::io::Result<(String, u64)> {
    let mut f = fs::File::open(p)?.take(MAX_FILE_BYTES);
    let mut h = Sha256::new();
    let mut buf = [0u8; 8192];
    let mut size = 0u64;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
        size += n as u64;
    }
    Ok((h.finalize().iter().map(|b| format!("{b:02x}")).collect(), size))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("ow-agentcfg-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn run(home: &Path, entries: &[&str]) -> Option<Result<AgentConfigSample, String>> {
        let e: Vec<String> = entries.iter().map(|e| home.join(e).to_string_lossy().into_owned()).collect();
        collect_in(&e, home)
    }

    fn paths(r: Option<Result<AgentConfigSample, String>>) -> Vec<String> {
        r.unwrap().unwrap().files.into_iter().map(|f| f.path).collect()
    }

    #[test]
    fn pattern_matches_suffix_top_level_only() {
        let h = tmp("pattern");
        fs::create_dir_all(h.join(".claude/agents")).unwrap();
        fs::write(h.join(".claude/CLAUDE.md"), "a").unwrap();
        fs::write(h.join(".claude/settings.json"), "{}").unwrap();
        fs::write(h.join(".claude/agents/x.md"), "b").unwrap();
        assert_eq!(paths(run(&h, &[".claude/*.md"])), vec!["~/.claude/CLAUDE.md"]);
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn hashes_without_content_and_sorts_by_path() {
        let h = tmp("order");
        fs::create_dir_all(h.join("d/sub")).unwrap();
        fs::write(h.join("d/b.md"), "abc").unwrap();
        fs::write(h.join("d/a.md"), "").unwrap();
        fs::write(h.join("d/sub/c.md"), "x").unwrap();
        let s = run(&h, &["d", "d/b.md"]).unwrap().unwrap();
        let p: Vec<_> = s.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(p, ["~/d/a.md", "~/d/b.md", "~/d/sub/c.md"]);
        assert_eq!(s.files[1].sha256.as_deref(), Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"));
        assert_eq!(s.files[1].size, 3);
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn skips_files_over_one_mib() {
        let h = tmp("big");
        fs::write(h.join("big.md"), vec![b'x'; MAX_FILE_BYTES as usize + 1]).unwrap();
        fs::write(h.join("ok.md"), vec![b'x'; MAX_FILE_BYTES as usize]).unwrap();
        assert_eq!(paths(run(&h, &["*.md"])), vec!["~/ok.md"]);
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn caps_at_500_files() {
        let h = tmp("cap");
        fs::create_dir_all(h.join("d")).unwrap();
        for i in 0..MAX_FILES + 3 {
            fs::write(h.join(format!("d/{i:04}.md")), "x").unwrap();
        }
        let s = run(&h, &["d"]).unwrap().unwrap();
        assert_eq!((s.files.len(), s.truncated), (MAX_FILES, true));
        assert_eq!(s.files[MAX_FILES - 1].path, "~/d/0499.md");
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn symlinked_directory_loop_terminates() {
        let h = tmp("loop");
        fs::create_dir_all(h.join("d/sub")).unwrap();
        fs::write(h.join("d/sub/f.md"), "x").unwrap();
        std::os::unix::fs::symlink(h.join("d"), h.join("d/sub/back")).unwrap();
        assert_eq!(paths(run(&h, &["d"])), vec!["~/d/sub/f.md"]);
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn missing_entries_give_an_empty_section() {
        let h = tmp("none");
        assert!(paths(run(&h, &["nope", "nope/*.md"])).is_empty());
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn follows_a_symlinked_entry_but_not_deeper_ones() {
        let h = tmp("stow");
        fs::create_dir_all(h.join("stow/agents/inner")).unwrap();
        fs::create_dir_all(h.join("other")).unwrap();
        fs::write(h.join("stow/agents/a.md"), "x").unwrap();
        fs::write(h.join("other/o.md"), "x").unwrap();
        std::os::unix::fs::symlink(h.join("stow/agents"), h.join("agents")).unwrap();
        std::os::unix::fs::symlink(h.join("other"), h.join("stow/agents/inner/link")).unwrap();
        assert_eq!(paths(run(&h, &["agents"])), vec!["~/agents/a.md"]);
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn skips_hidden_files_in_walks_only() {
        let h = tmp("hidden");
        fs::create_dir_all(h.join("d/.git")).unwrap();
        fs::write(h.join("d/.DS_Store"), "x").unwrap();
        fs::write(h.join("d/.git/x.md"), "x").unwrap();
        fs::write(h.join("d/a.md"), "x").unwrap();
        fs::write(h.join(".hidden.md"), "x").unwrap();
        assert_eq!(paths(run(&h, &["d"])), vec!["~/d/a.md"]);
        assert_eq!(paths(run(&h, &["*.md"])), vec!["~/.hidden.md"]);
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn an_unreadable_file_is_reported_without_a_hash() {
        use std::os::unix::fs::PermissionsExt;
        let h = tmp("unreadable");
        fs::write(h.join("a.md"), "x").unwrap();
        fs::write(h.join("b.md"), "x").unwrap();
        fs::set_permissions(h.join("a.md"), fs::Permissions::from_mode(0o000)).unwrap();
        let s = run(&h, &["*.md"]).unwrap().unwrap();
        // root can read anything; the check only holds for ordinary users
        if fs::File::open(h.join("a.md")).is_err() {
            assert!(s.files[0].sha256.is_none());
        }
        assert!(s.files[1].sha256.is_some());
        fs::remove_dir_all(&h).unwrap();
    }

    #[test]
    fn an_unreadable_subfolder_marks_the_list_incomplete() {
        use std::os::unix::fs::PermissionsExt;
        let h = tmp("unreadable-dir");
        fs::create_dir_all(h.join("d/locked")).unwrap();
        fs::write(h.join("d/a.md"), "x").unwrap();
        fs::write(h.join("d/locked/b.md"), "x").unwrap();
        fs::set_permissions(h.join("d/locked"), fs::Permissions::from_mode(0o000)).unwrap();
        let s = run(&h, &["d"]).unwrap().unwrap();
        // root can list anything; the check only holds for ordinary users
        if fs::read_dir(h.join("d/locked")).is_err() {
            assert!(s.truncated);
        }
        assert_eq!(s.files[0].path, "~/d/a.md");
        fs::set_permissions(h.join("d/locked"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::remove_dir_all(&h).unwrap();
    }
}
