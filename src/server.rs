use std::io;
use std::net::Ipv4Addr;
use std::path::PathBuf;

use axum::body::Body;
use axum::extract::rejection::QueryRejection;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;
use tower::ServiceExt;
use tower_http::services::{ServeDir, ServeFile};

use crate::library::{self, CardPayload, LibraryCard};
use crate::media::{self, ImportOptions, Intake, MAX_UPLOAD_BYTES};
use crate::project::{
    AssetKind, Change, CustomTrackEntry, Project, ProjectSummary, Store, StoreError,
};

#[derive(Debug)]
enum ApiError {
    Message(StatusCode, String),
    RevisionConflict { expected: u64, actual: u64 },
}

type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    fn invalid(message: impl Into<String>) -> Self {
        Self::Message(StatusCode::BAD_REQUEST, message.into())
    }

    fn internal(error: impl std::fmt::Display) -> Self {
        eprintln!("控制台错误：{error}");
        Self::Message(
            StatusCode::INTERNAL_SERVER_ERROR,
            "操作失败，请查看服务日志".into(),
        )
    }
}

impl From<StoreError> for ApiError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::NotFound => Self::Message(StatusCode::NOT_FOUND, error.to_string()),
            StoreError::Conflict { expected, actual } => {
                Self::RevisionConflict { expected, actual }
            }
            StoreError::DraftInProgress => Self::Message(StatusCode::LOCKED, error.to_string()),
            StoreError::Invalid(_) => Self::invalid(error.to_string()),
            StoreError::Other(error) => Self::internal(error),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        match self {
            Self::Message(StatusCode::LOCKED, message) => (
                StatusCode::LOCKED,
                Json(json!({ "error": message, "code": "draft_in_progress" })),
            )
                .into_response(),
            Self::Message(status, message) => {
                (status, Json(json!({ "error": message }))).into_response()
            }
            Self::RevisionConflict { expected, actual } => revision_headers(
                (
                    StatusCode::CONFLICT,
                    Json(json!({
                        "error": StoreError::Conflict { expected, actual }.to_string(),
                        "code": "revision_conflict",
                        "expected_revision": expected,
                        "actual_revision": actual
                    })),
                )
                    .into_response(),
                expected,
                actual,
            ),
        }
    }
}

fn revision_headers(mut response: Response, expected: u64, actual: u64) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert("x-expected-revision", HeaderValue::from(expected));
    headers.insert("x-current-revision", HeaderValue::from(actual));
    response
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
        .layer(middleware::from_fn(no_store))
        .route("/api/projects", get(list).post(create))
        .route("/api/projects/{id}", get(load))
        .route("/api/projects/{id}/draft", post(generate))
        .route("/api/projects/{id}/changes", post(apply))
        .route(
            "/api/projects/{id}/character-cards/import",
            post(import_library_card),
        )
        .route(
            "/api/projects/{id}/characters/{character_id}/publish",
            post(publish_character_card),
        )
        .route(
            "/api/character-cards",
            get(list_character_cards).post(create_character_card),
        )
        .route(
            "/api/character-cards/{card_id}",
            get(get_character_card)
                .put(update_character_card)
                .delete(delete_character_card),
        )
        .route(
            "/api/character-cards/{card_id}/media",
            post(upload_character_card_media)
                .layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES as usize + 64 * 1024)),
        )
        .route(
            "/api/character-cards/{card_id}/media/{asset_id}",
            get(get_character_card_media).delete(delete_character_card_media),
        )
        .route(
            "/api/projects/{id}/assets",
            post(upload).layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES as usize + 64 * 1024)),
        )
        .route(
            "/api/projects/{id}/shots/{shot_id}/handoff-frame",
            post(extract_handoff_frame),
        )
        .route("/api/projects/{id}/media/{asset_id}", get(get_media))
        .route(
            "/api/projects/{id}/media/{asset_id}/frames",
            get(get_media_frames).layer(middleware::from_fn(no_store)),
        )
        .route(
            "/api/projects/{id}/export",
            get(export)
                .head(check_export)
                .layer(middleware::from_fn(no_store)),
        )
        .route(
            "/api/projects/{id}/export/check",
            get(export_check).layer(middleware::from_fn(no_store)),
        )
        .layer(middleware::from_fn_with_state(local, require_loopback))
        .with_state(store);
    println!("导演控制台已启动 http://127.0.0.1:{port}");
    axum::serve(listener, app).await?;
    Ok(())
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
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
        return ApiError::Message(StatusCode::FORBIDDEN, "请从本机控制台地址访问".into())
            .into_response();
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
                    StoreError::Other(error) => ApiError::Message(
                        StatusCode::BAD_GATEWAY,
                        format!("生成草稿失败。{error:#}"),
                    ),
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
    let mut generation_batch_id = None;
    let mut character_id = None;
    let mut character_audio_label = None;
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
                        return Err(ApiError::Message(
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
            Some("generation_batch_id") if generation_batch_id.is_none() => {
                generation_batch_id = Some(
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
            Some("character_id") if character_id.is_none() => {
                character_id = Some(
                    field
                        .text()
                        .await
                        .map_err(|e| ApiError::invalid(e.body_text()))?,
                );
            }
            Some("character_audio_label") if character_audio_label.is_none() => {
                character_audio_label = Some(
                    field
                        .text()
                        .await
                        .map_err(|e| ApiError::invalid(e.body_text()))?,
                );
            }
            _ => return Err(ApiError::invalid("素材字段未知或重复")),
        }
    }
    let filename = filename.ok_or_else(|| ApiError::invalid("请选择素材文件"))?;
    let expected_revision = revision.ok_or_else(|| ApiError::invalid("缺少项目版本"))?;
    let kind: AssetKind = kind.ok_or_else(|| ApiError::invalid("缺少素材类型"))?;
    if generation_batch_id.is_some()
        && (kind != AssetKind::Video
            || shot_id.is_some()
            || offset.is_some()
            || custom_track_id.is_some()
            || custom_entry.is_some())
    {
        return Err(ApiError::invalid("共用原片批次只能单独导入视频"));
    }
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
                generation_batch_id,
                character_id,
                character_audio_label,
            },
        )?;
        Ok((StatusCode::CREATED, Json(result)))
    })
    .await
}

#[derive(Deserialize)]
struct HandoffFrameRequest {
    expected_revision: u64,
}

async fn extract_handoff_frame(
    State(store): State<Store>,
    Path((id, shot_id)): Path<(String, String)>,
    Json(body): Json<HandoffFrameRequest>,
) -> ApiResult<impl IntoResponse> {
    blocking(move || {
        let result =
            media::extract_last_frame_for_handoff(&store, &id, &shot_id, body.expected_revision)?;
        Ok((StatusCode::CREATED, Json(result)))
    })
    .await
}

fn parse_field<T: std::str::FromStr>(value: &str, label: &str) -> ApiResult<T> {
    value
        .parse()
        .map_err(|_| ApiError::invalid(format!("{label}无效")))
}

#[derive(Deserialize)]
struct MediaQuery {
    w: Option<u32>,
}

fn ensure_image_thumbnail(src: &std::path::Path, asset_id: &str, width: u32) -> PathBuf {
    let w = width.clamp(32, 640);
    let Some(media_dir) = src.parent() else {
        return src.to_path_buf();
    };
    let thumbs_dir = media_dir.join(".thumbs");
    let thumb_path = thumbs_dir.join(format!("{asset_id}_w{w}.jpg"));
    if thumb_path.exists() {
        return thumb_path;
    }
    if std::fs::create_dir_all(&thumbs_dir).is_err() {
        return src.to_path_buf();
    }
    let tmp_path = thumbs_dir.join(format!("{asset_id}_w{w}_{}.tmp.jpg", uuid::Uuid::new_v4()));
    let filter = format!("scale='min({w},iw)':-2:flags=lanczos");
    let status = std::process::Command::new("ffmpeg")
        .args(["-y", "-v", "error", "-i"])
        .arg(src)
        .args(["-vf", &filter, "-frames:v", "1", "-q:v", "4"])
        .arg(&tmp_path)
        .status();
    if matches!(status, Ok(s) if s.success()) && tmp_path.exists() {
        if std::fs::rename(&tmp_path, &thumb_path).is_ok() {
            return thumb_path;
        }
        let _ = std::fs::remove_file(&tmp_path);
        if thumb_path.exists() {
            return thumb_path;
        }
    } else {
        let _ = std::fs::remove_file(&tmp_path);
    }
    src.to_path_buf()
}

async fn get_media(
    State(store): State<Store>,
    Path((id, asset_id)): Path<(String, String)>,
    Query(query): Query<MediaQuery>,
    request: Request,
) -> ApiResult<Response> {
    let req_w = query.w;
    let (path, is_thumb) = blocking(move || {
        let (path, kind) = media_file(&store, &id, &asset_id)?;
        if kind == AssetKind::Image
            && let Some(w) = req_w
        {
            let thumb = ensure_image_thumbnail(&path, &asset_id, w);
            let used_thumb = thumb != path;
            return Ok((thumb, used_thumb));
        }
        Ok((path, false))
    })
    .await?;
    let mut response = ServeFile::new(path).oneshot(request).await?.into_response();
    if is_thumb {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    Ok(response)
}

fn media_file(store: &Store, id: &str, asset_id: &str) -> Result<(PathBuf, AssetKind), StoreError> {
    let project = store.load(id)?;
    let asset = project
        .assets
        .iter()
        .find(|asset| asset.id == asset_id)
        .ok_or(StoreError::NotFound)?;
    let path = store.project_dir(id)?.join("media").join(&asset.filename);
    Ok((path, asset.kind))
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
            return Err(ApiError::invalid("只有视频素材可以读取逐帧时间"));
        }
        let times_us = media::video_frame_times(&path)?;
        Ok(Json(VideoFrameTimes { times_us }))
    })
    .await
}

#[derive(Deserialize)]
struct ExportQuery {
    expected_revision: Option<u64>,
}

type ExportRevision = Result<Query<ExportQuery>, QueryRejection>;

fn expected_export_revision(query: ExportRevision) -> ApiResult<Option<u64>> {
    query
        .map(|Query(query)| query.expected_revision)
        .map_err(|_| ApiError::invalid("导出修订号无效"))
}

const EXPORT_DISPOSITION: &str = "attachment; filename=\"director-edit.zip\"";

fn export_response(revision: u64) -> axum::http::response::Builder {
    Response::builder()
        .header(header::CONTENT_TYPE, "application/zip")
        .header(header::CONTENT_DISPOSITION, EXPORT_DISPOSITION)
        .header("x-current-revision", HeaderValue::from(revision))
}

async fn check_export(
    State(store): State<Store>,
    Path(id): Path<String>,
    query: ExportRevision,
) -> ApiResult<Response> {
    let revision = preflight_export(store, id, query).await?;
    export_response(revision)
        .body(Body::empty())
        .map_err(ApiError::internal)
}

async fn export_check(
    State(store): State<Store>,
    Path(id): Path<String>,
    query: ExportRevision,
) -> ApiResult<Response> {
    let revision = preflight_export(store, id, query).await?;
    Ok((
        StatusCode::NO_CONTENT,
        [("x-current-revision", HeaderValue::from(revision))],
    )
        .into_response())
}

async fn preflight_export(store: Store, id: String, query: ExportRevision) -> ApiResult<u64> {
    let expected = expected_export_revision(query)?;
    blocking(move || Ok(media::preflight_export(&store, &id, expected)?)).await
}

async fn export(
    State(store): State<Store>,
    Path(id): Path<String>,
    query: ExportRevision,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let expected = expected_export_revision(query)?;
        let (file, revision) =
            blocking(move || Ok(media::export_selected(&store, &id, expected)?)).await?;
        let size = file.metadata().map_err(ApiError::internal)?.len();
        let reader = ReaderStream::new(tokio::fs::File::from_std(file));
        export_response(revision)
            .header(header::CONTENT_LENGTH, size)
            .body(Body::from_stream(reader))
            .map_err(ApiError::internal)
    };
    match result.await {
        Ok(response) => response,
        Err(error) => {
            let mut response = if accepts_html(&headers) {
                export_html_error(error)
            } else {
                error.into_response()
            };
            response
                .headers_mut()
                .insert(header::VARY, HeaderValue::from_static("Accept"));
            response
        }
    }
}

fn export_html_error(error: ApiError) -> Response {
    let (status, title, message) = match &error {
        ApiError::RevisionConflict { expected, actual } => (
            StatusCode::CONFLICT,
            "项目已更新",
            format!(
                "当前项目修订为 {actual}，导出请求使用修订 {expected}。请重新打开项目并核对选用版本。"
            ),
        ),
        ApiError::Message(status, message) => (*status, "导出选用素材失败", escape_html(message)),
    };
    let page = format!(
        "<!doctype html>
         <html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>{title}</title></head>
         <body><h1>{title}</h1><p>{message}</p><p><a href=\"/\">返回导演控制台</a></p></body></html>"
    );
    let response = (status, Html(page)).into_response();
    if let ApiError::RevisionConflict { expected, actual } = error {
        return revision_headers(response, expected, actual);
    }
    response
}

fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn accepts_html(headers: &HeaderMap) -> bool {
    let mut html = 0.0_f32;
    let mut json = 0.0_f32;
    for value in headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|value| value.to_str().ok())
    {
        for item in value.split(',') {
            let mut parts = item.trim().split(';');
            let mime = parts.next().unwrap_or_default().trim();
            let quality = parts
                .find_map(|part| part.trim().strip_prefix("q="))
                .map_or(1.0, |value| value.trim().parse().unwrap_or(0.0));
            if mime.eq_ignore_ascii_case("text/html") {
                html = html.max(quality);
            } else if mime.eq_ignore_ascii_case("application/json") {
                json = json.max(quality);
            }
        }
    }
    html > 0.0 && html >= json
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

async fn list_character_cards(State(store): State<Store>) -> ApiResult<Json<Vec<LibraryCard>>> {
    blocking(move || Ok(Json(library::list_cards(&store)?))).await
}

async fn get_character_card(
    State(store): State<Store>,
    Path(card_id): Path<String>,
) -> ApiResult<Json<LibraryCard>> {
    blocking(move || Ok(Json(library::get_card(&store, &card_id)?))).await
}

async fn create_character_card(
    State(store): State<Store>,
    Json(payload): Json<CardPayload>,
) -> ApiResult<(StatusCode, Json<LibraryCard>)> {
    blocking(move || {
        Ok((
            StatusCode::CREATED,
            Json(library::create_card(&store, payload)?),
        ))
    })
    .await
}

async fn update_character_card(
    State(store): State<Store>,
    Path(card_id): Path<String>,
    Json(payload): Json<CardPayload>,
) -> ApiResult<Json<LibraryCard>> {
    blocking(move || Ok(Json(library::update_card(&store, &card_id, payload)?))).await
}

async fn delete_character_card(
    State(store): State<Store>,
    Path(card_id): Path<String>,
) -> ApiResult<StatusCode> {
    blocking(move || {
        library::delete_card(&store, &card_id)?;
        Ok(StatusCode::NO_CONTENT)
    })
    .await
}

#[derive(Serialize)]
struct CardMediaResult {
    card: LibraryCard,
    asset: crate::project::Asset,
}

async fn upload_character_card_media(
    State(store): State<Store>,
    Path(card_id): Path<String>,
    mut multipart: Multipart,
) -> ApiResult<(StatusCode, Json<CardMediaResult>)> {
    let staging = tempfile::tempdir().map_err(ApiError::internal)?;
    let source = staging.path().join("upload");
    let mut filename = None;
    let mut kind = None;
    let mut label = String::new();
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
                let mut file = tokio::fs::File::create(&source)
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
                        return Err(ApiError::Message(
                            StatusCode::PAYLOAD_TOO_LARGE,
                            "素材超过 512 MB".into(),
                        ));
                    }
                    file.write_all(&chunk).await.map_err(ApiError::internal)?;
                }
                file.flush().await.map_err(ApiError::internal)?;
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
            Some("label") => {
                label = field
                    .text()
                    .await
                    .map_err(|e| ApiError::invalid(e.body_text()))?;
            }
            _ => return Err(ApiError::invalid("角色卡素材字段未知或重复")),
        }
    }
    let filename = filename.ok_or_else(|| ApiError::invalid("请选择素材文件"))?;
    let kind: AssetKind = kind.ok_or_else(|| ApiError::invalid("缺少素材类型"))?;
    blocking(move || {
        let _keep = staging;
        let (card, asset) =
            library::add_card_media(&store, &card_id, kind, &filename, &source, label)?;
        Ok((StatusCode::CREATED, Json(CardMediaResult { card, asset })))
    })
    .await
}

async fn get_character_card_media(
    State(store): State<Store>,
    Path((card_id, asset_id)): Path<(String, String)>,
    request: Request,
) -> ApiResult<Response> {
    let (_, path) =
        blocking(move || Ok(library::card_media_path(&store, &card_id, &asset_id)?)).await?;
    let response = ServeFile::new(path).oneshot(request).await?;
    Ok(response.into_response())
}

async fn delete_character_card_media(
    State(store): State<Store>,
    Path((card_id, asset_id)): Path<(String, String)>,
) -> ApiResult<Json<LibraryCard>> {
    blocking(move || {
        Ok(Json(library::remove_card_media(
            &store, &card_id, &asset_id,
        )?))
    })
    .await
}

#[derive(Deserialize)]
struct ImportCardRequest {
    expected_revision: u64,
    card_id: String,
    #[serde(default)]
    character_id: Option<String>,
}

async fn import_library_card(
    State(store): State<Store>,
    Path(id): Path<String>,
    Json(req): Json<ImportCardRequest>,
) -> ApiResult<Json<Project>> {
    blocking(move || {
        Ok(Json(library::import_card_to_project(
            &store,
            &id,
            req.expected_revision,
            &req.card_id,
            req.character_id,
        )?))
    })
    .await
}

#[derive(Serialize)]
struct PublishCardResponse {
    project: Project,
    card: LibraryCard,
}

async fn publish_character_card(
    State(store): State<Store>,
    Path((id, character_id)): Path<(String, String)>,
    Json(rev): Json<Revision>,
) -> ApiResult<Json<PublishCardResponse>> {
    blocking(move || {
        let (project, card) = library::publish_character_to_library(
            &store,
            &id,
            rev.expected_revision,
            &character_id,
        )?;
        Ok(Json(PublishCardResponse { project, card }))
    })
    .await
}
