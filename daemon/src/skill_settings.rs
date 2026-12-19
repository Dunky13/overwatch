//! Applies a hub "skill-settings" job: Claude Code `skillOverrides` / `enabledPlugins` in ~/.claude/settings.json.
//! Only those two keys are touched; the rest of the file (and its key order) is kept.
use crate::collectors::skills::SKILL_STATES;
use serde_json::{Map, Value};
use std::fs;
use std::path::Path;

#[derive(Debug, PartialEq)]
pub struct SkillJob {
    pub id: String,
    overrides: Vec<(String, String)>,
    plugins: Vec<(String, bool)>,
}

fn name_ok(s: &str) -> bool {
    let mut c = s.chars();
    c.next().is_some_and(|f| f.is_ascii_alphanumeric())
        && s.len() <= 128
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// `None` when the job is not a skill-settings job; `Some(Err)` when it is but is malformed.
pub fn parse(job: &Value) -> Option<Result<SkillJob, String>> {
    let spec = job.get("spec")?;
    if spec.get("kind")?.as_str()? != "skill-settings" {
        return None;
    }
    Some((|| {
        let id = job.get("id").and_then(Value::as_str).filter(|i| crate::executor::valid_id(i)).ok_or("bad job id")?;
        let obj = |k: &str| spec.get(k).and_then(Value::as_object).ok_or(format!("{k} missing"));
        let mut overrides = Vec::new();
        for (k, v) in obj("overrides")? {
            let st = v.as_str().filter(|s| SKILL_STATES.contains(s)).ok_or(format!("bad state for {k}"))?;
            if !name_ok(k) {
                return Err(format!("bad skill name {k:?}"));
            }
            overrides.push((k.clone(), st.to_string()));
        }
        let mut plugins = Vec::new();
        for (k, v) in obj("plugins")? {
            let on = v.as_bool().ok_or(format!("bad value for {k}"))?;
            if !k.split_once('@').is_some_and(|(a, b)| name_ok(a) && name_ok(b)) {
                return Err(format!("bad plugin id {k:?}"));
            }
            plugins.push((k.clone(), on));
        }
        Ok(SkillJob { id: id.to_string(), overrides, plugins })
    })())
}

/// New settings text after applying `job` to `current` (None: no file yet). "on" removes the override.
pub fn apply_to(current: Option<&str>, job: &SkillJob) -> Result<String, String> {
    let mut root: Value = match current {
        Some(s) => serde_json::from_str(s).map_err(|e| format!("settings.json is not valid JSON: {e}"))?,
        None => Value::Object(Map::new()),
    };
    let obj = root.as_object_mut().ok_or("settings.json is not a JSON object")?;
    // Edited in place, so existing keys keep their position in the file.
    fn section<'a>(obj: &'a mut Map<String, Value>, k: &str) -> Result<&'a mut Map<String, Value>, String> {
        obj.entry(k).or_insert_with(|| Value::Object(Map::new())).as_object_mut().ok_or(format!("{k} in settings.json is not an object"))
    }
    if !job.overrides.is_empty() {
        let o = section(obj, "skillOverrides")?;
        for (name, state) in &job.overrides {
            if state == "on" {
                o.shift_remove(name);
            } else {
                o.insert(name.clone(), Value::String(state.clone()));
            }
        }
    }
    if !job.plugins.is_empty() {
        let p = section(obj, "enabledPlugins")?;
        for (id, on) in &job.plugins {
            p.insert(id.clone(), Value::Bool(*on));
        }
    }
    serde_json::to_string_pretty(&root).map(|s| s + "\n").map_err(|e| e.to_string())
}

/// Applies `job` to the settings file atomically, keeping the previous version as `settings.json.overwatch-bak`.
pub fn apply(path: &Path, job: &SkillJob) -> Result<String, String> {
    // A dotfile manager may keep settings.json as a symlink: write the real file, keep the link.
    let real = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let path = real.as_path();
    let current = match fs::read_to_string(path) {
        Ok(s) => Some(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let next = apply_to(current.as_deref(), job)?;
    let dir = path.parent().ok_or("settings path has no parent")?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if current.is_some() {
        fs::copy(path, path.with_extension("json.overwatch-bak")).map_err(|e| format!("backup: {e}"))?;
    }
    let tmp = path.with_extension("json.overwatch-tmp");
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        // Created with the file's own mode (0600 when new): settings may hold secrets in `env`.
        let mode = fs::metadata(path).map_or(0o600, |m| m.permissions().mode() & 0o777);
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(mode)
            .open(&tmp)
            .map_err(|e| format!("{}: {e}", tmp.display()))?;
        f.write_all(next.as_bytes()).and_then(|_| f.sync_all()).map_err(|e| format!("{}: {e}", tmp.display()))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))?;
    let changes: Vec<String> = job
        .overrides
        .iter()
        .map(|(n, s)| format!("{n} -> {s}"))
        .chain(job.plugins.iter().map(|(p, on)| format!("plugin {p} -> {}", if *on { "enabled" } else { "disabled" })))
        .collect();
    Ok(format!("updated {}: {}", path.display(), changes.join(", ")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn job(spec: Value) -> Value {
        json!({"id": "0b0c1d2e-0000-4000-8000-000000000001", "createdAt": "2026-12-14T00:00:00Z", "spec": spec})
    }

    #[test]
    fn parses_and_validates() {
        assert_eq!(parse(&job(json!({"kind": "community-script.install", "app": "x"}))), None);
        let j = parse(&job(json!({"kind": "skill-settings", "overrides": {"pr": "off"}, "plugins": {"p@m": true}}))).unwrap().unwrap();
        assert_eq!((j.overrides.len(), j.plugins.len()), (1, 1));
        for bad in [
            json!({"kind": "skill-settings", "overrides": {"pr": "maybe"}, "plugins": {}}),
            json!({"kind": "skill-settings", "overrides": {"../x": "off"}, "plugins": {}}),
            json!({"kind": "skill-settings", "overrides": {}, "plugins": {"nope": true}}),
            json!({"kind": "skill-settings", "overrides": {}}),
        ] {
            assert!(parse(&job(bad)).unwrap().is_err());
        }
    }

    #[test]
    fn edits_only_its_keys_and_keeps_order() {
        let j = parse(&job(json!({"kind": "skill-settings", "overrides": {"a": "off", "b": "on"}, "plugins": {"p@m": false}})))
            .unwrap()
            .unwrap();
        let cur = r#"{"model":"x","skillOverrides":{"b":"user-invocable-only","c":"name-only"},"hooks":{"k":1}}"#;
        let out = apply_to(Some(cur), &j).unwrap();
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["skillOverrides"], json!({"c": "name-only", "a": "off"}));
        assert_eq!(v["enabledPlugins"], json!({"p@m": false}));
        assert_eq!(v["hooks"], json!({"k": 1}));
        let keys: Vec<&String> = v.as_object().unwrap().keys().collect();
        assert_eq!(keys, ["model", "skillOverrides", "hooks", "enabledPlugins"]);
        assert!(apply_to(Some("[1]"), &j).is_err());
        assert!(apply_to(Some(r#"{"skillOverrides":3}"#), &j).is_err());
        assert!(apply_to(Some("{oops"), &j).is_err());
        assert!(apply_to(None, &j).unwrap().contains("\"a\": \"off\""));
    }

    #[test]
    fn writes_atomically_with_backup() {
        let d = std::env::temp_dir().join(format!("ow-skillset-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        let p = d.join("settings.json");
        fs::write(&p, "{\"model\":\"x\"}").unwrap();
        let j = parse(&job(json!({"kind": "skill-settings", "overrides": {"a": "off"}, "plugins": {}}))).unwrap().unwrap();
        let msg = apply(&p, &j).unwrap();
        assert!(msg.contains("a -> off"));
        assert_eq!(fs::read_to_string(d.join("settings.json.overwatch-bak")).unwrap(), "{\"model\":\"x\"}");
        assert!(fs::read_to_string(&p).unwrap().contains("\"skillOverrides\""));
        assert!(!d.join("settings.json.overwatch-tmp").exists());
        // A symlinked settings file stays a symlink; its target gets the change.
        let real = d.join("dotfiles.json");
        fs::write(&real, "{}").unwrap();
        let link = d.join("linked").join("settings.json");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        apply(&link, &j).unwrap();
        assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert!(fs::read_to_string(&real).unwrap().contains("\"a\": \"off\""));
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        fs::set_permissions(&real, fs::Permissions::from_mode(0o600)).unwrap();
        apply(&link, &j).unwrap();
        assert_eq!(mode(&real), 0o600);
        let _ = fs::remove_dir_all(&d);
    }
}
