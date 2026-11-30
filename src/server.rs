use std::io;
use std::net::Ipv4Addr;
use std::path::PathBuf;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Request, State};
use axum::http::{StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;
use tower::ServiceExt;
use tower_http::services::{ServeDir, ServeFile};

use crate::media::{self, ImportOptions, Intake, MAX_UPLOAD_BYTES};
use crate::project::{
    AssetKind, Change, CustomTrackEntry, Project, ProjectSummary, Store, StoreError,
};

#[derive(Debug)]
struct ApiError(StatusCode, String);

type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    fn invalid(message: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, message.into())
    }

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
            StoreError::Invalid(_) => Self::invalid(error.to_string()),
            StoreError::Other(error) => Self::internal(error),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

pub async fn serve(store: Store, port: u16) -> anyhow::Result<()> {
    let web = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("web");
    let modules = web.join("dist/modules");
    anyhow::ensure!(
        web.join("dist/app.js").is_file() && modules.is_dir(),
        "前端未构建，请在项目根目录运行 npm run build:web"
    );
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    let port = listener.local_addr()?.port();
    let local = LocalOrigin {
        ip: format!("127.0.0.1:{port}"),
        host: format!("localhost:{port}"),
    };
    let app = Router::new()
        .route_service("/", ServeFile::new(web.join("index.html")))
        .route_service("/style.css", ServeFile::new(web.join("style.css")))
        .route_service("/app.js", ServeFile::new(web.join("dist/app.js")))
        .nest_service("/modules", ServeDir::new(modules))
        .layer(middleware::from_fn(no_frontend_cache))
        .route("/api/projects", get(list).post(create))
        .route("/api/projects/{id}", get(load))
        .route("/api/projects/{id}/draft", post(generate))
        .route("/api/projects/{id}/changes", post(apply))
        .route(
            "/api/projects/{id}/assets",
            post(upload).layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES as usize + 64 * 1024)),
        )
        .route("/api/projects/{id}/media/{asset_id}", get(get_media))
        .route("/api/projects/{id}/export", get(export))
        .layer(middleware::from_fn_with_state(local, require_loopback))
        .with_state(store);
    println!("导演控制台已启动 http://127.0.0.1:{port}");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn no_frontend_cache(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}

#[derive(Clone)]
struct LocalOrigin {
    ip: String,
    host: String,
}

async fn require_loopback(
    State(local): State<LocalOrigin>,
    request: Request,
    next: Next,
) -> Response {
    let requested_host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let host_allowed = requested_host.is_some_and(|host| host == local.ip || host == local.host);
    let origin_allowed = request.headers().get(header::ORIGIN).is_none_or(|value| {
        value
            .to_str()
            .ok()
            .and_then(|value| value.strip_prefix("http://"))
            == requested_host
    });
    let fetch_allowed = request
        .headers()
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
struct ProjectSeed {
    title: String,
    premise: String,
}

async fn create(
    State(store): State<Store>,
    Json(seed): Json<ProjectSeed>,
) -> ApiResult<(StatusCode, Json<Project>)> {
    blocking(move || {
        Ok((
            StatusCode::CREATED,
            Json(store.create(seed.title, seed.premise)?),
        ))
    })
    .await
}

async fn load(State(store): State<Store>, Path(id): Path<String>) -> ApiResult<Json<Project>> {
    blocking(move || Ok(Json(store.load(&id)?))).await
}

#[derive(Deserialize)]
struct Revision {
    expected_revision: u64,
}

async fn generate(
    State(store): State<Store>,
    Path(id): Path<String>,
    Json(revision): Json<Revision>,
) -> ApiResult<Json<Project>> {
    blocking(move || {
        let project =
            crate::generate_draft(&store, &id, revision.expected_revision).map_err(|error| {
                match error {
                    StoreError::Other(error) => {
                        ApiError(StatusCode::BAD_GATEWAY, format!("生成草稿失败。{error:#}"))
                    }
                    other => other.into(),
                }
            })?;
        Ok(Json(project))
    })
    .await
}

#[derive(Deserialize)]
struct Update {
    expected_revision: u64,
    change: Change,
}

async fn apply(
    State(store): State<Store>,
    Path(id): Path<String>,
    Json(update): Json<Update>,
) -> ApiResult<Json<Project>> {
    blocking(move || {
        Ok(Json(media::apply(
            &store,
            &id,
            update.expected_revision,
            update.change,
        )?))
    })
    .await
}

async fn upload(
    State(store): State<Store>,
    Path(id): Path<String>,
    mut multipart: Multipart,
) -> ApiResult<(StatusCode, Json<media::ImportResult>)> {
    let intake = Intake::open(&store, &id)?;
    let mut filename = None;
    let mut revision = None;
    let mut kind = None;
    let mut shot_id = None;
    let mut offset = None;
    let mut custom_track_id = None;
    let mut custom_entry = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| ApiError::invalid(e.body_text()))?
    {
        match field.name() {
            Some("file") if filename.is_none() => {
                filename = field.file_name().map(str::to_owned);
                if filename.is_none() {
                    return Err(ApiError::invalid("请提供文件名"));
                }
                let mut file = tokio::fs::File::create(intake.source())
                    .await
                    .map_err(ApiError::internal)?;
                let mut length = 0;
                while let Some(chunk) = field
                    .chunk()
                    .await
                    .map_err(|e| ApiError::invalid(e.body_text()))?
                {
                    length += chunk.len() as u64;
                    if length > MAX_UPLOAD_BYTES {
                        return Err(ApiError(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "素材超过 512 MB".into(),
                        ));
                    }
                    file.write_all(&chunk).await.map_err(ApiError::internal)?;
                }
                file.flush().await.map_err(ApiError::internal)?;
            }
            Some("expected_revision") if revision.is_none() => {
                revision = Some(parse_field(
                    &field
                        .text()
                        .await
                        .map_err(|e| ApiError::invalid(e.body_text()))?,
                    "项目版本",
                )?);
            }
            Some("kind") if kind.is_none() => {
                let value = field
                    .text()
                    .await
                    .map_err(|e| ApiError::invalid(e.body_text()))?;
                kind = Some(
                    serde_json::from_value(json!(value))
                        .map_err(|_| ApiError::invalid("未知素材类型"))?,
                );
            }
            Some("shot_id") if shot_id.is_none() => {
                shot_id = Some(
                    field
                        .text()
                        .await
                        .map_err(|e| ApiError::invalid(e.body_text()))?,
                );
            }
            Some("offset_frames") if offset.is_none() => {
                offset = Some(parse_field(
                    &field
                        .text()
                        .await
                        .map_err(|e| ApiError::invalid(e.body_text()))?,
                    "声音起点",
                )?);
            }
            Some("custom_track_id") if custom_track_id.is_none() => {
                custom_track_id = Some(
                    field
                        .text()
                        .await
                        .map_err(|e| ApiError::invalid(e.body_text()))?,
                );
            }
            Some("custom_entry") if custom_entry.is_none() => {
                let value = field
                    .text()
                    .await
                    .map_err(|e| ApiError::invalid(e.body_text()))?;
                custom_entry = Some(
                    serde_json::from_str::<CustomTrackEntry>(&value)
                        .map_err(|_| ApiError::invalid("自定义标记格式无效"))?,
                );
            }
            _ => return Err(ApiError::invalid("素材字段未知或重复")),
        }
    }
    let filename = filename.ok_or_else(|| ApiError::invalid("请选择素材文件"))?;
    let expected_revision = revision.ok_or_else(|| ApiError::invalid("缺少项目版本"))?;
    let kind: AssetKind = kind.ok_or_else(|| ApiError::invalid("缺少素材类型"))?;
    let custom_track_entry = match (custom_track_id, custom_entry) {
        (None, None) => None,
        (Some(track_id), Some(entry)) if shot_id.is_none() && offset.is_none() => {
            Some((track_id, entry))
        }
        _ => return Err(ApiError::invalid("请单独提供自定义轨道和标记信息")),
    };
    blocking(move || {
        let result = intake.commit(
            &store,
            &id,
            &filename,
            ImportOptions {
                expected_revision,
                kind,
                shot_id,
                offset_frames: offset.unwrap_or(0),
                custom_track_entry,
            },
        )?;
        Ok((StatusCode::CREATED, Json(result)))
    })
    .await
}

fn parse_field<T: std::str::FromStr>(value: &str, label: &str) -> ApiResult<T> {
    value
        .parse()
        .map_err(|_| ApiError::invalid(format!("{label}无效")))
}

async fn get_media(
    State(store): State<Store>,
    Path((id, asset_id)): Path<(String, String)>,
    request: Request,
) -> ApiResult<Response> {
    let path = blocking(move || {
        let project = store.load(&id)?;
        let asset = project
            .assets
            .iter()
            .find(|asset| asset.id == asset_id)
            .ok_or(StoreError::NotFound)?;
        Ok(store.project_dir(&id)?.join("media").join(&asset.filename))
    })
    .await?;
    let response = ServeFile::new(path).oneshot(request).await?;
    Ok(response.into_response())
}

async fn export(State(store): State<Store>, Path(id): Path<String>) -> ApiResult<Response> {
    let file = blocking(move || Ok(media::export_selected(&store, &id)?)).await?;
    let size = file.metadata().map_err(ApiError::internal)?.len();
    let reader = ReaderStream::new(tokio::fs::File::from_std(file));
    let response = Response::builder()
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_LENGTH, size)
        .header(
            header::CONTENT_DISPOSITION,
            "attachment; filename=\"director-edit.zip\"",
        )
        .body(Body::from_stream(reader))
        .map_err(ApiError::internal)?;
    Ok(response)
}

impl From<std::convert::Infallible> for ApiError {
    fn from(value: std::convert::Infallible) -> Self {
        match value {}
    }
}

impl From<io::Error> for ApiError {
    fn from(error: io::Error) -> Self {
        Self::internal(error)
    }
}
