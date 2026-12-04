use crate::protocol::{ClientResponseFrame, TunnelEventFrame};
use http::{HeaderName, HeaderValue, Method};
use reqwest::redirect::Policy;
use std::time::{Duration, Instant};
use url::Url;

pub const DEFAULT_LOCAL_FORWARD_TIMEOUT: Duration = Duration::from_millis(9_000);

const HOP_BY_HOP_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "transfer-encoding",
    "keep-alive",
    "upgrade",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailers",
];

#[derive(Clone)]
pub struct LocalForwarder {
    client: reqwest::Client,
    target_url: Url,
}

pub struct ForwardOutcome {
    pub response_frame: ClientResponseFrame,
    pub log_line: String,
}

impl LocalForwarder {
    pub fn new(target_url: Url, timeout: Duration) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .redirect(Policy::none())
            .timeout(timeout)
            .build()
            .map_err(|err| format!("Failed to initialize local HTTP client: {err}"))?;

        Ok(Self { client, target_url })
    }

    pub async fn forward(&self, event: TunnelEventFrame) -> ForwardOutcome {
        let started_at = Instant::now();
        let method = Method::from_bytes(event.method.as_bytes()).unwrap_or(Method::POST);

        let mut request_builder = self
            .client
            .request(method, self.target_url.clone())
            .body(event.raw_body.into_bytes());

        for (raw_name, raw_value) in &event.headers {
            let lowered = raw_name.trim().to_ascii_lowercase();
            if HOP_BY_HOP_HEADERS.contains(&lowered.as_str()) {
                continue;
            }
            if let (Ok(header_name), Ok(header_value)) = (
                HeaderName::from_bytes(raw_name.trim().as_bytes()),
                HeaderValue::from_str(raw_value),
            ) {
                request_builder = request_builder.header(header_name, header_value);
            }
        }

        match request_builder.send().await {
            Ok(response) => {
                let status = response.status();
                let status_code = status.as_u16();
                let reason = status.canonical_reason().unwrap_or("Status");
                let body_bytes = response.bytes().await.unwrap_or_default();
                let body_text = String::from_utf8_lossy(&body_bytes).into_owned();
                let duration_ms = started_at.elapsed().as_millis() as u64;

                let log_line = format!(
                    "{status_code} {reason} · {} · {duration_ms}ms",
                    event.event_name
                );

                ForwardOutcome {
                    response_frame: ClientResponseFrame::success(
                        event.request_id,
                        status_code,
                        body_text,
                        duration_ms,
                    ),
                    log_line,
                }
            }
            Err(err) => {
                let duration_ms = started_at.elapsed().as_millis() as u64;
                let summary = summarize_reqwest_error(&err);
                let log_line = format!("ERR · {} · {duration_ms}ms ({summary})", event.event_name);

                ForwardOutcome {
                    response_frame: ClientResponseFrame::transport_error(
                        event.request_id,
                        summary,
                        duration_ms,
                    ),
                    log_line,
                }
            }
        }
    }
}

fn summarize_reqwest_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        "local target timed out".to_string()
    } else if err.is_connect() {
        "connection refused by local target".to_string()
    } else {
        err.to_string()
    }
}
