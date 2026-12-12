use crate::{
    auth,
    config::Config,
    error::ApiError,
    metrics::Metrics,
    protocol::{CreateRoom, CreatedRoom, VERSION},
    room::{RoomHandle, actor::RoomActor},
};
use axum::http::StatusCode;
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
    },
    time::Duration,
};
use tokio::{sync::watch, time::Instant};

#[derive(Clone)]
pub struct AppState {
    pub(crate) inner: Arc<Inner>,
}
pub(crate) struct Inner {
    pub config: Config,
    pub rooms: Mutex<HashMap<String, RoomHandle>>,
    pub metrics: Metrics,
    start: Instant,
    next_id: AtomicU64,
    ips: Mutex<HashMap<IpAddr, IpBudget>>,
    stopping: AtomicBool,
    pub shutdown: watch::Sender<bool>,
}
struct IpBudget {
    window: Instant,
    creates: u32,
    connections: usize,
}
pub struct ConnectionPermit {
    state: AppState,
    ip: IpAddr,
}
impl Drop for ConnectionPermit {
    fn drop(&mut self) {
        if let Some(entry) = self
            .state
            .inner
            .ips
            .lock()
            .expect("IP budgets")
            .get_mut(&self.ip)
        {
            entry.connections -= 1;
        }
        self.state.inner.metrics.connections.fetch_sub(1, Relaxed);
        self.state.inner.metrics.disconnects.fetch_add(1, Relaxed);
    }
}

impl AppState {
    pub fn new(config: Config) -> Result<Self, &'static str> {
        config.validate()?;
        Ok(Self {
            inner: Arc::new(Inner {
                config,
                rooms: Mutex::new(HashMap::new()),
                metrics: Metrics::default(),
                start: Instant::now(),
                next_id: AtomicU64::new(1),
                ips: Mutex::new(HashMap::new()),
                stopping: AtomicBool::new(false),
                shutdown: watch::channel(false).0,
            }),
        })
    }
    pub fn config(&self) -> &Config {
        &self.inner.config
    }
    pub fn now_ms(&self) -> u64 {
        self.inner.start.elapsed().as_millis().min(u64::MAX as u128) as u64
    }
    pub fn room_count(&self) -> usize {
        self.inner.rooms.lock().expect("room table").len()
    }
    pub(crate) fn next_id(&self) -> u64 {
        self.inner.next_id.fetch_add(1, Relaxed)
    }
    pub fn room(&self, code: &str) -> Option<RoomHandle> {
        let normalized = auth::normalize_room_code(code)?;
        self.inner
            .rooms
            .lock()
            .expect("room table")
            .get(&normalized)
            .cloned()
    }
    pub(crate) fn remove_room(&self, code: &str, id: u64) {
        let mut rooms = self.inner.rooms.lock().expect("room table");
        if rooms.get(code).is_some_and(|handle| handle.id == id) {
            rooms.remove(code);
        }
    }
    pub fn shutdown(&self) {
        self.inner.stopping.store(true, Relaxed);
        self.inner.shutdown.send_replace(true);
    }
    pub async fn shutdown_and_wait(&self) -> bool {
        self.shutdown();
        let grace = Duration::from_secs(
            self.config().hello_timeout_secs + 2 * self.config().write_timeout_secs + 1,
        );
        tokio::time::timeout(grace, async {
            while self.room_count() != 0 || self.inner.metrics.connections.load(Relaxed) != 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .is_ok()
    }
    fn ensure_running(&self) -> Result<(), ApiError> {
        if self.inner.stopping.load(Relaxed) {
            return Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "server_shutdown",
                "Server is shutting down",
            ));
        }
        Ok(())
    }
    pub fn create_room(&self, request: CreateRoom, ip: IpAddr) -> Result<CreatedRoom, ApiError> {
        self.ensure_running()?;
        if !request.valid() {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "invalid_media",
                "Invalid media or position",
            ));
        }
        self.use_ip_budget(ip, true)?;
        let token = auth::host_token().map_err(|_| {
            ApiError::new(
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "Unable to create credentials",
            )
        })?;
        let digest = auth::token_digest(&token);
        let mut rooms = self.inner.rooms.lock().expect("room table");
        if rooms.len() >= self.config().max_rooms {
            return Err(ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "capacity",
                "Room limit reached",
            ));
        }
        for _ in 0..8 {
            let code = auth::room_code().map_err(|_| {
                ApiError::new(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "Unable to create room",
                )
            })?;
            if rooms.contains_key(&code) {
                continue;
            }
            let handle = RoomActor::spawn(self.clone(), code.clone(), digest, request);
            rooms.insert(code.clone(), handle);
            return Ok(CreatedRoom {
                v: VERSION,
                room_code: code,
                host_token: token,
            });
        }
        Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "capacity",
            "Unable to allocate room",
        ))
    }
    pub fn connection_permit(&self, ip: IpAddr) -> Result<ConnectionPermit, ApiError> {
        self.ensure_running()?;
        self.use_ip_budget(ip, false)?;
        Ok(ConnectionPermit {
            state: self.clone(),
            ip,
        })
    }
    fn use_ip_budget(&self, ip: IpAddr, create: bool) -> Result<(), ApiError> {
        let now = Instant::now();
        let mut ips = self.inner.ips.lock().expect("IP budgets");
        ips.retain(|_, b| {
            b.connections > 0 || now.duration_since(b.window) < Duration::from_secs(60)
        });
        let limited = || {
            ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limited",
                "Request or connection limit reached",
            )
        };
        if !ips.contains_key(&ip) && ips.len() >= self.config().max_ip_entries {
            return Err(limited());
        }
        let entry = ips.entry(ip).or_insert(IpBudget {
            window: now,
            creates: 0,
            connections: 0,
        });
        if now.duration_since(entry.window) >= Duration::from_secs(60) {
            entry.window = now;
            entry.creates = 0;
        }
        if create {
            if entry.creates >= self.config().creates_per_ip_per_minute {
                return Err(limited());
            }
            entry.creates += 1;
        } else {
            if entry.connections >= self.config().max_connections_per_ip
                || self.inner.metrics.connections.load(Relaxed) >= self.config().max_connections
            {
                return Err(limited());
            }
            entry.connections += 1;
            self.inner.metrics.connections.fetch_add(1, Relaxed);
        }
        Ok(())
    }
}
