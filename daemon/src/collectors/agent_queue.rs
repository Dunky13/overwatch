use super::Collected;
use crate::util::{find_bin, iso_normalise, run_cmd};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentQueueSample {
    jobs: Vec<Job>,
    lanes: Vec<Lane>,
    /// The installed agent-heavy has `move` (its `move --help` exits 0; older builds exit 2).
    #[serde(skip_serializing_if = "Option::is_none")]
    can_move: Option<bool>,
}

#[derive(Serialize, Debug, PartialEq)]
struct Lane {
    name: String,
    label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    concurrency: Option<i64>,
    running: i64,
    held: i64,
    waiting: i64,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Job {
    id: i64,
    title: Option<String>,
    project: Option<String>,
    branch: Option<String>,
    state: String,
    phase: Option<String>,
    lane: Option<String>,
    submitted_at: Option<String>,
    started_at: Option<String>,
    finished_at: Option<String>,
    exit_code: Option<i64>,
    peak_memory_bytes: Option<i64>,
    cpu_seconds: Option<f64>,
    // Absent (not null) when agent-heavy does not report them, so older hubs and agent-heavy builds stay valid.
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    can_reorder: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    queue_position: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<i64>,
}

/// Newest finished jobs kept; the hub only shows recent history. Unfinished jobs are always all kept.
const MAX_FINISHED: usize = 100;

pub fn collect() -> Collected<AgentQueueSample> {
    let bin = find_bin("agent-heavy")?;
    Some(run_cmd(&bin, &["status", "--json"], None).and_then(|o| map_status(&o)).map(|s| AgentQueueSample {
        // Probed only once status works, and remembered per binary, so it is not spawned every 20 s.
        can_move: Some(can_move_cached(&bin)),
        ..s
    }))
}

/// `agent-heavy move --help` exits 0 on builds with `move`; older builds exit 2.
fn probe_move(bin: &Path) -> bool {
    run_cmd(bin, &["move", "--help"], None).is_ok()
}

type MoveProbe = Option<(PathBuf, SystemTime, Instant, bool)>;
static MOVE_PROBE: Mutex<MoveProbe> = Mutex::new(None);
/// The installed `agent-heavy` is a wrapper that execs the app bundle, so an app update leaves its mtime alone.
const MOVE_PROBE_TTL: Duration = Duration::from_secs(300);

/// Cached on the binary's path and mtime for at most `MOVE_PROBE_TTL`, so an app update is seen within minutes.
fn can_move_cached(bin: &Path) -> bool {
    let mtime = std::fs::metadata(bin).and_then(|m| m.modified()).ok();
    let Ok(mut cache) = MOVE_PROBE.lock() else { return probe_move(bin) };
    cached_probe(&mut cache, bin, mtime, Instant::now(), probe_move)
}

fn cached_probe(cache: &mut MoveProbe, bin: &Path, mtime: Option<SystemTime>, now: Instant, probe: impl Fn(&Path) -> bool) -> bool {
    if let (Some(m), Some((p, cm, at, v))) = (mtime, cache.as_ref()) {
        if p == bin && *cm == m && now.saturating_duration_since(*at) < MOVE_PROBE_TTL {
            return *v;
        }
    }
    let v = probe(bin);
    if let Some(m) = mtime {
        *cache = Some((bin.to_path_buf(), m, now, v));
    }
    v
}

/// agent-heavy's own bucket: running, paused and held are active, done, released, expired and dropped are
/// finished, and any other state waits.
fn finished(state: &str) -> bool {
    matches!(state, "done" | "released" | "expired" | "dropped")
}

pub fn map_status(json: &str) -> Result<AgentQueueSample, String> {
    let v: Value = serde_json::from_str(json).map_err(|e| format!("agent-heavy: invalid JSON: {e}"))?;
    let arr = v.get("jobs").and_then(Value::as_array).ok_or("agent-heavy: no `jobs` array")?;
    let mut jobs: Vec<Job> = arr.iter().filter_map(map_job).collect();
    jobs.sort_by_key(|j| std::cmp::Reverse(j.id));
    let mut kept_finished = 0;
    jobs.retain(|j| {
        if !finished(&j.state) {
            return true;
        }
        kept_finished += 1;
        kept_finished <= MAX_FINISHED
    });
    let lanes = v.get("lanes").and_then(Value::as_array).map(|a| a.iter().filter_map(map_lane).collect()).unwrap_or_default();
    Ok(AgentQueueSample { jobs, lanes, can_move: None })
}

fn map_lane(l: &Value) -> Option<Lane> {
    let n = |k: &str| l.get(k).and_then(Value::as_i64);
    let name = l.get("name")?.as_str()?;
    Some(Lane {
        name: name.into(),
        label: l.get("label").and_then(Value::as_str).unwrap_or(name).into(),
        concurrency: n("concurrency"),
        running: n("running")?,
        held: n("held")?,
        waiting: n("waiting")?,
    })
}

fn map_job(j: &Value) -> Option<Job> {
    // agent-heavy sends "" for fields a lease has no value for (its project, say): treat as absent.
    let s = |k: &str| j.get(k).and_then(Value::as_str).filter(|v| !v.is_empty()).map(String::from);
    let t = |k: &str| j.get(k).and_then(Value::as_str).and_then(iso_normalise);
    let observed = j.pointer("/resources/observed");
    Some(Job {
        id: j.get("id")?.as_i64()?,
        title: s("title"),
        project: s("project"),
        branch: s("branch"),
        state: s("state")?,
        phase: s("phase"),
        lane: s("lane"),
        submitted_at: t("submittedAt"),
        started_at: t("startedAt"),
        finished_at: t("finishedAt"),
        exit_code: j.get("exitCode").and_then(Value::as_i64),
        peak_memory_bytes: observed.and_then(|o| o.get("peakMemoryBytes")).and_then(Value::as_i64),
        cpu_seconds: observed.and_then(|o| o.get("cpuSeconds")).and_then(Value::as_f64),
        kind: s("kind").filter(|k| matches!(k.as_str(), "command" | "lease")),
        can_reorder: j.get("canReorder").and_then(Value::as_bool),
        queue_position: j.get("queuePosition").and_then(Value::as_i64),
        priority: j.get("priority").and_then(Value::as_i64),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = r##"{"jobs":[
      {"id":10417,"title":"full tests","project":"rewrite","branch":"b","state":"running","phase":"Running","lane":"default",
       "submittedAt":"2026-12-13T21:52:12.628467Z","startedAt":"2026-12-13T22:26:58.943558Z","finishedAt":null,"exitCode":null,
       "resources":{"observed":{"cpuSeconds":127.04,"peakMemoryBytes":2310231784}},"extra":1},
      {"id":1913,"title":"#1913 user-stories","kind":"lease","lane":"coderabbit","state":"held","phase":"Held","project":"","branch":"","canReorder":false,"queuePosition":null,"priority":0},
      {"id":1914,"title":"#1914 a","kind":"lease","lane":"coderabbit","state":"queued","phase":"Queued","canReorder":true,"queuePosition":1,"priority":0},
      {"id":1915,"title":"#1915 b","kind":"lease","lane":"coderabbit","state":"queued","phase":"Queued","canReorder":true,"queuePosition":2,"priority":0},
      {"id":10388,"state":"done","exitCode":0,"finishedAt":"2026-12-13T20:16:11.262063Z"},
      {"id":"bad","state":"done"},
      {"state":"queued"}
    ],"lanes":[
      {"name":"default","label":"Default","concurrency":2,"running":1,"held":0,"waiting":0,"sharesLimit":true},
      {"name":"coderabbit","label":"CodeRabbit","concurrency":1,"running":0,"held":1,"waiting":2},
      {"name":"qa","label":"QA","concurrency":null,"running":0,"held":0,"waiting":0},
      {"label":"no name"}
    ]}"##;

    #[test]
    fn maps_stable_subset_and_tolerates_missing() {
        let s = map_status(FIXTURE).unwrap();
        assert_eq!(s.jobs.len(), 5);
        let a = s.jobs.iter().find(|j| j.id == 10417).unwrap();
        assert_eq!(a.id, 10417);
        assert_eq!(a.started_at.as_deref(), Some("2026-12-13T22:26:58Z"));
        assert_eq!(a.peak_memory_bytes, Some(2310231784));
        assert_eq!(a.cpu_seconds, Some(127.04));
        assert_eq!((a.kind.as_deref(), a.can_reorder, a.queue_position), (None, None, None));
        let b = s.jobs.iter().find(|j| j.id == 10388).unwrap();
        assert_eq!((b.title.clone(), b.exit_code, b.peak_memory_bytes), (None, Some(0), None));
    }

    #[test]
    fn passes_through_leases_reorder_flags_and_lanes() {
        let s = map_status(FIXTURE).unwrap();
        let held = s.jobs.iter().find(|j| j.id == 1913).unwrap();
        assert_eq!((held.kind.as_deref(), held.can_reorder, held.queue_position), (Some("lease"), Some(false), None));
        let q = s.jobs.iter().find(|j| j.id == 1915).unwrap();
        assert_eq!((q.can_reorder, q.queue_position, q.priority, q.lane.as_deref()), (Some(true), Some(2), Some(0), Some("coderabbit")));
        assert_eq!(s.lanes.len(), 3);
        assert_eq!(
            s.lanes[1],
            Lane { name: "coderabbit".into(), label: "CodeRabbit".into(), concurrency: Some(1), running: 0, held: 1, waiting: 2 }
        );
        // Empty strings from agent-heavy are absent, not blank; a lane without a limit is kept.
        assert_eq!((held.project.clone(), held.branch.clone()), (None, None));
        assert_eq!((s.lanes[2].name.as_str(), s.lanes[2].concurrency), ("qa", None));
        let json = serde_json::to_value(&s).unwrap();
        assert!(json["lanes"][2].get("concurrency").is_none());
        assert!(json["jobs"].as_array().unwrap().iter().any(|j| j["canReorder"] == true && j["queuePosition"] == 2));
        assert!(json["jobs"].as_array().unwrap().iter().all(|j| !j.as_object().unwrap().contains_key("can_reorder")));
    }

    #[test]
    fn keeps_every_unfinished_job_and_truncates_only_finished_ones() {
        let mut jobs: Vec<String> = (1..=150).map(|i| format!(r#"{{"id":{},"state":"done"}}"#, i + 1000)).collect();
        jobs.push(r#"{"id":1,"state":"queued"}"#.into());
        jobs.push(r#"{"id":2,"state":"held"}"#.into());
        let s = map_status(&format!(r#"{{"jobs":[{}]}}"#, jobs.join(","))).unwrap();
        assert_eq!(s.jobs.len(), MAX_FINISHED + 2);
        assert!(s.jobs.iter().any(|j| j.id == 1) && s.jobs.iter().any(|j| j.id == 2));
        assert!(s.jobs.iter().filter(|j| j.state == "done").all(|j| j.id > 1050));
    }

    #[test]
    fn unknown_states_wait_like_in_agent_heavy() {
        let s = map_status(r#"{"jobs":[{"id":1,"state":"weird"},{"id":2,"state":"stashed"},{"id":3,"state":"expired"}]}"#).unwrap();
        assert!(!finished(&s.jobs[2].state) && !finished(&s.jobs[1].state) && finished(&s.jobs[0].state));
    }

    #[test]
    fn probes_move_by_exit_status() {
        use crate::util::test_support::script;
        assert!(probe_move(&script("probe-ok", "exit 0").bin));
        assert!(!probe_move(&script("probe-old", "echo unknown command >&2\nexit 2").bin));
    }

    #[test]
    fn probe_is_cached_per_binary_and_mtime_until_it_expires() {
        let (calls, mut cache) = (std::cell::Cell::new(0), None);
        let probe = |_: &Path| {
            calls.set(calls.get() + 1);
            true
        };
        let (t, now) = (SystemTime::UNIX_EPOCH, Instant::now());
        let bin = Path::new("/x/agent-heavy");
        assert!(cached_probe(&mut cache, bin, Some(t), now, probe));
        assert!(cached_probe(&mut cache, bin, Some(t), now + MOVE_PROBE_TTL - Duration::from_secs(1), probe));
        assert_eq!(calls.get(), 1);
        // A new mtime (upgrade) or another path probes again.
        let t2 = t + Duration::from_secs(1);
        cached_probe(&mut cache, bin, Some(t2), now, probe);
        cached_probe(&mut cache, Path::new("/y/agent-heavy"), Some(t2), now, probe);
        assert_eq!(calls.get(), 3);
        // The same wrapper (unchanged mtime) is probed again once the answer is older than the TTL.
        cached_probe(&mut cache, Path::new("/y/agent-heavy"), Some(t2), now + MOVE_PROBE_TTL, probe);
        assert_eq!(calls.get(), 4);
    }

    #[test]
    fn rejects_garbage() {
        assert!(map_status("nope").is_err());
        assert!(map_status("{}").is_err());
    }
}
