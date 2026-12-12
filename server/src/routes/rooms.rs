use crate::{AppState, error::ApiError, protocol::CreateRoom};
use axum::{
    Json,
    extract::{ConnectInfo, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use std::net::SocketAddr;

pub(super) async fn create(
    State(state): State<AppState>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    request: Result<Json<CreateRoom>, JsonRejection>,
) -> Result<Response, ApiError> {
    super::check_origin(&state, &headers)?;
    let request = request
        .map_err(|rejection| {
            ApiError::new(
                rejection.status(),
                "invalid_request",
                "Expected a bounded JSON media and position request",
            )
        })?
        .0;
    let created = state.create_room(request, super::client_ip(&state, remote, &headers)?)?;
    Ok((
        StatusCode::CREATED,
        [(header::CACHE_CONTROL, "no-store")],
        Json(created),
    )
        .into_response())
}
