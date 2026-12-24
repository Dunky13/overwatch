//! HTTP to the hub: gzip report POST, executor poll/result.
use flate2::{write::GzEncoder, Compression};
use serde_json::Value;
use std::io::Read;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug, PartialEq)]
pub enum Ack {
    Accepted,
    /// HTTP 409: the job was cancelled hub-side; stop and do not retry.
    Cancelled,
}

#[derive(Clone)]
pub struct Hub {
    agent: ureq::Agent,
    base: String,
    auth: String,
}

impl Hub {
    /// `ca_file`: trust only the CAs in this PEM bundle (pinned CA) instead of the web roots.
    pub fn new(base: String, token: &str, ca_file: Option<&Path>) -> Result<Hub, String> {
        let mut b =
            ureq::AgentBuilder::new().timeout(Duration::from_secs(30)).user_agent(concat!("overwatchd/", env!("CARGO_PKG_VERSION")));
        if let Some(ca) = ca_file {
            b = b.tls_config(pinned_tls(ca)?);
        }
        Ok(Hub { agent: b.build(), base, auth: format!("Bearer {token}") })
    }

    pub fn with_token(&self, token: &str) -> Hub {
        Hub { auth: format!("Bearer {token}"), ..self.clone() }
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    /// `POST /api/daemon/v1/pair` (unauthenticated) -> pairingId.
    pub fn post_pair(&self, body: &Value) -> Result<String, String> {
        let r = self
            .agent
            .post(&format!("{}/api/daemon/v1/pair", self.base))
            .set("Content-Type", "application/json")
            .send_string(&body.to_string());
        let mut s = String::new();
        r.map_err(|e| e.to_string())?.into_reader().take(64 * 1024).read_to_string(&mut s).map_err(|e| e.to_string())?;
        serde_json::from_str::<Value>(&s)
            .ok()
            .and_then(|v| v.get("pairingId").and_then(Value::as_str).map(String::from))
            .ok_or_else(|| "pair response has no pairingId".into())
    }

    /// `GET /api/daemon/v1/pair/:id` authenticated with the pairing secret (the Hub's `auth` token).
    /// A 404 means the hub forgot the request; reported as `expired`.
    pub fn get_pair_status(&self, id: &str) -> Result<String, String> {
        let url = format!("{}/api/daemon/v1/pair/{id}", self.base);
        match self.agent.get(&url).set("Authorization", &self.auth).call() {
            Ok(r) => {
                let mut s = String::new();
                r.into_reader().take(64 * 1024).read_to_string(&mut s).map_err(|e| e.to_string())?;
                Ok(s)
            }
            Err(ureq::Error::Status(404 | 410, _)) => Ok(r#"{"status":"expired"}"#.into()),
            Err(e) => Err(e.to_string()),
        }
    }

    /// `ReportResponse`; an empty/204/unparseable body (older hub) means no update and no job.
    pub fn post_report(&self, report: &impl serde::Serialize) -> Result<ReportReply, String> {
        // Serialise straight into the compressor: the uncompressed JSON never exists as one buffer.
        let mut gz = GzEncoder::new(Vec::with_capacity(64 * 1024), Compression::fast());
        serde_json::to_writer(&mut gz, report).map_err(|e| e.to_string())?;
        let body = gz.finish().map_err(|e| e.to_string())?;
        let r = self
            .agent
            .post(&format!("{}/api/daemon/v1/report", self.base))
            .set("Authorization", &self.auth)
            .set("Content-Type", "application/json")
            .set("Content-Encoding", "gzip")
            .send_bytes(&body)
            .map_err(|e| e.to_string())?;
        let mut s = String::new();
        let _ = r.into_reader().take(64 * 1024).read_to_string(&mut s);
        Ok(parse_report_response(&s))
    }

    /// `Ok(None)` on 204.
    pub fn get_update(&self, target: &str, current: &str) -> Result<Option<String>, String> {
        let url = format!("{}/api/daemon/v1/update?target={target}&current={current}", self.base);
        let r = self.agent.get(&url).set("Authorization", &self.auth).call().map_err(|e| e.to_string())?;
        if r.status() == 204 {
            return Ok(None);
        }
        let mut s = String::new();
        r.into_reader().take(1 << 20).read_to_string(&mut s).map_err(|e| e.to_string())?;
        Ok(Some(s))
    }

    pub fn download(&self, path: &str, max: u64) -> Result<Vec<u8>, String> {
        let r = self.agent.get(&format!("{}{path}", self.base)).set("Authorization", &self.auth).call().map_err(|e| e.to_string())?;
        let mut v = Vec::new();
        r.into_reader().take(max + 1).read_to_end(&mut v).map_err(|e| e.to_string())?;
        if v.len() as u64 > max {
            return Err("download exceeds size limit".into());
        }
        Ok(v)
    }

    /// `Ok(None)` on 204.
    pub fn next_job(&self) -> Result<Option<String>, String> {
        let r = self
            .agent
            .get(&format!("{}/api/daemon/v1/jobs/next", self.base))
            .set("Authorization", &self.auth)
            .call()
            .map_err(|e| e.to_string())?;
        if r.status() == 204 {
            return Ok(None);
        }
        let mut s = String::new();
        r.into_reader().take(1 << 20).read_to_string(&mut s).map_err(|e| e.to_string())?;
        Ok(Some(s))
    }

    /// `job_id` must already be validated (`executor::valid_id`) since it goes into the URL path.
    pub fn post_result(&self, job_id: &str, result: &Value) -> Result<Ack, String> {
        let url = format!("{}/api/daemon/v1/jobs/{}/result", self.base, job_id);
        self.agent
            .post(&url)
            .set("Authorization", &self.auth)
            .set("Content-Type", "application/json")
            .send_string(&result.to_string())
            .map(|_| Ack::Accepted)
            .or_else(|e| match e {
                // The hub gave up on this job (timeout / restart sweep / cancel).
                ureq::Error::Status(409, _) => Ok(Ack::Cancelled),
                e => Err(e.to_string()),
            })
    }
}

#[allow(deprecated)] // same ring provider ureq uses; the replacement needs aws-lc
fn pinned_tls(ca: &Path) -> Result<Arc<rustls::ClientConfig>, String> {
    use rustls::pki_types::{pem::PemObject, CertificateDer};
    let mut roots = rustls::RootCertStore::empty();
    for c in CertificateDer::pem_file_iter(ca).map_err(|e| format!("ca_file {}: {e}", ca.display()))? {
        roots.add(c.map_err(|e| format!("ca_file {}: {e}", ca.display()))?).map_err(|e| format!("ca_file: {e}"))?;
    }
    if roots.is_empty() {
        return Err(format!("ca_file {} contains no certificates", ca.display()));
    }
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(cfg))
}

#[derive(Debug, Default, PartialEq)]
pub struct ReportReply {
    pub update_available: bool,
    /// The owner pressed "Update now".
    pub update_now: bool,
    /// A job the hub hands this host with the response (skill settings), as raw JSON.
    pub job: Option<Value>,
}

pub fn parse_report_response(body: &str) -> ReportReply {
    let Ok(v) = serde_json::from_str::<Value>(body) else { return ReportReply::default() };
    ReportReply {
        update_available: v.get("updateAvailable").and_then(Value::as_bool).unwrap_or(false),
        update_now: v.get("updateNow").and_then(Value::as_bool).unwrap_or(false),
        job: v.get("job").filter(|j| j.is_object()).cloned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_response_tolerates_old_hubs() {
        assert!(parse_report_response(r#"{"updateAvailable":true}"#).update_available);
        assert!(!parse_report_response(r#"{"updateAvailable":true}"#).update_now);
        assert!(parse_report_response(r#"{"updateAvailable":true,"updateNow":true}"#).update_now);
        assert_eq!(parse_report_response(r#"{"updateAvailable":false}"#), ReportReply::default());
        assert_eq!(parse_report_response(""), ReportReply::default());
        assert_eq!(parse_report_response("ok"), ReportReply::default());
        assert!(parse_report_response(r#"{"updateAvailable":false,"job":{"id":"x"}}"#).job.is_some());
    }
}
