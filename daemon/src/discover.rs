//! One-shot mDNS / DNS-SD browse for `_overwatch._tcp.local`, only used while pairing.
//! Hand-rolled (query + minimal response parser) instead of pulling in an mDNS crate: ~150 lines
//! and no extra dependencies in the always-resident binary.
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::time::{Duration, Instant};

const SERVICE: &str = "_overwatch._tcp.local";
const PTR: u16 = 12;
const TXT: u16 = 16;

#[derive(Debug, Default, PartialEq)]
pub struct Records {
    /// Instance names from PTR records for the service.
    pub instances: Vec<String>,
    /// (owner name, TXT strings)
    pub txt: Vec<(String, Vec<String>)>,
}

fn encode_name(name: &str, out: &mut Vec<u8>) {
    for label in name.split('.').filter(|l| !l.is_empty()) {
        out.push(label.len().min(63) as u8);
        out.extend_from_slice(&label.as_bytes()[..label.len().min(63)]);
    }
    out.push(0);
}

pub fn build_query(name: &str, qtype: u16) -> Vec<u8> {
    let mut q = vec![0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0];
    encode_name(name, &mut q);
    q.extend_from_slice(&qtype.to_be_bytes());
    q.extend_from_slice(&0x8001u16.to_be_bytes()); // IN + unicast-response bit
    q
}

fn u16_at(p: &[u8], i: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*p.get(i)?, *p.get(i + 1)?]))
}

/// Reads a possibly compressed name at `pos`; returns it and the offset just past it in the stream.
fn read_name(p: &[u8], mut pos: usize) -> Option<(String, usize)> {
    let (mut name, mut end, mut jumps) = (String::new(), None, 0);
    loop {
        let len = *p.get(pos)? as usize;
        if len == 0 {
            return Some((name, end.unwrap_or(pos + 1)));
        }
        if len & 0xC0 == 0xC0 {
            let ptr = ((len & 0x3F) << 8) | *p.get(pos + 1)? as usize;
            end.get_or_insert(pos + 2);
            jumps += 1;
            if jumps > 16 {
                return None;
            }
            pos = ptr;
        } else {
            let label = p.get(pos + 1..pos + 1 + len)?;
            if !name.is_empty() {
                name.push('.');
            }
            name.push_str(&String::from_utf8_lossy(label));
            pos += 1 + len;
        }
    }
}

/// Collects PTR targets and TXT strings from any section of a response packet.
pub fn parse_response(p: &[u8]) -> Option<Records> {
    let flags = u16_at(p, 2)?;
    if flags & 0x8000 == 0 {
        return None; // a query, not a response
    }
    let (qd, rest) = (u16_at(p, 4)? as usize, u16_at(p, 6)? as usize + u16_at(p, 8)? as usize + u16_at(p, 10)? as usize);
    let mut pos = 12;
    for _ in 0..qd {
        pos = read_name(p, pos)?.1 + 4;
    }
    let mut r = Records::default();
    for _ in 0..rest {
        let (owner, next) = read_name(p, pos)?;
        let (rtype, rdlen) = (u16_at(p, next)?, u16_at(p, next + 8)? as usize);
        let rd = next + 10;
        match rtype {
            PTR if owner.eq_ignore_ascii_case(SERVICE) => r.instances.push(read_name(p, rd)?.0),
            TXT => {
                let (mut i, mut strings) = (rd, Vec::new());
                while i < rd + rdlen {
                    let l = *p.get(i)? as usize;
                    strings.push(String::from_utf8_lossy(p.get(i + 1..i + 1 + l)?).into_owned());
                    i += 1 + l;
                }
                r.txt.push((owner, strings));
            }
            _ => {}
        }
        pos = rd + rdlen;
    }
    Some(r)
}

/// The advertised hub URL: `v=1` and an https `url=` on a TXT record of a `_overwatch._tcp` instance.
pub fn hub_url_from(r: &Records) -> Option<String> {
    let suffix = format!(".{SERVICE}");
    r.txt.iter().filter(|(n, _)| n.to_ascii_lowercase().ends_with(&suffix)).find_map(|(_, kv)| {
        let get = |k: &str| kv.iter().find_map(|s| s.strip_prefix(k));
        let url = get("url=")?.trim_end_matches('/');
        (get("v=") == Some("1") && url.starts_with("https://") && url.len() < 256 && !url.contains(char::is_whitespace))
            .then(|| url.to_string())
    })
}

/// Browse for up to `timeout`; returns the first valid https hub URL.
pub fn discover(timeout: Duration) -> Result<Option<String>, String> {
    let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| format!("mdns: {e}"))?;
    sock.set_read_timeout(Some(Duration::from_millis(400))).map_err(|e| e.to_string())?;
    let dest = SocketAddrV4::new(Ipv4Addr::new(224, 0, 0, 251), 5353);
    let (start, mut last_q) = (Instant::now(), None::<Instant>);
    let (mut asked, mut buf) = (Vec::<String>::new(), [0u8; 4096]);
    while start.elapsed() < timeout {
        if last_q.is_none_or(|t| t.elapsed() > Duration::from_secs(2)) {
            sock.send_to(&build_query(SERVICE, PTR), dest).map_err(|e| format!("mdns: {e}"))?;
            last_q = Some(Instant::now());
        }
        let Ok(n) = sock.recv(&mut buf) else { continue };
        let Some(r) = parse_response(&buf[..n]) else { continue };
        if let Some(url) = hub_url_from(&r) {
            return Ok(Some(url));
        }
        for inst in r.instances {
            if !asked.contains(&inst) {
                let _ = sock.send_to(&build_query(&inst, TXT), dest);
                asked.push(inst);
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Response with PTR + TXT whose owner is a compression pointer back to the PTR rdata.
    fn response(txt: &[&str]) -> Vec<u8> {
        let mut p = vec![0, 0, 0x84, 0, 0, 0, 0, 2, 0, 0, 0, 0];
        encode_name(SERVICE, &mut p);
        p.extend_from_slice(&[0, 12, 0, 1, 0, 0, 0, 120]);
        let rd_start = p.len() + 2;
        let mut inst = vec![3, b'h', b'u', b'b'];
        inst.extend_from_slice(&[0xC0, 12]); // "hub" + pointer to service name at offset 12
        p.extend_from_slice(&(inst.len() as u16).to_be_bytes());
        p.extend_from_slice(&inst);
        p.extend_from_slice(&[0xC0, rd_start as u8, 0, 16, 0, 1, 0, 0, 0, 120]);
        let rd: Vec<u8> = txt.iter().flat_map(|s| std::iter::once(s.len() as u8).chain(s.bytes())).collect();
        p.extend_from_slice(&(rd.len() as u16).to_be_bytes());
        p.extend_from_slice(&rd);
        p
    }

    #[test]
    fn parses_ptr_and_txt() {
        let r = parse_response(&response(&["url=https://overwatch.example.net/", "v=1"])).unwrap();
        assert_eq!(r.instances, vec!["hub._overwatch._tcp.local"]);
        assert_eq!(hub_url_from(&r).as_deref(), Some("https://overwatch.example.net"));
    }

    #[test]
    fn rejects_non_https_wrong_version_and_junk() {
        for txt in [&["url=http://x.local", "v=1"][..], &["url=https://x.local", "v=2"], &["url=https://x.local"]] {
            assert_eq!(hub_url_from(&parse_response(&response(txt)).unwrap()), None);
        }
        assert!(parse_response(&[1, 2, 3]).is_none());
        assert!(parse_response(&build_query(SERVICE, PTR)).is_none(), "queries are ignored");
        let mut loop_pkt = response(&["v=1"]);
        loop_pkt[12] = 0xC0; // pointer loop at the first name
        loop_pkt[13] = 12;
        assert!(parse_response(&loop_pkt).is_none());
    }
}
