use serde::{Deserialize, Serialize};

pub const VERSION: u16 = 1;
pub const MAX_POSITION_SEC: f64 = 604_800.0;
pub const RATES: [f64; 7] = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaId {
    pub site: String,
    pub bvid: String,
    pub part: u32,
}
impl MediaId {
    pub fn valid(&self) -> bool {
        self.site == "bilibili"
            && self.bvid.len() == 12
            && self.bvid.starts_with("BV")
            && self.bvid.as_bytes()[2..]
                .iter()
                .all(u8::is_ascii_alphanumeric)
            && (1..=10_000).contains(&self.part)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateRoom {
    pub media: MediaId,
    pub position_sec: f64,
}
impl CreateRoom {
    pub fn valid(&self) -> bool {
        self.media.valid() && valid_position(self.position_sec)
    }
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatedRoom {
    pub v: u16,
    pub room_code: String,
    pub host_token: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    Host,
    Viewer,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Playing,
    Paused,
    Buffering,
    Ended,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum HostCause {
    Play,
    Pause,
    Seek,
    Rate,
    Buffering,
    Resume,
    Calibration,
    Ended,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Cause {
    Initial,
    HostOnline,
    HostOffline,
    Media,
    Play,
    Pause,
    Seek,
    Rate,
    Buffering,
    Resume,
    Calibration,
    Ended,
}
impl From<HostCause> for Cause {
    fn from(c: HostCause) -> Self {
        match c {
            HostCause::Play => Self::Play,
            HostCause::Pause => Self::Pause,
            HostCause::Seek => Self::Seek,
            HostCause::Rate => Self::Rate,
            HostCause::Buffering => Self::Buffering,
            HostCause::Resume => Self::Resume,
            HostCause::Calibration => Self::Calibration,
            HostCause::Ended => Self::Ended,
        }
    }
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CloseReason {
    HostClosed,
    HostTimeout,
    HostNeverConnected,
    ServerShutdown,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub rev: u64,
    pub media_epoch: u64,
    pub media: MediaId,
    pub mode: Mode,
    pub position_sec: f64,
    pub rate: f64,
    pub anchor_server_ms: u64,
    pub host_online: bool,
    pub cause: Cause,
}
impl Snapshot {
    pub fn position_at(&self, now_ms: u64) -> f64 {
        (self.position_sec
            + if self.mode == Mode::Playing {
                now_ms.saturating_sub(self.anchor_server_ms) as f64 * self.rate / 1000.0
            } else {
                0.0
            })
        .min(MAX_POSITION_SEC)
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct ClientFrame {
    pub v: u16,
    #[serde(flatten)]
    pub message: ClientMessage,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ClientMessage {
    #[serde(rename = "hello")]
    Hello {
        room_code: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        host_token: Option<String>,
    },
    #[serde(rename = "clock.ping")]
    ClockPing { id: String, t0: f64 },
    #[serde(rename = "heartbeat.ping")]
    HeartbeatPing { id: String },
    #[serde(rename = "heartbeat.pong")]
    HeartbeatPong { id: String },
    #[serde(rename = "host.set")]
    HostSet {
        cmd_id: String,
        media_epoch: u64,
        mode: Mode,
        position_sec: f64,
        rate: f64,
        sampled_server_ms: f64,
        cause: HostCause,
    },
    #[serde(rename = "host.media")]
    HostMedia {
        cmd_id: String,
        media_epoch: u64,
        media: MediaId,
        position_sec: f64,
    },
    #[serde(rename = "host.close")]
    HostClose { cmd_id: String },
}
impl ClientMessage {
    pub fn cmd_id(&self) -> Option<&str> {
        match self {
            Self::HostSet { cmd_id, .. }
            | Self::HostMedia { cmd_id, .. }
            | Self::HostClose { cmd_id } => Some(cmd_id),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct ServerFrame {
    pub v: u16,
    #[serde(flatten)]
    pub message: ServerMessage,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum ServerMessage {
    #[serde(rename = "welcome")]
    Welcome {
        role: Role,
        #[serde(skip_serializing_if = "Option::is_none")]
        host_session_id: Option<u64>,
        snapshot: Snapshot,
    },
    #[serde(rename = "room.state")]
    RoomState {
        #[serde(flatten)]
        snapshot: Snapshot,
    },
    #[serde(rename = "command.result")]
    CommandResult {
        cmd_id: String,
        rev: u64,
        media_epoch: u64,
    },
    #[serde(rename = "clock.pong")]
    ClockPong {
        id: String,
        t0: f64,
        t1: u64,
        t2: u64,
    },
    #[serde(rename = "heartbeat.ping")]
    HeartbeatPing { id: String },
    #[serde(rename = "heartbeat.pong")]
    HeartbeatPong { id: String },
    #[serde(rename = "room.closed")]
    RoomClosed {
        reason: CloseReason,
        #[serde(skip_serializing_if = "Option::is_none")]
        cmd_id: Option<String>,
    },
    #[serde(rename = "error")]
    Error {
        code: String,
        message: String,
        retryable: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        cmd_id: Option<String>,
    },
}
impl ServerFrame {
    pub fn new(message: ServerMessage) -> Self {
        Self {
            v: VERSION,
            message,
        }
    }
    pub fn error(code: &str, message: &str, retryable: bool, cmd_id: Option<String>) -> Self {
        Self::new(ServerMessage::Error {
            code: code.into(),
            message: message.into(),
            retryable,
            cmd_id,
        })
    }
}
pub fn valid_position(position: f64) -> bool {
    position.is_finite() && (0.0..=MAX_POSITION_SEC).contains(&position)
}
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|c| c.is_ascii_graphic())
}
