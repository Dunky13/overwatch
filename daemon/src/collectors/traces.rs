//! Per-request trace records (metadata only: never prompt or response text) waiting to reach the hub.
//! The usage parser appends as it reads new transcript lines; every report carries the whole unacknowledged outbox,
//! and it is only cleared after the hub accepted a report that contained it, so a failed send loses nothing.
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// Identifies this daemon run (its start, epoch ms): the dropped count restarts with it.
pub fn run_id() -> &'static str {
    static RUN: OnceLock<String> = OnceLock::new();
    RUN.get_or_init(|| SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis()).to_string())
}

/// Only requests from this recent past become traces: a restart re-reads transcripts, and older history is the
/// hub's already (it ignores duplicates by id).
pub const TRACE_WINDOW_SECS: i64 = 24 * 3600;
/// Room for a busy day (about 6,500 requests on the owner's Mac), so a restart's 24 h re-read evicts nothing.
const CAP: usize = 20_000;
/// Per report: a first scan after a restart (thousands of requests a day) drains over a few reports.
const BATCH: usize = 1000;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    /// Stable across re-reads, so the hub can ignore a record it already has.
    pub id: String,
    pub at: String,
    pub source: &'static str,
    pub session: String,
    pub project: Option<String>,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// Names of the tools the model called in this response (Claude Code only).
    pub tools: Vec<String>,
}

/// A 16-hex-digit id from explicit fields; SHA-256 rather than std's hasher, whose output may change between Rust
/// releases (ids are stored, and a new daemon build must not duplicate the last day's traces).
pub fn trace_id(parts: &[&str]) -> String {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p.as_bytes());
        h.update([0]);
    }
    h.finalize()[..8].iter().map(|b| format!("{b:02x}")).collect()
}

/// `s` cut to at most `max` UTF-16 units (the hub's length unit), keeping the end when `tail` (paths: the
/// distinguishing part is last).
fn fit(s: &mut String, max: usize, tail: bool) {
    if s.encode_utf16().count() <= max {
        return;
    }
    let mut n = 0;
    let keep = |c: &char| {
        n += c.len_utf16();
        n <= max
    };
    *s = if tail {
        let mut v: Vec<char> = s.chars().rev().take_while(keep).collect();
        v.reverse();
        v.into_iter().collect()
    } else {
        s.chars().take_while(keep).collect()
    };
}

impl Trace {
    /// Within the hub's limits, so one odd record cannot get a whole report rejected (and block every section).
    fn clamp(&mut self) {
        fit(&mut self.session, 200, true);
        if let Some(p) = &mut self.project {
            fit(p, 1024, true);
        }
        fit(&mut self.model, 200, false);
        self.tools.truncate(100);
        self.tools.iter_mut().for_each(|t| fit(t, 200, false));
    }
}

#[derive(Default)]
pub struct Outbox {
    queue: VecDeque<Trace>,
    /// Records evicted at the cap since the daemon started; the hub counts the increase, so a resent report or a
    /// lost reply does not count twice.
    dropped: u64,
    /// What the last sample contained: acknowledged as a whole when that report is accepted.
    sampled: usize,
    /// Evictions since that sample, which shifted the front of the queue.
    evicted_since_sample: usize,
}

impl Outbox {
    pub fn push(&mut self, mut t: Trace) {
        t.clamp();
        if self.queue.len() >= CAP {
            self.queue.pop_front();
            self.dropped += 1;
            self.evicted_since_sample += 1;
        }
        self.queue.push_back(t);
    }

    /// A record that grew (more tool calls of the same response): replaced while still queued, otherwise sent again
    /// (the hub keeps the longer tool list).
    pub fn upsert(&mut self, mut t: Trace) {
        match self.queue.iter_mut().rev().take(64).find(|q| q.id == t.id) {
            Some(q) => {
                t.clamp();
                *q = t;
            }
            None => self.push(t),
        }
    }

    /// The oldest unacknowledged records (at most one batch), and how many records the cap dropped since start.
    pub fn sample(&mut self) -> (Vec<Trace>, u64) {
        self.sampled = self.queue.len().min(BATCH);
        self.evicted_since_sample = 0;
        (self.queue.iter().take(BATCH).cloned().collect(), self.dropped)
    }

    /// The hub accepted the report holding the last sample.
    pub fn ack(&mut self) {
        let n = self.sampled.saturating_sub(self.evicted_since_sample).min(self.queue.len());
        self.queue.drain(..n);
        self.sampled = 0;
        self.evicted_since_sample = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(n: u32) -> Trace {
        Trace {
            id: n.to_string(),
            at: "2026-12-18T10:00:00Z".into(),
            source: "claude",
            session: "s".into(),
            project: None,
            model: "m".into(),
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            tools: vec![],
        }
    }

    #[test]
    fn keeps_records_until_a_report_with_them_is_accepted() {
        let mut o = Outbox::default();
        o.push(t(1));
        o.push(t(2));
        let (first, _) = o.sample();
        assert_eq!(first.len(), 2);
        // The send failed: a later sample still carries them, plus what arrived since.
        o.push(t(3));
        assert_eq!(o.sample().0.len(), 3);
        o.push(t(4));
        o.ack();
        assert_eq!(o.sample().0.iter().map(|x| x.id.as_str()).collect::<Vec<_>>(), vec!["4"]);
    }

    #[test]
    fn evicts_the_oldest_at_the_cap_and_reports_the_drop_once() {
        let mut o = Outbox::default();
        for n in 0..(CAP as u32 + 3) {
            o.push(t(n));
        }
        let (batch, dropped) = o.sample();
        assert_eq!((batch.len(), dropped, batch[0].id.as_str()), (BATCH, 3, "3"));
        // Two more evictions between sampling and acknowledgement shift the front.
        o.push(t(90_001));
        o.push(t(90_002));
        o.ack();
        // The two evictions took the batch's first two records; the rest of the batch is gone too.
        let (rest, dropped) = o.sample();
        assert_eq!(rest[0].id, (3 + BATCH as u32).to_string());
        // Cumulative since start: the hub adds only the increase.
        assert_eq!(dropped, 5);
    }

    #[test]
    fn upsert_replaces_a_queued_record_and_resends_a_sent_one() {
        let mut o = Outbox::default();
        o.push(t(1));
        o.upsert(Trace { tools: vec!["Bash".into()], ..t(1) });
        assert_eq!(o.sample().0.iter().map(|x| x.tools.len()).collect::<Vec<_>>(), vec![1]);
        o.ack();
        o.upsert(Trace { tools: vec!["Bash".into(), "Read".into()], ..t(1) });
        assert_eq!(o.sample().0[0].tools, vec!["Bash", "Read"]);
    }

    #[test]
    fn clamps_fields_to_the_hub_limits() {
        let mut o = Outbox::default();
        let long_path = format!("/{}/end", "x".repeat(2000));
        o.push(Trace {
            session: format!("{}é-session", "a".repeat(300)),
            project: Some(long_path),
            model: "m".repeat(300),
            tools: (0..150).map(|i| format!("{i}{}", "t".repeat(300))).collect(),
            ..t(1)
        });
        let r = &o.sample().0[0];
        assert!(r.session.ends_with("é-session") && r.session.encode_utf16().count() == 200);
        assert!(r.project.as_deref().is_some_and(|p| p.ends_with("/end") && p.len() == 1024));
        assert_eq!((r.model.len(), r.tools.len(), r.tools[0].len()), (200, 100, 200));
    }

    #[test]
    fn ids_are_stable_hex() {
        assert_eq!(trace_id(&["a", "b"]), trace_id(&["a", "b"]));
        assert_ne!(trace_id(&["a", "b"]), trace_id(&["ab", ""]));
        assert_eq!(trace_id(&["msg_1", "req_1"]).len(), 16);
    }
}
