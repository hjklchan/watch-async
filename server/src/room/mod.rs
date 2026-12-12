pub mod actor;
pub mod model;

use crate::protocol::{ClientMessage, Role, ServerFrame};
use model::Update;
use tokio::sync::{mpsc, oneshot, watch};

#[derive(Clone)]
pub struct RoomHandle {
    pub(crate) id: u64,
    tx: mpsc::Sender<Command>,
}
pub struct Membership {
    pub id: u64,
    pub role: Role,
    pub updates: watch::Receiver<Update>,
    pub control: mpsc::Receiver<ServerFrame>,
    pub terminal: watch::Receiver<Option<ServerFrame>>,
    cleanup: RoomHandle,
}
impl Drop for Membership {
    fn drop(&mut self) {
        // If a joining future is cancelled after its reply was delivered, the
        // unread membership is dropped too. Do not leave a ghost host online.
        let handle = self.cleanup.clone();
        let id = self.id;
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                handle.leave(id).await;
            });
        }
    }
}
pub(crate) enum Command {
    Join {
        host_token: Option<String>,
        reply: oneshot::Sender<Result<Membership, ServerFrame>>,
        cleanup: RoomHandle,
    },
    Message {
        session: u64,
        message: ClientMessage,
    },
    Leave {
        session: u64,
    },
}
impl RoomHandle {
    pub async fn join(&self, host_token: Option<String>) -> Result<Membership, ServerFrame> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(Command::Join {
                host_token,
                reply,
                cleanup: self.clone(),
            })
            .await
            .map_err(|_| closed())?;
        rx.await.map_err(|_| closed())?
    }
    pub async fn message(&self, session: u64, message: ClientMessage) -> Result<(), ServerFrame> {
        self.tx
            .send(Command::Message { session, message })
            .await
            .map_err(|_| closed())
    }
    pub async fn leave(&self, session: u64) {
        let _ = self.tx.send(Command::Leave { session }).await;
    }
}
fn closed() -> ServerFrame {
    ServerFrame::error("room_not_found", "Room no longer exists", false, None)
}
