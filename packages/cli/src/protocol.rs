use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const MAX_RESPONSE_BODY_CHARS: usize = 16_384;
pub const MAX_ERROR_CHARS: usize = 1_024;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ServerFrame {
    Connected(ConnectedFrame),
    Event(Box<TunnelEventFrame>),
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ConnectedFrame {
    #[serde(rename = "sessionId")]
    pub session_id: String,
    #[serde(rename = "workspaceId")]
    pub workspace_id: String,
    #[serde(rename = "heartbeatIntervalMs")]
    pub heartbeat_interval_ms: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TunnelEventFrame {
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "deliveryId")]
    pub delivery_id: String,
    #[serde(rename = "eventId")]
    pub event_id: String,
    #[serde(rename = "eventName")]
    pub event_name: String,
    pub direction: String,
    pub method: String,
    pub headers: HashMap<String, String>,
    #[serde(rename = "rawBody")]
    pub raw_body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClientResponseFrame {
    #[serde(rename = "type")]
    pub frame_type: String,
    #[serde(rename = "requestId")]
    pub request_id: String,
    #[serde(rename = "statusCode")]
    pub status_code: Option<u16>,
    #[serde(rename = "responseBody")]
    pub response_body: Option<String>,
    pub error: Option<String>,
    #[serde(rename = "durationMs")]
    pub duration_ms: u64,
}

impl ClientResponseFrame {
    pub fn success(
        request_id: String,
        status_code: u16,
        response_body: String,
        duration_ms: u64,
    ) -> Self {
        Self {
            frame_type: "response".to_string(),
            request_id,
            status_code: Some(status_code),
            response_body: Some(truncate_chars(&response_body, MAX_RESPONSE_BODY_CHARS)),
            error: None,
            duration_ms,
        }
    }

    pub fn transport_error(request_id: String, error: String, duration_ms: u64) -> Self {
        Self {
            frame_type: "response".to_string(),
            request_id,
            status_code: None,
            response_body: None,
            error: Some(truncate_chars(&error, MAX_ERROR_CHARS)),
            duration_ms,
        }
    }
}

pub fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    input.chars().take(max_chars).collect()
}
