use super::Collected;
use crate::util::{find_bin, run_cmd};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

#[derive(Serialize)]
pub struct ContainersSample {
    engine: &'static str,
    containers: Vec<Container>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Container {
    id: String,
    name: String,
    image: String,
    state: String,
    status: String,
}

pub fn collect() -> Collected<ContainersSample> {
    let (bin, engine) = match find_bin("docker") {
        Some(b) if Path::new("/Applications/OrbStack.app").exists() => (b, "orbstack"),
        Some(b) => (b, "docker"),
        None => (find_bin("podman")?, "podman"),
    };
    let r = run_cmd(&bin, &["ps", "--all", "--format", "{{json .}}"], None);
    Some(r.map(|o| ContainersSample { engine, containers: parse(&o) }))
}

/// One JSON object per line (`docker ps --format '{{json .}}'`); malformed lines are skipped.
pub fn parse(out: &str) -> Vec<Container> {
    out.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .map(|v| {
            let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
            Container { id: s("ID"), name: s("Names"), image: s("Image"), state: s("State"), status: s("Status") }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ps_lines() {
        let o = "{\"ID\":\"abc\",\"Names\":\"web\",\"Image\":\"nginx\",\"State\":\"running\",\"Status\":\"Up 2 hours\"}\nnot json\n";
        assert_eq!(
            parse(o),
            vec![Container {
                id: "abc".into(),
                name: "web".into(),
                image: "nginx".into(),
                state: "running".into(),
                status: "Up 2 hours".into()
            }]
        );
    }
}
