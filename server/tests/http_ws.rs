use axum::{
    Extension, Router,
    body::{Body, to_bytes},
    extract::ConnectInfo,
    http::{Request, StatusCode},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use tokio::{
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::timeout,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
use tower::ServiceExt;
use watch_sync_server::{
    AppState,
    config::Config,
    protocol::{CreateRoom, MediaId},
    router,
};

const ORIGIN: &str = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

#[tokio::test]
async fn invitation_link_serves_public_join_instructions() {
    let app = router(AppState::new(Config::default()).unwrap());
    let response = app
        .oneshot(Request::get("/join").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()["content-type"],
        "text/html; charset=utf-8"
    );
    let body = to_bytes(response.into_body(), 8192).await.unwrap();
    assert!(
        std::str::from_utf8(&body)
            .unwrap()
            .contains("房间码或邀请链接")
    );
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
struct Harness {
    state: AppState,
    address: SocketAddr,
    task: JoinHandle<()>,
}
impl Drop for Harness {
    fn drop(&mut self) {
        self.state.shutdown();
        self.task.abort();
    }
}
impl Harness {
    async fn new(config: Config) -> Self {
        let state = AppState::new(config).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let app = router(state.clone());
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        Self {
            state,
            address,
            task,
        }
    }
    fn app(&self) -> Router {
        router(self.state.clone()).layer(Extension(ConnectInfo(SocketAddr::from((
            [127, 0, 0, 1],
            1,
        )))))
    }
    fn create(&self) -> (String, String) {
        let result = self
            .state
            .create_room(
                CreateRoom {
                    media: MediaId {
                        site: "bilibili".into(),
                        bvid: "BV1xx411c7mD".into(),
                        part: 1,
                    },
                    position_sec: 10.0,
                },
                IpAddr::from([127, 0, 0, 1]),
            )
            .unwrap();
        (result.room_code, result.host_token)
    }
    async fn socket(&self) -> Socket {
        connect_async(format!("ws://{}/v1/ws", self.address))
            .await
            .unwrap()
            .0
    }
    async fn join(&self, code: &str, token: Option<&str>) -> (Socket, Value) {
        let mut socket = self.socket().await;
        let mut hello = json!({"v":1,"type":"hello","roomCode":code});
        if let Some(token) = token {
            hello["hostToken"] = token.into();
        }
        send(&mut socket, hello).await;
        let welcome = receive(&mut socket).await;
        (socket, welcome)
    }
}
async fn send(socket: &mut Socket, frame: Value) {
    socket
        .send(Message::Text(frame.to_string().into()))
        .await
        .unwrap();
}
async fn receive(socket: &mut Socket) -> Value {
    timeout(Duration::from_secs(5), async {
        loop {
            match socket.next().await.unwrap().unwrap() {
                Message::Text(text) => {
                    let frame: Value = serde_json::from_str(&text).unwrap();
                    if frame["type"] == "heartbeat.ping" {
                        send(
                            socket,
                            json!({"v":1,"type":"heartbeat.pong","id":frame["id"]}),
                        )
                        .await;
                        continue;
                    }
                    return frame;
                }
                Message::Ping(bytes) => {
                    socket.send(Message::Pong(bytes)).await.unwrap();
                }
                other => panic!("Unexpected socket frame: {other:?}"),
            }
        }
    })
    .await
    .unwrap()
}
async fn receive_type(socket: &mut Socket, expected: &str) -> Value {
    for _ in 0..20 {
        let frame = receive(socket).await;
        if frame["type"] == expected {
            return frame;
        }
    }
    panic!("Expected frame type {expected}")
}
fn config() -> Config {
    Config {
        allowed_origins: vec![ORIGIN.into()],
        ..Config::default()
    }
}

#[tokio::test]
async fn http_creates_paused_rooms_and_applies_origin_and_input_limits() {
    let harness = Harness::new(config()).await;
    let body = json!({"media":{"site":"bilibili","bvid":"BV1xx411c7mD","part":1},"positionSec":0});
    let response = harness
        .app()
        .oneshot(
            Request::post("/v1/rooms")
                .header("content-type", "application/json")
                .header("origin", ORIGIN)
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.headers()["cache-control"], "no-store");
    let created: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap();
    let member = harness
        .state
        .room(created["roomCode"].as_str().unwrap())
        .unwrap()
        .join(None)
        .await
        .unwrap();
    assert!(!member.updates.borrow().snapshot.host_online);
    let response = harness
        .app()
        .oneshot(
            Request::post("/v1/rooms")
                .header("origin", "https://evil.example")
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = harness
        .app()
        .oneshot(
            Request::post("/v1/rooms")
                .header("content-type", "application/json")
                .body(Body::from("x".repeat(9000)))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let response = harness
        .app()
        .oneshot(Request::get("/healthz").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let response = harness
        .app()
        .oneshot(Request::get("/metrics").body(Body::empty()).unwrap())
        .await
        .unwrap();
    let metrics =
        String::from_utf8(to_bytes(response.into_body(), 8192).await.unwrap().to_vec()).unwrap();
    assert!(metrics.contains("watch_sync_active_rooms 1"));
    assert!(!metrics.contains(created["roomCode"].as_str().unwrap()));
}

#[tokio::test]
async fn real_websockets_authenticate_broadcast_and_deliver_close_result() {
    let harness = Harness::new(config()).await;
    let (code, token) = harness.create();
    let (mut host, welcome) = harness.join(&code, Some(&token)).await;
    assert_eq!(welcome["type"], "welcome");
    assert_eq!(welcome["role"], "host");
    let (mut viewer, welcome) = harness.join(&code, None).await;
    assert_eq!(welcome["role"], "viewer");
    assert!(welcome.get("hostSessionId").is_none());
    send(
        &mut viewer,
        json!({"v":1,"type":"host.close","cmdId":"forbidden"}),
    )
    .await;
    assert_eq!(
        receive_type(&mut viewer, "error").await["code"],
        "forbidden"
    );
    send(
        &mut host,
        json!({"v":1,"type":"clock.ping","id":"c1","t0":1234}),
    )
    .await;
    let pong = receive_type(&mut host, "clock.pong").await;
    assert_eq!(pong["t0"], 1234.0);
    assert!(pong["t2"].as_u64().unwrap() >= pong["t1"].as_u64().unwrap());
    send(&mut host, json!({"v":1,"type":"host.set","cmdId":"seek","mediaEpoch":1,"mode":"paused","positionSec":42,"rate":1.5,"sampledServerMs":harness.state.now_ms(),"cause":"seek"})).await;
    let ack = receive_type(&mut host, "command.result").await;
    let state = receive_type(&mut viewer, "room.state").await;
    assert_eq!(state["positionSec"], 42.0);
    assert_eq!(state["rev"], ack["rev"]);
    send(
        &mut host,
        json!({"v":1,"type":"host.close","cmdId":"close"}),
    )
    .await;
    let closed = receive_type(&mut host, "room.closed").await;
    assert_eq!(closed["cmdId"], "close");
    assert_eq!(
        receive_type(&mut viewer, "room.closed").await["reason"],
        "host_closed"
    );
    assert_eq!(harness.state.room_count(), 0);
}

#[tokio::test]
async fn bad_credentials_versions_and_first_frames_return_distinct_errors() {
    let harness = Harness::new(config()).await;
    let (code, _) = harness.create();
    let (_, error) = harness.join(&code, Some("invalid")).await;
    assert_eq!(error["code"], "invalid_host_token");
    let (_, error) = harness.join("ABCDEFGHIJKLMNOP", None).await;
    assert_eq!(error["code"], "room_not_found");
    let mut socket = harness.socket().await;
    send(&mut socket, json!({"v":2,"type":"hello","roomCode":code})).await;
    assert_eq!(receive(&mut socket).await["code"], "version_mismatch");
    let mut socket = harness.socket().await;
    send(&mut socket, json!({"v":1,"type":"host.close","cmdId":"x"})).await;
    assert_eq!(receive(&mut socket).await["code"], "hello_required");
    let mut socket = harness.socket().await;
    socket
        .send(Message::Text("invalid json".into()))
        .await
        .unwrap();
    assert_eq!(receive(&mut socket).await["code"], "invalid_message");
}

#[tokio::test]
async fn websocket_origin_and_credential_urls_are_rejected_before_upgrade() {
    let harness = Harness::new(config()).await;
    let mut request = format!("ws://{}/v1/ws", harness.address)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("origin", "https://evil.example".parse().unwrap());
    let result = connect_async(request).await;
    assert!(
        matches!(result, Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status() == StatusCode::FORBIDDEN)
    );
    let result = connect_async(format!(
        "ws://{}/v1/ws?hostToken=not-a-real-secret",
        harness.address
    ))
    .await;
    assert!(
        matches!(result, Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status() == StatusCode::BAD_REQUEST)
    );
    let mut request = format!("ws://{}/v1/ws", harness.address)
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("origin", ORIGIN.parse().unwrap());
    assert!(connect_async(request).await.is_ok());
}

#[tokio::test]
async fn unauthenticated_connections_expire() {
    let harness = Harness::new(Config {
        hello_timeout_secs: 1,
        ..config()
    })
    .await;
    let mut socket = harness.socket().await;
    assert_eq!(receive(&mut socket).await["code"], "hello_timeout");
}

#[tokio::test]
async fn missing_heartbeats_freeze_the_host_while_active_viewers_remain_connected() {
    let harness = Harness::new(Config {
        heartbeat_interval_secs: 1,
        connection_timeout_secs: 3,
        ..config()
    })
    .await;
    let (code, token) = harness.create();
    let (mut host, _) = harness.join(&code, Some(&token)).await;
    let (mut viewer, _) = harness.join(&code, None).await;
    send(&mut host, json!({"v":1,"type":"host.set","cmdId":"play","mediaEpoch":1,"mode":"playing","positionSec":10,"rate":1,"sampledServerMs":harness.state.now_ms(),"cause":"play"})).await;
    receive_type(&mut host, "command.result").await;
    loop {
        let frame = receive_type(&mut viewer, "room.state").await;
        if frame["hostOnline"] == false {
            assert_eq!(frame["mode"], "paused");
            assert!(frame["positionSec"].as_f64().unwrap() >= 12.5);
            break;
        }
    }
    // receive() answers application heartbeats, so the viewer remains usable.
    send(
        &mut viewer,
        json!({"v":1,"type":"clock.ping","id":"alive","t0":0}),
    )
    .await;
    assert_eq!(receive_type(&mut viewer, "clock.pong").await["id"], "alive");
}

#[tokio::test]
async fn forwarded_ips_are_used_only_for_explicitly_trusted_proxy_peers() {
    let body = json!({"media":{"site":"bilibili","bvid":"BV1xx411c7mD","part":1},"positionSec":0})
        .to_string();
    let harness = Harness::new(Config {
        creates_per_ip_per_minute: 1,
        ..config()
    })
    .await;
    for (ip, expected) in [
        ("192.0.2.1", StatusCode::CREATED),
        ("192.0.2.2", StatusCode::TOO_MANY_REQUESTS),
    ] {
        let response = harness
            .app()
            .oneshot(
                Request::post("/v1/rooms")
                    .header("content-type", "application/json")
                    .header("x-forwarded-for", ip)
                    .body(Body::from(body.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), expected);
    }
    let harness = Harness::new(Config {
        creates_per_ip_per_minute: 1,
        trusted_proxy_ips: vec![IpAddr::from([127, 0, 0, 1])],
        ..config()
    })
    .await;
    for ip in ["192.0.2.1", "192.0.2.2"] {
        let response = harness
            .app()
            .oneshot(
                Request::post("/v1/rooms")
                    .header("content-type", "application/json")
                    .header("x-forwarded-for", ip)
                    .body(Body::from(body.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
    }
    let response = harness
        .app()
        .oneshot(
            Request::post("/v1/rooms")
                .header("content-type", "application/json")
                .header("x-forwarded-for", "192.0.2.1, 192.0.2.2")
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn shutdown_waits_for_terminal_delivery_and_releases_connections() {
    let harness = Harness::new(config()).await;
    let (code, _) = harness.create();
    let (mut viewer, _) = harness.join(&code, None).await;
    let state = harness.state.clone();
    let shutdown = tokio::spawn(async move { state.shutdown_and_wait().await });
    let frame = receive_type(&mut viewer, "room.closed").await;
    assert_eq!(frame["reason"], "server_shutdown");
    assert!(shutdown.await.unwrap());
    assert_eq!(harness.state.room_count(), 0);
}
