use super::Collected;
use crate::util::{home, iso_from_system, iso_normalise, iso_now, path_str};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use sysinfo::System;

const RECENT: usize = 200;
const HEAD_BYTES: u64 = 64 * 1024;
const TITLE_MAX: usize = 120;
const DAY: Duration = Duration::from_secs(24 * 3600);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmThreadsSample {
    t3code_running: bool,
    recent: Vec<Thread>,
    counts: Vec<Count>,
    /// T3 Code threads' activity over the last week (absent without T3 Code).
    #[serde(skip_serializing_if = "Option::is_none")]
    timeline: Option<super::agent_timeline::Timeline>,
    /// Why the timeline could not be read (an older T3 Code schema, a locked database).
    #[serde(skip_serializing_if = "Option::is_none")]
    timeline_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Thread {
    source: &'static str,
    id: String,
    title: Option<String>,
    project: Option<String>,
    provider: Option<String>,
    created_at: Option<String>,
    updated_at: String,
    archived: bool,
    /// Transcript file, used to read the title lazily for the final top-N only.
    #[serde(skip)]
    file: Option<PathBuf>,
}

#[derive(Serialize)]
struct Count {
    source: &'static str,
    total: u64,
    active24h: u64,
}

pub fn collect() -> Collected<LlmThreadsSample> {
    let h = home();
    let t3db = h.join(".t3/userdata/statev2.sqlite");
    let claude = h.join(".claude/projects");
    let codex = h.join(".codex/sessions");
    if !t3db.is_file() && !claude.is_dir() && !codex.is_dir() {
        return None;
    }
    let cutoff = SystemTime::now() - DAY;
    let (mut threads, mut counts, mut errors, mut sources_ok) = (Vec::new(), Vec::new(), Vec::new(), 0);
    let (mut timeline, mut timeline_error) = (None, None);

    if t3db.is_file() {
        match open_t3(&t3db).and_then(|conn| {
            let listed = t3_threads(&conn)?;
            let now_ms = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
            match super::agent_timeline::collect(&conn, now_ms) {
                Ok(t) => timeline = Some(t),
                Err(e) => timeline_error = Some(e),
            }
            Ok(listed)
        }) {
            Ok((t, c)) => {
                threads.extend(t);
                counts.push(c);
                sources_ok += 1;
            }
            Err(e) => {
                errors.push(format!("t3code: {e}"));
                // The transcripts below may still be read: without this the missing threads would go unnoticed.
                timeline_error = Some(e);
            }
        }
    }
    for (dir, source, depth) in [(&claude, "claude", 1), (&codex, "codex", 4)] {
        if dir.is_dir() {
            let mut files = Vec::new();
            jsonl_files(dir, depth, &mut files);
            let active = files.iter().filter(|(_, m)| *m >= cutoff).count() as u64;
            counts.push(Count { source, total: files.len() as u64, active24h: active });
            files.sort_by_key(|f| std::cmp::Reverse(f.1));
            files.truncate(RECENT);
            threads.extend(files.into_iter().map(|(p, m)| file_thread(source, p, m)));
            sources_ok += 1;
        }
    }
    if sources_ok == 0 {
        return Some(Err(errors.join("; ")));
    }
    threads.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    threads.truncate(RECENT);
    for t in threads.iter_mut().filter(|t| t.file.is_some()) {
        if let Some(f) = t.file.take() {
            fill_from_transcript(t, &f);
        }
    }
    Some(Ok(LlmThreadsSample { t3code_running: t3_running(), recent: threads, counts, timeline, timeline_error }))
}

/// Uses a throwaway `System`: exe paths of every process (4 KiB buffers on macOS) must not stay resident.
fn t3_running() -> bool {
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::All,
        true,
        sysinfo::ProcessRefreshKind::nothing().with_exe(sysinfo::UpdateKind::Always),
    );
    sys.processes().values().any(|p| {
        let n = p.name().to_string_lossy();
        n == "t3" || n.starts_with("T3 Code") || p.exe().and_then(Path::file_name).is_some_and(|f| f == "t3")
    })
}

fn open_t3(db: &Path) -> Result<Connection, String> {
    let uri = format!("file:{}?mode=ro", path_str(db));
    let conn =
        Connection::open_with_flags(uri, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI | OpenFlags::SQLITE_OPEN_NO_MUTEX)
            .map_err(|e| e.to_string())?;
    conn.busy_timeout(Duration::from_secs(1)).map_err(|e| e.to_string())?;
    // Default page cache is 2 MiB; the queries read the threads table and indexed turn rows, so a small cache is enough.
    conn.pragma_update(None, "cache_size", -256).map_err(|e| e.to_string())?;
    Ok(conn)
}

fn t3_threads(conn: &Connection) -> Result<(Vec<Thread>, Count), String> {
    let cutoff = iso_from_system(SystemTime::now() - DAY);
    let (total, active): (u64, u64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(updated_at >= ?1), 0) FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL",
            [&cutoff],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    // Prefer the workspace path as "project"; fall back to the raw project id if that table differs.
    let with_join = "SELECT t.thread_id, COALESCE(p.workspace_root, t.project_id), t.title, t.default_provider, t.created_at, t.updated_at, t.archived_at \
        FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p ON p.project_id = t.project_id \
        WHERE t.deleted_at IS NULL ORDER BY t.updated_at DESC LIMIT ?1";
    let plain = "SELECT thread_id, project_id, title, default_provider, created_at, updated_at, archived_at \
        FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?1";
    let mut stmt = conn.prepare(with_join).or_else(|_| conn.prepare(plain)).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([RECENT as i64], |r| {
            let updated: String = r.get(5)?;
            let created: Option<String> = r.get(4)?;
            let archived: Option<String> = r.get(6)?;
            Ok(Thread {
                source: "t3code",
                id: r.get(0)?,
                project: r.get(1)?,
                title: r.get(2)?,
                provider: r.get(3)?,
                created_at: created.as_deref().and_then(iso_normalise),
                updated_at: iso_normalise(&updated).unwrap_or_else(iso_now),
                archived: archived.is_some(),
                file: None,
            })
        })
        .map_err(|e| e.to_string())?;
    let threads = rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    Ok((threads, Count { source: "t3code", total, active24h: active }))
}

/// `*.jsonl` files up to `depth` directory levels below `dir` (claude: 1, codex date tree: 4).
fn jsonl_files(dir: &Path, depth: usize, out: &mut Vec<(PathBuf, SystemTime)>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let Ok(t) = e.file_type() else { continue };
        if t.is_dir() {
            if depth > 0 {
                jsonl_files(&p, depth - 1, out);
            }
        } else if t.is_file() && p.extension().is_some_and(|x| x == "jsonl") {
            if let Some(m) = e.metadata().ok().and_then(|m| m.modified().ok()) {
                out.push((p, m));
            }
        }
    }
}

fn file_thread(source: &'static str, path: PathBuf, mtime: SystemTime) -> Thread {
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    // Claude project dirs encode the cwd with '/' -> '-' (lossy); a `cwd` in the transcript replaces this.
    let project =
        (source == "claude").then(|| path.parent().and_then(Path::file_name).map(|d| d.to_string_lossy().replace('-', "/"))).flatten();
    Thread {
        source,
        id: stem,
        title: None,
        project,
        provider: Some(if source == "claude" { "anthropic" } else { "openai" }.into()),
        created_at: fs::metadata(&path).and_then(|m| m.created()).ok().map(iso_from_system),
        updated_at: iso_from_system(mtime),
        archived: false,
        file: Some(path),
    }
}

fn fill_from_transcript(t: &mut Thread, file: &Path) {
    let mut buf = Vec::new();
    if fs::File::open(file).and_then(|f| f.take(HEAD_BYTES).read_to_end(&mut buf)).is_err() {
        return;
    }
    let text = String::from_utf8_lossy(&buf);
    let (title, cwd, id) = if t.source == "claude" { scan_claude(&text) } else { scan_codex(&text) };
    t.title = title;
    if let Some(c) = cwd {
        t.project = Some(c);
    }
    if let Some(i) = id {
        t.id = i;
    }
}

fn clip(s: &str) -> Option<String> {
    let one: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    (!one.is_empty()).then(|| one.chars().take(TITLE_MAX).collect())
}

/// (title, cwd, id) from the head of a Claude Code transcript.
pub fn scan_claude(head: &str) -> (Option<String>, Option<String>, Option<String>) {
    let (mut title, mut cwd) = (None, None);
    for v in head.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()) {
        if v.get("type").and_then(Value::as_str) != Some("user") || v.get("isMeta").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        cwd = cwd.or_else(|| v.get("cwd").and_then(Value::as_str).map(String::from));
        let content = v.pointer("/message/content");
        let text = match content {
            Some(Value::String(s)) => Some(s.clone()),
            Some(Value::Array(a)) => a
                .iter()
                .find(|p| p.get("type").and_then(Value::as_str) == Some("text"))
                .and_then(|p| p.get("text"))
                .and_then(Value::as_str)
                .map(String::from),
            _ => None,
        };
        if title.is_none() {
            title = text.as_deref().and_then(clip);
        }
        if title.is_some() && cwd.is_some() {
            break;
        }
    }
    (title, cwd, None)
}

/// (title, cwd, id) from the head of a Codex rollout.
pub fn scan_codex(head: &str) -> (Option<String>, Option<String>, Option<String>) {
    let (mut title, mut cwd, mut id) = (None, None, None);
    for v in head.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()) {
        let p = v.get("payload");
        match v.get("type").and_then(Value::as_str) {
            Some("session_meta") => {
                id = p.and_then(|p| p.get("id")).and_then(Value::as_str).map(String::from);
                cwd = p.and_then(|p| p.get("cwd")).and_then(Value::as_str).map(String::from);
            }
            Some("event_msg") if p.and_then(|p| p.get("type")).and_then(Value::as_str) == Some("user_message") => {
                title = p.and_then(|p| p.get("message")).and_then(Value::as_str).and_then(clip);
            }
            _ => {}
        }
        if title.is_some() {
            break;
        }
    }
    (title, cwd, id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_title_skips_tool_results_and_meta() {
        let head = concat!(
            r#"{"type":"custom-title","customTitle":"x"}"#,
            "\n",
            r#"{"type":"user","isMeta":true,"message":{"role":"user","content":"meta"}}"#,
            "\n",
            r#"{"type":"user","cwd":"/a/b","message":{"role":"user","content":[{"type":"tool_result","content":"x"}]}}"#,
            "\n",
            r#"{"type":"user","cwd":"/a/b","message":{"role":"user","content":[{"type":"text","text":"  Fix   the\nbug "}]}}"#,
            "\n",
            r#"{"type":"user","message":{"role":"user","content":"truncated li"#,
        );
        let (t, c, _) = scan_claude(head);
        assert_eq!(t.as_deref(), Some("Fix the bug"));
        assert_eq!(c.as_deref(), Some("/a/b"));
    }

    #[test]
    fn title_truncates_to_120() {
        assert_eq!(clip(&"x".repeat(300)).unwrap().chars().count(), 120);
        assert_eq!(clip("   "), None);
    }

    #[test]
    fn codex_title() {
        let head = concat!(
            r#"{"type":"session_meta","payload":{"id":"abc","cwd":"/p"}}"#,
            "\n",
            r#"{"type":"response_item","payload":{"type":"message","role":"user"}}"#,
            "\n",
            r#"{"type":"event_msg","payload":{"type":"user_message","message":"hello codex"}}"#,
            "\n",
        );
        assert_eq!(scan_codex(head), (Some("hello codex".into()), Some("/p".into()), Some("abc".into())));
    }
}
