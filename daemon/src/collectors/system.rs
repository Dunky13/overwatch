use super::{round1, Collected};
use crate::util::{find_bin, run_cmd};
use serde::Serialize;
use std::time::{Duration, Instant};
use sysinfo::{
    Components, DiskRefreshKind, Disks, MemoryRefreshKind, Networks, ProcessRefreshKind, ProcessesToUpdate, RefreshKind, System,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSample {
    cpu_percent: f64,
    per_core_percent: Vec<f64>,
    load: [f64; 3],
    mem_used_bytes: u64,
    swap_used_bytes: u64,
    swap_total_bytes: u64,
    disks: Vec<Disk>,
    addresses: Vec<String>,
    net: Vec<Net>,
    temperatures_c: Vec<Temp>,
    top_processes: Vec<Proc>,
    pi_throttled: Option<u64>,
    /// Absent when the host has no readable GPU.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    gpus: Vec<super::gpu::Gpu>,
    /// Set when a GPU tool is installed but failed (driver mismatch, card off the bus): not the same as no GPU.
    #[serde(skip_serializing_if = "Option::is_none")]
    gpu_error: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Disk {
    /// Block device (or volume name); only used to merge mounts of one filesystem.
    #[serde(skip)]
    device: String,
    mount: String,
    fs: String,
    total_bytes: u64,
    used_bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Net {
    iface: String,
    rx_bytes_total: u64,
    tx_bytes_total: u64,
}

#[derive(Serialize, Clone)]
struct Temp {
    label: String,
    celsius: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Proc {
    pid: i64,
    name: String,
    cpu_percent: f64,
    mem_bytes: u64,
}

/// Long-lived sysinfo state: CPU and per-process percentages need two refreshes.
pub struct Sys {
    pub sys: System,
    /// Kept between samples: re-listing them each time re-creates their OS handles (on macOS the HID client
    /// behind `Components` maps ~10 MB of IOKit memory per creation).
    disks: Vec<Disk>,
    net: Networks,
    components: Components,
    /// Last disk and temperature readings, refreshed every `SLOW_EVERY`.
    temps: Vec<Temp>,
    slow_at: Option<Instant>,
    /// Incremental log-parsing state for the llmUsage collector.
    pub usage: super::llm_usage::Cache,
    pub projects: super::projects::Cache,
}

const SLOW_EVERY: Duration = Duration::from_secs(60);

fn proc_kind() -> ProcessRefreshKind {
    ProcessRefreshKind::nothing().with_cpu().with_memory()
}

impl Sys {
    pub fn new() -> Sys {
        let mut sys = System::new_with_specifics(
            RefreshKind::nothing()
                .with_cpu(sysinfo::CpuRefreshKind::nothing().with_cpu_usage())
                .with_memory(MemoryRefreshKind::everything()),
        );
        sys.refresh_processes_specifics(ProcessesToUpdate::All, true, proc_kind());
        Sys {
            sys,
            disks: Vec::new(),
            net: Networks::new_with_refreshed_list(),
            components: Components::new(),
            temps: Vec::new(),
            slow_at: None,
            usage: Default::default(),
            projects: Default::default(),
        }
    }

    pub fn sample(&mut self) -> Collected<SystemSample> {
        let s = &mut self.sys;
        s.refresh_cpu_usage();
        s.refresh_memory();
        s.refresh_processes_specifics(ProcessesToUpdate::All, true, proc_kind());

        self.net.refresh(true);
        // Disks and sensors are the expensive part of a sample (IOKit: ~90 ms on macOS) and change slowly.
        if self.slow_at.is_none_or(|t| t.elapsed() >= SLOW_EVERY) {
            let disks: Vec<Disk> = Disks::new_with_refreshed_list_specifics(DiskRefreshKind::nothing().with_storage())
                .list()
                .iter()
                .filter_map(|d| {
                    let mount = d.mount_point().to_string_lossy().into_owned();
                    let fs = d.file_system().to_string_lossy().into_owned();
                    (d.total_space() > 0 && !pseudo_mount(&mount, &fs)).then(|| Disk {
                        device: d.name().to_string_lossy().into_owned(),
                        mount,
                        fs,
                        total_bytes: d.total_space(),
                        used_bytes: d.total_space().saturating_sub(d.available_space()),
                    })
                })
                .collect();
            self.disks = distinct_filesystems(disks);
            self.components.refresh(true);
            self.temps = self
                .components
                .iter()
                .filter_map(|c| {
                    c.temperature().filter(|t| t.is_finite() && *t > 0.0).map(|t| Temp { label: c.label().to_string(), celsius: round1(t) })
                })
                .take(24)
                .collect();
            self.slow_at = Some(Instant::now());
        }
        let net = self
            .net
            .iter()
            .filter(|(n, _)| !n.starts_with("lo"))
            .map(|(n, d)| Net { iface: n.clone(), rx_bytes_total: d.total_received(), tx_bytes_total: d.total_transmitted() })
            .collect();
        let mut procs: Vec<Proc> = s
            .processes()
            .iter()
            .map(|(pid, p)| Proc {
                pid: i64::from(pid.as_u32()),
                name: p.name().to_string_lossy().into_owned(),
                cpu_percent: round1(p.cpu_usage()),
                mem_bytes: p.memory(),
            })
            .collect();
        procs.sort_by(|a, b| b.cpu_percent.total_cmp(&a.cpu_percent).then(b.mem_bytes.cmp(&a.mem_bytes)));
        procs.truncate(5);

        let gpus = super::gpu::collect();
        let la = System::load_average();
        Some(Ok(SystemSample {
            cpu_percent: round1(s.global_cpu_usage()).clamp(0.0, 100.0),
            per_core_percent: s.cpus().iter().map(|c| round1(c.cpu_usage()).clamp(0.0, 100.0)).collect(),
            load: [la.one, la.five, la.fifteen],
            mem_used_bytes: s.used_memory(),
            swap_used_bytes: s.used_swap(),
            swap_total_bytes: s.total_swap(),
            disks: self.disks.clone(),
            addresses: ipv4_networks(&self.net).map(|(a, p)| format!("{a}/{p}")).collect(),
            net,
            temperatures_c: self.temps.clone(),
            top_processes: procs,
            pi_throttled: pi_throttled(),
            gpus: gpus.clone().unwrap_or_default(),
            gpu_error: gpus.err(),
        }))
    }
}

/// IPv4 address and prefix length of every interface that is up, without loopback, link-local and point-to-point ones.
pub fn ipv4_networks(net: &Networks) -> impl Iterator<Item = (std::net::Ipv4Addr, u8)> + '_ {
    let up = |d: &sysinfo::NetworkData| !matches!(d.operational_state(), sysinfo::InterfaceOperationalState::Down);
    net.iter().filter(move |(_, d)| up(d)).flat_map(|(_, d)| d.ip_networks()).filter_map(|n| match n.addr {
        std::net::IpAddr::V4(a) if !a.is_loopback() && !a.is_link_local() && n.prefix <= 30 => Some((a, n.prefix)),
        _ => None,
    })
}

fn pseudo_mount(mount: &str, fs: &str) -> bool {
    const FS: [&str; 10] = ["tmpfs", "devtmpfs", "devfs", "squashfs", "overlay", "proc", "sysfs", "cgroup2", "autofs", "fuse.lxcfs"];
    FS.contains(&fs)
        || (mount.starts_with("/System/Volumes/") && mount != "/System/Volumes/Data")
        || mount.starts_with("/var/lib/docker/")
        || mount.starts_with("/snap/")
        || mount.starts_with("/Library/Developer/CoreSimulator")
        || mount.starts_with("/run/")
}

/// Keeps the shortest mount of each filesystem: bind mounts share a device, and APFS volumes of one container
/// share its size (each has its own device, and free space is read per mount, so usage is not comparable).
/// shortcut: two separate APFS containers of exactly equal size would merge; key on the container id if seen.
fn distinct_filesystems(mut disks: Vec<Disk>) -> Vec<Disk> {
    disks.sort_by(|a, b| (a.mount.len(), &a.mount).cmp(&(b.mount.len(), &b.mount)));
    let mut seen = std::collections::HashSet::new();
    disks.retain(|d| {
        let key = if d.fs == "apfs" { (d.fs.clone(), String::new(), d.total_bytes) } else { (d.fs.clone(), d.device.clone(), 0) };
        seen.insert(key)
    });
    disks.sort_by(|a, b| a.mount.cmp(&b.mount));
    disks
}

fn pi_throttled() -> Option<u64> {
    let bin = find_bin("vcgencmd")?;
    parse_throttled(&run_cmd(&bin, &["get_throttled"], None).ok()?)
}

/// `throttled=0x50005` -> 0x50005
pub fn parse_throttled(out: &str) -> Option<u64> {
    let hex = out.trim().strip_prefix("throttled=0x")?;
    u64::from_str_radix(hex.trim(), 16).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vcgencmd_parse() {
        assert_eq!(parse_throttled("throttled=0x50005\n"), Some(0x50005));
        assert_eq!(parse_throttled("throttled=0x0"), Some(0));
        assert_eq!(parse_throttled("error"), None);
    }

    #[test]
    fn mount_filter() {
        assert!(pseudo_mount("/dev/shm", "tmpfs"));
        assert!(pseudo_mount("/System/Volumes/VM", "apfs"));
        assert!(!pseudo_mount("/System/Volumes/Data", "apfs"));
        assert!(!pseudo_mount("/", "ext4"));
    }

    #[test]
    fn merges_mounts_of_one_filesystem() {
        let d = |device: &str, mount: &str, fs: &str, total, used| Disk {
            device: device.into(),
            mount: mount.into(),
            fs: fs.into(),
            total_bytes: total,
            used_bytes: used,
        };
        let mounts = |v: Vec<Disk>| v.into_iter().map(|d| d.mount).collect::<Vec<_>>();
        // Linux: bind mounts of one device merge even when usage moved between reads; other devices stay.
        let linux = distinct_filesystems(vec![
            d("/dev/sda1", "/var/lib/kubelet/pods/x/volumes", "ext4", 100, 61),
            d("/dev/sda1", "/var/hdd.log", "ext4", 100, 60),
            d("/dev/sda1", "/", "ext4", 100, 60),
            d("/dev/sdb1", "/data", "ext4", 100, 60),
        ]);
        assert_eq!(mounts(linux), ["/", "/data"]);
        // macOS: system and data volumes of one container merge; a disk image (other size) stays.
        let mac = distinct_filesystems(vec![
            d("Data", "/System/Volumes/Data", "apfs", 500, 330),
            d("Macintosh HD", "/", "apfs", 500, 329),
            d("Rex", "/Volumes/Rex", "apfs", 200, 197),
        ]);
        assert_eq!(mounts(mac), ["/", "/Volumes/Rex"]);
        // Equal-length mounts of one device: the survivor is stable whatever the input order.
        let a = distinct_filesystems(vec![d("x", "/b", "ext4", 1, 1), d("x", "/a", "ext4", 1, 1)]);
        assert_eq!(mounts(a), ["/a"]);
    }
}
