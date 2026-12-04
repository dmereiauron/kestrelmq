use crate::config::ResolvedListenConfig;
use crate::forwarder::{LocalForwarder, DEFAULT_LOCAL_FORWARD_TIMEOUT};
use crate::protocol::{ClientResponseFrame, ServerFrame};
use futures_util::{SinkExt, StreamExt};
use http::HeaderValue;
use std::sync::Once;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::{Error as WsError, Message};

pub const DEFAULT_HEARTBEAT_INTERVAL: Duration = Duration::from_millis(15_000);
pub const DEFAULT_READ_TIMEOUT: Duration = Duration::from_millis(45_000);
pub const DEFAULT_BACKOFF_BASE: Duration = Duration::from_millis(500);
pub const DEFAULT_BACKOFF_MAX: Duration = Duration::from_millis(30_000);

const CLOSE_CODE_UNAUTHORIZED: u16 = 4_001;
const CLOSE_CODE_WORKSPACE_SUSPENDED: u16 = 4_002;

static INSTALL_RUSTLS_PROVIDER: Once = Once::new();

pub fn ensure_rustls_provider() {
    INSTALL_RUSTLS_PROVIDER.call_once(|| {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

#[derive(Clone, Debug)]
pub struct TunnelClientOptions {
    pub heartbeat_interval: Duration,
    pub read_timeout: Duration,
    pub local_forward_timeout: Duration,
    pub backoff_base: Duration,
    pub backoff_max: Duration,
}

impl Default for TunnelClientOptions {
    fn default() -> Self {
        Self {
            heartbeat_interval: DEFAULT_HEARTBEAT_INTERVAL,
            read_timeout: DEFAULT_READ_TIMEOUT,
            local_forward_timeout: DEFAULT_LOCAL_FORWARD_TIMEOUT,
            backoff_base: DEFAULT_BACKOFF_BASE,
            backoff_max: DEFAULT_BACKOFF_MAX,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum TunnelFatalError {
    Unauthorized(String),
    WorkspaceSuspended(String),
    Configuration(String),
}

impl std::fmt::Display for TunnelFatalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unauthorized(msg) => write!(f, "Authentication failed (401): {msg}"),
            Self::WorkspaceSuspended(msg) => write!(f, "Workspace suspended (402): {msg}"),
            Self::Configuration(msg) => write!(f, "Configuration error: {msg}"),
        }
    }
}

enum SessionOutcome {
    GracefulShutdown,
    Reconnect { reset_backoff: bool, reason: String },
    Fatal(TunnelFatalError),
}

pub fn compute_backoff_delay(attempt: u32, base: Duration, max: Duration) -> Duration {
    let shift = attempt.min(16);
    let factor = 1_u128 << shift;
    let raw_ms = (base.as_millis().saturating_mul(factor)).min(max.as_millis());
    // Apply ±20% jitter (0.80 ..= 1.20)
    let jitter_bps = fastrand::u64(800..=1_200) as u128;
    let jittered_ms = (raw_ms.saturating_mul(jitter_bps) / 1_000).max(1);
    Duration::from_millis(jittered_ms as u64)
}

pub async fn run_tunnel_loop(
    config: ResolvedListenConfig,
    options: TunnelClientOptions,
    mut shutdown_rx: watch::Receiver<bool>,
    log_tx: Option<mpsc::UnboundedSender<String>>,
) -> Result<(), TunnelFatalError> {
    ensure_rustls_provider();

    let forwarder = LocalForwarder::new(config.forward_url.clone(), options.local_forward_timeout)
        .map_err(TunnelFatalError::Configuration)?;

    let mut reconnect_attempt: u32 = 0;

    loop {
        if *shutdown_rx.borrow() {
            return Ok(());
        }

        match run_single_session(&config, &options, &forwarder, &mut shutdown_rx, &log_tx).await {
            SessionOutcome::GracefulShutdown => return Ok(()),
            SessionOutcome::Fatal(err) => return Err(err),
            SessionOutcome::Reconnect {
                reset_backoff,
                reason,
            } => {
                if reset_backoff {
                    reconnect_attempt = 0;
                }
                let delay = compute_backoff_delay(
                    reconnect_attempt,
                    options.backoff_base,
                    options.backoff_max,
                );
                reconnect_attempt = reconnect_attempt.saturating_add(1);

                emit_line(
                    &log_tx,
                    format!(
                        "Disconnected ({reason}) · reconnecting in {}ms...",
                        delay.as_millis()
                    ),
                );

                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    changed = shutdown_rx.changed() => {
                        if changed.is_err() || *shutdown_rx.borrow() {
                            return Ok(());
                        }
                    }
                }
            }
        }
    }
}

async fn run_single_session(
    config: &ResolvedListenConfig,
    options: &TunnelClientOptions,
    forwarder: &LocalForwarder,
    shutdown_rx: &mut watch::Receiver<bool>,
    log_tx: &Option<mpsc::UnboundedSender<String>>,
) -> SessionOutcome {
    let mut request = match config.ws_tunnel_url.as_str().into_client_request() {
        Ok(req) => req,
        Err(err) => {
            return SessionOutcome::Fatal(TunnelFatalError::Configuration(format!(
                "Invalid WebSocket request URL: {err}"
            )));
        }
    };

    let auth_header = match HeaderValue::from_str(&format!("Bearer {}", config.api_key())) {
        Ok(val) => val,
        Err(_) => {
            return SessionOutcome::Fatal(TunnelFatalError::Configuration(
                "API key contains invalid HTTP header characters".to_string(),
            ));
        }
    };
    let user_agent = HeaderValue::from_static(concat!("kestrelmq-cli/", env!("CARGO_PKG_VERSION")));

    request.headers_mut().insert("Authorization", auth_header);
    request.headers_mut().insert("User-Agent", user_agent);

    let connect_result = tokio::select! {
        res = connect_async(request) => res,
        changed = shutdown_rx.changed() => {
            if changed.is_err() || *shutdown_rx.borrow() {
                return SessionOutcome::GracefulShutdown;
            }
            return SessionOutcome::Reconnect {
                reset_backoff: false,
                reason: "interrupted".to_string(),
            };
        }
    };

    let (ws_stream, _) = match connect_result {
        Ok(pair) => pair,
        Err(WsError::Http(response)) => {
            let status = response.status().as_u16();
            let detail = extract_problem_detail(response.body().as_deref());
            if status == 401 {
                return SessionOutcome::Fatal(TunnelFatalError::Unauthorized(detail));
            }
            if status == 402 {
                return SessionOutcome::Fatal(TunnelFatalError::WorkspaceSuspended(detail));
            }
            return SessionOutcome::Reconnect {
                reset_backoff: false,
                reason: format!("HTTP {status}: {detail}"),
            };
        }
        Err(err) => {
            return SessionOutcome::Reconnect {
                reset_backoff: false,
                reason: err.to_string(),
            };
        }
    };

    let (mut ws_sink, mut ws_source) = ws_stream.split();
    let (resp_tx, mut resp_rx) = mpsc::unbounded_channel::<ClientResponseFrame>();

    let mut heartbeat_ticker = tokio::time::interval(options.heartbeat_interval);
    heartbeat_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Consume the immediate first tick so we wait one full interval before sending the first Ping.
    heartbeat_ticker.tick().await;

    let mut last_inbound_activity = Instant::now();
    let mut established = false;

    loop {
        let deadline = last_inbound_activity + options.read_timeout;

        tokio::select! {
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    let close_frame = CloseFrame {
                        code: CloseCode::Normal,
                        reason: "CLI shutting down".into(),
                    };
                    let _ = ws_sink.send(Message::Close(Some(close_frame))).await;
                    let _ = ws_sink.close().await;
                    return SessionOutcome::GracefulShutdown;
                }
            }
            _ = tokio::time::sleep_until(deadline) => {
                let _ = ws_sink.close().await;
                return SessionOutcome::Reconnect {
                    reset_backoff: established,
                    reason: "heartbeat read timeout".to_string(),
                };
            }
            _ = heartbeat_ticker.tick() => {
                if let Err(err) = ws_sink.send(Message::Ping(Vec::new().into())).await {
                    return SessionOutcome::Reconnect {
                        reset_backoff: established,
                        reason: format!("ping send failed: {err}"),
                    };
                }
            }
            Some(outbound_response) = resp_rx.recv() => {
                if let Ok(serialized) = serde_json::to_string(&outbound_response) {
                    if let Err(err) = ws_sink.send(Message::Text(serialized.into())).await {
                        return SessionOutcome::Reconnect {
                            reset_backoff: established,
                            reason: format!("response send failed: {err}"),
                        };
                    }
                }
            }
            inbound = ws_source.next() => {
                match inbound {
                    Some(Ok(Message::Text(text))) => {
                        last_inbound_activity = Instant::now();
                        match serde_json::from_str::<ServerFrame>(&text) {
                            Ok(ServerFrame::Connected(info)) => {
                                established = true;
                                emit_line(
                                    log_tx,
                                    format!(
                                        "Connected · workspace {} -> {}",
                                        info.workspace_id,
                                        config.forward_url
                                    ),
                                );
                            }
                            Ok(ServerFrame::Event(event)) => {
                                let forwarder_clone = forwarder.clone();
                                let tx = resp_tx.clone();
                                let log_clone = log_tx.clone();
                                tokio::spawn(async move {
                                    let outcome = forwarder_clone.forward(*event).await;
                                    emit_line(&log_clone, outcome.log_line);
                                    let _ = tx.send(outcome.response_frame);
                                });
                            }
                            Err(_) => {
                                // Ignore unrecognized frame variants for forward compatibility.
                            }
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        last_inbound_activity = Instant::now();
                        if let Err(err) = ws_sink.send(Message::Pong(payload)).await {
                            return SessionOutcome::Reconnect {
                                reset_backoff: established,
                                reason: format!("pong send failed: {err}"),
                            };
                        }
                    }
                    Some(Ok(Message::Pong(_))) => {
                        last_inbound_activity = Instant::now();
                    }
                    Some(Ok(Message::Close(frame_opt))) => {
                        if let Some(frame) = frame_opt {
                            let code: u16 = frame.code.into();
                            let reason = if frame.reason.is_empty() {
                                "session closed by server".to_string()
                            } else {
                                frame.reason.to_string()
                            };
                            if code == CLOSE_CODE_UNAUTHORIZED {
                                return SessionOutcome::Fatal(TunnelFatalError::Unauthorized(reason));
                            }
                            if code == CLOSE_CODE_WORKSPACE_SUSPENDED {
                                return SessionOutcome::Fatal(TunnelFatalError::WorkspaceSuspended(reason));
                            }
                            return SessionOutcome::Reconnect {
                                reset_backoff: established,
                                reason: format!("server closed ({code}: {reason})"),
                            };
                        }
                        return SessionOutcome::Reconnect {
                            reset_backoff: established,
                            reason: "server closed connection".to_string(),
                        };
                    }
                    Some(Ok(Message::Binary(_) | Message::Frame(_))) => {
                        last_inbound_activity = Instant::now();
                    }
                    Some(Err(err)) => {
                        return SessionOutcome::Reconnect {
                            reset_backoff: established,
                            reason: err.to_string(),
                        };
                    }
                    None => {
                        return SessionOutcome::Reconnect {
                            reset_backoff: established,
                            reason: "connection closed".to_string(),
                        };
                    }
                }
            }
        }
    }
}

fn emit_line(log_tx: &Option<mpsc::UnboundedSender<String>>, line: String) {
    println!("{line}");
    if let Some(tx) = log_tx {
        let _ = tx.send(line);
    }
}

fn extract_problem_detail(raw_body: Option<&[u8]>) -> String {
    let Some(bytes) = raw_body else {
        return "request rejected".to_string();
    };
    if let Ok(json) = serde_json::from_slice::<serde_json::Value>(bytes) {
        if let Some(detail) = json.get("detail").and_then(serde_json::Value::as_str) {
            return detail.to_string();
        }
        if let Some(message) = json.get("message").and_then(serde_json::Value::as_str) {
            return message.to_string();
        }
    }
    let fallback = String::from_utf8_lossy(bytes).trim().to_string();
    if fallback.is_empty() {
        "request rejected".to_string()
    } else {
        fallback
    }
}
