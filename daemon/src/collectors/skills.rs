use super::Collected;
use crate::util::{home, path_str};
use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Serialize)]
pub struct SkillsSample {
    skills: Vec<Skill>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Skill {
    name: String,
    description: Option<String>,
    path: String,
    scope: &'static str,
    real_path: String,
    /// Claude Code `skillOverrides` state of a `~/.claude/skills` skill ("on" when not overridden).
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<String>,
    /// Plugin id (`name@marketplace`) and whether `enabledPlugins` has it on, for plugin skills.
    #[serde(skip_serializing_if = "Option::is_none")]
    plugin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plugin_enabled: Option<bool>,
}

pub const SKILL_STATES: [&str; 4] = ["on", "name-only", "user-invocable-only", "off"];

/// `skillOverrides` and `enabledPlugins` from Claude Code's user settings.
#[derive(Default)]
pub struct ClaudeSettings {
    overrides: serde_json::Map<String, serde_json::Value>,
    plugins: serde_json::Map<String, serde_json::Value>,
}

pub fn parse_settings(json: &str) -> ClaudeSettings {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(json) else { return ClaudeSettings::default() };
    let obj = |k: &str| v.get(k).and_then(|o| o.as_object()).cloned().unwrap_or_default();
    ClaudeSettings { overrides: obj("skillOverrides"), plugins: obj("enabledPlugins") }
}

impl ClaudeSettings {
    fn state(&self, name: &str) -> String {
        let s = self.overrides.get(name).and_then(|v| v.as_str()).unwrap_or("on");
        if SKILL_STATES.contains(&s) { s } else { "on" }.to_string()
    }
}

const DESC_MAX: usize = 1000;

pub fn collect() -> Collected<SkillsSample> {
    let h = home();
    let settings = fs::read_to_string(h.join(".claude/settings.json")).map(|s| parse_settings(&s)).unwrap_or_default();
    let mut skills = Vec::new();
    for (scope, rel) in [("claude", ".claude/skills"), ("agents", ".agents/skills"), ("codex", ".codex/skills")] {
        scan_skills_dir(&h.join(rel), scope, &mut skills);
    }
    for s in skills.iter_mut().filter(|s| s.scope == "claude") {
        s.state = Some(settings.state(&s.name));
    }
    // Only installed plugins: marketplace checkouts and older cached versions hold the same skills again.
    let plugins = h.join(".claude/plugins");
    match fs::read_to_string(plugins.join("installed_plugins.json")) {
        // Claude loads `<installPath>/skills`; other folders (e.g. `.openclaw/skills`) package them for other tools.
        Ok(s) => {
            for (id, p, user) in installed_plugin_paths(&s) {
                let start = skills.len();
                scan_skills_dir(&p.join("skills"), "plugin", &mut skills);
                // Claude Code turns plugins on only when `enabledPlugins` says so. Only user-scope installs
                // live in the user settings; project installs are not offered as a switch.
                let on = user.then(|| settings.plugins.get(&id).and_then(|v| v.as_bool()).unwrap_or(false));
                for sk in &mut skills[start..] {
                    sk.plugin = Some(id.clone());
                    sk.plugin_enabled = on;
                }
            }
        }
        Err(_) => find_plugin_skill_dirs(&plugins.join("cache"), 0, &mut |d| scan_skills_dir(d, "plugin", &mut skills)),
    }
    skills.sort_by(|a, b| a.path.cmp(&b.path));
    Some(Ok(SkillsSample { skills }))
}

/// `<dir>/<name>/SKILL.md`; dot-dirs (e.g. `.system`) are searched one level deeper.
fn scan_skills_dir(dir: &Path, scope: &'static str, out: &mut Vec<Skill>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let md = p.join("SKILL.md");
        if md.is_file() {
            let dirname = e.file_name().to_string_lossy().into_owned();
            let (name, description) = read_frontmatter(&md);
            out.push(Skill {
                name: name.unwrap_or(dirname),
                description,
                path: path_str(&p),
                scope,
                real_path: path_str(&p.canonicalize().unwrap_or_else(|_| p.clone())),
                state: None,
                plugin: None,
                plugin_enabled: None,
            });
        } else if e.file_name().to_string_lossy().starts_with('.') && p.is_dir() {
            scan_skills_dir(&p, scope, out);
        }
    }
}

/// (plugin id, `installPath`, user scope) of every installed plugin in `installed_plugins.json`
/// (`{"plugins": {id: [{scope, installPath}, ..]}}`; a missing scope counts as user).
pub fn installed_plugin_paths(json: &str) -> Vec<(String, PathBuf, bool)> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(json) else { return Vec::new() };
    let Some(plugins) = v.get("plugins").and_then(|p| p.as_object()) else { return Vec::new() };
    let mut out: Vec<(String, PathBuf, bool)> = plugins
        .iter()
        .filter_map(|(id, v)| Some((id, v.as_array()?)))
        .flat_map(|(id, list)| {
            list.iter().filter_map(move |i| {
                let user = i.get("scope").and_then(|s| s.as_str()).is_none_or(|s| s == "user");
                Some((id.clone(), PathBuf::from(i.get("installPath")?.as_str()?), user))
            })
        })
        .collect();
    out.sort();
    out.dedup();
    out
}

fn find_plugin_skill_dirs(dir: &Path, depth: usize, f: &mut dyn FnMut(&Path)) {
    if depth > 8 {
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !e.file_type().is_ok_and(|t| t.is_dir()) || name == "node_modules" || name.starts_with('.') {
            continue;
        }
        if name == "skills" {
            f(&e.path());
        } else {
            find_plugin_skill_dirs(&e.path(), depth + 1, f);
        }
    }
}

fn read_frontmatter(md: &Path) -> (Option<String>, Option<String>) {
    let mut buf = Vec::new();
    if fs::File::open(md).and_then(|f| f.take(16 * 1024).read_to_end(&mut buf)).is_err() {
        return (None, None);
    }
    parse_frontmatter(&String::from_utf8_lossy(&buf))
}

/// Minimal YAML subset: `key: value`, quoted values, and indented/folded continuation lines.
pub fn parse_frontmatter(src: &str) -> (Option<String>, Option<String>) {
    let mut lines = src.lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return (None, None);
    }
    let (mut name, mut desc) = (None, None);
    let mut current: Option<(&str, String)> = None;
    let mut flush = |cur: Option<(&str, String)>| {
        if let Some((k, v)) = cur {
            let v = v.trim().to_string();
            match (k, v.is_empty()) {
                ("name", false) => name = Some(v),
                ("description", false) => desc = Some(v.chars().take(DESC_MAX).collect()),
                _ => {}
            }
        }
    };
    for l in lines {
        if l.trim_end() == "---" {
            break;
        }
        if l.starts_with([' ', '\t']) {
            if let Some((_, v)) = current.as_mut() {
                v.push(' ');
                v.push_str(l.trim());
            }
        } else if let Some((k, v)) = l.split_once(':') {
            flush(current.take());
            let v = v.trim();
            let v = if matches!(v, ">" | ">-" | "|" | "|-" | ">+" | "|+") { "" } else { unquote(v) };
            current = Some((k.trim(), v.to_string()));
        }
    }
    flush(current.take());
    (name, desc)
}

fn unquote(v: &str) -> &str {
    for q in ['"', '\''] {
        if let Some(inner) = v.strip_prefix(q).and_then(|s| s.strip_suffix(q)) {
            return inner;
        }
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frontmatter() {
        let src = "---\nname: my-skill\ndescription: \"Does things: well\"\nallowed-tools: x\n---\n# body\nname: no\n";
        assert_eq!(parse_frontmatter(src), (Some("my-skill".into()), Some("Does things: well".into())));
    }

    #[test]
    fn frontmatter_folded() {
        let src = "---\nname: a\ndescription: >\n  First line\n  second line\n---\n";
        assert_eq!(parse_frontmatter(src), (Some("a".into()), Some("First line second line".into())));
    }

    #[test]
    fn installed_plugins() {
        let json = r#"{"version":2,"plugins":{
            "a@m":[{"scope":"user","installPath":"/p/cache/m/a/1.1.1","version":"1.1.1"}],
            "b@m":[{"installPath":"/p/cache/m/b/2.0.0"},{"installPath":"/p/cache/m/b/2.0.0"},{"scope":"project"}],
            "c@m":[{"scope":"project","installPath":"/p/cache/m/c/1.0.0"}]}}"#;
        let got = installed_plugin_paths(json);
        let p = |id: &str, path: &str, user| (id.to_string(), PathBuf::from(path), user);
        assert_eq!(
            got,
            [p("a@m", "/p/cache/m/a/1.1.1", true), p("b@m", "/p/cache/m/b/2.0.0", true), p("c@m", "/p/cache/m/c/1.0.0", false)]
        );
        assert!(installed_plugin_paths("{").is_empty());
        assert!(installed_plugin_paths(r#"{"plugins":[]}"#).is_empty());
    }

    #[test]
    fn settings_states() {
        let s = parse_settings(r#"{"skillOverrides":{"a":"off","b":"user-invocable-only","c":"bogus"},"enabledPlugins":{"p@m":true}}"#);
        let got = [s.state("a"), s.state("b"), s.state("c"), s.state("z")];
        assert_eq!(got, ["off", "user-invocable-only", "on", "on"]);
        assert_eq!(s.plugins.get("p@m").and_then(|v| v.as_bool()), Some(true));
        assert!(parse_settings("not json").overrides.is_empty());
    }

    #[test]
    fn frontmatter_absent() {
        assert_eq!(parse_frontmatter("# no frontmatter\n"), (None, None));
    }
}
