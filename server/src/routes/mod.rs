mod health;
mod rooms;
mod ws;

use crate::{AppState, error::ApiError};
use axum::{
    Router,
    extract::DefaultBodyLimit,
    http::{HeaderMap, StatusCode},
    response::Html,
    routing::{get, post},
};
use std::net::{IpAddr, SocketAddr};

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/join", get(|| async { Html(include_str!("join.html")) }))
        .route("/healthz", get(health::health))
        .route("/metrics", get(health::metrics))
        .route("/v1/rooms", post(rooms::create))
        .route("/v1/ws", get(ws::upgrade))
        .layer(DefaultBodyLimit::max(state.config().max_frame_bytes))
        .with_state(state)
}

fn check_origin(state: &AppState, headers: &HeaderMap) -> Result<(), ApiError> {
    // Missing Origin is permitted for non-browser tools; Origin is not identity.
    let Some(origin) = headers.get("origin") else {
        return Ok(());
    };
    if origin.to_str().ok().is_some_and(|o| {
        state
            .config()
            .allowed_origins
            .iter()
            .any(|allowed| allowed == o)
    }) {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "origin_rejected",
            "Browser origin is not allowed",
        ))
    }
}

fn client_ip(
    state: &AppState,
    remote: SocketAddr,
    headers: &HeaderMap,
) -> Result<IpAddr, ApiError> {
    if !state.config().trusted_proxy_ips.contains(&remote.ip()) {
        return Ok(remote.ip());
    }
    let values: Vec<_> = headers.get_all("x-forwarded-for").iter().collect();
    if values.is_empty() {
        return Ok(remote.ip());
    }
    if values.len() == 1
        && let Ok(ip) = values[0].to_str().unwrap_or("").trim().parse::<IpAddr>()
    {
        return Ok(ip);
    }
    Err(ApiError::new(
        StatusCode::BAD_REQUEST,
        "invalid_proxy_header",
        "Trusted proxy must overwrite X-Forwarded-For with one client IP",
    ))
}
