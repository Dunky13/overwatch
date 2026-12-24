//! overwatchd: runtime-free host collector (one main thread, a small bounded helper pool for git scans) that pushes reports to the Overwatch hub.
mod collectors;
mod config;
mod discover;
mod executor;
mod guest_update;
mod host;
mod hub;
mod install;
mod onboarding;
mod queue_order;
mod skill_settings;
mod update;
mod util;
mod wake;

use collectors::Raw;
use collectors::{system::Sys, to_section, Collector, Ctx};
use config::Config;
use serde::Serialize;
use std::collections::BTreeMap;
use std::io::Write;
use std::time::{Duration, Instant};

const USAGE: &str =
    "usage: overwatchd [--config FILE] <run | once --print | pair | update | install [--hub URL] [--roles a,b] [--start] [--insecure-http] | version>";

type Sections = BTreeMap<String, Raw>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Report<'a> {
    protocol: u8,
    sent_at: String,
    host: &'a host::HostInfo,
    #[serde(flatten)]
    sections: &'a Sections,
}

fn report<'a>(host: &'a host::HostInfo, sections: &'a Sections) -> Report<'a> {
    Report { protocol: 1, sent_at: util::iso_now(), host, sections }
}

#[cfg(feature = "profiling")]
#[global_allocator]
static ALLOC: dhat::Alloc = dhat::Alloc;

// dlmalloc (best-fit, coalescing) instead of the system allocator: after the first scans macOS libmalloc kept ~16 MB
// resident for a ~4 MB live heap (fragmentation; malloc_zone_pressure_relief and mimalloc did not help), +17 KB binary.
#[cfg(not(feature = "profiling"))]
#[global_allocator]
static ALLOC: dlmalloc::GlobalDlmalloc = dlmalloc::GlobalDlmalloc;

fn main() {
    #[cfg(feature = "profiling")]
    let _profiler = dhat::Profiler::new_heap();
    if let Err(e) = real_main() {
        eprintln!("overwatchd: {e}");
        std::process::exit(1);
    }
}

fn real_main() -> Result<(), String> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut config_path = None;
    if let Some(i) = args.iter().position(|a| a == "--config") {
        if i + 1 >= args.len() {
            return Err(USAGE.into());
        }
        config_path = Some(args.remove(i + 1));
        args.remove(i);
    }
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["version"] | ["--version"] => {
            println!("overwatchd {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        ["install", rest @ ..] => install::run(config_path.as_deref(), rest),
        ["pair"] => pair(Config::load(config_path.as_deref())?),
        ["update"] => manual_update(&Config::load(config_path.as_deref())?),
        ["once", "--print"] => once(&Config::load(config_path.as_deref())?),
        ["run"] => run(Config::load(config_path.as_deref())?),
        _ => Err(USAGE.into()),
    }
}

type Scheduled = Vec<(Box<dyn Collector>, Duration)>;

/// Collectors that are enabled in this config, in registry order, with their interval.
fn enabled(cfg: &Config) -> Result<Scheduled, String> {
    let all = collectors::registry();
    cfg.check_intervals(&all.iter().map(|c| c.name()).collect::<Vec<_>>())?;
    Ok(all.into_iter().filter(|c| c.available(cfg)).filter_map(|c| cfg.interval(c.name(), c.default_interval()).map(|d| (c, d))).collect())
}

fn names(cs: &[(Box<dyn Collector>, Duration)]) -> Vec<String> {
    cs.iter().map(|(c, _)| c.name().to_string()).collect()
}

fn sample(c: &dyn Collector, cfg: &Config, sys: &mut Sys) -> Option<Raw> {
    c.collect(&mut Ctx { cfg, sys }).map(to_section)
}

/// One full report on stdout. Needs neither hub nor token.
fn once(cfg: &Config) -> Result<(), String> {
    let cs = enabled(cfg)?;
    let host = host::HostInfo::gather(cfg, names(&cs), cfg.interval("system", 15).map(|d| d.as_secs()));
    let mut sys = Sys::new();
    std::thread::sleep(Duration::from_millis(300)); // sysinfo needs two samples for CPU %
    let mut sections = Sections::new();
    for (c, _) in &cs {
        if let Some(v) = sample(c.as_ref(), cfg, &mut sys) {
            sections.insert(c.name().into(), v);
        }
    }
    let mut out = std::io::BufWriter::new(std::io::stdout().lock());
    serde_json::to_writer_pretty(&mut out, &report(&host, &sections)).map_err(|e| e.to_string())?;
    writeln!(out).and_then(|()| out.flush()).map_err(|e| e.to_string())?;
    drop(out);
    #[cfg(feature = "profiling")]
    {
        // Keep the caches alive so the profile shows what a resident daemon retains.
        std::mem::forget(sys);
        std::mem::forget(sections);
    }
    Ok(())
}

fn make_hub(cfg: &Config, url: String, token: &str) -> Result<hub::Hub, String> {
    hub::Hub::new(url, token, cfg.ca_file.as_deref().map(util::expand).as_deref())
}

fn hub_for(cfg: &Config) -> Result<hub::Hub, String> {
    let (url, token) = cfg.hub()?;
    make_hub(cfg, url, &token)
}

/// Interactive pairing; no-op when already paired.
fn pair(mut cfg: Config) -> Result<(), String> {
    if cfg.read_token()?.is_some() && cfg.hub_url.is_some() {
        println!("already paired (token at {}); delete it to pair again", cfg.token_path().display());
        return Ok(());
    }
    let cs = enabled(&cfg)?;
    let host = host::HostInfo::gather(&cfg, names(&cs), cfg.interval("system", 15).map(|d| d.as_secs()));
    let (url, _) = onboarding::ensure_credentials(&mut cfg, &host, true)?;
    println!("paired with {url}; token written to {}\nstart or restart the service to begin reporting", cfg.token_path().display());
    Ok(())
}

fn manual_update(cfg: &Config) -> Result<(), String> {
    if !update::enabled() {
        return Err("self-update disabled: this build has no embedded release key (daemon/release-pubkey.txt)".into());
    }
    match update::check_and_apply(&hub_for(cfg)?)? {
        update::Outcome::Applied(v) => println!("updated {} -> {v}; the service manager restarts the daemon", update::VERSION),
        _ => println!("already up to date ({})", update::VERSION),
    }
    Ok(())
}

const UPDATE_EVERY: Duration = Duration::from_secs(6 * 3600);
const UPDATE_FLAG_COOLDOWN: Duration = Duration::from_secs(600);

/// `asked`: a new "Update now". It skips the wait once; the hub repeats it for an hour, and a failing download must not.
fn update_due(available: bool, asked: bool, first: bool, since: Duration) -> bool {
    available && (first || asked || since >= UPDATE_FLAG_COOLDOWN) || since >= UPDATE_EVERY
}

fn run(mut cfg: Config) -> Result<(), String> {
    let cs = enabled(&cfg)?;
    let host = host::HostInfo::gather(&cfg, names(&cs), cfg.interval("system", 15).map(|d| d.as_secs()));
    // Unpaired daemons locate the hub and pair first; nothing is reported before that completes.
    if cfg.insecure_http {
        eprintln!("overwatchd: WARNING insecure_http is set: the hub connection is not encrypted (dev only)");
    }
    let (url, token) = onboarding::ensure_credentials(&mut cfg, &host, false)?;
    let hub = make_hub(&cfg, url, &token)?;
    let mut sys = Sys::new();

    let allowed = executor::Allowed {
        scripts_dir: cfg.executor.enabled.then(|| util::expand(&cfg.executor.scripts_dir)),
        os_update: collectors::os_updates::allowed(&cfg),
    };
    if let Some(dir) = allowed.scripts_dir.as_ref().filter(|d| !d.is_dir()) {
        return Err(format!("executor.scripts_dir {} is not a directory", dir.display()));
    }
    if allowed.scripts_dir.is_some() || allowed.os_update {
        let h = hub.clone();
        std::thread::Builder::new()
            .name("executor".into())
            .stack_size(512 * 1024)
            .spawn(move || executor::run_loop(h, allowed))
            .map_err(|e| e.to_string())?;
    }
    let auto_update = cfg.update.auto && update::enabled();
    if cfg.update.auto && !update::enabled() {
        eprintln!("overwatchd: self-update disabled (no embedded release key in this build)");
    }

    let start = Instant::now();
    let mut due = vec![start; cs.len()];
    // Latest sample per section only: bounded memory while the hub is unreachable.
    let mut pending = Sections::new();
    let (mut failures, mut retry_at) = (0u32, start);
    let (mut update_flag, mut last_update_check) = (false, start);
    // The owner's request, and whether it had its fast attempt.
    let (mut update_now, mut now_tried) = (false, false);
    let mut first_update_check = true;
    loop {
        let now = Instant::now();
        for (i, (c, every)) in cs.iter().enumerate() {
            if due[i] <= now {
                if let Some(v) = sample(c.as_ref(), &cfg, &mut sys) {
                    pending.insert(c.name().into(), v);
                }
                due[i] = Instant::now() + *every;
            }
        }
        if !pending.is_empty() && Instant::now() >= retry_at {
            match hub.post_report(&report(&host, &pending)) {
                Ok(reply) => {
                    // Trace records in that report reached the hub; only now may they leave the outbox.
                    if pending.contains_key("llmUsage") {
                        sys.usage.outbox.ack();
                    }
                    pending.clear();
                    failures = 0;
                    update_flag = reply.update_available;
                    update_now = reply.update_now;
                    now_tried &= update_now;
                    if let Some(job) = reply.job {
                        // Report the new state right away instead of on the collector's schedule.
                        if let Some(section) = apply_job(&hub, &job) {
                            if let Some(i) = cs.iter().position(|(c, _)| c.name() == section) {
                                due[i] = Instant::now();
                            }
                        }
                    }
                }
                Err(e) => {
                    failures += 1;
                    let wait = backoff(failures);
                    eprintln!("overwatchd: report failed ({e}); retrying in {}s", wait.as_secs());
                    retry_at = Instant::now() + wait;
                }
            }
        }
        if auto_update
            && !executor::busy()
            && update_due(update_flag, update_now && !now_tried, first_update_check, last_update_check.elapsed())
        {
            first_update_check = false;
            last_update_check = Instant::now();
            update_flag = false;
            now_tried = update_now;
            match update::check_and_apply(&hub) {
                Ok(update::Outcome::Applied(v)) => {
                    eprintln!("overwatchd: updated to {v}, exiting for restart");
                    std::process::exit(0);
                }
                Ok(_) => {}
                Err(e) => eprintln!("overwatchd: update check failed: {e}"),
            }
        }
        let mut wake = due.iter().copied().min().unwrap_or(now);
        if !pending.is_empty() {
            wake = wake.min(retry_at);
        }
        if auto_update {
            wake = wake.min(last_update_check + UPDATE_EVERY);
        }
        std::thread::sleep(wake.saturating_duration_since(Instant::now()).max(Duration::from_millis(50)));
    }
}

/// What running one hub job produced.
#[derive(Debug, PartialEq)]
struct JobOutcome {
    /// None when the job's id is unusable: there is nowhere to post a result.
    id: Option<String>,
    /// The collector section the job changes, re-sampled right away.
    section: &'static str,
    ok: bool,
    log: String,
}

/// Runs a skill-settings, queue-order or wake job; None for an unknown kind. A malformed job is a failed outcome
/// (not silence), so the hub does not wait out its timeout.
fn run_job(job: &serde_json::Value) -> Option<JobOutcome> {
    let id = job.get("id").and_then(serde_json::Value::as_str).filter(|i| executor::valid_id(i)).map(String::from);
    let (section, outcome): (&'static str, Result<String, String>) = if let Some(parsed) = skill_settings::parse(job) {
        match parsed {
            Ok(j) => ("skills", skill_settings::apply(&util::home().join(".claude/settings.json"), &j)),
            Err(e) => ("skills", Err(format!("rejected malformed skill-settings job: {e}"))),
        }
    } else if let Some(parsed) = queue_order::parse(job) {
        match parsed {
            Ok(j) => ("agentQueue", queue_order::apply(&j)),
            Err(e) => ("agentQueue", Err(format!("rejected malformed queue-order job: {e}"))),
        }
    } else if let Some(parsed) = wake::parse(job) {
        ("system", parsed.and_then(|w| wake::send(&w)))
    } else {
        return None;
    };
    Some(JobOutcome { id, section, ok: outcome.is_ok(), log: outcome.unwrap_or_else(|e| e) })
}

/// Applies a hub job from the report response and posts its result.
/// Returns the collector section to re-sample, or None for an unknown job.
fn apply_job(hub: &hub::Hub, job: &serde_json::Value) -> Option<&'static str> {
    let Some(out) = run_job(job) else {
        eprintln!("overwatchd: ignoring an unknown job in the report response");
        return None;
    };
    let status = if out.ok { "succeeded" } else { "failed" };
    eprintln!("overwatchd: job {} {status}: {}", out.id.as_deref().unwrap_or("?"), out.log);
    let Some(id) = out.id else { return Some(out.section) };
    // The change is already made: retry the result so the plan does not end in a timeout over a lost post.
    let body = executor::result(&id, status, Some(if out.ok { 0 } else { 1 }), &out.log, true);
    for attempt in 0..5u32 {
        match hub.post_result(&id, &body) {
            Ok(_) => return Some(out.section),
            Err(e) => eprintln!("overwatchd: posting job result failed ({e}); attempt {}", attempt + 1),
        }
        std::thread::sleep(Duration::from_secs(2 << attempt));
    }
    Some(out.section)
}

/// 5 s, 10 s, 20 s … capped at 5 min.
fn backoff(failures: u32) -> Duration {
    Duration::from_secs((5u64 << failures.saturating_sub(1).min(6)).min(300))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_now_skips_most_of_the_wait() {
        let s = Duration::from_secs;
        assert!(update_due(true, false, true, s(0)), "the first check after a start does not wait");
        assert!(!update_due(true, false, false, s(120)));
        assert!(update_due(true, true, false, s(15)));
        assert!(!update_due(false, false, true, s(120)));
        assert!(update_due(false, false, false, UPDATE_EVERY));
    }

    #[test]
    fn backoff_caps_at_five_minutes() {
        assert_eq!(backoff(1).as_secs(), 5);
        assert_eq!(backoff(2).as_secs(), 10);
        assert_eq!(backoff(7).as_secs(), 300);
        assert_eq!(backoff(50).as_secs(), 300);
    }

    #[test]
    fn malformed_jobs_with_a_valid_id_fail_instead_of_vanishing() {
        let bad_order = serde_json::json!({"id": "j-1", "spec": {"kind": "queue-order", "lane": "BAD", "order": [1, 2]}});
        let o = run_job(&bad_order).unwrap();
        assert_eq!((o.id.as_deref(), o.section, o.ok), (Some("j-1"), "agentQueue", false));
        assert!(o.log.contains("malformed queue-order"), "{}", o.log);
        let bad_skill = serde_json::json!({"id": "j-2", "spec": {"kind": "skill-settings", "overrides": {"../x": "off"}, "plugins": {}}});
        let o = run_job(&bad_skill).unwrap();
        assert_eq!((o.id.as_deref(), o.section, o.ok), (Some("j-2"), "skills", false));
        assert!(o.log.contains("malformed skill-settings"), "{}", o.log);
        // No usable id: nowhere to post. Unknown kind: not ours.
        let no_id = serde_json::json!({"id": "../x", "spec": {"kind": "queue-order", "lane": "BAD", "order": [1, 2]}});
        assert_eq!(run_job(&no_id).unwrap().id, None);
        assert_eq!(run_job(&serde_json::json!({"id": "j-3", "spec": {"kind": "other"}})), None);
    }

    #[test]
    fn disabled_collectors_are_dropped() {
        let cfg = Config::parse("[intervals]\ntailscale = 0").unwrap();
        let names = names(&enabled(&cfg).unwrap());
        assert!(names.contains(&"system".to_string()) && !names.contains(&"tailscale".to_string()));
    }
}
