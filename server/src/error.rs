use crate::protocol::ServerFrame;
use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};

#[derive(Debug)]
pub struct ApiError {
    pub status: StatusCode,
    pub frame: Box<ServerFrame>,
}
impl ApiError {
    pub fn new(status: StatusCode, code: &str, message: &str) -> Self {
        Self {
            status,
            frame: Box::new(ServerFrame::error(
                code,
                message,
                status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS,
                None,
            )),
        }
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let mut response = (self.status, Json(self.frame)).into_response();
        response
            .headers_mut()
            .insert("cache-control", "no-store".parse().expect("literal header"));
        response
    }
}
