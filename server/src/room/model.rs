use crate::protocol::Snapshot;
use tokio::time::Instant;

#[derive(Clone)]
pub struct Update {
    pub snapshot: Snapshot,
    pub committed_at: Instant,
}
