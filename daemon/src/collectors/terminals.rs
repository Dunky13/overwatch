use super::Collected;
use crate::util::{find_bin, home, run_cmd};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;

#[derive(Serialize)]
pub struct TerminalSample {
    tools: Vec<Tool>,
}

#[derive(Serialize)]
struct Tool {
    tool: &'static str,
    installed: bool,
    running: bool,
    sessions: Vec<Session>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Session {
    id: String,
    name: Option<String>,
    cwd: Option<String>,
}

/// Section omitted when neither tool is installed.
pub fn collect() -> Collected<TerminalSample> {
    // The Rex.app binary is the GUI, not the CLI; only a real `rex` on disk counts.
    let rex = find_bin("rex").or_else(|| {
        ["/opt/homebrew/bin/rex", "/usr/local/bin/rex"]
            .iter()
            .map(PathBuf::from)
            .chain([home().join(".local/bin/rex")])
            .find(|p| p.is_file())
    });
    let herdr = find_bin("herdr");
    if rex.is_none() && herdr.is_none() {
        return None;
    }
    // Session-list subcommand is unverified (rex CLI absent where this was written): tolerated if it fails.
    let tools = vec![
        probe("rex", rex, &["whoami", "--json"], &["session", "list", "--json"]),
        probe("herdr", herdr, &["agent", "list"], &["agent", "list"]),
    ];
    Some(Ok(TerminalSample { tools }))
}

fn probe(tool: &'static str, bin: Option<PathBuf>, alive: &[&str], list: &[&str]) -> Tool {
    let Some(bin) = bin else { return Tool { tool, installed: false, running: false, sessions: vec![] } };
    let running = run_cmd(&bin, alive, None);
    let sessions = if running.is_ok() { run_cmd(&bin, list, None).map(|o| parse_sessions(&o)).unwrap_or_default() } else { vec![] };
    Tool { tool, installed: true, running: running.is_ok(), sessions }
}

/// Accepts a JSON array, or an object holding a `sessions`/`agents` array, of objects with id/name/cwd-ish keys.
/// Non-JSON output yields no sessions.
pub fn parse_sessions(out: &str) -> Vec<Session> {
    let Ok(v) = serde_json::from_str::<Value>(out) else { return vec![] };
    let arr = match &v {
        Value::Array(a) => a.as_slice(),
        Value::Object(m) => m.get("sessions").or_else(|| m.get("agents")).and_then(Value::as_array).map_or(&[][..], Vec::as_slice),
        _ => &[],
    };
    let pick = |o: &Value, keys: &[&str]| {
        keys.iter().find_map(|k| o.get(*k)).and_then(|x| match x {
            Value::String(s) => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        })
    };
    arr.iter()
        .filter_map(|o| {
            Some(Session {
                id: pick(o, &["id", "sessionId", "session_id"])?,
                name: pick(o, &["name", "title"]),
                cwd: pick(o, &["cwd", "path", "workingDirectory"]),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sessions_shapes() {
        let a = parse_sessions(r#"[{"id":"s1","name":"dev","cwd":"/x"},{"sessionId":7},{"name":"noid"}]"#);
        assert_eq!(a.len(), 2);
        assert_eq!(a[1].id, "7");
        assert_eq!(parse_sessions(r#"{"sessions":[{"id":"a"}]}"#).len(), 1);
        assert!(parse_sessions("plain text").is_empty());
    }
}
