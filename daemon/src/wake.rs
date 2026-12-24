//! Wake-on-LAN: broadcasts a magic packet on a network this host is on.
use crate::collectors::system::ipv4_networks;
use serde_json::Value;
use std::net::{Ipv4Addr, UdpSocket};

#[derive(Debug, PartialEq)]
pub struct Wake {
    mac: [u8; 6],
    broadcast: Ipv4Addr,
}

/// None when the job is of another kind.
pub fn parse(job: &Value) -> Option<Result<Wake, String>> {
    let spec = job.get("spec").filter(|s| s.get("kind").and_then(Value::as_str) == Some("wake"))?;
    let field = |k: &str| spec.get(k).and_then(Value::as_str).unwrap_or("");
    let mac = parse_mac(field("mac")).ok_or("rejected wake job: invalid MAC address");
    let broadcast = field("broadcast").parse().map_err(|_| "rejected wake job: invalid broadcast address");
    Some(mac.and_then(|mac| broadcast.map(|broadcast| Wake { mac, broadcast })).map_err(String::from))
}

fn parse_mac(s: &str) -> Option<[u8; 6]> {
    let parts: Vec<&str> = s.split(':').collect();
    let mut mac = [0; 6];
    if parts.len() != 6 {
        return None;
    }
    for (b, p) in mac.iter_mut().zip(parts) {
        if p.len() != 2 || !p.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        *b = u8::from_str_radix(p, 16).ok()?;
    }
    Some(mac)
}

fn broadcast_of(addr: Ipv4Addr, prefix: u8) -> Ipv4Addr {
    Ipv4Addr::from_bits(addr.to_bits() | u32::MAX.checked_shr(prefix.into()).unwrap_or(0))
}

fn magic_packet(mac: [u8; 6]) -> Vec<u8> {
    let mut p = vec![0xff; 6];
    (0..16).for_each(|_| p.extend(mac));
    p
}

/// Only to the broadcast address of one of this host's own networks, so the hub cannot aim packets elsewhere.
pub fn send(w: &Wake) -> Result<String, String> {
    let nets = sysinfo::Networks::new_with_refreshed_list();
    let own = ipv4_networks(&nets).find(|(a, p)| broadcast_of(*a, *p) == w.broadcast).map(|(a, _)| a);
    let own = own.ok_or_else(|| format!("this host is not on the network of {}", w.broadcast))?;
    // Bound to the interface's own address, so the packet leaves through that interface.
    let s = UdpSocket::bind((own, 0)).map_err(|e| format!("socket on {own}: {e}"))?;
    s.set_broadcast(true).map_err(|e| e.to_string())?;
    for _ in 0..3 {
        s.send_to(&magic_packet(w.mac), (w.broadcast, 9)).map_err(|e| format!("send to {}: {e}", w.broadcast))?;
    }
    Ok(format!("sent a wake packet to {}", w.broadcast))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_only_valid_wake_jobs() {
        let job = |mac: &str, b: &str| parse(&json!({"id": "j", "spec": {"kind": "wake", "mac": mac, "broadcast": b}})).unwrap();
        let ok = Wake { mac: [0x2c, 0xf0, 0x5d, 0, 0, 1], broadcast: Ipv4Addr::new(192, 0, 2, 255) };
        assert_eq!(job("2c:f0:5d:00:00:01", "192.0.2.255"), Ok(ok));
        for mac in ["", "2c:f0:5d:00:00", "2c:f0:5d:00:00:0g", "2c:f0:5d:00:00:+1", "2cf0:5d:00:00:01:"] {
            assert!(job(mac, "192.0.2.255").is_err(), "{mac}");
        }
        assert!(job("2c:f0:5d:00:00:01", "example.com").is_err());
        assert!(parse(&json!({"spec": {"kind": "queue-order"}})).is_none());
    }

    #[test]
    fn packet_and_broadcast() {
        let p = magic_packet([1, 2, 3, 4, 5, 6]);
        assert_eq!((p.len(), &p[..6], &p[96..]), (102, &[0xff; 6][..], &[1, 2, 3, 4, 5, 6][..]));
        assert_eq!(broadcast_of(Ipv4Addr::new(198, 51, 100, 129), 25), Ipv4Addr::new(198, 51, 100, 255));
        assert_eq!(broadcast_of(Ipv4Addr::new(10, 1, 2, 3), 0), Ipv4Addr::BROADCAST);
    }

    #[test]
    fn refuses_a_network_the_host_is_not_on() {
        let w = Wake { mac: [0; 6], broadcast: Ipv4Addr::new(203, 0, 113, 255) };
        assert!(send(&w).unwrap_err().contains("not on the network"));
    }
}
