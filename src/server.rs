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
        .route("/api/projects/open", post(open_project))
        .route("/api/projects/{id}", get(load))
        .route("/api/projects/{id}/close", post(close_project))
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

#[derive(Deserialize)]
struct OpenProjectRequest {
    path: PathBuf,
}

async fn open_project(
    State(store): State<Store>,
    Json(body): Json<OpenProjectRequest>,
) -> ApiResult<Json<ProjectSummary>> {
    blocking(move || Ok(Json(store.open(&body.path)?))).await
}

async fn close_project(
    State(store): State<Store>,
    Path(id): Path<String>,
) -> ApiResult<Json<serde_json::Value>> {
    blocking(move || {
        store.close(&id)?;
        Ok(Json(json!({ "closed": id })))
    })
    .await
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

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::Method;
    use serde_json::Value;
    use tempfile::TempDir;

    use super::*;
    use crate::project::Store;

    fn test_app() -> (TempDir, Store, Router) {
        let dir = TempDir::new().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let local = LocalOrigin {
            ip: "127.0.0.1:7356".into(),
            host: "localhost:7356".into(),
        };
        let router = build_router(store.clone(), local, None).unwrap();
        (dir, store, router)
    }

    fn local_get(uri: &str) -> Request {
        Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:7356")
            .body(Body::empty())
            .unwrap()
    }

    #[tokio::test]
    async fn loopback_guard_blocks_foreign_host_origin_and_cross_site() {
        let (_dir, _store, app) = test_app();

        // Foreign Host
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/projects")
                    .header(header::HOST, "evil.example:7356")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);

        // Foreign Origin with loopback Host
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/projects")
                    .header(header::HOST, "127.0.0.1:7356")
                    .header(header::ORIGIN, "http://evil.example")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);

        // Cross-site fetch
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/projects")
                    .header(header::HOST, "127.0.0.1:7356")
                    .header("sec-fetch-site", "cross-site")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);

        // Allowed localhost Host + matching Origin
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/api/projects")
                    .header(header::HOST, "localhost:7356")
                    .header(header::ORIGIN, "http://localhost:7356")
                    .header("sec-fetch-site", "same-origin")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    }

    #[tokio::test]
    async fn embedded_web_and_api_routes_return_expected_statuses_and_headers() {
        let (_dir, store, app) = test_app();
        let created = store.create("测试片".into(), "简介".into()).unwrap();

        let root = app.clone().oneshot(local_get("/")).await.unwrap();
        assert_eq!(root.status(), StatusCode::OK);
        assert_eq!(
            root.headers()[header::CONTENT_TYPE],
            "text/html; charset=utf-8"
        );
        assert_eq!(root.headers()[header::CACHE_CONTROL], "no-store");

        let css = app.clone().oneshot(local_get("/style.css")).await.unwrap();
        assert_eq!(css.status(), StatusCode::OK);
        assert_eq!(
            css.headers()[header::CONTENT_TYPE],
            "text/css; charset=utf-8"
        );

        let app_js = app.clone().oneshot(local_get("/app.js")).await.unwrap();
        assert_eq!(app_js.status(), StatusCode::OK);
        assert_eq!(
            app_js.headers()[header::CONTENT_TYPE],
            "text/javascript; charset=utf-8"
        );

        let missing_module = app
            .clone()
            .oneshot(local_get("/modules/does-not-exist.js"))
            .await
            .unwrap();
        assert_eq!(missing_module.status(), StatusCode::NOT_FOUND);

        let missing_project = app
            .clone()
            .oneshot(local_get("/api/projects/not-a-uuid"))
            .await
            .unwrap();
        assert_eq!(missing_project.status(), StatusCode::NOT_FOUND);

        let rev_res = app
            .clone()
            .oneshot(local_get(&format!("/api/projects/{}/revision", created.id)))
            .await
            .unwrap();
        assert_eq!(rev_res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(rev_res.into_body(), 1024 * 16)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["revision"], 0);

        // Invalid review request maps StoreError::Invalid -> 400 Bad Request
        let bad_review = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/projects/{}/review", created.id))
                    .header(header::HOST, "127.0.0.1:7356")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        r#"{"type":"toggle_shot_batch","batch_id":"M99","shot_id":"S01"}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(bad_review.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn open_and_close_external_project_via_http() {
        let (_dir, store, app) = test_app();
        let external = TempDir::new().unwrap();
        let ext_dir = external.path().join("external-film");
        let created = store
            .create_at("外置片".into(), String::new(), Some(ext_dir.clone()))
            .unwrap();
        store.close(&created.id).unwrap();

        let open_res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/projects/open")
                    .header(header::HOST, "127.0.0.1:7356")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({ "path": ext_dir.join("project.sqlite3") }).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(open_res.status(), StatusCode::OK);
        assert_eq!(store.list().unwrap().len(), 1);

        let close_res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/projects/{}/close", created.id))
                    .header(header::HOST, "127.0.0.1:7356")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(close_res.status(), StatusCode::OK);
        assert!(store.list().unwrap().is_empty());
        assert!(ext_dir.join("project.sqlite3").is_file());
    }
}
