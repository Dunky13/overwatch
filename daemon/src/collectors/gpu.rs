//! GPU utilisation, memory and temperature, without root: IOKit's accelerator statistics on macOS (`ioreg`),
//! `nvidia-smi` on Linux. Hosts without either report no GPUs (not a 0 % GPU).
use crate::util::{find_bin, run_cmd};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    /// Position in the tool's own listing; tells identical cards apart.
    pub index: u32,
    pub name: String,
    pub util_percent: Option<f64>,
    /// Apple Silicon shares system memory: in-use bytes are reported, a separate total is not.
    pub mem_used_bytes: Option<u64>,
    pub mem_total_bytes: Option<u64>,
    pub temp_c: Option<f64>,
}

/// The GPUs, or why reading them failed. No tool installed is not an error: the host has no readable GPU.
pub fn collect() -> Result<Vec<Gpu>, String> {
    if cfg!(target_os = "macos") {
        return run_cmd(Path::new("/usr/sbin/ioreg"), &["-r", "-d", "1", "-w", "0", "-c", "IOAccelerator"], None)
            .map(|o| parse_ioreg(&o))
            .map_err(|e| format!("ioreg: {e}"));
    }
    // shortcut: NVIDIA only on Linux; AMD/Intel (sysfs gpu_busy_percent) when such a host is enrolled.
    let Some(bin) = find_bin("nvidia-smi") else { return Ok(Vec::new()) };
    run_cmd(
        &bin,
        &["--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
        None,
    )
    .map(|o| parse_nvidia(&o))
    .map_err(|e| format!("nvidia-smi: {e}"))
}

/// One accelerator per `ioreg -r -d 1 -c IOAccelerator` entry: its `model` and `PerformanceStatistics`.
pub fn parse_ioreg(out: &str) -> Vec<Gpu> {
    let mut gpus = Vec::new();
    let mut name: Option<String> = None;
    let mut class: Option<String> = None;
    let mut stats: Option<&str> = None;
    let flush = |name: &mut Option<String>, class: &mut Option<String>, stats: &mut Option<&str>, gpus: &mut Vec<Gpu>| {
        if let Some(s) = stats.take() {
            // Intel/AMD Macs keep `model` on the parent PCI device: fall back to the accelerator class name.
            let label = name.take().or_else(|| class.clone()).unwrap_or_else(|| "GPU".into());
            gpus.push(Gpu {
                index: u32::try_from(gpus.len()).unwrap_or(u32::MAX),
                name: label,
                util_percent: stat(s, "Device Utilization %").map(|v| v.clamp(0.0, 100.0)),
                mem_used_bytes: stat(s, "In use system memory").map(|v| v as u64),
                mem_total_bytes: None,
                temp_c: None,
            });
        }
        *name = None;
        *class = None;
    };
    for line in out.lines() {
        let l = line.trim();
        // A new top-level object starts with "+-o"; close the previous one.
        if let Some(rest) = l.strip_prefix("+-o") {
            flush(&mut name, &mut class, &mut stats, &mut gpus);
            class = rest.split_whitespace().next().map(str::to_string);
        } else if let Some(v) = l.strip_prefix("\"model\" = ") {
            name = Some(v.trim_matches(|c| c == '"' || c == '<' || c == '>').to_string());
        } else if let Some(v) = l.strip_prefix("\"PerformanceStatistics\" = ") {
            stats = Some(v);
        }
    }
    flush(&mut name, &mut class, &mut stats, &mut gpus);
    gpus
}

/// A numeric value from ioreg's `{"key"=value,...}` dictionary text.
fn stat(dict: &str, key: &str) -> Option<f64> {
    let at = dict.find(&format!("\"{key}\"="))? + key.len() + 3;
    let rest = &dict[at..];
    let end = rest.find([',', '}']).unwrap_or(rest.len());
    rest[..end].trim().parse().ok()
}

/// `index, name, util %, mem used MiB, mem total MiB, temp °C` per line; "[N/A]" fields become None.
pub fn parse_nvidia(out: &str) -> Vec<Gpu> {
    let num = |s: &str| s.trim().parse::<f64>().ok();
    out.lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split(',').collect();
            let [index, name, util, used, total, temp] = f.as_slice() else { return None };
            Some(Gpu {
                index: index.trim().parse().ok()?,
                name: name.trim().to_string(),
                util_percent: num(util).map(|v| v.clamp(0.0, 100.0)),
                mem_used_bytes: num(used).map(|m| (m * 1024.0 * 1024.0) as u64),
                mem_total_bytes: num(total).map(|m| (m * 1024.0 * 1024.0) as u64),
                temp_c: num(temp),
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_apple_accelerator_statistics() {
        let out = r#"+-o AGXAcceleratorG14X  <class AGXAcceleratorG14X, id 0x1000003a5, registered>
    {
      "model" = "Apple M2 Pro"
      "gpu-core-count" = 19
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=2675736576,"Tiler Utilization %"=3,"Renderer Utilization %"=3,"Device Utilization %"=37,"In use system memory"=516145152}
    }
"#;
        assert_eq!(
            parse_ioreg(out),
            vec![Gpu {
                index: 0,
                name: "Apple M2 Pro".into(),
                util_percent: Some(37.0),
                mem_used_bytes: Some(516_145_152),
                mem_total_bytes: None,
                temp_c: None
            }]
        );
        assert!(parse_ioreg("").is_empty());
        // Two accelerators, the second without a model (Intel/AMD Mac): indexed, named by class.
        let two = format!("{out}+-o AMDRadeonX6000_AMDNavi14GraphicsAccelerator  <class X>\n  {{\n    \"PerformanceStatistics\" = {{\"Device Utilization %\"=5}}\n  }}\n");
        let g = parse_ioreg(&two);
        assert_eq!(
            g.iter().map(|x| (x.index, x.name.as_str())).collect::<Vec<_>>(),
            vec![(0, "Apple M2 Pro"), (1, "AMDRadeonX6000_AMDNavi14GraphicsAccelerator")]
        );
    }

    #[test]
    fn parses_nvidia_smi_csv_with_missing_fields() {
        let out = "0, NVIDIA GeForce RTX 4090, 96, 22000, 24564, 71\n1, Tesla T4, [Not Supported], 100, 15360, [N/A]\n";
        let g = parse_nvidia(out);
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].util_percent, Some(96.0));
        assert_eq!(g[0].mem_total_bytes, Some(24_564 * 1024 * 1024));
        assert_eq!(g[0].temp_c, Some(71.0));
        assert_eq!((g[1].index, g[1].name.as_str(), g[1].util_percent, g[1].temp_c), (1, "Tesla T4", None, None));
        assert!(parse_nvidia("garbage").is_empty());
    }
}
