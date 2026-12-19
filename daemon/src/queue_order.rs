//! Applies a hub "queue-order" job: places the waiting entries of one agent-heavy lane in the given order
//! with `agent-heavy move ID --after PREV`. Argv only, never a shell.
use crate::util::{find_bin, run_cmd};
use serde_json::Value;
use std::path::Path;

const MAX_ORDER: usize = 100;

#[derive(Debug, PartialEq)]
pub struct OrderJob {
    pub id: String,
    lane: String,
    order: Vec<i64>,
}

fn lane_ok(s: &str) -> bool {
    let mut c = s.chars();
    c.next().is_some_and(|f| f.is_ascii_lowercase())
        && s.len() <= 32
        && s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// `None` when the job is not a queue-order job; `Some(Err)` when it is but is malformed.
pub fn parse(job: &Value) -> Option<Result<OrderJob, String>> {
    let spec = job.get("spec")?;
    if spec.get("kind")?.as_str()? != "queue-order" {
        return None;
    }
    Some((|| {
        let id = job.get("id").and_then(Value::as_str).filter(|i| crate::executor::valid_id(i)).ok_or("bad job id")?;
        let lane = spec.get("lane").and_then(Value::as_str).filter(|l| lane_ok(l)).ok_or("bad lane")?;
        let order = spec
            .get("order")
            .and_then(Value::as_array)
            .ok_or("order missing")?
            .iter()
            .map(|v| v.as_i64().filter(|n| *n > 0).ok_or("order holds a non-positive or non-integer id"))
            .collect::<Result<Vec<_>, _>>()?;
        if !(2..=MAX_ORDER).contains(&order.len()) {
            return Err(format!("order needs 2 to {MAX_ORDER} ids"));
        }
        let mut seen = order.clone();
        seen.sort_unstable();
        seen.dedup();
        if seen.len() != order.len() {
            return Err("order holds a duplicate id".into());
        }
        Ok(OrderJob { id: id.to_string(), lane: lane.to_string(), order })
    })())
}

/// The argv (after the binary) for each step. `next` puts order[0] at the head first, so entries ahead of it
/// cannot start mid-chain; then entry i goes right after entry i-1.
pub fn commands(job: &OrderJob) -> Vec<Vec<String>> {
    let argv = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let mut out = vec![argv(&["next", &job.order[0].to_string()])];
    out.extend(job.order.windows(2).map(|w| argv(&["move", &w[1].to_string(), "--after", &w[0].to_string()])));
    out
}

/// Runs the steps in order, stopping at the first failure.
pub fn apply(job: &OrderJob) -> Result<String, String> {
    let bin = find_bin("agent-heavy").ok_or("agent-heavy not found on this host")?;
    run(&bin, job)
}

fn run(bin: &Path, job: &OrderJob) -> Result<String, String> {
    let steps = commands(job);
    for (i, argv) in steps.iter().enumerate() {
        let args: Vec<&str> = argv.iter().map(String::as_str).collect();
        if let Err(e) = run_cmd(bin, &args, None) {
            let hint = if e.contains("exit status: 2:") {
                " (agent-heavy did not accept the command; the installed version may be too old)"
            } else if e.contains("exit status: 125:") {
                " (the queue refused: an entry may have started or left the queue)"
            } else {
                ""
            };
            return Err(format!(
                "`agent-heavy {}` failed after {i} of {} moves: {e}{hint}; reload the queue and apply the order again",
                args.join(" "),
                steps.len()
            ));
        }
    }
    Ok(format!("moved {} entries into order in lane {}", job.order.len(), job.lane))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::test_support::{script, Script};
    use serde_json::json;

    fn job(spec: Value) -> Value {
        json!({"id": "j-1", "spec": spec})
    }

    #[test]
    fn parses_and_builds_next_then_chained_move_after_commands() {
        let j = parse(&job(json!({"kind": "queue-order", "lane": "coderabbit", "order": [7, 5, 9]}))).unwrap().unwrap();
        assert_eq!(j.lane, "coderabbit");
        assert_eq!(commands(&j), vec![vec!["next", "7"], vec!["move", "5", "--after", "7"], vec!["move", "9", "--after", "5"]]);
        assert!(parse(&job(json!({"kind": "queue-order", "lane": "default", "order": [1, 2]}))).unwrap().is_ok());
    }

    #[test]
    fn ignores_other_kinds_and_rejects_malformed() {
        assert!(parse(&job(json!({"kind": "skill-settings"}))).is_none());
        let too_long: Vec<i64> = (1..=101).collect();
        for spec in [
            json!({"kind": "queue-order", "lane": "Bad", "order": [1, 2]}),
            json!({"kind": "queue-order", "lane": "a b", "order": [1, 2]}),
            json!({"kind": "queue-order", "lane": "-x", "order": [1, 2]}),
            json!({"kind": "queue-order", "lane": &"a".repeat(33), "order": [1, 2]}),
            json!({"kind": "queue-order", "lane": "qa", "order": [1]}),
            json!({"kind": "queue-order", "lane": "qa", "order": too_long}),
            json!({"kind": "queue-order", "lane": "qa", "order": [1, 0]}),
            json!({"kind": "queue-order", "lane": "qa", "order": [1, -2]}),
            json!({"kind": "queue-order", "lane": "qa", "order": [1, "2"]}),
            json!({"kind": "queue-order", "lane": "qa", "order": [1, 1]}),
            json!({"kind": "queue-order", "lane": "qa"}),
        ] {
            assert!(parse(&job(spec.clone())).unwrap().is_err(), "{spec}");
        }
        assert!(parse(&json!({"id": "../x", "spec": {"kind": "queue-order", "lane": "qa", "order": [1, 2]}})).unwrap().is_err());
        let max: Vec<i64> = (1..=100).collect();
        assert!(parse(&job(json!({"kind": "queue-order", "lane": "qa", "order": max}))).unwrap().is_ok());
    }

    /// A stand-in agent-heavy: logs its argv, exits 0 for the first `ok` calls, then with `code`.
    fn fake_bin(name: &str, ok: usize, code: i32) -> (Script, std::path::PathBuf) {
        let log = std::env::temp_dir().join(format!("overwatchd-{name}-{}.log", std::process::id()));
        let _ = std::fs::remove_file(&log);
        let body = format!(
            "echo \"$@\" >> '{log}'\n[ \"$(wc -l < '{log}')\" -le {ok} ] && exit 0\necho boom >&2\nexit {code}",
            log = log.display()
        );
        (script(name, &body), log)
    }

    fn read_log(log: &std::path::Path) -> String {
        let s = std::fs::read_to_string(log).unwrap();
        let _ = std::fs::remove_file(log);
        s
    }

    fn three() -> OrderJob {
        parse(&job(json!({"kind": "queue-order", "lane": "qa", "order": [1, 2, 3]}))).unwrap().unwrap()
    }

    #[test]
    fn runs_every_step_in_order_on_success() {
        let (bin, log) = fake_bin("ok", 99, 1);
        assert!(run(&bin.bin, &three()).is_ok());
        assert_eq!(read_log(&log), "next 1\nmove 2 --after 1\nmove 3 --after 2\n");
    }

    #[test]
    fn stops_after_the_first_failure_following_a_success() {
        let (bin, log) = fake_bin("stop", 1, 1);
        let e = run(&bin.bin, &three()).unwrap_err();
        assert!(e.contains("move 2 --after 1") && e.contains("failed after 1 of 3 moves") && e.contains("reload the queue"), "{e}");
        // The third step never ran.
        assert_eq!(read_log(&log), "next 1\nmove 2 --after 1\n");
    }

    #[test]
    fn explains_exit_2_and_125() {
        let (bin, _) = fake_bin("two", 0, 2);
        assert!(run(&bin.bin, &three()).unwrap_err().contains("may be too old"));
        let (bin, _) = fake_bin("refused", 0, 125);
        assert!(run(&bin.bin, &three()).unwrap_err().contains("the queue refused"));
        let (bin, _) = fake_bin("other", 0, 1);
        let e = run(&bin.bin, &three()).unwrap_err();
        assert!(!e.contains("too old") && !e.contains("refused"), "{e}");
    }
}
