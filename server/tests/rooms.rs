use std::{net::IpAddr, time::Duration};
use watch_sync_server::{
    AppState,
    config::Config,
    protocol::{
        Cause, ClientMessage, CloseReason, CreateRoom, HostCause, MediaId, Mode, Role, ServerFrame,
        ServerMessage, Snapshot,
    },
    room::{Membership, RoomHandle},
};

fn media(part: u32) -> MediaId {
    MediaId {
        site: "bilibili".into(),
        bvid: "BV1xx411c7mD".into(),
        part,
    }
}
fn state() -> AppState {
    AppState::new(Config::default()).unwrap()
}
fn create(state: &AppState) -> (RoomHandle, String) {
    let result = state
        .create_room(
            CreateRoom {
                media: media(1),
                position_sec: 10.0,
            },
            IpAddr::from([127, 0, 0, 1]),
        )
        .unwrap();
    (state.room(&result.room_code).unwrap(), result.host_token)
}
fn set(id: &str, epoch: u64, position: f64) -> ClientMessage {
    ClientMessage::HostSet {
        cmd_id: id.into(),
        media_epoch: epoch,
        mode: Mode::Playing,
        position_sec: position,
        rate: 1.5,
        sampled_server_ms: 0.0,
        cause: HostCause::Seek,
    }
}
async fn submit(room: &RoomHandle, member: &mut Membership, message: ClientMessage) -> ServerFrame {
    room.message(member.id, message).await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), member.control.recv())
        .await
        .unwrap()
        .unwrap()
}
fn code(frame: &ServerFrame) -> &str {
    match &frame.message {
        ServerMessage::Error { code, .. } => code,
        _ => panic!("Expected protocol error"),
    }
}
fn snapshot(member: &Membership) -> Snapshot {
    member.updates.borrow().snapshot.clone()
}
async fn settle() {
    for _ in 0..3 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test(start_paused = true)]
async fn viewer_cannot_control_any_room_and_rooms_are_isolated() {
    let state = state();
    let (a, token_a) = create(&state);
    let (b, token_b) = create(&state);
    let mut host_a = a.join(Some(token_a)).await.unwrap();
    let host_b = b.join(Some(token_b)).await.unwrap();
    let mut viewer = a.join(None).await.unwrap();
    assert_eq!(viewer.role, Role::Viewer);
    let a_before = snapshot(&viewer);
    let b_before = snapshot(&host_b);
    for message in [
        set("unauthorized-set", 1, 100.0),
        ClientMessage::HostMedia {
            cmd_id: "unauthorized-media".into(),
            media_epoch: 1,
            media: media(2),
            position_sec: 0.0,
        },
        ClientMessage::HostClose {
            cmd_id: "unauthorized-close".into(),
        },
    ] {
        assert_eq!(code(&submit(&a, &mut viewer, message).await), "forbidden");
    }
    assert_eq!(snapshot(&viewer), a_before);
    assert_eq!(snapshot(&host_b), b_before);
    submit(&a, &mut host_a, set("host", 1, 100.0)).await;
    assert_eq!(snapshot(&viewer).position_sec, 100.0);
    assert_eq!(snapshot(&host_b), b_before);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn duplicate_ids_are_idempotent_and_cannot_change_payload() {
    let state = state();
    let (room, token) = create(&state);
    let mut host = room.join(Some(token)).await.unwrap();
    let first = submit(&room, &mut host, set("same", 1, 50.0)).await;
    let rev = snapshot(&host).rev;
    assert_eq!(submit(&room, &mut host, set("same", 1, 50.0)).await, first);
    assert_eq!(snapshot(&host).rev, rev);
    assert_eq!(
        code(&submit(&room, &mut host, set("same", 1, 60.0)).await),
        "cmd_id_conflict"
    );
    assert_eq!(snapshot(&host).position_sec, 50.0);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn switching_media_invalidates_old_commands_and_preserves_rate() {
    let state = state();
    let (room, token) = create(&state);
    let mut host = room.join(Some(token)).await.unwrap();
    submit(&room, &mut host, set("play", 1, 30.0)).await;
    submit(
        &room,
        &mut host,
        ClientMessage::HostMedia {
            cmd_id: "part".into(),
            media_epoch: 1,
            media: media(2),
            position_sec: 0.0,
        },
    )
    .await;
    let current = snapshot(&host);
    assert_eq!(
        (
            current.media_epoch,
            current.media.part,
            current.mode,
            current.rate
        ),
        (2, 2, Mode::Paused, 1.5)
    );
    assert_eq!(
        code(&submit(&room, &mut host, set("old", 1, 999.0)).await),
        "stale_media"
    );
    assert_eq!(snapshot(&host), current);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn host_takeover_revokes_old_writes_and_ignores_late_disconnects() {
    let state = state();
    let (room, token) = create(&state);
    let mut old = room.join(Some(token.clone())).await.unwrap();
    submit(&room, &mut old, set("play", 1, 20.0)).await;
    tokio::time::advance(Duration::from_secs(2)).await;
    let mut new = room.join(Some(token)).await.unwrap();
    assert_eq!(
        code(old.terminal.borrow().as_ref().unwrap()),
        "session_replaced"
    );
    assert_eq!(snapshot(&new).position_sec, 23.0);
    assert_eq!(snapshot(&new).mode, Mode::Paused);
    let before = snapshot(&new);
    room.message(old.id, set("late", 1, 999.0)).await.unwrap();
    room.leave(old.id).await;
    settle().await;
    assert_eq!(snapshot(&new), before);
    assert!(snapshot(&new).host_online);
    // A new session's ID cache is independent of the replaced session's cache.
    submit(&room, &mut new, set("play", 1, 24.0)).await;
    assert_eq!(snapshot(&new).position_sec, 24.0);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn disconnect_freezes_at_detection_and_reconnect_requires_explicit_resume() {
    let state = state();
    let (room, token) = create(&state);
    let mut host = room.join(Some(token.clone())).await.unwrap();
    let viewer = room.join(None).await.unwrap();
    submit(&room, &mut host, set("play", 1, 10.0)).await;
    tokio::time::advance(Duration::from_secs(4)).await;
    room.leave(host.id).await;
    settle().await;
    let frozen = snapshot(&viewer);
    assert_eq!(frozen.position_sec, 16.0);
    assert_eq!(frozen.mode, Mode::Paused);
    assert!(!frozen.host_online);
    tokio::time::advance(Duration::from_secs(60)).await;
    let restored = room.join(Some(token)).await.unwrap();
    assert_eq!(snapshot(&restored).position_sec, 16.0);
    assert_eq!(snapshot(&restored).mode, Mode::Paused);
    assert!(snapshot(&restored).host_online);
    tokio::time::advance(Duration::from_secs(121)).await;
    settle().await;
    assert_eq!(state.room_count(), 1);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn host_grace_expiry_closes_and_reclaims_room() {
    let state = state();
    let (room, token) = create(&state);
    let host = room.join(Some(token)).await.unwrap();
    let viewer = room.join(None).await.unwrap();
    room.leave(host.id).await;
    settle().await;
    tokio::time::advance(Duration::from_secs(119)).await;
    settle().await;
    assert_eq!(state.room_count(), 1);
    tokio::time::advance(Duration::from_secs(1)).await;
    settle().await;
    assert_eq!(state.room_count(), 0);
    assert!(matches!(
        viewer.terminal.borrow().as_ref().unwrap().message,
        ServerMessage::RoomClosed {
            reason: CloseReason::HostTimeout,
            ..
        }
    ));
}

#[tokio::test(start_paused = true)]
async fn viewers_do_not_extend_a_room_whose_host_never_arrived() {
    let state = state();
    let (room, _) = create(&state);
    tokio::time::advance(Duration::from_secs(100)).await;
    let viewer = room.join(None).await.unwrap();
    tokio::time::advance(Duration::from_secs(20)).await;
    settle().await;
    assert_eq!(state.room_count(), 0);
    assert!(matches!(
        viewer.terminal.borrow().as_ref().unwrap().message,
        ServerMessage::RoomClosed {
            reason: CloseReason::HostNeverConnected,
            ..
        }
    ));
}

#[tokio::test(start_paused = true)]
async fn coalesced_updates_and_new_joins_always_have_the_latest_snapshot() {
    let state = state();
    let (room, token) = create(&state);
    let mut host = room.join(Some(token)).await.unwrap();
    let mut slow = room.join(None).await.unwrap();
    for index in 0..50 {
        submit(
            &room,
            &mut host,
            set(&format!("set-{index}"), 1, index as f64),
        )
        .await;
    }
    slow.updates.changed().await.unwrap();
    let latest = snapshot(&slow);
    assert_eq!(latest.position_sec, 49.0);
    let late = room.join(None).await.unwrap();
    assert_eq!(snapshot(&late), latest);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn slow_control_consumer_is_terminated_without_blocking_others() {
    let state = AppState::new(Config {
        control_queue_capacity: 1,
        ..Config::default()
    })
    .unwrap();
    let (room, token) = create(&state);
    let host = room.join(Some(token.clone())).await.unwrap();
    let viewer = room.join(None).await.unwrap();
    room.message(host.id, set("one", 1, 10.0)).await.unwrap();
    room.message(host.id, set("two", 1, 20.0)).await.unwrap();
    settle().await;
    assert_eq!(
        code(host.terminal.borrow().as_ref().unwrap()),
        "slow_client"
    );
    assert!(!snapshot(&viewer).host_online);
    let restored = room.join(Some(token)).await.unwrap();
    assert!(snapshot(&restored).host_online);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn token_and_member_limits_do_not_allow_downgrading_or_block_host_takeover() {
    let state = AppState::new(Config {
        max_members_per_room: 2,
        ..Config::default()
    })
    .unwrap();
    let (room, token) = create(&state);
    let host = room.join(Some(token.clone())).await.unwrap();
    let _viewer = room.join(None).await.unwrap();
    assert_eq!(
        code(&room.join(Some("wrong".into())).await.err().unwrap()),
        "invalid_host_token"
    );
    assert_eq!(code(&room.join(None).await.err().unwrap()), "room_full");
    let new = room.join(Some(token)).await.unwrap();
    assert_ne!(host.id, new.id);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn invalid_timestamps_fall_back_and_invalid_numeric_states_do_not_commit() {
    let state = state();
    let (room, token) = create(&state);
    let mut host = room.join(Some(token)).await.unwrap();
    tokio::time::advance(Duration::from_secs(10)).await;
    submit(&room, &mut host, set("old-sample", 1, 5.0)).await;
    assert_eq!(snapshot(&host).anchor_server_ms, state.now_ms());
    let before = snapshot(&host);
    assert_eq!(
        code(&submit(&room, &mut host, set("negative", 1, -1.0)).await),
        "invalid_state"
    );
    assert_eq!(snapshot(&host), before);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn close_delivers_terminal_result_and_shutdown_reclaims_all_rooms() {
    let state = state();
    let (room, token) = create(&state);
    let host = room.join(Some(token)).await.unwrap();
    let viewer = room.join(None).await.unwrap();
    room.message(
        host.id,
        ClientMessage::HostClose {
            cmd_id: "close".into(),
        },
    )
    .await
    .unwrap();
    settle().await;
    assert!(matches!(&host.terminal.borrow().as_ref().unwrap().message,
        ServerMessage::RoomClosed { reason: CloseReason::HostClosed, cmd_id: Some(id) } if id == "close"));
    assert!(matches!(
        viewer.terminal.borrow().as_ref().unwrap().message,
        ServerMessage::RoomClosed { cmd_id: None, .. }
    ));
    assert_eq!(state.room_count(), 0);
    let (other, _) = create(&state);
    let member = other.join(None).await.unwrap();
    state.shutdown();
    settle().await;
    assert_eq!(state.room_count(), 0);
    assert!(matches!(
        member.terminal.borrow().as_ref().unwrap().message,
        ServerMessage::RoomClosed {
            reason: CloseReason::ServerShutdown,
            ..
        }
    ));
    assert_eq!(snapshot(&member).cause, Cause::Initial);
}

#[tokio::test(start_paused = true)]
async fn ip_limits_release_connection_slots_and_reset_creation_windows() {
    let state = AppState::new(Config {
        max_connections_per_ip: 1,
        creates_per_ip_per_minute: 1,
        ..Config::default()
    })
    .unwrap();
    let ip = IpAddr::from([127, 0, 0, 1]);
    let permit = state.connection_permit(ip).unwrap();
    assert!(state.connection_permit(ip).is_err());
    drop(permit);
    assert!(state.connection_permit(ip).is_ok());
    create(&state);
    assert!(
        state
            .create_room(
                CreateRoom {
                    media: media(1),
                    position_sec: 0.0
                },
                ip
            )
            .is_err()
    );
    tokio::time::advance(Duration::from_secs(60)).await;
    create(&state);
    state.shutdown();
}

#[tokio::test(start_paused = true)]
async fn dropping_an_unclaimed_membership_does_not_leave_a_ghost_host_online() {
    let state = state();
    let (room, token) = create(&state);
    let viewer = room.join(None).await.unwrap();
    let host = room.join(Some(token)).await.unwrap();
    assert!(snapshot(&viewer).host_online);
    drop(host);
    settle().await;
    assert!(!snapshot(&viewer).host_online);
    assert_eq!(snapshot(&viewer).mode, Mode::Paused);
    state.shutdown();
}
