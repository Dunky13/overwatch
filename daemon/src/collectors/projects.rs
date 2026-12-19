use super::Collected;
use crate::config::Projects as Cfg;
use crate::util::{expand, find_bin, iso_from_system, iso_from_unix, par_map, path_str, run_cmd};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

#[derive(Serialize)]
pub struct ProjectsSample {
    roots: Vec<String>,
    projects: Vec<Project>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Project {
    path: String,
    name: String,
    kind: &'static str,
    markers: Vec<&'static str>,
    last_modified: String,
    git: Option<Git>,
}

#[derive(Serialize, Default, Debug, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Git {
    branch: Option<String>,
    head: Option<String>,
    last_commit_at: Option<String>,
    last_commit_subject: Option<String>,
    remotes: Vec<Remote>,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    staged: u32,
    modified: u32,
    untracked: u32,
    stashes: u32,
    local_branches: u32,
    unpushed_branches: Vec<String>,
    worktrees: Vec<String>,
    /// The repository's main checkout (git lists it first); `None` without linked worktrees.
    main_worktree: Option<String>,
    latest_tag: Option<String>,
    commits_by_day: Vec<DayCount>,
}

#[derive(Serialize, Debug, PartialEq, Clone)]
pub struct DayCount {
    date: String,
    count: u32,
}

#[derive(Serialize, Debug, PartialEq, Clone)]
pub struct Remote {
    name: String,
    url: String,
}

const MARKERS: [(&str, &str); 15] = [
    ("package.json", "node"),
    ("Cargo.toml", "rust"),
    ("go.mod", "go"),
    ("pyproject.toml", "python"),
    ("requirements.txt", "python"),
    ("Gemfile", "ruby"),
    ("composer.json", "php"),
    ("flake.nix", "nix"),
    ("Dockerfile", "docker"),
    ("compose.yaml", "docker"),
    ("docker-compose.yml", "docker"),
    ("Makefile", "make"),
    ("CLAUDE.md", "claude"),
    ("AGENTS.md", "agents"),
    ("*.tf", "terraform"),
];

/// Repos with hundreds of branches/worktrees would otherwise dominate the payload.
const LIST_CAP: usize = 25;

/// `status` (working tree: edits to tracked files do not touch the index, so `modified` can lag) is refreshed at
/// least this often, or as soon as HEAD/index/dir mtimes change.
const GIT_TTL: Duration = Duration::from_secs(15 * 60);

/// Ref-derived facts (remotes, branches, tags, last commit, commits per day) are reused while the ref files'
/// mtimes are unchanged and for at most this long (nested ref dirs do not bump their parent's mtime).
const REFS_TTL: Duration = Duration::from_secs(60 * 60);

type Fingerprint = [Option<SystemTime>; 3];
/// mtimes of the ref-bearing files and directories; an empty value never matches (forces a refresh).
type RefsFingerprint = Vec<Option<SystemTime>>;

/// Bound on ref directories stat-ed per repository (repos with thousands of nested branch dirs).
const REF_DIRS_CAP: usize = 512;

struct Entry {
    fp: Fingerprint,
    at: Instant,
    refs_fp: RefsFingerprint,
    refs_at: Instant,
    git: Git,
}

/// Cross-run cache: spawning ~6 git processes per project dominates the cost of this collector.
#[derive(Default)]
pub struct Cache {
    git: HashMap<PathBuf, Entry>,
}

/// Repo-wide facts, computed once per run per repository (worktrees share them).
struct Shared {
    /// False when any git call failed or timed out: the defaults must not be cached as facts.
    ok: bool,
    remotes: Vec<Remote>,
    local_branches: u32,
    unpushed: Vec<String>,
    worktrees: Vec<String>,
    commits_by_day: Vec<DayCount>,
}

/// A directory found by the walk, before any git work.
struct Found {
    dir: PathBuf,
    markers: Vec<&'static str>,
    has_git: bool,
    last_modified: String,
}

pub fn collect(cfg: &Cfg, cache: &mut Cache) -> Collected<ProjectsSample> {
    let roots: Vec<PathBuf> = cfg.roots.iter().map(|r| expand(r)).filter(|r| r.is_dir()).collect();
    let mut found = Vec::new();
    for r in &roots {
        walk(r, 0, cfg, &mut found);
    }
    found.sort_by(|a, b| a.dir.cmp(&b.dir));
    found.dedup_by(|a, b| a.dir == b.dir);
    let git = find_bin("git");
    let mut facts = git
        .as_deref()
        .map(|g| git_facts(g, cfg.git_threads(), found.iter().filter(|f| f.has_git).map(|f| f.dir.clone()).collect(), cache))
        .unwrap_or_default();
    let projects = found
        .into_iter()
        .map(|f| Project {
            path: path_str(&f.dir),
            name: f.dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            kind: if f.has_git { "git" } else { "plain" },
            git: if f.has_git { facts.remove(&f.dir) } else { None },
            markers: f.markers,
            last_modified: f.last_modified,
        })
        .collect();
    Some(Ok(ProjectsSample { roots: roots.iter().map(|r| path_str(r)).collect(), projects }))
}

/// Marker names present in a directory listing (`*.tf` matched by extension), sorted and de-duplicated.
pub fn detect_markers(names: &[String]) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    for n in names {
        for (file, label) in MARKERS {
            let hit = if file == "*.tf" { n.ends_with(".tf") } else { n == file };
            if hit && !out.contains(&label) {
                out.push(label);
            }
        }
    }
    out.sort_unstable();
    out
}

fn walk(dir: &Path, depth: usize, cfg: &Cfg, out: &mut Vec<Found>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let (mut files, mut subdirs) = (Vec::new(), Vec::new());
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        // file_type does not follow symlinks, so symlink loops cannot happen.
        match e.file_type() {
            Ok(t) if t.is_dir() => subdirs.push(name),
            Ok(_) => files.push(name),
            Err(_) => {}
        }
    }
    let has_git = files.iter().chain(subdirs.iter()).any(|n| n == ".git");
    let markers = detect_markers(&files);
    // Roots themselves are never projects.
    if depth > 0 && (has_git || !markers.is_empty()) {
        out.push(Found { dir: dir.to_path_buf(), markers, has_git, last_modified: last_modified(dir, &files, has_git) });
        if has_git {
            return;
        }
    }
    if depth >= cfg.max_depth {
        return;
    }
    for s in subdirs {
        if s.starts_with('.') || cfg.ignore.contains(&s) {
            continue;
        }
        walk(&dir.join(s), depth + 1, cfg, out);
    }
}

fn last_modified(dir: &Path, files: &[String], has_git: bool) -> String {
    let m = |p: PathBuf| fs::metadata(p).and_then(|m| m.modified()).ok();
    let mut best = m(dir.to_path_buf());
    let mut consider = |t: Option<SystemTime>| {
        if let Some(t) = t {
            if best.is_none_or(|b| t > b) {
                best = Some(t);
            }
        }
    };
    if has_git {
        consider(m(dir.join(".git/index")));
        consider(m(dir.join(".git/HEAD")));
    }
    for f in files {
        consider(m(dir.join(f)));
    }
    best.map(iso_from_system).unwrap_or_else(|| iso_from_unix(0))
}

/// Resolve `.git` (directory, or `gitdir:` file of a linked worktree) and the repository's common dir.
fn git_dirs(dir: &Path) -> Option<(PathBuf, PathBuf)> {
    let dotgit = dir.join(".git");
    let gitdir = if dotgit.is_dir() {
        dotgit
    } else {
        let t = fs::read_to_string(&dotgit).ok()?;
        let p = PathBuf::from(t.strip_prefix("gitdir:")?.trim());
        if p.is_absolute() {
            p
        } else {
            dir.join(p)
        }
    };
    let common = match fs::read_to_string(gitdir.join("commondir")) {
        Ok(c) => gitdir.join(c.trim()),
        Err(_) => gitdir.clone(),
    };
    Some((gitdir, common.canonicalize().unwrap_or(common)))
}

fn mtime(p: PathBuf) -> Option<SystemTime> {
    fs::metadata(p).and_then(|m| m.modified()).ok()
}

fn is_reftable(common: &Path) -> bool {
    common.join("reftable").is_dir()
}

/// Mtimes of `dir` and, recursively, of its subdirectories (a ref update inside `refs/heads/feat/` bumps only
/// `feat/`), bounded by `budget`.
fn dir_mtimes(dir: &Path, out: &mut Vec<Option<SystemTime>>, budget: &mut usize) {
    out.push(mtime(dir.to_path_buf()));
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut subs: Vec<PathBuf> = rd.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.path()).collect();
    subs.sort();
    for s in subs {
        if *budget == 0 {
            return;
        }
        *budget -= 1;
        dir_mtimes(&s, out, budget);
    }
}

fn refs_fingerprint(gitdir: &Path, common: &Path) -> RefsFingerprint {
    let mut fp = vec![
        mtime(gitdir.join("logs/HEAD")),
        mtime(common.join("config")),
        mtime(common.join("worktrees")),
        mtime(common.join("FETCH_HEAD")),
    ];
    if is_reftable(common) {
        // Reftable repositories have no loose refs: the table list changes on every ref update.
        fp.push(mtime(common.join("reftable/tables.list")));
    } else {
        fp.push(mtime(common.join("packed-refs")));
        let mut budget = REF_DIRS_CAP;
        for d in ["refs/heads", "refs/tags", "refs/remotes"] {
            dir_mtimes(&common.join(d), &mut fp, &mut budget);
        }
    }
    fp
}

/// Stash entries = lines of the stash reflog (what `git stash list` prints); no process needed.
fn stash_count(common: &Path) -> u32 {
    fs::read(common.join("logs/refs/stash")).map_or(0, |b| b.iter().filter(|c| **c == b'\n').count() as u32)
}

/// Reftable repositories keep the stash in the ref database, not in `logs/`: ask git. `None` on failure.
fn reftable_stashes(git: &Path, dir: &Path) -> Option<u32> {
    run_cmd(git, &["stash", "list"], Some(dir)).ok().map(|o| o.lines().count() as u32)
}

/// A timeout is a failure of the fact; any other non-zero exit of e.g. `describe` just means "no such thing".
fn timed_out(e: &str) -> bool {
    e.contains("timed out")
}

/// Per-directory results of phase 2.
#[derive(Default)]
struct DirFacts {
    status: Option<Git>,
    tag: Option<String>,
    last: Option<String>,
    /// Reftable repositories only.
    stashes: Option<u32>,
    /// False when a ref-derived fact timed out or failed: previous values are kept and the scan is retried.
    refs_ok: bool,
}

fn shared_facts(git: &Path, dir: &Path, has_linked_worktrees: bool) -> Shared {
    let failed = std::cell::Cell::new(false);
    let run = |args: &[&str]| {
        let r = run_cmd(git, args, Some(dir)).ok();
        failed.set(failed.get() || r.is_none());
        r
    };
    // upstream:track would compute ahead/behind for every branch (slow with 1000+ branches): only
    // branches without an upstream count as unpushed.
    let (n, mut unpushed) =
        parse_branches(&run(&["for-each-ref", "--format=%(refname:short)%09%(upstream:short)", "refs/heads"]).unwrap_or_default());
    unpushed.truncate(LIST_CAP);
    let mut sh = Shared {
        ok: true,
        remotes: parse_remotes(&run(&["remote", "-v"]).unwrap_or_default()),
        local_branches: n,
        unpushed,
        // Without `worktrees/` the only worktree is the project itself, which is filtered out anyway.
        worktrees: if has_linked_worktrees {
            parse_worktrees(&run(&["worktree", "list", "--porcelain"]).unwrap_or_default())
        } else {
            Vec::new()
        },
        // One log per repo (all branches), shared by its worktrees.
        commits_by_day: parse_commit_days(&run(&["log", "--all", "--since=90.days", "--format=%cs"]).unwrap_or_default()),
    };
    sh.ok = !failed.get();
    sh
}

/// What to (re)compute for one repository directory.
struct Plan {
    dir: PathBuf,
    common: PathBuf,
    fp: Fingerprint,
    refs_fp: RefsFingerprint,
    cached: Option<Entry>,
    need_status: bool,
    need_refs: bool,
}

/// Decide, from mtimes only, which git facts of `dir` are stale.
fn plan(dir: PathBuf, gitdir: &Path, common: PathBuf, cache: &mut Cache) -> Plan {
    let fp: Fingerprint = [mtime(gitdir.join("HEAD")), mtime(gitdir.join("index")), mtime(dir.clone())];
    let refs_fp = refs_fingerprint(gitdir, &common);
    let cached = cache.git.remove(&dir);
    let (need_status, need_refs) = match &cached {
        Some(c) => (c.fp != fp || c.at.elapsed() >= GIT_TTL, c.refs_fp != refs_fp || c.refs_at.elapsed() >= REFS_TTL),
        None => (true, true),
    };
    Plan { dir, common, fp, refs_fp, cached, need_status, need_refs }
}

/// Git facts for every repository directory, keyed by directory. The cache keeps only the listed directories.
fn git_facts(git: &Path, threads: usize, dirs: Vec<PathBuf>, cache: &mut Cache) -> HashMap<PathBuf, Git> {
    let plans: Vec<Plan> = dirs
        .into_iter()
        .filter_map(|dir| {
            let (gitdir, common) = git_dirs(&dir)?;
            Some(plan(dir, &gitdir, common, cache))
        })
        .collect();
    cache.git.clear(); // directories that disappeared
                       // Phase 1: repo-wide facts, once per repository that has a stale directory.
    let mut commons: Vec<(PathBuf, PathBuf, bool)> = Vec::new();
    for p in plans.iter().filter(|p| p.need_refs) {
        if !commons.iter().any(|(c, ..)| *c == p.common) {
            commons.push((p.common.clone(), p.dir.clone(), p.common.join("worktrees").is_dir()));
        }
    }
    let shared: HashMap<PathBuf, Shared> =
        par_map(&commons, threads, |(c, dir, wt)| (c.clone(), shared_facts(git, dir, *wt))).into_iter().collect();
    // Phase 2: per-directory facts.
    let work: Vec<&Plan> = plans.iter().filter(|p| p.need_status || p.need_refs).collect();
    let fresh = par_map(&work, threads, |p| {
        let q = |args: &[&str]| run_cmd(git, args, Some(&p.dir));
        let mut f = DirFacts { refs_ok: true, ..DirFacts::default() };
        if p.need_status {
            f.status = q(&["status", "--porcelain=v2", "--branch"]).ok().map(|o| parse_status_v2(&o));
        }
        if p.need_refs {
            match q(&["describe", "--tags", "--abbrev=0"]) {
                Ok(s) => f.tag = Some(s.trim().to_string()).filter(|s| !s.is_empty()),
                Err(e) => f.refs_ok &= !timed_out(&e),
            }
            // The head is only known after status; a stale ref fingerprint without status falls back to the cached head.
            let head =
                f.status.as_ref().map(|s| s.head.is_some()).or_else(|| p.cached.as_ref().map(|c| c.git.head.is_some())).unwrap_or(false);
            if head {
                match q(&["log", "-1", "--format=%ct%x09%s"]) {
                    Ok(l) => f.last = Some(l),
                    Err(_) => f.refs_ok = false,
                }
            }
            if is_reftable(&p.common) {
                f.stashes = reftable_stashes(git, &p.dir);
                f.refs_ok &= f.stashes.is_some();
            }
        }
        f
    });
    let mut fresh: HashMap<PathBuf, _> = work.iter().map(|p| p.dir.clone()).zip(fresh).collect();
    // Git prints real paths; name checkouts by the path they were found at, since roots may sit behind symlinks.
    let walked: HashMap<String, String> =
        plans.iter().filter_map(|p| Some((path_str(&p.dir.canonicalize().ok()?), path_str(&p.dir)))).collect();
    let as_walked = |w: &String| walked.get(w).cloned().unwrap_or_else(|| w.clone());
    let mut out = HashMap::new();
    for p in plans {
        let Plan { dir, common, fp, refs_fp, cached, need_status, need_refs } = p;
        let facts = fresh.remove(&dir).unwrap_or_default();
        let status = facts.status;
        let now = Instant::now();
        // A failed status keeps the previous facts and the old timestamp, so the next run retries.
        let status_ok = need_status && status.is_some();
        // Failed status or shared facts keep the old timestamp and fingerprint (or an empty one that never
        // matches), so the next scan retries instead of serving defaults until the TTL.
        let refs_ok = need_refs && facts.refs_ok && shared.get(&common).is_some_and(|s| s.ok);
        let (mut g, at, refs_at, fp, refs_fp) = match cached {
            Some(c) => (
                c.git,
                if status_ok { now } else { c.at },
                if refs_ok { now } else { c.refs_at },
                if need_status && !status_ok { c.fp } else { fp },
                if need_refs && !refs_ok { c.refs_fp } else { refs_fp },
            ),
            None if status_ok => (Git::default(), now, now, fp, if refs_ok { refs_fp } else { Vec::new() }),
            None => continue, // no status ever: not a usable repo (git missing, corrupt, dubious ownership)
        };
        if let Some(s) = status {
            g.apply_status(s);
        }
        if need_refs {
            if let Some(sh) = shared.get(&common).filter(|s| s.ok) {
                g.remotes = sh.remotes.clone();
                g.local_branches = sh.local_branches;
                g.commits_by_day = sh.commits_by_day.clone();
                g.unpushed_branches = sh.unpushed.clone();
                g.main_worktree = sh.worktrees.first().map(as_walked);
                let me = dir.canonicalize().unwrap_or_else(|_| dir.clone());
                g.worktrees = sh
                    .worktrees
                    .iter()
                    .filter(|w| Path::new(w).canonicalize().map_or(w.as_str() != path_str(&dir), |c| c != me))
                    .take(LIST_CAP)
                    .map(as_walked)
                    .collect();
            }
            if facts.refs_ok {
                g.latest_tag = facts.tag;
                g.last_commit_at = None;
                g.last_commit_subject = None;
                if let Some(l) = facts.last {
                    let (ts, subj) = l.trim_end().split_once('\t').unwrap_or((l.trim(), ""));
                    g.last_commit_at = ts.parse().ok().map(iso_from_unix);
                    g.last_commit_subject = Some(subj.to_string()).filter(|s| !s.is_empty());
                }
            }
        }
        if is_reftable(&common) {
            g.stashes = facts.stashes.unwrap_or(g.stashes); // cached with the ref facts; kept on failure
        } else {
            g.stashes = stash_count(&common);
        }
        cache.git.insert(dir.clone(), Entry { fp, at, refs_fp, refs_at, git: g.clone() });
        out.insert(dir, g);
    }
    out
}

impl Git {
    /// Replace the working-tree/branch-position facts with a fresh `git status` parse.
    fn apply_status(&mut self, s: Git) {
        self.branch = s.branch;
        self.head = s.head;
        self.upstream = s.upstream;
        self.ahead = s.ahead;
        self.behind = s.behind;
        self.staged = s.staged;
        self.modified = s.modified;
        self.untracked = s.untracked;
    }
}

/// `git status --porcelain=v2 --branch`
pub fn parse_status_v2(out: &str) -> Git {
    let mut g = Git::default();
    for line in out.lines() {
        if let Some(h) = line.strip_prefix("# branch.oid ") {
            g.head = (h != "(initial)").then(|| h.to_string());
        } else if let Some(h) = line.strip_prefix("# branch.head ") {
            g.branch = (h != "(detached)").then(|| h.to_string());
        } else if let Some(u) = line.strip_prefix("# branch.upstream ") {
            g.upstream = Some(u.to_string());
        } else if let Some(ab) = line.strip_prefix("# branch.ab ") {
            let mut it = ab.split_whitespace();
            g.ahead = it.next().and_then(|a| a.trim_start_matches('+').parse().ok()).unwrap_or(0);
            g.behind = it.next().and_then(|b| b.trim_start_matches('-').parse().ok()).unwrap_or(0);
        } else if line.starts_with("1 ") || line.starts_with("2 ") {
            let mut xy = line[2..].chars();
            if xy.next().is_some_and(|c| c != '.') {
                g.staged += 1;
            }
            if xy.next().is_some_and(|c| c != '.') {
                g.modified += 1;
            }
        } else if line.starts_with("u ") {
            g.modified += 1;
        } else if line.starts_with("? ") {
            g.untracked += 1;
        }
    }
    g
}

/// `git remote -v` -> unique (name, fetch url)
pub fn parse_remotes(out: &str) -> Vec<Remote> {
    let mut v: Vec<Remote> = Vec::new();
    for l in out.lines() {
        let mut it = l.split_whitespace();
        if let (Some(n), Some(u), Some("(fetch)")) = (it.next(), it.next(), it.next()) {
            if !v.iter().any(|r| r.name == n) {
                v.push(Remote { name: n.into(), url: u.into() });
            }
        }
    }
    v
}

/// for-each-ref lines `name\tupstream[\ttrack]` -> (count, branches with no upstream or (when tracked) ahead of it)
pub fn parse_branches(out: &str) -> (u32, Vec<String>) {
    let (mut n, mut unpushed) = (0, Vec::new());
    for l in out.lines() {
        let mut it = l.split('\t');
        let name = it.next().unwrap_or("");
        if name.is_empty() {
            continue;
        }
        n += 1;
        let (up, track) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
        if up.is_empty() || track.contains("ahead") {
            unpushed.push(name.to_string());
        }
    }
    (n, unpushed)
}

/// `git log --format=%cs` lines (YYYY-MM-DD) -> ascending per-day counts.
pub fn parse_commit_days(out: &str) -> Vec<DayCount> {
    let mut m = std::collections::BTreeMap::<&str, u32>::new();
    for l in out.lines().map(str::trim).filter(|l| l.len() == 10 && l.as_bytes()[4] == b'-' && l.as_bytes()[7] == b'-') {
        *m.entry(l).or_default() += 1;
    }
    m.into_iter().map(|(date, count)| DayCount { date: date.to_string(), count }).collect()
}

pub fn parse_worktrees(out: &str) -> Vec<String> {
    out.lines().filter_map(|l| l.strip_prefix("worktree ")).map(String::from).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATUS: &str = "# branch.oid 1234abcd\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +2 -1\n\
1 M. N... 100644 100644 100644 a b src/a.rs\n1 .M N... 100644 100644 100644 a b src/b.rs\n1 MM N... 100644 100644 100644 a b src/c.rs\n\
2 R. N... 100644 100644 100644 a b R100 new old\nu UU N... 1 2 3 4 a b c f\n? x\n? y\n! ignored\n";

    #[test]
    fn status_v2() {
        let g = parse_status_v2(STATUS);
        assert_eq!(g.branch.as_deref(), Some("main"));
        assert_eq!(g.head.as_deref(), Some("1234abcd"));
        assert_eq!(g.upstream.as_deref(), Some("origin/main"));
        assert_eq!((g.ahead, g.behind), (2, 1));
        assert_eq!((g.staged, g.modified, g.untracked), (3, 3, 2));
    }

    #[test]
    fn status_v2_detached_and_empty() {
        let g = parse_status_v2("# branch.oid (initial)\n# branch.head (detached)\n");
        assert_eq!((g.branch, g.head, g.upstream), (None, None, None));
    }

    #[test]
    fn remotes_branches_worktrees() {
        let r = parse_remotes("origin\tgit@h:a/b.git (fetch)\norigin\tgit@h:a/b.git (push)\nfork\thttps://x/y (fetch)\n");
        assert_eq!(r.len(), 2);
        assert_eq!(r[1], Remote { name: "fork".into(), url: "https://x/y".into() });
        let (n, un) = parse_branches("main\torigin/main\t\nfeat\t\t\nwip\torigin/wip\t[ahead 2]\n");
        assert_eq!((n, un), (3, vec!["feat".to_string(), "wip".to_string()]));
        assert_eq!(parse_worktrees("worktree /a\nHEAD x\n\nworktree /b\n"), vec!["/a", "/b"]);
    }

    #[test]
    fn commit_days() {
        let d = parse_commit_days("2026-12-13\n2026-12-12\n2026-12-13\n\njunk\n");
        assert_eq!(d, vec![DayCount { date: "2026-12-12".into(), count: 1 }, DayCount { date: "2026-12-13".into(), count: 2 }]);
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ow-proj-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join(".git/refs/heads")).unwrap();
        fs::write(d.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(d.join(".git/index"), "").unwrap();
        d
    }

    fn touch(p: &Path) {
        let f = if p.is_dir() { fs::File::open(p) } else { fs::OpenOptions::new().write(true).open(p) }.unwrap();
        f.set_modified(SystemTime::now() + Duration::from_secs(5)).unwrap();
    }

    fn entry(p: &Plan, age: Duration) -> Entry {
        let old = Instant::now().checked_sub(age).unwrap_or_else(Instant::now);
        Entry { fp: p.fp, at: old, refs_fp: p.refs_fp.clone(), refs_at: old, git: Git::default() }
    }

    #[test]
    fn cache_invalidation_follows_mtimes_and_ttls() {
        let d = tmp("plan");
        let g = d.join(".git");
        let mut cache = Cache::default();
        let p = plan(d.clone(), &g, g.clone(), &mut cache);
        assert!(p.need_status && p.need_refs, "nothing cached yet");
        let e = |p: &Plan, age| {
            let mut c = Cache::default();
            c.git.insert(p.dir.clone(), entry(p, age));
            c
        };
        let p = plan(d.clone(), &g, g.clone(), &mut e(&p, Duration::ZERO));
        assert!(!p.need_status && !p.need_refs, "unchanged and fresh: reuse everything");
        // The index (a staged change) only invalidates status.
        let mut c = e(&p, Duration::ZERO);
        touch(&g.join("index"));
        let q = plan(d.clone(), &g, g.clone(), &mut c);
        assert!(q.need_status && !q.need_refs);
        // A new commit appends to logs/HEAD and a changed ref dir: refs facts are stale (status too via index).
        fs::create_dir_all(g.join("logs")).unwrap();
        fs::write(g.join("logs/HEAD"), "x\n").unwrap();
        let mut c = e(&q, Duration::ZERO);
        let q = plan(d.clone(), &g, g.clone(), &mut c);
        assert!(!q.need_status && q.need_refs, "the cached entry was taken with the old logs/HEAD fingerprint");
        // Config change (remote added) and TTL expiry.
        let mut c = e(&q, Duration::ZERO);
        fs::write(g.join("config"), "").unwrap();
        assert!(plan(d.clone(), &g, g.clone(), &mut c).need_refs);
        let q = plan(d.clone(), &g, g.clone(), &mut Cache::default());
        let mut c = e(&q, GIT_TTL + Duration::from_secs(1));
        let r = plan(d.clone(), &g, g.clone(), &mut c);
        assert!(r.need_status && !r.need_refs, "status TTL is shorter than the refs TTL");
        let mut c = e(&q, REFS_TTL + Duration::from_secs(1));
        assert!(plan(d.clone(), &g, g.clone(), &mut c).need_refs);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn stash_count_reads_reflog_lines() {
        let d = tmp("stash");
        assert_eq!(stash_count(&d.join(".git")), 0);
        fs::create_dir_all(d.join(".git/logs/refs")).unwrap();
        fs::write(d.join(".git/logs/refs/stash"), "a\nb\n").unwrap();
        assert_eq!(stash_count(&d.join(".git")), 2);
        let _ = fs::remove_dir_all(&d);
    }

    /// Real git: first run computes everything, an unchanged repo is served from the cache, a new commit refreshes it.
    #[test]
    fn git_facts_end_to_end_with_cache() {
        let Some(git) = find_bin("git") else { return };
        let d = std::env::temp_dir().join(format!("ow-proj-e2e-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        let repos: Vec<PathBuf> = (0..3).map(|i| d.join(format!("r{i}"))).collect();
        let g = |dir: &Path, args: &[&str]| {
            let mut a = vec!["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false"];
            a.extend_from_slice(args);
            run_cmd(&git, &a, Some(dir)).unwrap()
        };
        for r in &repos {
            fs::create_dir_all(r).unwrap();
            g(r, &["init", "-q", "-b", "main"]);
            g(r, &["commit", "-q", "--allow-empty", "-m", "first"]);
            g(r, &["tag", "v1"]);
        }
        let mut cache = Cache::default();
        let a = git_facts(&git, 2, repos.clone(), &mut cache);
        assert_eq!(a.len(), 3);
        let x = &a[&repos[1]];
        assert_eq!(
            (x.branch.as_deref(), x.latest_tag.as_deref(), x.last_commit_subject.as_deref()),
            (Some("main"), Some("v1"), Some("first"))
        );
        assert_eq!((x.local_branches, x.stashes, x.commits_by_day.iter().map(|d| d.count).sum::<u32>()), (1, 0, 1));
        assert!(x.worktrees.is_empty() && x.unpushed_branches == vec!["main".to_string()]);
        let b = git_facts(&git, 2, repos.clone(), &mut cache);
        assert_eq!(a[&repos[0]], b[&repos[0]], "unchanged repos come from the cache");
        // New commit in repo 1 only.
        g(&repos[1], &["commit", "-q", "--allow-empty", "-m", "second"]);
        let c = git_facts(&git, 2, repos.clone(), &mut cache);
        assert_eq!(c[&repos[1]].last_commit_subject.as_deref(), Some("second"));
        assert_eq!(c[&repos[1]].commits_by_day.iter().map(|d| d.count).sum::<u32>(), 2);
        assert_eq!(c[&repos[2]].last_commit_subject.as_deref(), Some("first"));
        // A linked worktree lists its siblings, and a vanished repo leaves the cache.
        let wt = d.join("wt");
        g(&repos[0], &["worktree", "add", "-q", "-b", "feat", wt.to_str().unwrap()]);
        let e = git_facts(&git, 2, vec![repos[0].clone(), wt.clone()], &mut cache);
        assert_eq!(e.len(), 2);
        assert_eq!(e[&wt].branch.as_deref(), Some("feat"));
        assert_eq!(e[&wt].worktrees.len(), 1);
        assert_eq!(e[&repos[0]].worktrees.len(), 1);
        // Paths as walked, not git's real paths (the macOS temp dir is a symlink to /private/var).
        assert_eq!(e[&wt].main_worktree, Some(path_str(&repos[0])));
        assert_eq!(e[&repos[0]].main_worktree, e[&wt].main_worktree, "every checkout names the same main");
        assert_eq!(e[&repos[0]].worktrees, vec![path_str(&wt)]);
        assert_eq!(cache.git.len(), 2);
        let _ = fs::remove_dir_all(&d);
    }

    /// A stand-in `git`: `status` succeeds, every other command fails (or prints for `stash`).
    fn fake_git(dir: &Path, status_ok: bool) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("fakegit");
        let status = if status_ok { "printf '# branch.oid abc\\n# branch.head main\\n'" } else { "exit 1" };
        fs::write(&p, format!("#!/bin/sh\ncase \"$1\" in status) {status};; stash) printf 'a\\nb\\n';; *) exit 1;; esac\n")).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[test]
    fn failed_status_keeps_old_fingerprint_so_it_is_retried() {
        let d = tmp("failstatus");
        let g = d.join(".git");
        let git = fake_git(&d, false);
        let mut cache = Cache::default();
        let p = plan(d.clone(), &g, g.clone(), &mut cache);
        let mut e = entry(&p, Duration::ZERO);
        e.git.branch = Some("main".into());
        cache.git.insert(d.clone(), e);
        touch(&g.join("index")); // fingerprint changes, then git status fails
        let out = git_facts(&git, 1, vec![d.clone()], &mut cache);
        assert_eq!(out[&d].branch.as_deref(), Some("main"), "previous facts are served");
        let q = plan(d.clone(), &g, g.clone(), &mut cache);
        assert!(q.need_status, "the changed fingerprint was not recorded: status is retried next scan");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn failed_shared_facts_are_not_cached() {
        let d = tmp("failshared");
        let g = d.join(".git");
        let git = fake_git(&d, true);
        let mut cache = Cache::default();
        let out = git_facts(&git, 1, vec![d.clone()], &mut cache);
        assert_eq!(out[&d].branch.as_deref(), Some("main"));
        assert!(plan(d.clone(), &g, g.clone(), &mut cache).need_refs, "empty defaults must not be cached for the TTL");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn refs_fingerprint_sees_nested_refs_fetch_and_reftable() {
        let d = tmp("refsfp");
        let g = d.join(".git");
        fs::create_dir_all(g.join("refs/heads/feat/deep")).unwrap();
        fs::create_dir_all(g.join("refs/remotes/origin")).unwrap();
        let base = refs_fingerprint(&g, &g);
        touch(&g.join("refs/heads/feat/deep"));
        let nested = refs_fingerprint(&g, &g);
        assert_ne!(base, nested, "update inside a nested branch dir");
        touch(&g.join("refs/remotes/origin"));
        assert_ne!(nested, refs_fingerprint(&g, &g), "fetch updating refs/remotes/origin/*");
        let before = refs_fingerprint(&g, &g);
        fs::write(g.join("FETCH_HEAD"), "").unwrap();
        assert_ne!(before, refs_fingerprint(&g, &g));
        // Reftable: only tables.list counts; loose ref dirs are ignored.
        fs::create_dir_all(g.join("reftable")).unwrap();
        fs::write(g.join("reftable/tables.list"), "").unwrap();
        let rt = refs_fingerprint(&g, &g);
        touch(&g.join("refs/heads/feat/deep"));
        assert_eq!(rt, refs_fingerprint(&g, &g));
        touch(&g.join("reftable/tables.list"));
        assert_ne!(rt, refs_fingerprint(&g, &g));
        // Stash of a reftable repo comes from git, not the (absent) reflog.
        let git = fake_git(&d, true);
        assert_eq!(reftable_stashes(&git, &d), Some(2));
        assert_eq!(reftable_stashes(&d.join("missing-git"), &d), None);
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn failed_ref_facts_keep_previous_values_and_retry() {
        let d = tmp("keeprefs");
        let g = d.join(".git");
        let git = fake_git(&d, true); // status works; describe/log/for-each-ref fail
        let mut cache = Cache::default();
        let p = plan(d.clone(), &g, g.clone(), &mut cache);
        let mut e = entry(&p, Duration::ZERO);
        (e.git.latest_tag, e.git.last_commit_subject, e.git.head) = (Some("v1".into()), Some("old".into()), Some("abc".into()));
        cache.git.insert(d.clone(), e);
        fs::write(g.join("config"), "").unwrap(); // ref facts stale
        let out = git_facts(&git, 1, vec![d.clone()], &mut cache);
        assert_eq!((out[&d].latest_tag.as_deref(), out[&d].last_commit_subject.as_deref()), (Some("v1"), Some("old")));
        assert!(plan(d.clone(), &g, g.clone(), &mut cache).need_refs, "retried next scan");
        assert!(timed_out("git timed out after 10s") && !timed_out("exited with 128: No names found"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn markers() {
        let names: Vec<String> = ["package.json", "main.tf", "x.txt", "requirements.txt"].iter().map(|s| s.to_string()).collect();
        assert_eq!(detect_markers(&names), vec!["node", "python", "terraform"]);
    }
}
