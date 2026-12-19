use super::Collected;
use crate::config::Config;
use crate::util::{expand, path_str};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutorCatalogSample {
    scripts_dir: String,
    apps: Vec<String>,
}

pub fn collect(cfg: &Config) -> Collected<ExecutorCatalogSample> {
    if !cfg.executor.enabled {
        return None;
    }
    let dir = expand(&cfg.executor.scripts_dir);
    let names = std::fs::read_dir(dir.join("ct")).map_err(|e| format!("{}/ct: {e}", dir.display()));
    Some(names.map(|rd| ExecutorCatalogSample {
        scripts_dir: path_str(&dir),
        apps: slugs(
            rd.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_file())).map(|e| e.file_name().to_string_lossy().into_owned()),
        ),
    }))
}

/// `foo.sh` -> `foo` for names matching the contract's slug pattern `^[a-z0-9-]+$`; sorted.
pub fn slugs(files: impl Iterator<Item = String>) -> Vec<String> {
    let mut v: Vec<String> = files
        .filter_map(|f| f.strip_suffix(".sh").map(String::from))
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'))
        .collect();
    v.sort();
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_valid_slugs_only() {
        let f = ["docker.sh", "Bad_Name.sh", "adguard.sh", "notes.txt", "a b.sh", ".sh"].map(String::from);
        assert_eq!(slugs(f.into_iter()), vec!["adguard", "docker"]);
    }
}
