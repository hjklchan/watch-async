use crate::{
    AppState,
    protocol::{ClientFrame, ClientMessage, Role, ServerFrame, ServerMessage, VERSION, valid_id},
    room::{Membership, RoomHandle},
    state::ConnectionPermit,
};
use axum::extract::ws::{Message, WebSocket};
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use std::time::Duration;
use tokio::time::{Instant, MissedTickBehavior, interval_at, timeout};

pub async fn run(mut socket: WebSocket, state: AppState, _permit: ConnectionPermit) {
    let hello = timeout(
        Duration::from_secs(state.config().hello_timeout_secs),
        receive_hello(&mut socket),
    )
    .await;
    let frame = match hello {
        Ok(Ok(frame)) => frame,
        Ok(Err(error)) => {
            send_unbound(&mut socket, &state, error).await;
            return;
        }
        Err(_) => {
            send_unbound(
                &mut socket,
                &state,
                ServerFrame::error(
                    "hello_timeout",
                    "Authentication deadline exceeded",
                    false,
                    None,
                ),
            )
            .await;
            return;
        }
    };
    if frame.v != VERSION {
        send_unbound(
            &mut socket,
            &state,
            ServerFrame::error(
                "version_mismatch",
                "Unsupported protocol version",
                false,
                None,
            ),
        )
        .await;
        return;
    }
    let ClientMessage::Hello {
        room_code,
        host_token,
    } = frame.message
    else {
        unreachable!("hello checked")
    };
    let Some(room) = state.room(&room_code) else {
        send_unbound(
            &mut socket,
            &state,
            ServerFrame::error("room_not_found", "Room no longer exists", false, None),
        )
        .await;
        return;
    };
    let membership = match timeout(
        Duration::from_secs(state.config().hello_timeout_secs),
        room.join(host_token),
    )
    .await
    {
        Ok(Ok(membership)) => membership,
        Ok(Err(error)) => {
            send_unbound(&mut socket, &state, error).await;
            return;
        }
        Err(_) => {
            send_unbound(
                &mut socket,
                &state,
                ServerFrame::error("server_busy", "Room authentication timed out", true, None),
            )
            .await;
            return;
        }
    };
    let session_id = membership.id;
    let (writer, reader) = socket.split();
    serve_member(writer, reader, &state, &room, membership).await;
    room.leave(session_id).await;
}

async fn receive_hello(socket: &mut WebSocket) -> Result<ClientFrame, ServerFrame> {
    loop {
        match socket.recv().await {
            Some(Ok(Message::Text(text))) => {
                let frame: ClientFrame =
                    serde_json::from_str(&text).map_err(|_| invalid_message())?;
                if !matches!(frame.message, ClientMessage::Hello { .. }) {
                    return Err(ServerFrame::error(
                        "hello_required",
                        "First application frame must be hello",
                        false,
                        None,
                    ));
                }
                return Ok(frame);
            }
            Some(Ok(Message::Ping(bytes))) => {
                socket
                    .send(Message::Pong(bytes))
                    .await
                    .map_err(|_| invalid_message())?;
            }
            _ => return Err(invalid_message()),
        }
    }
}

async fn send_unbound(socket: &mut WebSocket, state: &AppState, frame: ServerFrame) {
    let _ = timeout(
        Duration::from_secs(state.config().write_timeout_secs),
        async {
            if let Ok(text) = serde_json::to_string(&frame) {
                let _ = socket.send(Message::Text(text.into())).await;
            }
            let _ = socket.send(Message::Close(None)).await;
        },
    )
    .await;
}
async fn write(
    writer: &mut SplitSink<WebSocket, Message>,
    state: &AppState,
    frame: &ServerFrame,
) -> bool {
    let Ok(text) = serde_json::to_string(frame) else {
        return false;
    };
    matches!(
        timeout(
            Duration::from_secs(state.config().write_timeout_secs),
            writer.send(Message::Text(text.into()))
        )
        .await,
        Ok(Ok(()))
    )
}
fn invalid_message() -> ServerFrame {
    ServerFrame::error(
        "invalid_message",
        "Expected a valid JSON protocol message",
        false,
        None,
    )
}

async fn serve_member(
    mut writer: SplitSink<WebSocket, Message>,
    mut reader: SplitStream<WebSocket>,
    state: &AppState,
    room: &RoomHandle,
    mut member: Membership,
) {
    let snapshot = member.updates.borrow_and_update().snapshot.clone();
    let welcome = ServerFrame::new(ServerMessage::Welcome {
        role: member.role,
        host_session_id: (member.role == Role::Host).then_some(member.id),
        snapshot,
    });
    if !write(&mut writer, state, &welcome).await {
        return;
    }
    let period = Duration::from_secs(state.config().heartbeat_interval_secs);
    let mut heartbeat = interval_at(Instant::now() + period, period);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut last_seen = Instant::now();
    let mut heartbeat_id = 0u64;
    let mut input_window = Instant::now();
    let mut input_count = 0u32;
    loop {
        // A terminal watch slot cannot be lost behind coalesced states or a full
        // acknowledgement queue. Check it before doing further work.
        let terminal = member.terminal.borrow_and_update().clone();
        if let Some(frame) = terminal {
            write(&mut writer, state, &frame).await;
            break;
        }
        tokio::select! {
            changed = member.terminal.changed() => {
                if changed.is_err() && member.terminal.borrow().is_none() { break; }
            }
            _ = tokio::time::sleep_until(last_seen + Duration::from_secs(state.config().connection_timeout_secs)) => {
                room.leave(member.id).await;
                write(&mut writer, state, &ServerFrame::error("connection_timeout", "Connection heartbeat timed out", true, None)).await;
                break;
            }
            _ = heartbeat.tick() => {
                heartbeat_id += 1;
                let frame = ServerFrame::new(ServerMessage::HeartbeatPing { id: format!("s:{heartbeat_id}") });
                if !write(&mut writer, state, &frame).await { break; }
            }
            incoming = reader.next() => {
                let Some(Ok(message)) = incoming else { break; };
                let received_ms = state.now_ms();
                if Instant::now().duration_since(input_window) >= Duration::from_secs(1) { input_window = Instant::now(); input_count = 0; }
                input_count += 1;
                if input_count > 120 {
                    write(&mut writer, state, &ServerFrame::error("rate_limited", "Connection message rate exceeded", true, None)).await;
                    break;
                }
                let frame: ClientFrame = match message {
                    Message::Text(text) => match serde_json::from_str(&text) {
                        Ok(frame) => frame,
                        Err(_) => { if !write(&mut writer, state, &invalid_message()).await { break; } continue; }
                    },
                    Message::Close(_) => break,
                    Message::Ping(bytes) => {
                        if !matches!(timeout(Duration::from_secs(state.config().write_timeout_secs), writer.send(Message::Pong(bytes))).await, Ok(Ok(()))) { break; }
                        continue;
                    }
                    Message::Pong(_) => continue,
                    Message::Binary(_) => { write(&mut writer, state, &invalid_message()).await; break; }
                };
                if frame.v != VERSION {
                    write(&mut writer, state, &ServerFrame::error("version_mismatch", "Unsupported protocol version", false, None)).await;
                    break;
                }
                last_seen = Instant::now();
                match frame.message {
                    ClientMessage::Hello { .. } => { write(&mut writer, state, &ServerFrame::error("already_authenticated", "Session is already authenticated", false, None)).await; break; }
                    ClientMessage::ClockPing { id, t0 } if valid_id(&id) && t0.is_finite() && t0 >= 0.0 => {
                        let pong = ServerFrame::new(ServerMessage::ClockPong { id, t0, t1: received_ms, t2: state.now_ms() });
                        if !write(&mut writer, state, &pong).await { break; }
                    }
                    ClientMessage::HeartbeatPing { id } if valid_id(&id) => {
                        if !write(&mut writer, state, &ServerFrame::new(ServerMessage::HeartbeatPong { id })).await { break; }
                    }
                    ClientMessage::HeartbeatPong { id } if valid_id(&id) => {}
                    command @ (ClientMessage::HostSet { .. } | ClientMessage::HostMedia { .. } | ClientMessage::HostClose { .. }) => {
                        if room.message(member.id, command).await.is_err() { break; }
                    }
                    _ => { if !write(&mut writer, state, &invalid_message()).await { break; } }
                }
            }
            control = member.control.recv() => {
                let Some(frame) = control else { continue; };
                if !write(&mut writer, state, &frame).await { break; }
            }
            changed = member.updates.changed() => {
                if changed.is_err() { continue; }
                let update = member.updates.borrow_and_update().clone();
                let frame = ServerFrame::new(ServerMessage::RoomState { snapshot: update.snapshot });
                if !write(&mut writer, state, &frame).await { break; }
                state.inner.metrics.record_send(update.committed_at.elapsed().as_micros().min(u64::MAX as u128) as u64);
            }
        }
    }
    room.leave(member.id).await;
    let _ = timeout(
        Duration::from_secs(state.config().write_timeout_secs),
        writer.send(Message::Close(None)),
    )
    .await;
    // Keep this module free of raw frame, room-code, token and client-IP logs.
}
