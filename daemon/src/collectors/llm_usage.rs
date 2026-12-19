//! Token usage aggregated per local day x source x model x project from Claude Code and Codex logs.
//! Incremental: per-file byte offsets are cached, so steady-state runs only read appended bytes.
use super::Collected;
use crate::util::{find_bin, home, path_str, run_cmd};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

pub const WINDOW_DAYS: i64 = 35;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmUsageSample {
    window_days: i64,
    days: Vec<DayRow>,
    /// Skill invocations per local day (Claude Code `Skill` tool calls and `/name` commands).
    skills: Vec<SkillDay>,
    /// Requests not yet acknowledged by the hub (metadata only), and how many the outbox cap dropped since start.
    /// Always sent, even empty: the hub tells an idle host from one that stopped capturing by it.
    traces: Vec<super::traces::Trace>,
    #[serde(skip_serializing_if = "is_zero")]
    traces_dropped: u64,
    /// The daemon run `traces_dropped` counts within.
    traces_run: &'static str,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

#[derive(Serialize, Debug, PartialEq)]
pub struct SkillDay {
    date: String,
    skill: String,
    count: u64,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct DayRow {
    date: String,
    source: &'static str,
    model: String,
    project: Option<String>,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    cache_write_tokens: u64,
    sessions: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Debug)]
pub enum Source {
    Claude,
    Codex,
}

impl Source {
    fn name(self) -> &'static str {
        match self {
            Source::Claude => "claude",
            Source::Codex => "codex",
        }
    }
}

/// (local day since epoch, source, model, project)
type Key = (i64, Source, String, Option<String>);

#[derive(Default)]
struct Agg {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    /// Sorted session hashes (a handful per key): exact like a set, without per-set table overhead.
    sessions: Vec<u64>,
}

#[derive(Default)]
struct FileState {
    ino: u64,
    offset: u64,
    /// Codex only: running state of the rollout (boxed so the ~2k Claude files stay small).
    codex: Option<Box<CodexState>>,
    /// Claude only: this file's latest trace and its tool_use block ids. Claude Code writes one line per content
    /// block, all repeating the message's id and usage, so later lines (maybe a scan later, after other sessions'
    /// lines) add their tool calls to it.
    last_trace: Option<Box<(super::traces::Trace, Vec<String>)>>,
}

#[derive(Default)]
struct CodexState {
    session: Option<String>,
    cwd: Option<String>,
    model: Option<String>,
    prev: (u64, u64, u64),
}

/// Set of u64 hashes kept as one sorted `Vec` (8 bytes per entry) plus a small hash set for fresh inserts,
/// merged once it grows or at the end of a scan. A plain `HashSet` costs ~2x that once tables have doubled.
#[derive(Default)]
struct HashSetU64 {
    sorted: Vec<u64>,
    fresh: HashSet<u64>,
}

const FRESH_MAX: usize = 8192;

impl HashSetU64 {
    /// True when `v` was not present.
    fn insert(&mut self, v: u64) -> bool {
        if self.sorted.binary_search(&v).is_ok() || !self.fresh.insert(v) {
            return false;
        }
        if self.fresh.len() >= FRESH_MAX {
            self.compact();
        }
        true
    }

    fn compact(&mut self) {
        if self.fresh.is_empty() {
            return;
        }
        self.sorted.extend(self.fresh.drain());
        self.sorted.sort_unstable();
        self.sorted.shrink_to_fit();
        self.fresh = HashSet::new();
    }
}

#[derive(Default)]
pub struct Cache {
    /// Path hash -> read state (hashes instead of `PathBuf`s: no per-file path allocation retained).
    files: HashMap<u64, FileState>,
    agg: HashMap<Key, Agg>,
    /// local day -> message hashes, so streamed duplicates (and resumed-session copies) count once.
    seen: BTreeMap<i64, HashSetU64>,
    /// (local day, skill name) -> invocations.
    skills: HashMap<(i64, String), u64>,
    /// Trace records waiting for the hub; acknowledged by the report loop.
    pub outbox: super::traces::Outbox,
    /// Epoch seconds of the current scan, for the trace window.
    now_s: i64,
}

// Tool names of an assistant message, parsed only from lines that contain a tool call.
#[derive(Deserialize)]
struct TLine<'a> {
    #[serde(borrow)]
    message: TMsg<'a>,
}

#[derive(Deserialize)]
struct TMsg<'a> {
    #[serde(borrow)]
    content: Vec<TBlock<'a>>,
}

#[derive(Deserialize)]
struct TBlock<'a> {
    #[serde(borrow)]
    r#type: Option<Cow<'a, str>>,
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    name: Option<Cow<'a, str>>,
}

/// (block id, tool name) of each tool call on the line.
fn tool_calls(line: &str) -> Vec<(String, String)> {
    if !line.contains("\"tool_use\"") {
        return Vec::new();
    }
    let Ok(l) = serde_json::from_str::<TLine>(line) else { return Vec::new() };
    l.message
        .content
        .into_iter()
        .filter(|b| b.r#type.as_deref() == Some("tool_use"))
        .filter_map(|b| Some((b.id.map(Cow::into_owned).unwrap_or_default(), b.name?.into_owned())))
        .collect()
}

// Lines that may invoke a skill are rare, so only they are parsed with their content.
#[derive(Deserialize)]
struct SLine<'a> {
    #[serde(borrow)]
    r#type: Option<Cow<'a, str>>,
    #[serde(borrow)]
    timestamp: Option<Cow<'a, str>>,
    #[serde(borrow)]
    uuid: Option<Cow<'a, str>>,
    message: Option<SMsg>,
}

#[derive(Deserialize)]
struct SMsg {
    content: Option<serde_json::Value>,
}

/// `/name` inside `<command-name>/name</command-name>` tags (user-typed slash commands, skills included).
pub fn command_names(text: &str) -> Vec<&str> {
    text.split("<command-name>")
        .skip(1)
        .filter_map(|t| t.split_once("</command-name>").map(|(n, _)| n.trim().trim_start_matches('/')))
        .filter(|n| !n.is_empty() && n.len() <= 200)
        .collect()
}

fn hash<T: Hash>(t: T) -> u64 {
    let mut h = std::hash::DefaultHasher::new();
    t.hash(&mut h);
    h.finish()
}

// ---- Claude Code lines (typed, borrowed: the big `content` arrays are skipped without allocating) ----

#[derive(Deserialize)]
struct CLine<'a> {
    #[serde(borrow)]
    r#type: Option<Cow<'a, str>>,
    #[serde(borrow)]
    timestamp: Option<Cow<'a, str>>,
    #[serde(borrow)]
    cwd: Option<Cow<'a, str>>,
    #[serde(borrow, rename = "sessionId")]
    session_id: Option<Cow<'a, str>>,
    #[serde(borrow, rename = "requestId")]
    request_id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    message: Option<CMsg<'a>>,
}

#[derive(Deserialize)]
struct CMsg<'a> {
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
    usage: Option<CUsage>,
}

#[derive(Deserialize)]
struct CUsage {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
}

// ---- Codex lines ----

#[derive(Deserialize)]
struct XLine<'a> {
    #[serde(borrow)]
    r#type: Option<Cow<'a, str>>,
    #[serde(borrow)]
    timestamp: Option<Cow<'a, str>>,
    #[serde(borrow)]
    payload: Option<XPayload<'a>>,
}

#[derive(Deserialize)]
struct XPayload<'a> {
    #[serde(borrow)]
    r#type: Option<Cow<'a, str>>,
    #[serde(borrow)]
    id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    cwd: Option<Cow<'a, str>>,
    #[serde(borrow)]
    model: Option<Cow<'a, str>>,
    info: Option<XInfo>,
}

#[derive(Deserialize)]
struct XInfo {
    total_token_usage: Option<XUsage>,
}

#[derive(Deserialize)]
struct XUsage {
    input_tokens: Option<u64>,
    cached_input_tokens: Option<u64>,
    output_tokens: Option<u64>,
}

/// Local-day ordinal of an RFC 3339 timestamp, given the host's UTC offset in seconds.
fn day_of(ts: &str, offset: i64) -> Option<i64> {
    let t = OffsetDateTime::parse(ts, &Rfc3339).ok()?;
    Some((t.unix_timestamp() + offset).div_euclid(86400))
}

fn date_string(day: i64) -> String {
    let d = OffsetDateTime::from_unix_timestamp(day * 86400).map(|t| t.date()).unwrap_or(time::Date::MIN);
    format!("{:04}-{:02}-{:02}", d.year(), u8::from(d.month()), d.day())
}

/// `date +%z` ("+0100") -> seconds. Std has no local-offset API usable from a multi-threaded process.
fn local_offset() -> i64 {
    let out = find_bin("date").and_then(|b| run_cmd(&b, &["+%z"], None).ok()).unwrap_or_default();
    parse_offset(out.trim()).unwrap_or(0)
}

pub fn parse_offset(z: &str) -> Option<i64> {
    let sign = match z.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let (h, m) = (z.get(1..3)?.parse::<i64>().ok()?, z.get(3..5)?.parse::<i64>().ok()?);
    Some(sign * (h * 3600 + m * 60))
}

/// Lines above this are skipped unparsed (image/base64 blobs): keeps peak memory bounded.
const MAX_LINE: u64 = 2 * 1024 * 1024;

enum Line {
    Full(usize),
    Skipped(usize),
    Partial,
}

fn next_line(r: &mut BufReader<fs::File>, buf: &mut Vec<u8>) -> Line {
    buf.clear();
    let n = match r.by_ref().take(MAX_LINE).read_until(b'\n', buf) {
        Ok(0) | Err(_) => return Line::Partial,
        Ok(n) => n,
    };
    if buf.last() == Some(&b'\n') {
        return Line::Full(n);
    }
    if (n as u64) < MAX_LINE {
        return Line::Partial;
    }
    // Oversize: discard the remainder of the line without buffering it.
    buf.clear();
    let mut skipped = n;
    loop {
        let avail = match r.fill_buf() {
            Ok(a) if !a.is_empty() => a,
            _ => return Line::Partial,
        };
        match avail.iter().position(|b| *b == b'\n') {
            Some(i) => {
                r.consume(i + 1);
                return Line::Skipped(skipped + i + 1);
            }
            None => {
                let l = avail.len();
                r.consume(l);
                skipped += l;
            }
        }
    }
}

impl Cache {
    fn add(&mut self, key: Key, session: &str, input: u64, output: u64, cache_read: u64, cache_write: u64) {
        let a = self.agg.entry(key).or_default();
        a.input += input;
        a.output += output;
        a.cache_read += cache_read;
        a.cache_write += cache_write;
        let h = hash(session);
        if let Err(i) = a.sessions.binary_search(&h) {
            a.sessions.insert(i, h);
        }
    }

    fn claude_line(&mut self, fkey: u64, line: &str, min_day: i64, offset: i64) {
        let Ok(l) = serde_json::from_str::<CLine>(line) else { return };
        let (Some("assistant"), Some(m)) = (l.r#type.as_deref(), l.message) else { return };
        let (Some(u), Some(model)) = (m.usage, m.model) else { return };
        if model.starts_with('<') {
            return; // "<synthetic>" placeholder messages
        }
        let Some(day) = l.timestamp.as_deref().and_then(|t| day_of(t, offset)).filter(|d| *d >= min_day) else { return };
        let trace_id = match &m.id {
            Some(id) => super::traces::trace_id(&[id, l.request_id.as_deref().unwrap_or_default()]),
            None => super::traces::trace_id(&[line]),
        };
        if let Some(id) = &m.id {
            if !self.seen.entry(day).or_default().insert(hash((id, &l.request_id))) {
                self.more_tools(fkey, &trace_id, line);
                return;
            }
        }
        let project = l.cwd.map(Cow::into_owned);
        let key = (day, Source::Claude, model.clone().into_owned(), project.clone());
        let session = l.session_id.unwrap_or_default();
        let (input, output, cache_read, cache_write) = (
            u.input_tokens.unwrap_or(0),
            u.output_tokens.unwrap_or(0),
            u.cache_read_input_tokens.unwrap_or(0),
            u.cache_creation_input_tokens.unwrap_or(0),
        );
        self.add(key, &session, input, output, cache_read, cache_write);
        let ts = l.timestamp.as_deref().unwrap_or_default();
        if let Some(at) = self.trace_at(ts) {
            let calls = tool_calls(line);
            let trace = super::traces::Trace {
                id: trace_id,
                at,
                source: Source::Claude.name(),
                session: session.into_owned(),
                project,
                model: model.into_owned(),
                input_tokens: input,
                output_tokens: output,
                cache_read_tokens: cache_read,
                cache_write_tokens: cache_write,
                tools: calls.iter().map(|c| c.1.clone()).collect(),
            };
            self.outbox.push(trace.clone());
            self.files.entry(fkey).or_default().last_trace = Some(Box::new((trace, calls.into_iter().map(|c| c.0).collect())));
        } else if let Some(f) = self.files.get_mut(&fkey) {
            f.last_trace = None;
        }
    }

    /// A further line of the latest message: its tool calls join that message's trace (once per block id, so a
    /// resumed-session copy adds nothing).
    fn more_tools(&mut self, fkey: u64, trace_id: &str, line: &str) {
        let Some(last) = self.files.get_mut(&fkey).and_then(|f| f.last_trace.as_mut()).filter(|b| b.0.id == trace_id) else {
            return;
        };
        let (t, ids) = &mut **last;
        let mut grew = false;
        for (id, name) in tool_calls(line) {
            if !ids.contains(&id) {
                ids.push(id);
                t.tools.push(name);
                grew = true;
            }
        }
        if grew {
            self.outbox.upsert(t.clone());
        }
    }

    fn skill_line(&mut self, line: &str, min_day: i64, offset: i64) {
        let Ok(l) = serde_json::from_str::<SLine>(line) else { return };
        let Some(day) = l.timestamp.as_deref().and_then(|t| day_of(t, offset)).filter(|d| *d >= min_day) else { return };
        let Some(content) = l.message.and_then(|m| m.content) else { return };
        let mut used: Vec<(u64, String)> = Vec::new();
        match l.r#type.as_deref() {
            Some("assistant") => {
                for b in content.as_array().into_iter().flatten() {
                    if b.get("type").and_then(|t| t.as_str()) == Some("tool_use") && b.get("name").and_then(|n| n.as_str()) == Some("Skill")
                    {
                        if let (Some(id), Some(name)) =
                            (b.get("id").and_then(|i| i.as_str()), b.pointer("/input/skill").and_then(|s| s.as_str()))
                        {
                            used.push((hash(("skill", id)), name.trim_start_matches('/').to_string()));
                        }
                    }
                }
            }
            Some("user") => {
                let texts: Vec<&str> = match &content {
                    serde_json::Value::String(t) => vec![t.as_str()],
                    v => v.as_array().into_iter().flatten().filter_map(|b| b.get("text").and_then(|t| t.as_str())).collect(),
                };
                // Without a uuid, the line itself identifies the message.
                let id = l.uuid.as_deref().map_or_else(|| hash(line), hash);
                for (i, name) in texts.iter().flat_map(|t| command_names(t)).enumerate() {
                    used.push((hash(("cmd", id, i)), name.to_string()));
                }
            }
            _ => {}
        }
        for (key, name) in used {
            if self.seen.entry(day).or_default().insert(key) {
                *self.skills.entry((day, name)).or_default() += 1;
            }
        }
    }

    fn codex_line(&mut self, fkey: u64, path: &Path, line: &str, min_day: i64, offset: i64) {
        let Ok(l) = serde_json::from_str::<XLine>(line) else { return };
        let (Some(kind), Some(p)) = (l.r#type.as_deref(), l.payload) else { return };
        let st = self.files.entry(fkey).or_default().codex.get_or_insert_with(Default::default);
        match kind {
            "session_meta" => {
                st.session = p.id.map(Cow::into_owned);
                st.cwd = p.cwd.map(Cow::into_owned).or(st.cwd.take());
            }
            "turn_context" => {
                st.model = p.model.map(Cow::into_owned).or(st.model.take());
                st.cwd = p.cwd.map(Cow::into_owned).or(st.cwd.take());
            }
            "event_msg" if p.r#type.as_deref() == Some("token_count") => {
                let Some(t) = p.info.and_then(|i| i.total_token_usage) else { return };
                let cur = (t.input_tokens.unwrap_or(0), t.cached_input_tokens.unwrap_or(0), t.output_tokens.unwrap_or(0));
                // Counters are cumulative per session; a decrease means the session restarted its count.
                let d = |c: u64, p: u64| if c >= p { c - p } else { c };
                let (di, dc, dout) = (d(cur.0, st.prev.0), d(cur.1, st.prev.1), d(cur.2, st.prev.2));
                st.prev = cur;
                let Some(day) = l.timestamp.as_deref().and_then(|t| day_of(t, offset)).filter(|d| *d >= min_day) else { return };
                if di + dc + dout == 0 {
                    return;
                }
                let model = st.model.clone().unwrap_or_else(|| "unknown".into());
                let session = st.session.clone().unwrap_or_else(|| path_str(path));
                let key = (day, Source::Codex, model.clone(), st.cwd.clone());
                // Codex input_tokens includes the cached portion.
                self.add(key, &session, di.saturating_sub(dc), dout, dc, 0);
                let ts = l.timestamp.as_deref().unwrap_or_default();
                if let Some(at) = self.trace_at(ts) {
                    let project = self.files.get(&fkey).and_then(|f| f.codex.as_ref()).and_then(|c| c.cwd.clone());
                    self.outbox.push(super::traces::Trace {
                        id: super::traces::trace_id(&[&session, ts, &format!("{}/{}/{}", cur.0, cur.1, cur.2)]),
                        at,
                        source: Source::Codex.name(),
                        session,
                        project,
                        model,
                        input_tokens: di.saturating_sub(dc),
                        output_tokens: dout,
                        cache_read_tokens: dc,
                        cache_write_tokens: 0,
                        tools: Vec::new(),
                    });
                }
            }
            _ => {}
        }
    }

    /// A trace's time, rewritten from the parsed timestamp (so it always passes the hub's check), when it falls in the
    /// trace window.
    fn trace_at(&self, ts: &str) -> Option<String> {
        let t = OffsetDateTime::parse(ts, &Rfc3339).ok()?;
        if self.now_s - t.unix_timestamp() > super::traces::TRACE_WINDOW_SECS {
            return None;
        }
        t.to_offset(time::UtcOffset::UTC).format(&Rfc3339).ok()
    }

    /// Reads appended complete lines of `path` since the cached offset.
    fn read_file(&mut self, path: &Path, f: &UsageFile, source: Source, min_day: i64, offset: i64) {
        let fkey = hash(path);
        let st = self.files.entry(fkey).or_default();
        if st.ino != f.ino || f.len < st.offset {
            // Replaced or truncated: start over (Claude dedupes via `seen`; a Codex restart may recount).
            *st = FileState { ino: f.ino, ..FileState::default() };
        }
        if f.len == st.offset {
            return;
        }
        let Ok(mut file) = fs::File::open(path) else { return };
        if file.seek(SeekFrom::Start(st.offset)).is_err() {
            return;
        }
        let mut pos = st.offset;
        let mut r = BufReader::with_capacity(32 * 1024, file);
        let mut buf = Vec::new();
        loop {
            match next_line(&mut r, &mut buf) {
                Line::Partial => break, // still being written (or oversize at EOF): picked up next run
                Line::Skipped(n) => {
                    pos += n as u64;
                    continue;
                }
                Line::Full(n) => pos += n as u64,
            }
            let Ok(line) = std::str::from_utf8(&buf) else { continue };
            if source == Source::Claude && (line.contains("\"name\":\"Skill\"") || line.contains("<command-name>")) {
                self.skill_line(line, min_day, offset);
            }
            match source {
                Source::Claude if line.contains("\"usage\"") => self.claude_line(fkey, line, min_day, offset),
                Source::Codex if line.contains("token_count") || line.contains("turn_context") || line.contains("session_meta") => {
                    self.codex_line(fkey, path, line, min_day, offset)
                }
                _ => {}
            }
        }
        if let Some(st) = self.files.get_mut(&fkey) {
            st.offset = pos;
        }
    }

    fn rows(&self, min_day: i64) -> Vec<DayRow> {
        let mut rows: Vec<DayRow> = self
            .agg
            .iter()
            .filter(|((d, ..), a)| *d >= min_day && a.input + a.output + a.cache_read + a.cache_write > 0)
            .map(|((d, s, model, project), a)| DayRow {
                date: date_string(*d),
                source: s.name(),
                model: model.clone(),
                project: project.clone(),
                input_tokens: a.input,
                output_tokens: a.output,
                cache_read_tokens: a.cache_read,
                cache_write_tokens: a.cache_write,
                sessions: a.sessions.len() as u64,
            })
            .collect();
        rows.sort_by(|a, b| (&a.date, a.source, &a.model, &a.project).cmp(&(&b.date, b.source, &b.model, &b.project)));
        rows
    }

    /// Scan `dirs` (source, root, max depth) for logs modified within the window and ingest them.
    pub fn collect_at(&mut self, roots: &[(Source, PathBuf, usize)], now: SystemTime, offset: i64) -> LlmUsageSample {
        self.now_s = now.duration_since(SystemTime::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
        let today = (self.now_s + offset).div_euclid(86400);
        let min_day = today - (WINDOW_DAYS - 1);
        let oldest = now - Duration::from_secs((WINDOW_DAYS as u64 + 1) * 86400);
        let mut live = HashSet::new();
        for (source, root, depth) in roots {
            let mut files = Vec::new();
            jsonl(root, *depth, oldest, &mut files);
            for (p, f) in files {
                self.read_file(&p, &f, *source, min_day, offset);
                live.insert(hash(&p));
            }
        }
        // Forget files that left the window and aggregates/dedupe entries older than it.
        self.files.retain(|k, _| live.contains(k));
        self.agg.retain(|(d, ..), _| *d >= min_day);
        self.skills.retain(|(d, _), _| *d >= min_day);
        self.seen.retain(|d, _| *d >= min_day);
        self.seen.values_mut().for_each(HashSetU64::compact);
        self.agg.values_mut().for_each(|a| a.sessions.shrink_to_fit());
        let mut skills: Vec<SkillDay> =
            self.skills.iter().map(|((d, skill), n)| SkillDay { date: date_string(*d), skill: skill.clone(), count: *n }).collect();
        skills.sort_by(|a, b| (&a.date, &a.skill).cmp(&(&b.date, &b.skill)));
        let (traces, traces_dropped) = self.outbox.sample();
        LlmUsageSample {
            window_days: WINDOW_DAYS,
            days: self.rows(min_day),
            skills,
            traces,
            traces_dropped,
            traces_run: super::traces::run_id(),
        }
    }
}

/// What the scan needs from a transcript's metadata.
struct UsageFile {
    ino: u64,
    len: u64,
}

/// `*.jsonl` files modified since `oldest`; older ones are dropped while walking so the listing stays small.
fn jsonl(dir: &Path, depth: usize, oldest: SystemTime, out: &mut Vec<(PathBuf, UsageFile)>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let Ok(t) = e.file_type() else { continue };
        let p = e.path();
        if t.is_dir() {
            if depth > 0 {
                jsonl(&p, depth - 1, oldest, out);
            }
        } else if t.is_file() && p.extension().is_some_and(|x| x == "jsonl") {
            if let Ok(md) = e.metadata() {
                if md.modified().is_ok_and(|m| m >= oldest) {
                    out.push((p, UsageFile { ino: md.ino(), len: md.len() }));
                }
            }
        }
    }
}

pub fn collect(cache: &mut Cache) -> Collected<LlmUsageSample> {
    let h = home();
    let roots: Vec<_> = [(Source::Claude, h.join(".claude/projects"), 3), (Source::Codex, h.join(".codex/sessions"), 4)]
        .into_iter()
        .filter(|(_, p, _)| p.is_dir())
        .collect();
    if roots.is_empty() {
        return None;
    }
    Some(Ok(cache.collect_at(&roots, SystemTime::now(), local_offset())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    const NOW: &str = "2026-12-14T12:00:00Z";

    fn now() -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(OffsetDateTime::parse(NOW, &Rfc3339).unwrap().unix_timestamp() as u64)
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ow-usage-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn claude(id: &str, ts: &str, out: u64, session: &str) -> String {
        format!(
            r#"{{"type":"assistant","timestamp":"{ts}","cwd":"/p/a","sessionId":"{session}","requestId":"r-{id}","message":{{"id":"{id}","model":"claude-opus","content":[{{"type":"text","text":"x"}}],"usage":{{"input_tokens":3,"output_tokens":{out},"cache_creation_input_tokens":10,"cache_read_input_tokens":20}}}}}}"#
        )
    }

    #[test]
    fn counts_skill_calls_and_commands_once() {
        let d = tmp("skills");
        let skill = |id: &str, name: &str, ts: &str| {
            format!(
                r#"{{"type":"assistant","timestamp":"{ts}","message":{{"content":[{{"type":"tool_use","id":"{id}","name":"Skill","input":{{"skill":"{name}"}}}}]}}}}"#
            )
        };
        let cmd = |uuid: &str, text: &str| {
            format!(r#"{{"type":"user","timestamp":"2026-12-14T09:00:00Z","uuid":"{uuid}","message":{{"content":"{text}"}}}}"#)
        };
        let lines = [
            skill("t1", "pr", "2026-12-14T10:00:00Z"),
            skill("t1", "pr", "2026-12-14T10:00:00Z"), // resumed-session copy
            skill("t2", "plug:x", "2026-12-14T10:05:00Z"),
            skill("t3", "pr", "2026-01-01T10:00:00Z"), // outside the window
            cmd("u1", "<command-name>/review</command-name><command-args>x</command-args>"),
            cmd("u1", "<command-name>/review</command-name>"), // same line again
            r#"{"type":"assistant","timestamp":"2026-12-14T10:00:00Z","message":{"content":[{"type":"tool_use","id":"t9","name":"Bash","input":{"skill":"no"}}]}}"#.to_string(),
        ];
        fs::write(d.join("a.jsonl"), lines.join("\n") + "\n").unwrap();
        let mut c = Cache::default();
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        let got: Vec<_> = s.skills.iter().map(|r| (r.date.as_str(), r.skill.as_str(), r.count)).collect();
        assert_eq!(got, [("2026-12-14", "plug:x", 1), ("2026-12-14", "pr", 1), ("2026-12-14", "review", 1)]);
        assert_eq!(command_names("<command-name>/a</command-name> and <command-name>b</command-name><command-name>"), ["a", "b"]);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn claude_dedupes_streamed_duplicates_and_window() {
        let d = tmp("claude");
        let lines = [
            claude("m1", "2026-12-14T10:00:00Z", 5, "s1"),
            claude("m1", "2026-12-14T10:00:00Z", 5, "s1"), // streamed repeat
            claude("m2", "2026-12-14T11:00:00Z", 7, "s2"),
            claude("m0", "2026-01-01T10:00:00Z", 99, "s1"), // outside the window
            r#"{"type":"assistant","message":{"usage":"garbage"}}"#.to_string(),
            "not json \"usage\"".to_string(),
        ];
        fs::write(d.join("a.jsonl"), lines.join("\n") + "\n").unwrap();
        let mut c = Cache::default();
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        assert_eq!(s.days.len(), 1);
        let r = &s.days[0];
        assert_eq!((r.date.as_str(), r.source, r.project.as_deref()), ("2026-12-14", "claude", Some("/p/a")));
        assert_eq!((r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.sessions), (6, 12, 40, 20, 2));
        // Appending only adds the new line; the dedupe survives across runs.
        let mut f = fs::OpenOptions::new().append(true).open(d.join("a.jsonl")).unwrap();
        writeln!(f, "{}", claude("m1", "2026-12-14T10:00:00Z", 5, "s1")).unwrap();
        writeln!(f, "{}", claude("m3", "2026-12-14T11:30:00Z", 1, "s1")).unwrap();
        write!(f, "{}", claude("m4", "2026-12-14T11:31:00Z", 1, "s1")).unwrap(); // partial: no newline yet
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        assert_eq!(s.days[0].output_tokens, 13);
        writeln!(f).unwrap();
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        assert_eq!(s.days[0].output_tokens, 14);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn traces_carry_every_tool_call_of_a_message_once() {
        let d = tmp("traces");
        // Claude Code writes one line per content block, each repeating the message id and usage.
        let blk = |id: &str, ts: &str, block: &str| {
            format!(
                r#"{{"type":"assistant","timestamp":"{ts}","cwd":"/p/a","sessionId":"s1","requestId":"r-{id}","message":{{"id":"{id}","model":"claude-opus","content":[{block}],"usage":{{"input_tokens":3,"output_tokens":4}}}}}}"#
            )
        };
        let tool = |id: &str, name: &str| format!(r#"{{"type":"tool_use","id":"{id}","name":"{name}","input":{{}}}}"#);
        let lines = [
            // In the usage window but older than the trace window.
            blk("m0", "2026-12-13T08:00:00Z", &tool("tu0", "Read")),
            blk("m1", "2026-12-14T10:00:00Z", r#"{"type":"thinking","thinking":""}"#),
            blk("m1", "2026-12-14T10:00:00Z", &tool("tu1", "Bash")),
            blk("m1", "2026-12-14T10:00:00Z", &tool("tu2", "mcp__srv__do_it")),
            r#"{"type":"user","timestamp":"2026-12-14T10:00:05Z","message":{"content":[{"type":"tool_result","tool_use_id":"tu1"}]}}"#
                .to_string(),
            blk("m2", "2026-12-14T10:01:00Z", r#"{"type":"text","text":"done"}"#),
            // A resumed-session copy of an earlier block: no new trace, no extra tool.
            blk("m1", "2026-12-14T10:00:00Z", &tool("tu1", "Bash")),
        ];
        fs::write(d.join("a.jsonl"), lines.join("\n") + "\n").unwrap();
        let mut c = Cache::default();
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        let got: Vec<_> = s.traces.iter().map(|t| (t.id.as_str(), t.tools.clone())).collect();
        let (m1, m2) = (super::super::traces::trace_id(&["m1", "r-m1"]), super::super::traces::trace_id(&["m2", "r-m2"]));
        assert_eq!(got, vec![(m1.as_str(), vec!["Bash".to_string(), "mcp__srv__do_it".to_string()]), (m2.as_str(), vec![])]);
        assert!(m1.len() == 16 && m1.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!((s.traces[0].session.as_str(), s.traces[0].output_tokens), ("s1", 4));
        // After the hub took them, a later block of m2 sends m2 again with its tool.
        c.outbox.ack();
        let mut f = fs::OpenOptions::new().append(true).open(d.join("a.jsonl")).unwrap();
        writeln!(f, "{}", blk("m2", "2026-12-14T10:01:00Z", &tool("tu3", "Grep"))).unwrap();
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        assert_eq!(
            s.traces.iter().map(|t| (t.id.as_str(), t.tools.clone())).collect::<Vec<_>>(),
            vec![(m2.as_str(), vec!["Grep".to_string()])]
        );
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn a_later_block_joins_its_message_after_other_sessions_lines() {
        let d = tmp("sessions");
        let blk = |id: &str, sess: &str, block: &str| {
            format!(
                r#"{{"type":"assistant","timestamp":"2026-12-14T10:00:00+01:00","cwd":"/p/a","sessionId":"{sess}","requestId":"r-{id}","message":{{"id":"{id}","model":"claude-opus","content":[{block}],"usage":{{"input_tokens":3,"output_tokens":4}}}}}}"#
            )
        };
        let mut c = Cache::default();
        fs::write(d.join("a.jsonl"), blk("m1", "s1", r#"{"type":"text","text":"x"}"#) + "\n").unwrap();
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        // Written back from the parsed time, in UTC.
        assert_eq!(s.traces[0].at, "2026-12-14T09:00:00Z");
        c.outbox.ack();
        // Another session's response lands before m1's tool_use block is written.
        fs::write(d.join("b.jsonl"), blk("m5", "s2", r#"{"type":"text","text":"y"}"#) + "\n").unwrap();
        c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        c.outbox.ack();
        let mut f = fs::OpenOptions::new().append(true).open(d.join("a.jsonl")).unwrap();
        writeln!(f, "{}", blk("m1", "s1", r#"{"type":"tool_use","id":"tu1","name":"Bash","input":{}}"#)).unwrap();
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        assert_eq!(s.traces.iter().map(|t| t.tools.clone()).collect::<Vec<_>>(), vec![vec!["Bash".to_string()]]);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn oversize_lines_are_skipped_without_losing_sync() {
        let d = tmp("big");
        let big = format!(r#"{{"type":"user","blob":"{}","usage":1}}"#, "x".repeat(MAX_LINE as usize + 10));
        let body = format!("{}\n{big}\n{}\n", claude("m1", "2026-12-14T10:00:00Z", 5, "s1"), claude("m2", "2026-12-14T10:01:00Z", 6, "s1"));
        fs::write(d.join("a.jsonl"), body).unwrap();
        let mut c = Cache::default();
        let s = c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 0);
        assert_eq!(s.days[0].output_tokens, 11);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn hash_set_u64_dedupes_across_compaction() {
        let mut s = HashSetU64::default();
        let n = FRESH_MAX as u64 * 2 + 5; // forces two automatic merges
        assert!((0..n).all(|v| s.insert(v * 7919)));
        assert!((0..n).all(|v| !s.insert(v * 7919)), "present in sorted part or fresh part");
        s.compact();
        assert!(s.fresh.is_empty() && s.sorted.windows(2).all(|w| w[0] < w[1]) && s.sorted.len() as u64 == n);
        assert!(!s.insert(7919) && s.insert(1));
    }

    #[test]
    fn local_offset_moves_day_boundary() {
        let d = tmp("tz");
        fs::write(d.join("a.jsonl"), claude("m1", "2026-12-13T23:30:00Z", 5, "s1") + "\n").unwrap();
        let mut c = Cache::default();
        assert_eq!(c.collect_at(&[(Source::Claude, d.clone(), 0)], now(), 3600).days[0].date, "2026-12-14");
        assert_eq!(parse_offset("+0530"), Some(19800));
        assert_eq!(parse_offset("-0800"), Some(-28800));
        assert_eq!(parse_offset("x"), None);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn codex_cumulative_counters_become_deltas() {
        let d = tmp("codex");
        let tok = |ts: &str, i: u64, c: u64, o: u64| {
            format!(
                r#"{{"timestamp":"{ts}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{i},"cached_input_tokens":{c},"output_tokens":{o}}}}}}}}}"#
            )
        };
        let lines = [
            r#"{"timestamp":"2026-12-14T09:00:00Z","type":"session_meta","payload":{"id":"sess-1","cwd":"/p/x"}}"#.to_string(),
            r#"{"timestamp":"2026-12-14T09:00:01Z","type":"turn_context","payload":{"cwd":"/p/x","model":"gpt-5.2-codex"}}"#.to_string(),
            r#"{"timestamp":"2026-12-14T09:00:02Z","type":"event_msg","payload":{"type":"token_count","info":null}}"#.to_string(),
            tok("2026-12-14T09:01:00Z", 100, 40, 10),
            tok("2026-12-14T09:01:00Z", 100, 40, 10), // repeated event: zero delta
            tok("2026-12-14T09:02:00Z", 250, 100, 30),
            "garbage token_count".to_string(),
        ];
        fs::write(d.join("rollout.jsonl"), lines.join("\n") + "\n").unwrap();
        let mut c = Cache::default();
        let s = c.collect_at(&[(Source::Codex, d.clone(), 0)], now(), 0);
        assert_eq!(s.days.len(), 1);
        let r = &s.days[0];
        assert_eq!((r.model.as_str(), r.project.as_deref(), r.sessions), ("gpt-5.2-codex", Some("/p/x"), 1));
        // input 250 total of which 100 cached -> 150 fresh; output 30.
        assert_eq!((r.input_tokens, r.cache_read_tokens, r.output_tokens), (150, 100, 30));
        // One trace per non-zero delta, tools not recorded for Codex.
        let t: Vec<_> = s.traces.iter().map(|t| (t.session.as_str(), t.input_tokens, t.output_tokens, t.tools.len())).collect();
        assert_eq!(t, vec![("sess-1", 60, 10, 0), ("sess-1", 90, 20, 0)]);
        let mut f = fs::OpenOptions::new().append(true).open(d.join("rollout.jsonl")).unwrap();
        writeln!(f, "{}", tok("2026-12-14T10:00:00Z", 300, 100, 40)).unwrap();
        let s = c.collect_at(&[(Source::Codex, d.clone(), 0)], now(), 0);
        assert_eq!((s.days[0].input_tokens, s.days[0].output_tokens), (200, 40));
        let _ = fs::remove_dir_all(&d);
    }
}
