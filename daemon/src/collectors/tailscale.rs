use super::Collected;
use crate::util::{find_bin, run_cmd};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleSample {
    backend_state: String,
    #[serde(rename = "self")]
    self_node: Node,
    peers: Vec<Peer>,
}

#[derive(Serialize, Debug)]
struct Node {
    hostname: String,
    ips: Vec<String>,
    online: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Peer {
    hostname: String,
    ips: Vec<String>,
    os: String,
    online: bool,
    last_seen: Option<String>,
    exit_node: bool,
}

pub fn collect() -> Collected<TailscaleSample> {
    let app = PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    let bin = find_bin("tailscale").or_else(|| app.is_file().then_some(app))?;
    Some(run_cmd(&bin, &["status", "--json"], None).and_then(|o| parse(&o)))
}

pub fn parse(json: &str) -> Result<TailscaleSample, String> {
    let v: Value = serde_json::from_str(json).map_err(|e| format!("tailscale: invalid JSON: {e}"))?;
    let s = |n: &Value, k: &str| n.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let ips = |n: &Value| {
        n.get("TailscaleIPs")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).map(String::from).collect())
            .unwrap_or_default()
    };
    let online = |n: &Value| n.get("Online").and_then(Value::as_bool).unwrap_or(false);
    let me = v.get("Self").ok_or("tailscale: no Self (not logged in?)")?;
    let mut peers: Vec<Peer> = v
        .get("Peer")
        .and_then(Value::as_object)
        .map(|m| {
            m.values()
                .map(|p| Peer {
                    hostname: s(p, "HostName"),
                    ips: ips(p),
                    os: s(p, "OS"),
                    online: online(p),
                    // Go's zero time means "never".
                    last_seen: p
                        .get("LastSeen")
                        .and_then(Value::as_str)
                        .filter(|t| !t.starts_with("0001"))
                        .and_then(crate::util::iso_normalise),
                    exit_node: p.get("ExitNode").and_then(Value::as_bool).unwrap_or(false),
                })
                .collect()
        })
        .unwrap_or_default();
    peers.sort_by(|a, b| a.hostname.cmp(&b.hostname));
    Ok(TailscaleSample {
        backend_state: s(&v, "BackendState"),
        self_node: Node { hostname: s(me, "HostName"), ips: ips(me), online: online(me) },
        peers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_status() {
        let j = r#"{"BackendState":"Running","Self":{"HostName":"mac","TailscaleIPs":["100.1.1.1"],"Online":true},
          "Peer":{"k1":{"HostName":"pi","TailscaleIPs":["100.1.1.2"],"OS":"linux","Online":false,"LastSeen":"2026-12-13T10:00:00.5Z","ExitNode":true},
                  "k2":{"HostName":"a","LastSeen":"0001-01-01T00:00:00Z"}}}"#;
        let t = parse(j).unwrap();
        assert_eq!(t.backend_state, "Running");
        assert_eq!(t.peers[0].hostname, "a");
        assert_eq!(t.peers[0].last_seen, None);
        assert_eq!(t.peers[1].last_seen.as_deref(), Some("2026-12-13T10:00:00Z"));
        assert!(t.peers[1].exit_node);
        assert!(parse("{}").is_err());
    }
}
