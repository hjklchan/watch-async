use crate::{AppState, error::ApiError, session};
use axum::{
    extract::{ConnectInfo, State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode, Uri},
    response::Response,
};
use std::net::SocketAddr;

pub(super) async fn upgrade(
    State(state): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    uri: Uri,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    super::check_origin(&state, &headers)?;
    if uri.query().is_some() {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "WebSocket credentials belong in the hello frame, not the URL",
        ));
    }
    let permit = state.connection_permit(super::client_ip(&state, remote, &headers)?)?;
    let limit = state.config().max_frame_bytes;
    Ok(ws
        .max_frame_size(limit)
        .max_message_size(limit)
        .on_upgrade(move |socket| session::run(socket, state, permit)))
}
