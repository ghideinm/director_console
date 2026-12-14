//! Local HTTP server for the web console: read-only project views, media, and review actions.

use std::net::Ipv4Addr;
use std::path::PathBuf;

use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tower::ServiceExt;
use tower_http::services::{ServeDir, ServeFile};

use crate::library::{self, LibraryCard};
use crate::media;
use crate::project::{
    AssetKind, Change, Project, ProjectSummary, ReviewRegion, SegmentRangeInput, Store, StoreError,
    TakeStatus,
};

mod embedded_web {
    include!(concat!(env!("OUT_DIR"), "/embedded_web.rs"));
}

struct ApiError(StatusCode, String);

type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("控制台错误：{error}");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "操作失败，请查看服务日志".into(),
        )
    }
}

impl From<StoreError> for ApiError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::NotFound => Self(StatusCode::NOT_FOUND, error.to_string()),
            StoreError::Conflict { .. } => Self(StatusCode::CONFLICT, error.to_string()),
            StoreError::Invalid(message) => Self(StatusCode::BAD_REQUEST, message),
            StoreError::Other(error) => Self::internal(format!("{error:#}")),
        }
    }
}

impl From<std::convert::Infallible> for ApiError {
    fn from(value: std::convert::Infallible) -> Self {
        match value {}
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

pub async fn serve(store: Store, port: u16, web_dir: Option<PathBuf>) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let port = listener.local_addr()?.port();
    let local = LocalOrigin {
        ip: format!("127.0.0.1:{port}"),
        host: format!("localhost:{port}"),
    };
    let app = build_router(store, local, web_dir)?;
    println!("导演控制台已启动 http://127.0.0.1:{port}");
    axum::serve(listener, app).await?;
    Ok(())
}

pub(crate) fn build_router(
    store: Store,
    local: LocalOrigin,
    web_dir: Option<PathBuf>,
) -> anyhow::Result<Router> {
    let web_routes = match web_dir {
        Some(web) => {
            let modules = web.join("dist/modules");
            anyhow::ensure!(
                web.join("dist/app.js").is_file() && modules.is_dir(),
                "指定的前端目录 {} 尚未构建，请运行 pnpm run build:web",
                web.display()
            );
            Router::new()
                .route_service("/", ServeFile::new(web.join("index.html")))
                .route_service("/style.css", ServeFile::new(web.join("style.css")))
                .route_service("/app.js", ServeFile::new(web.join("dist/app.js")))
                .nest_service("/modules", ServeDir::new(modules))
        }
        None => {
            anyhow::ensure!(
                embedded_web::HAS_EMBEDDED_WEB,
                "前端资源未内嵌，请先运行 pnpm run build:web 并重新编译，或使用 --web-dir 指定前端目录"
            );
            Router::new()
                .route("/", get(|| async { serve_embedded("/") }))
                .route("/style.css", get(|| async { serve_embedded("/style.css") }))
                .route("/app.js", get(|| async { serve_embedded("/app.js") }))
                .route("/modules/{*path}", get(serve_embedded_module))
        }
    };
    Ok(web_routes
        .route("/api/projects", get(list))
        .route("/api/projects/{id}", get(load))
        .route("/api/projects/{id}/revision", get(revision))
        .route("/api/projects/{id}/review", post(review))
        .route("/api/projects/{id}/media/{asset_id}", get(get_media))
        .route(
            "/api/projects/{id}/media/{asset_id}/frames",
            get(get_media_frames),
        )
        .route("/api/character-cards", get(list_cards))
        .route(
            "/api/character-cards/{card_id}/media/{asset_id}",
            get(get_card_media),
        )
        .layer(middleware::from_fn(no_store))
        .layer(middleware::from_fn_with_state(local, require_loopback))
        .with_state(store))
}

fn serve_embedded(path: &str) -> Response {
    match embedded_web::embedded_asset(path) {
        Some((content_type, bytes)) => (
            [(header::CONTENT_TYPE, HeaderValue::from_static(content_type))],
            bytes,
        )
            .into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn serve_embedded_module(Path(path): Path<String>) -> Response {
    serve_embedded(&format!("/modules/{path}"))
}

/// Scripts, data and media must never mix versions; thumbnails opt back into caching.
async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

#[derive(Clone)]
pub(crate) struct LocalOrigin {
    pub(crate) ip: String,
    pub(crate) host: String,
}

async fn require_loopback(
    State(local): State<LocalOrigin>,
    request: Request,
    next: Next,
) -> Response {
    let headers = request.headers();
    let host = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let host_allowed = host.is_some_and(|host| host == local.ip || host == local.host);
    let origin_allowed = headers.get(header::ORIGIN).is_none_or(|value| {
        value
            .to_str()
            .ok()
            .and_then(|value| value.strip_prefix("http://"))
            == host
    });
    let fetch_allowed = headers
        .get("sec-fetch-site")
        .is_none_or(|value| value != "cross-site");
    if !host_allowed || !origin_allowed || !fetch_allowed {
        return ApiError(StatusCode::FORBIDDEN, "请从本机控制台地址访问".into()).into_response();
    }
    next.run(request).await
}

async fn blocking<T, F>(operation: F) -> ApiResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> ApiResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(ApiError::internal)?
}

async fn list(State(store): State<Store>) -> ApiResult<Json<Vec<ProjectSummary>>> {
    blocking(move || Ok(Json(store.list()?))).await
}

async fn load(State(store): State<Store>, Path(id): Path<String>) -> ApiResult<Json<Project>> {
    blocking(move || Ok(Json(store.load(&id)?))).await
}

#[derive(Serialize)]
struct Revision {
    revision: u64,
}

async fn revision(State(store): State<Store>, Path(id): Path<String>) -> ApiResult<Json<Revision>> {
    blocking(move || {
        Ok(Json(Revision {
            revision: store.revision(&id)?,
        }))
    })
    .await
}

/// The review actions the web console may take. They address versions by ID and apply to the
/// latest revision, so concurrent agent edits never block a review.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Review {
    SetTakeStatus {
        batch_id: String,
        take_id: String,
        status: TakeStatus,
    },
    SelectTake {
        batch_id: String,
        take_id: Option<String>,
    },
    AddComment {
        batch_id: String,
        take_id: String,
        at_ms: u64,
        text: String,
        #[serde(default)]
        region: Option<ReviewRegion>,
    },
    RemoveTake {
        batch_id: String,
        take_id: String,
    },
    RemoveReferenceImage {
        asset_id: String,
        #[serde(default)]
        shot_id: Option<String>,
        #[serde(default)]
        batch_id: Option<String>,
    },
    ToggleShotBatch {
        batch_id: String,
        shot_id: String,
    },
    SetBatchSegments {
        batch_id: String,
        ranges: Vec<SegmentRangeInput>,
    },
}

impl From<Review> for Change {
    fn from(review: Review) -> Self {
        match review {
            Review::SetTakeStatus {
                batch_id,
                take_id,
                status,
            } => Self::SetTakeStatus {
                batch_id,
                take_id,
                status,
            },
            Review::SelectTake { batch_id, take_id } => Self::SelectTake { batch_id, take_id },
            Review::AddComment {
                batch_id,
                take_id,
                at_ms,
                text,
                region,
            } => Self::AddComment {
                batch_id,
                take_id,
                at_ms,
                text,
                region,
            },
            Review::RemoveTake { batch_id, take_id } => Self::RemoveTake { batch_id, take_id },
            Review::RemoveReferenceImage {
                asset_id,
                shot_id,
                batch_id,
            } => Self::RemoveReferenceImage {
                asset_id,
                shot_id,
                batch_id,
            },
            Review::ToggleShotBatch { batch_id, shot_id } => {
                Self::ToggleShotBatch { batch_id, shot_id }
            }
            Review::SetBatchSegments { batch_id, ranges } => {
                Self::SetBatchSegments { batch_id, ranges }
            }
        }
    }
}

async fn review(
    State(store): State<Store>,
    Path(id): Path<String>,
    Json(review): Json<Review>,
) -> ApiResult<Json<Project>> {
    blocking(move || Ok(Json(store.apply(&id, None, vec![review.into()])?))).await
}

#[derive(Deserialize)]
struct MediaQuery {
    w: Option<u32>,
}

fn media_file(store: &Store, id: &str, asset_id: &str) -> ApiResult<(PathBuf, AssetKind)> {
    let project = store.load(id)?;
    let asset = project.asset(asset_id).ok_or(StoreError::NotFound)?;
    Ok((store.media_path(id, asset)?, asset.kind))
}

async fn get_media(
    State(store): State<Store>,
    Path((id, asset_id)): Path<(String, String)>,
    Query(query): Query<MediaQuery>,
    request: Request,
) -> ApiResult<Response> {
    let (path, cached) = blocking(move || {
        let (path, kind) = media_file(&store, &id, &asset_id)?;
        Ok(match query.w {
            Some(width) if kind == AssetKind::Image => {
                let thumbnail = media::thumbnail(&path, &asset_id, width);
                let cached = thumbnail != path;
                (thumbnail, cached)
            }
            _ => (path, false),
        })
    })
    .await?;
    let mut response = ServeFile::new(path).oneshot(request).await?.into_response();
    if cached {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    Ok(response)
}

#[derive(Serialize)]
struct VideoFrameTimes {
    times_us: Vec<i64>,
}

async fn get_media_frames(
    State(store): State<Store>,
    Path((id, asset_id)): Path<(String, String)>,
) -> ApiResult<Json<VideoFrameTimes>> {
    blocking(move || {
        let (path, kind) = media_file(&store, &id, &asset_id)?;
        if kind != AssetKind::Video {
            return Err(ApiError(
                StatusCode::BAD_REQUEST,
                "只有视频素材可以读取逐帧时间".into(),
            ));
        }
        Ok(Json(VideoFrameTimes {
            times_us: media::video_frame_times(&path)?,
        }))
    })
    .await
}

async fn list_cards(State(store): State<Store>) -> ApiResult<Json<Vec<LibraryCard>>> {
    blocking(move || Ok(Json(library::list_cards(&store)?))).await
}

async fn get_card_media(
    State(store): State<Store>,
    Path((card_id, asset_id)): Path<(String, String)>,
    request: Request,
) -> ApiResult<Response> {
    let path = blocking(move || Ok(library::card_media_path(&store, &card_id, &asset_id)?)).await?;
    Ok(ServeFile::new(path).oneshot(request).await?.into_response())
}
