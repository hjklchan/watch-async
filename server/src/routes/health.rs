use crate::AppState;
use axum::{Json, extract::State, http::header};

pub(super) async fn health() -> Json<serde_json::Value> {
    Json(
        serde_json::json!({ "status": "ok", "service": "watch-sync-server", "protocolVersion": 1 }),
    )
}
pub(super) async fn metrics(
    State(state): State<AppState>,
) -> ([(header::HeaderName, &'static str); 1], String) {
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        state.inner.metrics.render(state.room_count()),
    )
}
