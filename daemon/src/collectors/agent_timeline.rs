//! When each T3 Code thread was working over the last days: its turns (start, completion, status) merged into
//! activity spans. One lane per thread the owner started (forks included); the turns of every subagent and delegated
//! task under it (T3's lineage: the nearest owner thread up the parent chain) merge into one "subagents" row. Read-only; turns are
//! fetched per thread through the turns table's thread index.
use rusqlite::Connection;
use serde::Serialize;
use std::collections::HashMap;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

pub const WINDOW_DAYS: i64 = 7;
/// Owner threads; a week holds a few dozen. Subagents are not capped separately: they only add rows to their root.
const MAX_THREADS: usize = 150;
const MAX_SPANS: usize = 300;
/// Turns closer together than this read as one stretch of work.
const JOIN_MS: i64 = 10 * 60_000;
/// An open turn only runs on to now while its thread was updated this recently; older ones crashed or were abandoned.
const LIVE_MS: i64 = 2 * 3_600_000;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Timeline {
    since: String,
    threads: Vec<Lane>,
    /// Turn rows that could not be read (missing or malformed times); shown, not silently dropped.
    #[serde(skip_serializing_if = "is_zero")]
    skipped_turns: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lane {
    id: String,
    title: Option<String>,
    project: Option<String>,
    provider: Option<String>,
    /// A fork of another thread (still the owner's own work).
    fork: bool,
    spans: Vec<Span>,
    /// Everything delegated under this thread, merged.
    #[serde(skip_serializing_if = "Option::is_none")]
    subagents: Option<Subagents>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Subagents {
    count: u32,
    spans: Vec<Span>,
}

#[derive(Serialize, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    start: String,
    end: String,
    turns: u32,
    /// Worst outcome among the span's turns: failed, running, stopped, then completed.
    status: &'static str,
}

/// A turn: start and end in epoch ms (no end while it runs) and T3's status word.
pub type Turn = (i64, Option<i64>, String);

fn ms(s: &str) -> Option<i64> {
    OffsetDateTime::parse(s, &Rfc3339).ok().map(|t| (t.unix_timestamp_nanos() / 1_000_000) as i64)
}

fn iso(ms: i64) -> String {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000).ok().and_then(|t| t.format(&Rfc3339).ok()).unwrap_or_default()
}

fn rank(status: &str) -> u8 {
    match status {
        "failed" => 3,
        "running" => 2,
        "cancelled" | "interrupted" => 1,
        _ => 0,
    }
}

fn label(status: &str) -> &'static str {
    match status {
        "failed" => "failed",
        "running" => "running",
        "cancelled" | "interrupted" => "stopped",
        _ => "completed",
    }
}

/// Turns (in any order) as spans: overlapping or near turns join. An open turn runs to `open_until`; when that is
/// before now (the thread went quiet long ago) it ends there and counts as stopped, not running.
pub fn merge(mut turns: Vec<Turn>, open_until: i64, now_ms: i64) -> Vec<Span> {
    turns.sort_by_key(|t| t.0);
    let mut out: Vec<(i64, i64, u32, String)> = Vec::new();
    for (start, end, status) in turns {
        let (end, status) = match end {
            Some(e) => (e, status),
            None if open_until >= now_ms => (now_ms, status),
            None => (open_until, "interrupted".to_string()),
        };
        let end = end.max(start);
        match out.last_mut() {
            Some(last) if start - last.1 <= JOIN_MS => {
                last.1 = last.1.max(end);
                last.2 += 1;
                if rank(&status) > rank(&last.3) {
                    last.3 = status;
                }
            }
            _ => out.push((start, end, 1, status)),
        }
    }
    let skip = out.len().saturating_sub(MAX_SPANS);
    out.into_iter().skip(skip).map(|(s, e, n, st)| Span { start: iso(s), end: iso(e), turns: n, status: label(&st) }).collect()
}

struct Row {
    id: String,
    title: Option<String>,
    project: Option<String>,
    provider: Option<String>,
    updated_ms: i64,
    relation: Option<String>,
    parent: Option<String>,
    root: Option<String>,
}

/// The nearest thread up the parent chain that the owner started (a fork's subagents belong to the fork), or the
/// lineage root when the chain leaves the window.
fn owner_of<'a>(r: &'a Row, by_id: &HashMap<&str, &'a Row>) -> Option<&'a str> {
    let mut p = r.parent.as_deref();
    for _ in 0..32 {
        match p.and_then(|id| by_id.get(id)) {
            Some(up) if up.relation.as_deref() == Some("subagent") => p = up.parent.as_deref(),
            Some(up) => return Some(up.id.as_str()),
            None => break,
        }
    }
    r.root.as_deref()
}

pub fn collect(conn: &Connection, now_ms: i64) -> Result<Timeline, String> {
    let since_ms = now_ms - WINDOW_DAYS * 86_400_000;
    let since = iso(since_ms);
    let lineage = "json_extract(t.payload_json, '$.lineage.relationshipToParent'), json_extract(t.payload_json, '$.lineage.parentThreadId'), json_extract(t.payload_json, '$.lineage.rootThreadId')";
    let with_join = format!(
        "SELECT t.thread_id, t.title, COALESCE(p.workspace_root, t.project_id), t.default_provider, t.updated_at, {lineage} \
         FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p ON p.project_id = t.project_id \
         WHERE t.deleted_at IS NULL AND t.updated_at >= ?1 ORDER BY t.updated_at DESC"
    );
    let plain = format!(
        "SELECT t.thread_id, t.title, t.project_id, t.default_provider, t.updated_at, {lineage} \
         FROM orchestration_v2_projection_threads t WHERE t.deleted_at IS NULL AND t.updated_at >= ?1 ORDER BY t.updated_at DESC"
    );
    let mut threads = conn.prepare(&with_join).or_else(|_| conn.prepare(&plain)).map_err(|e| e.to_string())?;
    let rows: Vec<Row> = threads
        .query_map([&since], |r| {
            Ok(Row {
                id: r.get(0)?,
                title: r.get(1)?,
                project: r.get(2)?,
                provider: r.get(3)?,
                updated_ms: r.get::<_, Option<String>>(4)?.as_deref().and_then(ms).unwrap_or(now_ms),
                relation: r.get(5)?,
                parent: r.get(6)?,
                root: r.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;
    let mut turns_of = conn
        .prepare(
            "SELECT started_at, completed_at, status FROM orchestration_v2_projection_provider_turns \
             WHERE thread_id = ?1 AND started_at >= ?2",
        )
        .map_err(|e| e.to_string())?;
    let mut skipped = 0u32;
    let mut read_turns = |id: &str| -> Result<Vec<Turn>, String> {
        let raw = turns_of
            .query_map(rusqlite::params![id, since], |r| {
                Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in raw {
            match row
                .ok()
                .and_then(|(s, e, st)| Some((ms(s.as_deref()?)?, e.as_deref().and_then(ms), st.unwrap_or_else(|| "completed".into()))))
            {
                Some(t) => out.push(t),
                None => skipped += 1,
            }
        }
        Ok(out)
    };
    let open_until = |updated_ms: i64| if now_ms - updated_ms <= LIVE_MS { now_ms } else { updated_ms };

    // Subagent turns per owner thread, with each subagent's own liveness.
    // shortcut: subagents whose owner thread is outside the window or past the cap are not shown (55 of 1,330 in a
    // real week); add an orphan lane if that grows.
    let by_id: HashMap<&str, &Row> = rows.iter().map(|r| (r.id.as_str(), r)).collect();
    let mut sub: HashMap<String, (u32, Vec<Turn>)> = HashMap::new();
    let mut owners: Vec<&Row> = Vec::new();
    for r in &rows {
        match (r.relation.as_deref(), owner_of(r, &by_id)) {
            (Some("subagent"), Some(root)) => {
                let ts = read_turns(&r.id)?;
                let limit = open_until(r.updated_ms);
                // Stale open turns become stopped here, before they merge with other subagents' turns.
                let ts = ts
                    .into_iter()
                    .map(|(s, e, st)| match e {
                        None if limit < now_ms => (s, Some(limit.max(s)), "interrupted".to_string()),
                        _ => (s, e, st),
                    })
                    .collect::<Vec<_>>();
                if !ts.is_empty() {
                    let entry = sub.entry(root.to_string()).or_default();
                    entry.0 += 1;
                    entry.1.extend(ts);
                }
            }
            _ => owners.push(r),
        }
    }
    let mut lanes = Vec::new();
    for r in owners {
        if lanes.len() == MAX_THREADS {
            break;
        }
        let ts = read_turns(&r.id)?;
        let subagents = sub.remove(&r.id).map(|(count, t)| Subagents { count, spans: merge(t, now_ms, now_ms) });
        if ts.is_empty() && subagents.is_none() {
            continue;
        }
        lanes.push(Lane {
            id: r.id.clone(),
            title: r.title.clone(),
            project: r.project.clone(),
            provider: r.provider.clone(),
            fork: r.relation.as_deref() == Some("fork"),
            spans: merge(ts, open_until(r.updated_ms), now_ms),
            subagents,
        });
    }
    Ok(Timeline { since, threads: lanes, skipped_turns: skipped })
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_797_000_000_000;
    const MIN: i64 = 60_000;

    #[test]
    fn joins_near_turns_keeps_the_worst_status_and_runs_open_turns_to_now() {
        let turns = vec![
            (T0 + 20 * MIN, Some(T0 + 22 * MIN), "failed".to_string()),
            (T0, Some(T0 + 2 * MIN), "completed".to_string()),
            (T0 + 4 * MIN, Some(T0 + 9 * MIN), "completed".to_string()),
            (T0 + 60 * MIN, None, "running".to_string()),
        ];
        let now = T0 + 65 * MIN;
        let s = merge(turns.clone(), now, now);
        assert_eq!(s.len(), 3);
        assert_eq!((s[0].turns, s[0].status, s[0].end.clone()), (2, "completed", iso(T0 + 9 * MIN)));
        assert_eq!((s[1].turns, s[1].status), (1, "failed"));
        assert_eq!((s[2].status, s[2].end.clone()), ("running", iso(now)));
        // The thread went quiet at T0+61: the open turn ends there and counts as stopped.
        let stale = merge(turns, T0 + 61 * MIN, T0 + 600 * MIN);
        assert_eq!((stale[2].status, stale[2].end.clone()), ("stopped", iso(T0 + 61 * MIN)));
    }

    #[test]
    fn owner_lanes_with_subagents_merged_under_their_root() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            r#"CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, project_id TEXT, title TEXT, default_provider TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT);
             CREATE TABLE projection_projects (project_id TEXT, workspace_root TEXT);
             CREATE TABLE orchestration_v2_projection_provider_turns (thread_id TEXT, started_at TEXT, completed_at TEXT, status TEXT);
             INSERT INTO projection_projects VALUES ('p1', '/code/overwatch');
             INSERT INTO orchestration_v2_projection_threads VALUES
               ('a', 'p1', 'Build it', 'claudeAgent', '2026-12-17T11:30:00.000Z', NULL, '{}'),
               ('f', 'p1', 'Try another way', 'claudeAgent', '2026-12-17T08:00:00.000Z', NULL, '{"lineage":{"relationshipToParent":"fork","parentThreadId":"a","rootThreadId":"a"}}'),
               ('s1', 'p1', 'Review', 'claudeAgent', '2026-12-17T11:00:00.000Z', NULL, '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"a","rootThreadId":"a"}}'),
               ('s2', 'p1', 'Tests', 'codex', '2026-12-17T10:00:00.000Z', NULL, '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"a","rootThreadId":"a"}}'),
               ('s3', 'p1', 'Crashed', 'codex', '2026-12-17T08:20:00.000Z', NULL, '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"f","rootThreadId":"a"}}'),
               ('old', 'p1', 'Old', 'codex', '2026-11-01T10:00:00.000Z', NULL, '{}'),
               ('gone', 'p1', 'Deleted', 'codex', '2026-12-17T10:00:00.000Z', '2026-12-17T12:00:00.000Z', '{}');
             INSERT INTO orchestration_v2_projection_provider_turns VALUES
               ('a', '2026-12-17T09:00:00.000Z', '2026-12-17T09:30:00.000Z', 'completed'),
               ('a', '2026-12-01T09:00:00.000Z', '2026-12-01T09:30:00.000Z', 'completed'),
               ('a', 'not a time', NULL, 'running'),
               ('f', '2026-12-17T07:00:00.000Z', '2026-12-17T07:40:00.000Z', 'completed'),
               ('s1', '2026-12-17T10:30:00.000Z', NULL, 'running'),
               ('s2', '2026-12-17T09:50:00.000Z', '2026-12-17T10:00:00.000Z', 'failed'),
               ('s3', '2026-12-17T08:00:00.000Z', NULL, 'running');"#,
        )
        .unwrap();
        let now = ms("2026-12-17T12:00:00.000Z").unwrap();
        let t = collect(&c, now).unwrap();
        assert_eq!(t.since, "2026-12-10T12:00:00Z");
        assert_eq!(t.skipped_turns, 1);
        let ids: Vec<(&str, bool)> = t.threads.iter().map(|l| (l.id.as_str(), l.fork)).collect();
        assert_eq!(ids, vec![("a", false), ("f", true)]);
        let a = &t.threads[0];
        assert_eq!(a.project.as_deref(), Some("/code/overwatch"));
        let sub = a.subagents.as_ref().unwrap();
        assert_eq!(sub.count, 2);
        assert_eq!(sub.spans.iter().map(|s| s.status).collect::<Vec<_>>(), vec!["failed", "running"]);
        // A fork's subagent sits under the fork; quiet for hours, its open turn ends at its last update as stopped.
        let f = t.threads[1].subagents.as_ref().unwrap();
        assert_eq!((f.count, f.spans[0].status, f.spans[0].end.as_str()), (1, "stopped", "2026-12-17T08:20:00Z"));
    }
}
