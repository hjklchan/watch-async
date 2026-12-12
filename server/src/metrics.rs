use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed};

#[derive(Default)]
pub struct Metrics {
    pub connections: AtomicUsize,
    pub state_commits: AtomicU64,
    pub queue_overflows: AtomicU64,
    pub disconnects: AtomicU64,
    pub auth_failures: AtomicU64,
    pub state_sends: AtomicU64,
    pub state_send_micros: AtomicU64,
    buckets: [AtomicU64; 7],
}
const BOUNDS_US: [u64; 7] = [1000, 5000, 10_000, 50_000, 100_000, 500_000, 1_000_000];
impl Metrics {
    pub fn record_send(&self, micros: u64) {
        self.state_sends.fetch_add(1, Relaxed);
        self.state_send_micros.fetch_add(micros, Relaxed);
        for (bound, bucket) in BOUNDS_US.iter().zip(&self.buckets) {
            if micros <= *bound {
                bucket.fetch_add(1, Relaxed);
            }
        }
    }
    pub fn render(&self, rooms: usize) -> String {
        let mut result = format!(
            "watch_sync_active_rooms {}\nwatch_sync_connections {}\nwatch_sync_state_commits_total {}\nwatch_sync_queue_overflows_total {}\nwatch_sync_disconnects_total {}\nwatch_sync_auth_failures_total {}\n",
            rooms,
            self.connections.load(Relaxed),
            self.state_commits.load(Relaxed),
            self.queue_overflows.load(Relaxed),
            self.disconnects.load(Relaxed),
            self.auth_failures.load(Relaxed)
        );
        for (bound, bucket) in BOUNDS_US.iter().zip(&self.buckets) {
            result.push_str(&format!(
                "watch_sync_state_send_latency_seconds_bucket{{le=\"{}\"}} {}\n",
                *bound as f64 / 1_000_000.0,
                bucket.load(Relaxed)
            ));
        }
        result.push_str(&format!("watch_sync_state_send_latency_seconds_bucket{{le=\"+Inf\"}} {}\nwatch_sync_state_send_latency_seconds_count {}\nwatch_sync_state_send_latency_seconds_sum {}\n",
            self.state_sends.load(Relaxed), self.state_sends.load(Relaxed), self.state_send_micros.load(Relaxed) as f64 / 1_000_000.0));
        result
    }
}
