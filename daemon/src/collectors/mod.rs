//! One module per report section. Every collector returns `None` when its tool is absent
//! (section omitted), or `Some(Ok(..))` / `Some(Err(msg))` which becomes `{ok:true,..}` / `{ok:false,error}`.
use crate::config::Config;
use serde::Serialize;
use serde_json::value::{to_raw_value, RawValue};

pub mod agent_config;
pub mod agent_queue;
pub mod agent_timeline;
pub mod containers;
pub mod executor_catalog;
pub mod gpu;
pub mod guest_updates;
pub mod llm_threads;
pub mod llm_usage;
pub mod os_updates;
pub mod projects;
pub mod security;
pub mod skills;
pub mod system;
pub mod tailscale;
pub mod terminals;
pub mod traces;

/// Serialised JSON: sections stay as text (no intermediate `Value` trees; keeps peak memory low).
pub type Raw = Box<RawValue>;

pub type Collected<T> = Option<Result<T, String>>;

/// Everything a collector may need; extend here rather than changing every collector.
pub struct Ctx<'a> {
    pub cfg: &'a Config,
    pub sys: &'a mut system::Sys,
}

/// A report section. `None` = tool missing/disabled (section omitted), `Err` = `{ok:false,error}`.
/// The runner adds the `ok` discriminant; return a JSON object.
pub trait Collector {
    /// Report key (camelCase); its `[intervals]` key is the snake_case form.
    fn name(&self) -> &'static str;
    fn default_interval(&self) -> u64;
    /// Collectors that only make sense under some config (e.g. the executor catalog) can opt out here.
    fn available(&self, _cfg: &Config) -> bool {
        true
    }
    fn collect(&self, ctx: &mut Ctx) -> Option<Result<Raw, String>>;
}

type CollectFn = fn(&mut Ctx) -> Option<Result<Raw, String>>;

struct FnCollector(&'static str, u64, CollectFn, fn(&Config) -> bool);

impl Collector for FnCollector {
    fn name(&self) -> &'static str {
        self.0
    }
    fn default_interval(&self) -> u64 {
        self.1
    }
    fn available(&self, cfg: &Config) -> bool {
        (self.3)(cfg)
    }
    fn collect(&self, ctx: &mut Ctx) -> Option<Result<Raw, String>> {
        (self.2)(ctx)
    }
}

/// Typed collector output -> generic JSON.
pub fn lift<T: Serialize>(c: Collected<T>) -> Option<Result<Raw, String>> {
    c.map(|r| r.and_then(|v| to_raw_value(&v).map_err(|e| e.to_string())))
}

/// Adding a collector = one file in this directory + one line here.
pub fn registry() -> Vec<Box<dyn Collector>> {
    let c = |n, i, f: CollectFn| Box::new(FnCollector(n, i, f, |_| true)) as Box<dyn Collector>;
    vec![
        c("system", 15, |x| lift(x.sys.sample())),
        c("projects", 300, |x| lift(projects::collect(&x.cfg.projects, &mut x.sys.projects))),
        c("agentQueue", 20, |_| lift(agent_queue::collect())),
        c("llmThreads", 60, |_| lift(llm_threads::collect())),
        c("llmUsage", 300, |x| lift(llm_usage::collect(&mut x.sys.usage))),
        c("skills", 600, |_| lift(skills::collect())),
        c("agentConfig", 600, |x| lift(agent_config::collect(&x.cfg.agent_config.paths))),
        c("security", 3600, |_| lift(security::collect())),
        c("terminals", 30, |_| lift(terminals::collect())),
        c("tailscale", 60, |_| lift(tailscale::collect())),
        c("containers", 60, |_| lift(containers::collect())),
        Box::new(FnCollector("executorCatalog", 600, |x| lift(executor_catalog::collect(x.cfg)), |cfg| cfg.executor.enabled)),
        Box::new(FnCollector("guestUpdates", 60, |x| lift(guest_updates::collect(x.cfg)), |cfg| cfg.executor.enabled)),
        Box::new(FnCollector("osUpdates", 60, |_| lift(os_updates::collect()), os_updates::allowed)),
    ]
}

/// `agentQueue` -> `agent_queue`
pub fn snake(name: &str) -> String {
    let mut o = String::new();
    for ch in name.chars() {
        if ch.is_ascii_uppercase() {
            o.push('_');
        }
        o.push(ch.to_ascii_lowercase());
    }
    o
}

/// Wire form of a section: `ok` discriminant spliced in front of the collector's JSON object.
pub fn to_section(r: Result<Raw, String>) -> Raw {
    let text = match r {
        Ok(v) => match v.get().strip_prefix('{') {
            Some("}") => "{\"ok\":true}".to_string(),
            Some(rest) => format!("{{\"ok\":true,{rest}"),
            None => failed("collector produced a non-object"),
        },
        Err(e) => failed(&e),
    };
    RawValue::from_string(text)
        .unwrap_or_else(|_| RawValue::from_string("{\"ok\":false,\"error\":\"internal\"}".into()).expect("static JSON"))
}

fn failed(error: &str) -> String {
    format!("{{\"ok\":false,\"error\":{}}}", serde_json::to_string(error).unwrap_or_else(|_| "\"error\"".into()))
}

pub fn round1(x: f32) -> f64 {
    if x.is_finite() {
        (f64::from(x) * 10.0).round() / 10.0
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_names_unique_and_snake() {
        let r = registry();
        let mut names: Vec<_> = r.iter().map(|c| c.name()).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), r.len());
        assert_eq!(snake("agentQueue"), "agent_queue");
        assert_eq!(snake("system"), "system");
    }

    #[test]
    fn section_shapes() {
        #[derive(Serialize)]
        struct P {
            n: u32,
        }
        let raw = |v: &str| to_raw_value(&serde_json::from_str::<serde_json::Value>(v).unwrap()).unwrap();
        assert_eq!(to_section(to_raw_value(&P { n: 1 }).map_err(|e| e.to_string())).get(), r#"{"ok":true,"n":1}"#);
        assert_eq!(to_section(Ok(raw("{}"))).get(), r#"{"ok":true}"#);
        assert_eq!(to_section(Ok(raw("[1]"))).get(), r#"{"ok":false,"error":"collector produced a non-object"}"#);
        assert_eq!(to_section(Err("boom".into())).get(), r#"{"ok":false,"error":"boom"}"#);
    }
}
