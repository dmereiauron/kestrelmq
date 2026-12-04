use futures_util::{SinkExt, StreamExt};
use kestrelmq_cli::config::{ListenArgs, ResolvedListenConfig};
use kestrelmq_cli::tunnel::{run_tunnel_loop, TunnelClientOptions, TunnelFatalError};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message;

const API_KEY: &str = "kmq_live_integration_test_key";

#[derive(Clone, Debug)]
struct CapturedRequest {
    head: String,
    body: Vec<u8>,
}

/// Minimal local HTTP sink: records the raw request and answers with the given status/body.
async fn start_http_sink(
    status_line: &'static str,
    body: &'static str,
) -> (u16, Arc<Mutex<Vec<CapturedRequest>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let captured: Arc<Mutex<Vec<CapturedRequest>>> = Arc::new(Mutex::new(Vec::new()));
    let store = captured.clone();

    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let store = store.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = stream.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..pos]).to_string();
                        let content_length = head
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        let body_start = pos + 4;
                        while buf.len() < body_start + content_length {
                            let n = stream.read(&mut chunk).await.unwrap_or(0);
                            if n == 0 {
                                break;
                            }
                            buf.extend_from_slice(&chunk[..n]);
                        }
                        let req_body = buf[body_start..].to_vec();
                        store.lock().unwrap().push(CapturedRequest {
                            head,
                            body: req_body,
                        });
                        let response = format!(
                            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(response.as_bytes()).await;
                        let _ = stream.shutdown().await;
                        break;
                    }
                }
            });
        }
    });

    (port, captured)
}

fn make_config(ws_port: u16, forward_port: u16) -> ResolvedListenConfig {
    let args = ListenArgs {
        forward: format!("http://127.0.0.1:{forward_port}/webhooks"),
        api_key: Some(API_KEY.to_string()),
        url: format!("http://127.0.0.1:{ws_port}"),
    };
    ResolvedListenConfig::from_args(&args).unwrap()
}

fn fast_options() -> TunnelClientOptions {
    TunnelClientOptions {
        heartbeat_interval: Duration::from_millis(200),
        read_timeout: Duration::from_secs(5),
        local_forward_timeout: Duration::from_secs(2),
        backoff_base: Duration::from_millis(20),
        backoff_max: Duration::from_millis(100),
    }
}

#[tokio::test]
async fn forwards_raw_bytes_and_headers_and_returns_response_frame() {
    let (sink_port, captured) = start_http_sink("200 OK", "{\"ok\":true}").await;
    let gateway = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = gateway.local_addr().unwrap().port();

    let raw_body = "{ \"orderId\":\"ord_1\",  \"spaced\" : true }";
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Value>();

    tokio::spawn(async move {
        let (stream, _) = gateway.accept().await.unwrap();
        let mut ws =
            tokio_tungstenite::accept_hdr_async(stream, |req: &http::Request<()>, resp| {
                let auth = req
                    .headers()
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                assert_eq!(auth, format!("Bearer {API_KEY}"));
                let ua = req
                    .headers()
                    .get("user-agent")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                assert!(ua.starts_with("kestrelmq-cli/"));
                Ok(resp)
            })
            .await
            .unwrap();

        ws.send(Message::Text(
            json!({"type":"connected","sessionId":"s1","workspaceId":"w1","heartbeatIntervalMs":15000}).to_string().into(),
        ))
        .await
        .unwrap();

        ws.send(Message::Text(
            json!({
                "type": "event",
                "requestId": "11111111-1111-4111-8111-111111111111",
                "deliveryId": "22222222-2222-4222-8222-222222222222",
                "eventId": "33333333-3333-4333-8333-333333333333",
                "eventName": "order.created",
                "direction": "OUTBOUND",
                "method": "POST",
                "headers": {
                    "content-type": "application/json",
                    "x-kestrelmq-signature": "v1=abc",
                    "host": "tunnel.kestrelmq.local",
                    "content-length": "999"
                },
                "rawBody": "{ \"orderId\":\"ord_1\",  \"spaced\" : true }"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Text(text) = msg {
                let _ = frame_tx.send(serde_json::from_str(&text).unwrap());
                break;
            }
        }
        let _ = ws.close(None).await;
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let config = make_config(ws_port, sink_port);
    let handle = tokio::spawn(run_tunnel_loop(config, fast_options(), shutdown_rx, None));

    let frame = tokio::time::timeout(Duration::from_secs(10), frame_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(frame["type"], "response");
    assert_eq!(frame["requestId"], "11111111-1111-4111-8111-111111111111");
    assert_eq!(frame["statusCode"], 200);
    assert_eq!(frame["responseBody"], "{\"ok\":true}");
    assert!(frame["error"].is_null());

    let requests = captured.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    let head = requests[0].head.to_ascii_lowercase();
    assert!(head.starts_with("post /webhooks"));
    assert!(head.contains("x-kestrelmq-signature: v1=abc"));
    assert!(!head.contains("tunnel.kestrelmq.local"));
    assert_eq!(
        String::from_utf8(requests[0].body.clone()).unwrap(),
        raw_body
    );

    shutdown_tx.send(true).unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .unwrap()
        .unwrap();
    assert!(result.is_ok());
}

#[tokio::test]
async fn reports_null_status_when_local_target_refuses_connection() {
    // Reserve then free a port so nothing listens on it.
    let tmp = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = tmp.local_addr().unwrap().port();
    drop(tmp);

    let gateway = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = gateway.local_addr().unwrap().port();
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Value>();

    tokio::spawn(async move {
        let (stream, _) = gateway.accept().await.unwrap();
        let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
        ws.send(Message::Text(
            json!({
                "type": "event",
                "requestId": "44444444-4444-4444-8444-444444444444",
                "deliveryId": "22222222-2222-4222-8222-222222222222",
                "eventId": "33333333-3333-4333-8333-333333333333",
                "eventName": "order.failed",
                "direction": "OUTBOUND",
                "method": "POST",
                "headers": {},
                "rawBody": "{}"
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Text(text) = msg {
                let _ = frame_tx.send(serde_json::from_str(&text).unwrap());
                break;
            }
        }
        let _ = ws.close(None).await;
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = tokio::spawn(run_tunnel_loop(
        make_config(ws_port, dead_port),
        fast_options(),
        shutdown_rx,
        None,
    ));

    let frame = tokio::time::timeout(Duration::from_secs(10), frame_rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(frame["statusCode"].is_null());
    assert!(!frame["error"].as_str().unwrap().is_empty());

    shutdown_tx.send(true).unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn exits_immediately_on_401_and_402_handshake_rejections() {
    for (status, expect_unauthorized) in [(401u16, true), (402u16, false)] {
        let gateway = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ws_port = gateway.local_addr().unwrap().port();
        let accepts = Arc::new(Mutex::new(0u32));
        let counter = accepts.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = gateway.accept().await else {
                    break;
                };
                *counter.lock().unwrap() += 1;
                let mut buf = [0u8; 2048];
                let _ = stream.read(&mut buf).await;
                let body = "{\"detail\":\"rejected for test\"}";
                let reason = if status == 401 {
                    "Unauthorized"
                } else {
                    "Payment Required"
                };
                let resp = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/problem+json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        let (_tx, shutdown_rx) = watch::channel(false);
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            run_tunnel_loop(make_config(ws_port, 1), fast_options(), shutdown_rx, None),
        )
        .await
        .expect("must exit without retrying");

        match result {
            Err(TunnelFatalError::Unauthorized(msg)) => {
                assert!(expect_unauthorized);
                assert!(msg.contains("rejected for test"));
            }
            Err(TunnelFatalError::WorkspaceSuspended(msg)) => {
                assert!(!expect_unauthorized);
                assert!(msg.contains("rejected for test"));
            }
            other => panic!("unexpected result: {other:?}"),
        }
        assert_eq!(
            *accepts.lock().unwrap(),
            1,
            "must not reconnect after {status}"
        );
    }
}

#[tokio::test]
async fn reconnects_with_backoff_after_transient_disconnect() {
    let gateway = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ws_port = gateway.local_addr().unwrap().port();
    let sessions = Arc::new(Mutex::new(0u32));
    let counter = sessions.clone();

    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = gateway.accept().await else {
                break;
            };
            let counter = counter.clone();
            tokio::spawn(async move {
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                *counter.lock().unwrap() += 1;
                let _ = ws
                    .send(Message::Text(
                        json!({"type":"connected","sessionId":"s","workspaceId":"w","heartbeatIntervalMs":15000}).to_string().into(),
                    ))
                    .await;
                // Drop abruptly to simulate a network failure.
                drop(ws);
            });
        }
    });

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handle = tokio::spawn(run_tunnel_loop(
        make_config(ws_port, 1),
        fast_options(),
        shutdown_rx,
        None,
    ));

    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if *sessions.lock().unwrap() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("client must reconnect");

    shutdown_tx.send(true).unwrap();
    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .unwrap()
        .unwrap();
    assert!(result.is_ok());
}
