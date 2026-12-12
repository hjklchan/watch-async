use super::{Command, Membership, RoomHandle, model::Update};
use crate::{
    auth,
    protocol::{
        Cause, ClientMessage, CloseReason, CreateRoom, Mode, RATES, Role, ServerFrame,
        ServerMessage, Snapshot, valid_id, valid_position,
    },
    state::AppState,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::atomic::Ordering::Relaxed,
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time::Instant,
};

struct Member {
    control: mpsc::Sender<ServerFrame>,
    terminal: watch::Sender<Option<ServerFrame>>,
}
struct Cached {
    id: String,
    fingerprint: [u8; 32],
    result: ServerFrame,
    expires: Instant,
}
pub(crate) struct RoomActor {
    state: AppState,
    code: String,
    id: u64,
    host_digest: [u8; 32],
    snapshot: Snapshot,
    updates: watch::Sender<Update>,
    members: HashMap<u64, Member>,
    host: Option<u64>,
    initial_deadline: Option<Instant>,
    grace_deadline: Option<Instant>,
    cache: VecDeque<Cached>,
}

impl RoomActor {
    pub fn spawn(
        state: AppState,
        code: String,
        host_digest: [u8; 32],
        request: CreateRoom,
    ) -> RoomHandle {
        let id = state.next_id();
        let snapshot = Snapshot {
            rev: 0,
            media_epoch: 1,
            media: request.media,
            mode: Mode::Paused,
            position_sec: request.position_sec,
            rate: 1.0,
            anchor_server_ms: state.now_ms(),
            host_online: false,
            cause: Cause::Initial,
        };
        let (updates, _) = watch::channel(Update {
            snapshot: snapshot.clone(),
            committed_at: Instant::now(),
        });
        let (tx, rx) = mpsc::channel(state.config().room_queue_capacity);
        let initial_deadline =
            Some(Instant::now() + Duration::from_secs(state.config().initial_host_timeout_secs));
        let actor = Self {
            state,
            code,
            id,
            host_digest,
            snapshot,
            updates,
            members: HashMap::new(),
            host: None,
            initial_deadline,
            grace_deadline: None,
            cache: VecDeque::new(),
        };
        tokio::spawn(actor.run(rx));
        RoomHandle { id, tx }
    }

    async fn run(mut self, mut rx: mpsc::Receiver<Command>) {
        let mut shutdown = self.state.inner.shutdown.subscribe();
        loop {
            if *shutdown.borrow() {
                self.close(CloseReason::ServerShutdown, None);
                break;
            }
            let deadline = self.initial_deadline.or(self.grace_deadline);
            tokio::select! {
                biased;
                _ = shutdown.changed() => { self.close(CloseReason::ServerShutdown, None); break; }
                _ = async { match deadline { Some(d) => tokio::time::sleep_until(d).await, None => std::future::pending().await } } => {
                    self.close(if self.initial_deadline.is_some() { CloseReason::HostNeverConnected } else { CloseReason::HostTimeout }, None);
                    break;
                }
                command = rx.recv() => match command {
                    Some(Command::Join { host_token, reply, cleanup }) => self.join(host_token, reply, cleanup),
                    Some(Command::Message { session, message }) => { if self.process(session, message) { break; } }
                    Some(Command::Leave { session }) => self.leave(session),
                    None => { self.close(CloseReason::ServerShutdown, None); break; }
                }
            }
        }
        self.state.remove_room(&self.code, self.id);
    }

    fn join(
        &mut self,
        token: Option<String>,
        reply: oneshot::Sender<Result<Membership, ServerFrame>>,
        cleanup: RoomHandle,
    ) {
        if reply.is_closed() {
            return;
        }
        let role = match token {
            None => Role::Viewer,
            Some(token) if auth::verify_token(&token, &self.host_digest) => Role::Host,
            Some(_) => {
                self.state.inner.metrics.auth_failures.fetch_add(1, Relaxed);
                let _ = reply.send(Err(ServerFrame::error(
                    "invalid_host_token",
                    "Invalid host credentials",
                    false,
                    None,
                )));
                return;
            }
        };
        let replacing = role == Role::Host && self.host.is_some();
        if self.members.len() - usize::from(replacing) >= self.state.config().max_members_per_room {
            let _ = reply.send(Err(ServerFrame::error(
                "room_full",
                "Room member limit reached",
                true,
                None,
            )));
            return;
        }
        let id = self.state.next_id();
        let (control, control_rx) = mpsc::channel(self.state.config().control_queue_capacity);
        let (terminal, terminal_rx) = watch::channel(None);
        if role == Role::Host {
            if let Some(old) = self.host.take()
                && let Some(member) = self.members.remove(&old)
            {
                member.terminal.send_replace(Some(ServerFrame::error(
                    "session_replaced",
                    "Another host connection replaced this session",
                    false,
                    None,
                )));
            }
            self.freeze(Cause::HostOnline);
            self.host = Some(id);
            self.snapshot.host_online = true;
            self.initial_deadline = None;
            self.grace_deadline = None;
            self.cache.clear();
            self.publish();
        }
        self.members.insert(id, Member { control, terminal });
        // Registration and subscription are one actor turn: no lost join update.
        let membership = Membership {
            id,
            role,
            updates: self.updates.subscribe(),
            control: control_rx,
            terminal: terminal_rx,
            cleanup,
        };
        if reply.send(Ok(membership)).is_err() {
            self.leave(id);
        }
    }

    fn freeze(&mut self, cause: Cause) {
        let now = self.state.now_ms();
        self.snapshot.position_sec = self.snapshot.position_at(now);
        self.snapshot.anchor_server_ms = now;
        self.snapshot.mode = Mode::Paused;
        self.snapshot.cause = cause;
    }
    fn publish(&mut self) {
        self.snapshot.rev += 1;
        self.state.inner.metrics.state_commits.fetch_add(1, Relaxed);
        self.updates.send_replace(Update {
            snapshot: self.snapshot.clone(),
            committed_at: Instant::now(),
        });
    }
    fn leave(&mut self, id: u64) {
        self.members.remove(&id);
        if self.host != Some(id) {
            return;
        }
        self.host = None;
        self.freeze(Cause::HostOffline);
        self.snapshot.host_online = false;
        self.grace_deadline =
            Some(Instant::now() + Duration::from_secs(self.state.config().host_grace_secs));
        self.publish();
    }
    fn send(&mut self, id: u64, frame: ServerFrame) {
        let overflow = self
            .members
            .get(&id)
            .is_some_and(|member| member.control.try_send(frame).is_err());
        if overflow {
            self.state
                .inner
                .metrics
                .queue_overflows
                .fetch_add(1, Relaxed);
            if let Some(member) = self.members.get(&id) {
                member.terminal.send_replace(Some(ServerFrame::error(
                    "slow_client",
                    "Client control queue overflow",
                    true,
                    None,
                )));
            }
            self.leave(id);
        }
    }
    fn close(&mut self, reason: CloseReason, command: Option<(u64, String)>) {
        for (id, member) in self.members.drain() {
            let cmd_id = command
                .as_ref()
                .filter(|(session, _)| *session == id)
                .map(|(_, cmd)| cmd.clone());
            member
                .terminal
                .send_replace(Some(ServerFrame::new(ServerMessage::RoomClosed {
                    reason,
                    cmd_id,
                })));
        }
    }

    // Returns true only when the room was closed.
    fn process(&mut self, session: u64, message: ClientMessage) -> bool {
        if !self.members.contains_key(&session) {
            return false;
        }
        let Some(cmd_id) = message.cmd_id().map(str::to_owned) else {
            return false;
        };
        if self.host != Some(session) {
            self.send(
                session,
                ServerFrame::error(
                    "forbidden",
                    "Only the current host session can change the room",
                    false,
                    valid_id(&cmd_id).then_some(cmd_id),
                ),
            );
            return false;
        }
        if !valid_id(&cmd_id) {
            self.send(
                session,
                ServerFrame::error(
                    "invalid_command",
                    "Command ID must be 1-64 visible ASCII bytes",
                    false,
                    None,
                ),
            );
            return false;
        }
        let now = Instant::now();
        self.cache.retain(|item| item.expires > now);
        let fingerprint: [u8; 32] =
            Sha256::digest(serde_json::to_vec(&message).expect("finite protocol frame")).into();
        if let Some(cached) = self.cache.iter().find(|item| item.id == cmd_id) {
            let frame = if cached.fingerprint == fingerprint {
                cached.result.clone()
            } else {
                ServerFrame::error(
                    "cmd_id_conflict",
                    "Command ID was already used with another payload",
                    false,
                    Some(cmd_id),
                )
            };
            self.send(session, frame);
            return false;
        }
        let error = match message {
            ClientMessage::HostSet {
                media_epoch,
                mode,
                position_sec,
                rate,
                sampled_server_ms,
                cause,
                ..
            } => {
                if media_epoch != self.snapshot.media_epoch {
                    Some(("stale_media", "Media epoch has changed"))
                } else if !valid_position(position_sec)
                    || !RATES.contains(&rate)
                    || !sampled_server_ms.is_finite()
                {
                    Some((
                        "invalid_state",
                        "Invalid position, rate or sample timestamp",
                    ))
                } else {
                    let now_ms = self.state.now_ms();
                    let sample = if sampled_server_ms >= (now_ms as f64 - 5000.0).max(0.0)
                        && sampled_server_ms <= now_ms as f64 + 250.0
                    {
                        (sampled_server_ms as u64).min(now_ms)
                    } else {
                        now_ms
                    };
                    self.snapshot.mode = mode;
                    self.snapshot.position_sec = position_sec;
                    self.snapshot.rate = rate;
                    self.snapshot.anchor_server_ms = sample;
                    self.snapshot.cause = cause.into();
                    self.publish();
                    None
                }
            }
            ClientMessage::HostMedia {
                media_epoch,
                media,
                position_sec,
                ..
            } => {
                if media_epoch != self.snapshot.media_epoch {
                    Some(("stale_media", "Media epoch has changed"))
                } else if !media.valid() || !valid_position(position_sec) {
                    Some(("invalid_media", "Invalid media or position"))
                } else {
                    self.snapshot.media_epoch += 1;
                    self.snapshot.media = media;
                    self.snapshot.position_sec = position_sec;
                    self.snapshot.mode = Mode::Paused;
                    self.snapshot.anchor_server_ms = self.state.now_ms();
                    self.snapshot.cause = Cause::Media;
                    self.publish();
                    None
                }
            }
            ClientMessage::HostClose { .. } => {
                self.close(CloseReason::HostClosed, Some((session, cmd_id)));
                return true;
            }
            _ => return false,
        };
        let result = match error {
            Some((code, message)) => ServerFrame::error(code, message, false, Some(cmd_id.clone())),
            None => ServerFrame::new(ServerMessage::CommandResult {
                cmd_id: cmd_id.clone(),
                rev: self.snapshot.rev,
                media_epoch: self.snapshot.media_epoch,
            }),
        };
        if self.cache.len() >= self.state.config().command_cache_capacity {
            self.cache.pop_front();
        }
        self.cache.push_back(Cached {
            id: cmd_id,
            fingerprint,
            result: result.clone(),
            expires: now + Duration::from_secs(self.state.config().command_cache_ttl_secs),
        });
        self.send(session, result);
        false
    }
}
