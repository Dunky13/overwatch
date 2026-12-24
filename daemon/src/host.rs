use crate::config::{Config, Role};
use crate::util::{find_bin, iso_from_unix, run_cmd};
use serde::Serialize;
use sysinfo::System;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    hostname: String,
    os: &'static str,
    os_version: String,
    kernel: String,
    arch: &'static str,
    model: Option<String>,
    cpu_count: usize,
    mem_total_bytes: u64,
    boot_time: String,
    daemon_version: &'static str,
    roles: Vec<Role>,
    collectors: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    report_interval_sec: Option<u64>,
    /// False: updates are switched off in daemon.toml, or this build has no release key.
    auto_update: bool,
}

impl HostInfo {
    pub fn hostname(&self) -> &str {
        &self.hostname
    }

    pub fn gather(cfg: &Config, collectors: Vec<String>, report_interval_sec: Option<u64>) -> HostInfo {
        let mut sys = System::new();
        sys.refresh_memory();
        HostInfo {
            hostname: System::host_name().filter(|h| !h.is_empty()).unwrap_or_else(|| "unknown".into()),
            os: if cfg!(target_os = "macos") { "macos" } else { "linux" },
            os_version: System::os_version().unwrap_or_default(),
            kernel: System::kernel_version().unwrap_or_default(),
            arch: std::env::consts::ARCH,
            model: model(),
            cpu_count: std::thread::available_parallelism().map_or(1, |n| n.get()),
            mem_total_bytes: sys.total_memory(),
            boot_time: iso_from_unix(System::boot_time() as i64),
            daemon_version: env!("CARGO_PKG_VERSION"),
            roles: cfg.roles.clone(),
            collectors,
            report_interval_sec,
            auto_update: cfg.update.auto && crate::update::enabled(),
        }
    }
}

fn model() -> Option<String> {
    if cfg!(target_os = "macos") {
        let out = run_cmd(&find_bin("sysctl")?, &["-n", "hw.model"], None).ok()?;
        return Some(out.trim().to_string()).filter(|s| !s.is_empty());
    }
    let raw = std::fs::read_to_string("/proc/device-tree/model").ok()?;
    Some(raw.trim_matches(|c: char| c == '\0' || c.is_whitespace()).to_string()).filter(|s| !s.is_empty())
}
