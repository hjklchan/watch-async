use serde::Deserialize;
use std::{
    error::Error,
    net::{IpAddr, SocketAddr},
};

#[derive(Clone, Debug, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    pub listen: SocketAddr,
    pub allowed_origins: Vec<String>,
    pub trusted_proxy_ips: Vec<IpAddr>,
    pub max_rooms: usize,
    pub max_members_per_room: usize,
    pub max_connections: usize,
    pub max_connections_per_ip: usize,
    pub creates_per_ip_per_minute: u32,
    pub max_ip_entries: usize,
    pub max_frame_bytes: usize,
    pub hello_timeout_secs: u64,
    pub heartbeat_interval_secs: u64,
    pub connection_timeout_secs: u64,
    pub host_grace_secs: u64,
    pub initial_host_timeout_secs: u64,
    pub room_queue_capacity: usize,
    pub control_queue_capacity: usize,
    pub command_cache_capacity: usize,
    pub command_cache_ttl_secs: u64,
    pub write_timeout_secs: u64,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            listen: "127.0.0.1:8787".parse().expect("literal address"),
            allowed_origins: vec![],
            trusted_proxy_ips: vec![],
            max_rooms: 1024,
            max_members_per_room: 10,
            max_connections: 4096,
            max_connections_per_ip: 32,
            creates_per_ip_per_minute: 10,
            max_ip_entries: 8192,
            max_frame_bytes: 8192,
            hello_timeout_secs: 5,
            heartbeat_interval_secs: 15,
            connection_timeout_secs: 45,
            host_grace_secs: 120,
            initial_host_timeout_secs: 120,
            room_queue_capacity: 256,
            control_queue_capacity: 32,
            command_cache_capacity: 128,
            command_cache_ttl_secs: 120,
            write_timeout_secs: 5,
        }
    }
}

impl Config {
    pub fn load() -> Result<Self, Box<dyn Error>> {
        let config = match std::env::var_os("WATCH_SYNC_CONFIG") {
            Some(path) => toml::from_str(&std::fs::read_to_string(path)?)?,
            None => Self::default(),
        };
        config.validate()?;
        Ok(config)
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if [
            self.max_rooms,
            self.max_members_per_room,
            self.max_connections,
            self.max_connections_per_ip,
            self.max_ip_entries,
            self.max_frame_bytes,
            self.room_queue_capacity,
            self.control_queue_capacity,
            self.command_cache_capacity,
        ]
        .contains(&0)
            || self.creates_per_ip_per_minute == 0
            || [
                self.hello_timeout_secs,
                self.heartbeat_interval_secs,
                self.connection_timeout_secs,
                self.host_grace_secs,
                self.initial_host_timeout_secs,
                self.command_cache_ttl_secs,
                self.write_timeout_secs,
            ]
            .iter()
            .any(|n| *n == 0 || *n > 86_400)
        {
            return Err("limits must be positive; timeouts must be at most 86400 seconds");
        }
        if self.connection_timeout_secs <= self.heartbeat_interval_secs {
            return Err("connection timeout must exceed heartbeat interval");
        }
        if self
            .allowed_origins
            .iter()
            .any(|s| s.is_empty() || s.contains('*') || s.ends_with('/'))
        {
            return Err(
                "allowed_origins must contain exact origins without wildcards or trailing slashes",
            );
        }
        Ok(())
    }
}
