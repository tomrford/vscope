use axum::extract::{Path, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::json;
use tower_http::cors::CorsLayer;

use crate::core::RuntimeCore;
use crate::mcp::{JsonRpcRequest, McpOutcome, handle_rpc};
use crate::model::PersistentId;

#[derive(Clone)]
pub struct AppState {
    pub core: RuntimeCore,
    pub version: String,
}

pub fn build_router(core: RuntimeCore, version: impl Into<String>) -> Router {
    let state = AppState {
        core,
        version: version.into(),
    };

    Router::new()
        .route("/health", get(handle_health))
        .route("/snapshots/{id}/samples", get(handle_snapshot_samples))
        .route(
            "/mcp",
            post(handle_mcp_post)
                .get(handle_mcp_method_not_allowed)
                .delete(handle_mcp_delete),
        )
        .layer(CorsLayer::permissive())
        .with_state(state)
}

async fn handle_health() -> impl IntoResponse {
    Json(json!({ "status": "ok" }))
}

async fn handle_snapshot_samples(
    State(state): State<AppState>,
    Path(raw_id): Path<String>,
) -> Response {
    let Ok(id) = PersistentId::new(raw_id) else {
        return (StatusCode::BAD_REQUEST, "Invalid snapshot request.").into_response();
    };

    match state.core.read_snapshot_samples(id).await {
        Ok(Some(blob)) => {
            let mut headers = HeaderMap::new();
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            );
            insert_header(
                &mut headers,
                "x-vscope-snapshot-id",
                blob.snapshot_id.as_str(),
            );
            insert_header(&mut headers, "x-vscope-sample-format", &blob.format);
            insert_header(
                &mut headers,
                "x-vscope-channel-count",
                &blob.channel_count.to_string(),
            );
            insert_header(
                &mut headers,
                "x-vscope-sample-count",
                &blob.sample_count.to_string(),
            );
            insert_header(
                &mut headers,
                "x-vscope-byte-length",
                &blob.byte_length.to_string(),
            );
            (StatusCode::OK, headers, blob.data).into_response()
        }
        Ok(None) => (StatusCode::NOT_FOUND, "Snapshot samples not found.").into_response(),
        Err(_) => (StatusCode::BAD_REQUEST, "Failed to read snapshot samples.").into_response(),
    }
}

async fn handle_mcp_post(
    State(state): State<AppState>,
    Json(req): Json<JsonRpcRequest>,
) -> Response {
    match handle_rpc(&state.core, &state.version, req).await {
        McpOutcome::Notification => StatusCode::ACCEPTED.into_response(),
        McpOutcome::Initialize {
            response,
            session_id,
        } => {
            let mut headers = HeaderMap::new();
            insert_header(&mut headers, "mcp-session-id", &session_id);
            (StatusCode::OK, headers, Json(response)).into_response()
        }
        McpOutcome::Response(response) => (StatusCode::OK, Json(response)).into_response(),
    }
}

async fn handle_mcp_method_not_allowed() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}

async fn handle_mcp_delete() -> StatusCode {
    StatusCode::NO_CONTENT
}

fn insert_header(headers: &mut HeaderMap, name: &'static str, value: &str) {
    if let (Ok(name), Ok(val)) = (
        HeaderName::from_bytes(name.as_bytes()),
        HeaderValue::from_str(value),
    ) {
        headers.insert(name, val);
    }
}
