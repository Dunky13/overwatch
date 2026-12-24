//! `daemon.toml` parsing and validation.
use crate::util::{expand, home};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Workstation,
    Server,
    Pve,
    Pi,
    K3s,
}

#[derive(Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Projects {
    pub roots: Vec<String>,
    pub max_depth: usize,
    pub ignore: Vec<String>,
    /// Concurrent git processes during a scan; default `min(4, cores / 2)`, at least 1.
    pub git_threads: Option<usize>,
}

impl Projects {
    pub fn git_threads(&self) -> usize {
        self.git_threads.unwrap_or_else(|| (std::thread::available_parallelism().map_or(1, |n| n.get()) / 2).clamp(1, 4)).max(1)
    }
}

impl Default for Projects {
    fn default() -> Self {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect();
        Self {
            roots: s(&["~/code", "~/.t3/worktrees", "~/projects", "~/src"]),
            max_depth: 4,
            ignore: s(&["node_modules", "target", ".venv", "vendor", "dist", "build", ".cache"]),
            git_threads: None,
        }
    }
}

/// Agent config files fingerprinted by the `agentConfig` collector: files, directories or `dir/*.ext`.
#[derive(Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AgentConfig {
    pub paths: Vec<String>,
}

impl Default for AgentConfig {
    fn default() -> Self {
        let paths = ["~/.claude/*.md", "~/.claude/agents", "~/.claude/commands", "~/.codex/*.md", "~/.codex/agents", "~/.agents/*.md"];
        Self { paths: paths.iter().map(|p| p.to_string()).collect() }
    }
}

#[derive(Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Executor {
    pub enabled: bool,
    pub scripts_dir: String,
}

impl Default for Executor {
    fn default() -> Self {
        Self { enabled: false, scripts_dir: "/usr/local/community-scripts".into() }
    }
}

#[derive(Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Update {
    pub auto: bool,
}

impl Default for Update {
    fn default() -> Self {
        Self { auto: true }
    }
}

/// Installing the machine's own package updates when the hub asks. Only ever on a `pi`, whatever this says.
#[derive(Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct OsUpdate {
    pub enabled: bool,
}

impl Default for OsUpdate {
    fn default() -> Self {
        Self { enabled: true }
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub hub_url: Option<String>,
    /// Dev only: allow a plain-http hub_url (the token and reports then travel unencrypted).
    pub insecure_http: bool,
    pub token_file: Option<String>,
    /// PEM bundle: when set, only these CAs are trusted for the hub (pinned CA).
    pub ca_file: Option<String>,
    /// Where this config was read from / will be written (set by `load`).
    #[serde(skip)]
    pub path: Option<PathBuf>,
    pub roles: Vec<Role>,
    /// collector name (snake_case) -> seconds; 0 disables the collector.
    pub intervals: BTreeMap<String, u64>,
    pub projects: Projects,
    pub agent_config: AgentConfig,
    pub executor: Executor,
    pub update: Update,
    pub os_update: OsUpdate,
}

impl Config {
    pub fn parse(src: &str) -> Result<Config, String> {
        let c: Config = toml::from_str(src).map_err(|e| format!("invalid config: {e}"))?;
        if let Some(u) = &c.hub_url {
            let ok = u.starts_with("https://") || (u.starts_with("http://") && c.insecure_http);
            if !ok {
                return Err(format!("invalid config: hub_url must be https (http needs insecure_http = true), got {u:?}"));
            }
        }
        let home = home();
        for p in &c.agent_config.paths {
            let path = expand(p);
            if !path.starts_with(&home) || path.components().any(|c| c == std::path::Component::ParentDir) {
                return Err(format!("invalid config: agent_config path {p:?} must be inside the home folder"));
            }
        }
        Ok(c)
    }

    /// Explicit path, else the user config, else the system config. Missing file = defaults,
    /// remembered at `default_config_path()` so pairing can create it.
    pub fn load(explicit: Option<&str>) -> Result<Config, String> {
        let candidates = match explicit {
            Some(p) => vec![PathBuf::from(p)],
            None => vec![home().join(".config/overwatch/daemon.toml"), PathBuf::from("/etc/overwatch/daemon.toml")],
        };
        for p in &candidates {
            match std::fs::read_to_string(p) {
                Ok(s) => {
                    let mut c = Config::parse(&s).map_err(|e| format!("{}: {e}", p.display()))?;
                    c.path = Some(p.clone());
                    return Ok(c);
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("{}: {e}", p.display())),
            }
        }
        Ok(Config { path: Some(explicit.map(PathBuf::from).unwrap_or_else(default_config_path)), ..Config::default() })
    }

    pub fn config_dir(&self) -> PathBuf {
        self.path.as_deref().and_then(|p| p.parent()).map(PathBuf::from).unwrap_or_else(|| home().join(".config/overwatch"))
    }

    /// `token_file`, else `token` next to the config file.
    pub fn token_path(&self) -> PathBuf {
        self.token_file.as_deref().map(expand).unwrap_or_else(|| self.config_dir().join("token"))
    }

    /// `Ok(None)` = not paired yet (missing or empty token file); unreadable is an error.
    pub fn read_token(&self) -> Result<Option<String>, String> {
        match std::fs::read_to_string(self.token_path()) {
            Ok(t) => Ok(Some(t.trim().to_string()).filter(|t| !t.is_empty())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("token file {}: {e}", self.token_path().display())),
        }
    }

    /// Seconds between runs of a collector; `None` = disabled (`0`). Accepts `agentQueue` or `agent_queue`.
    pub fn interval(&self, name: &str, default: u64) -> Option<Duration> {
        let secs = self.intervals.get(&crate::collectors::snake(name)).or_else(|| self.intervals.get(name)).copied().unwrap_or(default);
        (secs > 0).then(|| Duration::from_secs(secs))
    }

    /// Typos in `[intervals]` fail fast instead of silently doing nothing.
    pub fn check_intervals(&self, known: &[&str]) -> Result<(), String> {
        let known: Vec<String> = known.iter().flat_map(|n| [crate::collectors::snake(n), n.to_string()]).collect();
        match self.intervals.keys().find(|k| !known.contains(k)) {
            Some(k) => Err(format!("invalid config: unknown collector {k:?} in [intervals]")),
            None => Ok(()),
        }
    }

    /// Hub URL and token; both are required for reporting.
    pub fn hub(&self) -> Result<(String, String), String> {
        let url = self.hub_url.as_deref().ok_or("hub_url is not set (run `overwatchd pair`)")?;
        let token = self.read_token()?.ok_or("not paired yet (run `overwatchd pair`)")?;
        Ok((url.trim_end_matches('/').to_string(), token))
    }
}

/// `/etc/overwatch/daemon.toml` for root on Linux, else `~/.config/overwatch/daemon.toml`.
pub fn default_config_path() -> PathBuf {
    use std::os::unix::fs::MetadataExt;
    let root = cfg!(target_os = "linux") && std::fs::metadata("/proc/self").is_ok_and(|m| m.uid() == 0);
    if root {
        PathBuf::from("/etc/overwatch/daemon.toml")
    } else {
        home().join(".config/overwatch/daemon.toml")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_spec_example() {
        let c = Config::parse(
            r#"
hub_url = "https://overwatch.example.net/"
token_file = "~/.config/overwatch/token"
roles = ["workstation", "pve"]
[intervals]
system = 5
[projects]
max_depth = 2
[executor]
enabled = true
"#,
        )
        .unwrap();
        assert_eq!(c.roles, vec![Role::Workstation, Role::Pve]);
        assert_eq!(c.interval("system", 15), Some(Duration::from_secs(5)));
        assert_eq!(c.interval("containers", 60), Some(Duration::from_secs(60)));
        assert!(c.update.auto);
        assert_eq!(c.projects.max_depth, 2);
        assert!(c.projects.ignore.contains(&"node_modules".to_string()));
        assert!(c.executor.enabled);
        assert_eq!(c.executor.scripts_dir, "/usr/local/community-scripts");
    }

    #[test]
    fn git_threads_default_is_bounded_and_configurable() {
        let d = Config::parse("").unwrap().projects.git_threads();
        assert!((1..=4).contains(&d));
        assert_eq!(Config::parse("[projects]\ngit_threads = 3").unwrap().projects.git_threads(), 3);
        assert_eq!(Config::parse("[projects]\ngit_threads = 0").unwrap().projects.git_threads(), 1, "floor of 1");
    }

    #[test]
    fn agent_config_defaults_and_stays_inside_home() {
        let c = Config::parse("").unwrap();
        assert_eq!(c.agent_config.paths.len(), 6);
        assert!(c.agent_config.paths.contains(&"~/.claude/*.md".to_string()));
        assert!(Config::parse("[agent_config]\npaths = [\"~/notes\"]").is_ok());
        assert!(Config::parse("[agent_config]\npaths = [\"/etc/passwd\"]").is_err());
        assert!(Config::parse("[agent_config]\npaths = [\"~/../etc\"]").is_err());
    }

    #[test]
    fn rejects_bad_config() {
        assert!(Config::parse("roles = [\"laptop\"]").is_err());
        assert!(Config::parse("hub_url = \"ftp://x\"").is_err());
        assert!(Config::parse("hub_url = \"http://x\"").is_err(), "http needs the explicit dev flag");
        assert!(Config::parse("insecure_http = true\nhub_url = \"http://x\"").is_ok());
        assert!(Config::parse("[intervals]\nsystem = \"x\"").is_err());
        assert!(Config::parse("bogus = 1").is_err());
    }

    #[test]
    fn generic_intervals() {
        let c = Config::parse("[intervals]\nagent_queue = 7\ntailscale = 0\nfoo = 1\n[update]\nauto = false").unwrap();
        assert_eq!(c.interval("agentQueue", 20), Some(Duration::from_secs(7)));
        assert_eq!(c.interval("tailscale", 60), None);
        assert!(!c.update.auto);
        assert!(c.check_intervals(&["agentQueue", "tailscale"]).is_err());
        assert!(c.check_intervals(&["agentQueue", "tailscale", "foo"]).is_ok());
    }

    #[test]
    fn hub_requires_url_and_token() {
        assert!(Config::default().hub().is_err());
        let c = Config::parse("hub_url = \"https://h\"\ntoken_file = \"/nonexistent/x\"").unwrap();
        assert!(c.hub().is_err());
        assert_eq!(c.read_token(), Ok(None));
    }
}
