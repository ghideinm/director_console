//! Stdio MCP server: the write interface for agents. Tool input schemas are generated from the
//! argument types, so they always match what the server accepts.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::sync::OnceLock;

use anyhow::Context;
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::library::{self, CardPayload};
use crate::media;
use crate::project::{
    Asset, AssetKind, Attach, Batch, Change, Character, DraftInput, Location, Project, Scene, Shot,
    Store, StoreError, Take, Track, TrackEntry, TrackRole,
};

const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";
const DRAFT_SPEC_URI: &str = "director://specs/draft";
const DRAFT_GUIDE: &str = include_str!("draft-guide.md");
const INSTRUCTIONS: &str = "Local director_console MCP server; the web console only views projects and records reviews. \
Read the project or shot first to learn its current revision, and pass it as expected_revision on every write. \
apply_changes applies a list of changes atomically as one revision; prefer small upsert patches over rewriting whole collections. \
A batch is one generation covering several shots; video versions, review comments and approval belong to batches.";

pub fn serve_stdio(store: &Store) -> anyhow::Result<()> {
    serve_io(store, io::stdin().lock(), io::stdout().lock())
}

pub fn serve_io<R: BufRead, W: Write>(
    store: &Store,
    reader: R,
    mut writer: W,
) -> anyhow::Result<()> {
    for line in reader.lines() {
        let line = line.context("读取 MCP 输入失败")?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<JsonRpcRequest>(trimmed) {
            Ok(request) => handle_request(store, request),
            Err(error) => Some(JsonRpcResponse::error(
                Value::Null,
                -32700,
                format!("JSON 解析失败：{error}"),
            )),
        };
        if let Some(response) = response {
            serde_json::to_writer(&mut writer, &response).context("写入 MCP 响应失败")?;
            writer.write_all(b"\n").context("写入 MCP 换行失败")?;
            writer.flush().context("刷新 MCP 输出失败")?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct JsonRpcRequest {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Option<Value>,
}

#[derive(Serialize)]
struct JsonRpcResponse {
    jsonrpc: &'static str,
    id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<JsonRpcError>,
}

#[derive(Serialize)]
struct JsonRpcError {
    code: i64,
    message: String,
}

impl JsonRpcResponse {
    fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    fn error(id: Value, code: i64, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
            }),
        }
    }
}

enum RpcError {
    InvalidParams(String),
    MethodNotFound(String),
    ToolFailed(String),
}

impl From<StoreError> for RpcError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict { expected, actual } => Self::ToolFailed(
                json!({
                    "code": "revision_conflict",
                    "error": error.to_string(),
                    "expected_revision": expected,
                    "actual_revision": actual,
                })
                .to_string(),
            ),
            other => Self::ToolFailed(other.to_string()),
        }
    }
}

impl From<anyhow::Error> for RpcError {
    fn from(error: anyhow::Error) -> Self {
        Self::ToolFailed(format!("{error:#}"))
    }
}

impl From<serde_json::Error> for RpcError {
    fn from(error: serde_json::Error) -> Self {
        Self::ToolFailed(error.to_string())
    }
}

type ToolResult<T> = Result<T, RpcError>;

fn handle_request(store: &Store, request: JsonRpcRequest) -> Option<JsonRpcResponse> {
    let id = request.id?;
    let result = match request.method.as_str() {
        "initialize" => Ok(handle_initialize(request.params)),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({
            "tools": tools()
                .iter()
                .map(|tool| json!({ "name": tool.name, "description": tool.description, "inputSchema": tool.schema }))
                .collect::<Vec<_>>()
        })),
        "tools/call" => handle_tool_call(store, request.params),
        "resources/list" => Ok(json!({ "resources": [{
            "uri": DRAFT_SPEC_URI,
            "name": "draft-spec",
            "title": "Storyboard draft guide and schema",
            "description": "Writing guidelines and the JSON Schema of the set_draft payload.",
            "mimeType": "application/json"
        }] })),
        "resources/read" => handle_resource_read(request.params),
        other => Err(RpcError::MethodNotFound(format!("未知方法：{other}"))),
    };
    Some(match result {
        Ok(value) => JsonRpcResponse::ok(id, value),
        Err(RpcError::MethodNotFound(message)) => JsonRpcResponse::error(id, -32601, message),
        Err(RpcError::InvalidParams(message)) => JsonRpcResponse::error(id, -32602, message),
        Err(RpcError::ToolFailed(message)) => JsonRpcResponse::ok(
            id,
            json!({ "content": [{ "type": "text", "text": message }], "isError": true }),
        ),
    })
}

fn handle_initialize(params: Option<Value>) -> Value {
    let requested = params
        .as_ref()
        .and_then(|value| value.get("protocolVersion"))
        .and_then(Value::as_str)
        .filter(|version| !version.trim().is_empty())
        .unwrap_or(DEFAULT_PROTOCOL_VERSION);
    json!({
        "protocolVersion": requested,
        "capabilities": { "tools": {}, "resources": {} },
        "serverInfo": { "name": "director_console", "version": env!("CARGO_PKG_VERSION") },
        "instructions": INSTRUCTIONS
    })
}

#[derive(Deserialize)]
struct ReadResourceParams {
    uri: String,
}

fn handle_resource_read(params: Option<Value>) -> ToolResult<Value> {
    let params: ReadResourceParams = parse(params.unwrap_or(Value::Null))?;
    if params.uri != DRAFT_SPEC_URI {
        return Err(RpcError::InvalidParams(format!(
            "未知资源 URI：{}",
            params.uri
        )));
    }
    Ok(json!({ "contents": [{
        "uri": DRAFT_SPEC_URI,
        "mimeType": "application/json",
        "text": serde_json::to_string_pretty(&draft_spec())?
    }] }))
}

fn draft_spec() -> Value {
    json!({ "fps": 24, "instructions": DRAFT_GUIDE, "schema": schema::<DraftInput>() })
}

#[derive(Deserialize)]
struct ToolCallParams {
    name: String,
    #[serde(default)]
    arguments: Value,
}

fn handle_tool_call(store: &Store, params: Option<Value>) -> ToolResult<Value> {
    let params: ToolCallParams = parse(params.unwrap_or(Value::Null))?;
    let tool = tools()
        .iter()
        .find(|tool| tool.name == params.name)
        .ok_or_else(|| RpcError::MethodNotFound(format!("未知工具：{}", params.name)))?;
    let arguments = if params.arguments.is_null() {
        json!({})
    } else {
        params.arguments
    };
    let output = (tool.run)(store, arguments)?;
    Ok(json!({
        "content": [{ "type": "text", "text": serde_json::to_string_pretty(&output)? }],
        "isError": false
    }))
}

fn parse<T: DeserializeOwned>(value: Value) -> ToolResult<T> {
    serde_json::from_value(value)
        .map_err(|error| RpcError::InvalidParams(format!("参数无效：{error}")))
}

fn schema<T: JsonSchema>() -> Value {
    let mut value = serde_json::to_value(schemars::schema_for!(T)).expect("schemas serialize");
    if let Some(object) = value.as_object_mut() {
        object.remove("$schema");
        object.remove("title");
    }
    value
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

type Handler = Box<dyn Fn(&Store, Value) -> ToolResult<Value> + Send + Sync>;

struct Tool {
    name: &'static str,
    description: &'static str,
    schema: Value,
    run: Handler,
}

fn tool<A, R>(
    name: &'static str,
    description: &'static str,
    run: fn(&Store, A) -> ToolResult<R>,
) -> Tool
where
    A: DeserializeOwned + JsonSchema + 'static,
    R: Serialize + 'static,
{
    Tool {
        name,
        description,
        schema: schema::<A>(),
        run: Box::new(move |store, arguments| {
            Ok(serde_json::to_value(run(store, parse(arguments)?)?)?)
        }),
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct NoArgs {}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ProjectArgs {
    project_id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CreateProject {
    title: String,
    #[serde(default)]
    premise: String,
    /// Optional directory path (or .../project.sqlite3) where the project should be stored.
    #[serde(default)]
    path: Option<PathBuf>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct OpenProject {
    /// Directory containing project.sqlite3, or the path to project.sqlite3 itself.
    path: PathBuf,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ShotArgs {
    project_id: String,
    shot_id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ApplyChanges {
    project_id: String,
    expected_revision: u64,
    /// Applied in order, atomically, as one new revision.
    changes: Vec<Change>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ImportMedia {
    project_id: String,
    expected_revision: u64,
    kind: AssetKind,
    /// Readable local path of a JPG/PNG/WebP image, WAV/MP3/M4A/OGG audio or MP4/WebM video.
    file_path: PathBuf,
    #[serde(default)]
    attach: Option<Attach>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct BatchArgs {
    project_id: String,
    expected_revision: u64,
    batch_id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct AssetArgs {
    project_id: String,
    asset_id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CheckExport {
    project_id: String,
    #[serde(default)]
    expected_revision: Option<u64>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ExportPackage {
    project_id: String,
    #[serde(default)]
    expected_revision: Option<u64>,
    /// Destination .zip path.
    output_path: PathBuf,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CardArgs {
    card_id: String,
}

#[derive(Deserialize, JsonSchema)]
struct SaveCard {
    /// Omit to create a new card.
    #[serde(default)]
    card_id: Option<String>,
    #[serde(flatten)]
    card: CardPayload,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct AddCardMedia {
    card_id: String,
    kind: AssetKind,
    file_path: PathBuf,
    #[serde(default)]
    label: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CardAssetArgs {
    card_id: String,
    asset_id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ImportCard {
    project_id: String,
    expected_revision: u64,
    card_id: String,
    /// Character to replace; defaults to the character linked to the card, else a new one.
    #[serde(default)]
    character_id: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PublishCharacter {
    project_id: String,
    expected_revision: u64,
    character_id: String,
}

fn tools() -> &'static [Tool] {
    static TOOLS: OnceLock<Vec<Tool>> = OnceLock::new();
    TOOLS.get_or_init(|| {
        vec![
            tool("list_projects", "List local projects with their IDs, titles and revisions.", |store, NoArgs {}| {
                Ok(store.list()?)
            }),
            tool("create_project", "Create an empty project in the default data dir or at an optional local directory path.", |store, args: CreateProject| {
                Ok(store.create_at(args.title, args.premise, args.path)?)
            }),
            tool(
                "open_project",
                "Register and open an existing local project from any directory or project.sqlite3 path.",
                |store, args: OpenProject| Ok(store.open(&args.path)?),
            ),
            tool(
                "close_project",
                "Remove an externally mounted project from the project list without deleting any files on disk.",
                |store, args: ProjectArgs| {
                    store.close(&args.project_id)?;
                    Ok(json!({ "closed": args.project_id }))
                },
            ),
            tool(
                "get_project",
                "Load the whole project: draft, batches with versions and reviews, tracks and assets, plus ready_batch_ids (batches whose upstream handoff is approved).",
                |store, args: ProjectArgs| project_view(store.load(&args.project_id)?),
            ),
            tool(
                "get_shot",
                "Load one shot's work packet: scene, location, cast, references, all track entries covering it, its batch with versions and review notes, and absolute paths of the media involved.",
                |store, args: ShotArgs| {
                    let project = store.load(&args.project_id)?;
                    Ok(serde_json::to_value(shot_packet(store, &project, &args.shot_id)?)?)
                },
            ),
            tool(
                "get_draft_spec",
                "Get the guide and JSON Schema for writing a first draft with a set_draft change.",
                |_, NoArgs {}| Ok(draft_spec()),
            ),
            tool(
                "apply_changes",
                "Apply a list of changes atomically as one revision. Use upsert/remove for shots, characters, locations, scenes, tracks and batches (merge-patch by id), upsert_track_entry for track cards, reorder_shots for the edit order, and the take/comment changes for review.",
                |store, args: ApplyChanges| Ok(store.apply(&args.project_id, Some(args.expected_revision), args.changes)?),
            ),
            tool(
                "import_media",
                "Copy a local media file into the project, optionally attaching it as a batch version, a batch head frame, a track entry asset or a character portrait/voice.",
                |store, args: ImportMedia| {
                    Ok(media::import_file(
                        store,
                        &args.project_id,
                        args.expected_revision,
                        args.kind,
                        &args.file_path,
                        args.attach,
                    )?)
                },
            ),
            tool(
                "extract_batch_head",
                "Take the last frame of the upstream (`after`) batch's approved version and set it as this batch's head frame.",
                |store, args: BatchArgs| {
                    Ok(media::extract_batch_head(store, &args.project_id, args.expected_revision, &args.batch_id)?)
                },
            ),
            tool(
                "get_video_frames",
                "Presentation timestamps (times_us) of every frame of a video asset.",
                |store, args: AssetArgs| {
                    let project = store.load(&args.project_id)?;
                    let asset = project.asset(&args.asset_id).ok_or(StoreError::NotFound)?;
                    if asset.kind != AssetKind::Video {
                        return Err(RpcError::ToolFailed("只有视频素材可以读取逐帧时间".into()));
                    }
                    let times_us = media::video_frame_times(&store.media_path(&args.project_id, asset)?)?;
                    Ok(json!({ "asset_id": args.asset_id, "times_us": times_us }))
                },
            ),
            tool(
                "check_export",
                "Check that every selected batch version exists and its segment frames resolve, before exporting.",
                |store, args: CheckExport| {
                    let revision = media::preflight_export(store, &args.project_id, args.expected_revision)?;
                    Ok(json!({ "revision": revision, "ready": true }))
                },
            ),
            tool(
                "export_edit_package",
                "Write the edit package ZIP (each selected source video once, plus edit-list.json with every shot's source window) to output_path.",
                |store, args: ExportPackage| {
                    let (mut archive, revision) =
                        media::export_package(store, &args.project_id, args.expected_revision)?;
                    if let Some(parent) = args.output_path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
                        fs::create_dir_all(parent).with_context(|| format!("无法创建导出目录 {}", parent.display()))?;
                    }
                    let mut output = File::create(&args.output_path)
                        .with_context(|| format!("无法创建导出文件 {}", args.output_path.display()))?;
                    let bytes = io::copy(&mut archive, &mut output).context("无法写入导出文件")?;
                    Ok(json!({ "revision": revision, "output_path": args.output_path, "bytes": bytes }))
                },
            ),
            tool("list_character_cards", "List the shared character card library.", |store, NoArgs {}| {
                Ok(library::list_cards(store)?)
            }),
            tool("get_character_card", "Load one library card.", |store, args: CardArgs| {
                Ok(library::get_card(store, &args.card_id)?)
            }),
            tool(
                "save_character_card",
                "Create a library card, or update card_id. image_ids reorders existing images; audio_labels relabels voices.",
                |store, args: SaveCard| Ok(library::save_card(store, args.card_id.as_deref(), args.card)?),
            ),
            tool("delete_character_card", "Delete a library card and its media.", |store, args: CardArgs| {
                library::delete_card(store, &args.card_id)?;
                Ok(json!({ "deleted": args.card_id }))
            }),
            tool(
                "add_character_card_media",
                "Copy a local image or voice sample into a library card.",
                |store, args: AddCardMedia| {
                    Ok(library::add_card_media(store, &args.card_id, args.kind, &args.file_path, &args.label)?)
                },
            ),
            tool(
                "remove_character_card_media",
                "Remove an image or voice sample from a library card.",
                |store, args: CardAssetArgs| Ok(library::remove_card_media(store, &args.card_id, &args.asset_id)?),
            ),
            tool(
                "import_character_card",
                "Copy a library card into the project as a character, in one revision.",
                |store, args: ImportCard| {
                    Ok(library::import_card(
                        store,
                        &args.project_id,
                        args.expected_revision,
                        &args.card_id,
                        args.character_id,
                    )?)
                },
            ),
            tool(
                "publish_character",
                "Save a project character to the library (replacing its linked card) and link it.",
                |store, args: PublishCharacter| {
                    let (project, card) =
                        library::publish_character(store, &args.project_id, args.expected_revision, &args.character_id)?;
                    Ok(json!({ "project": project, "card": card }))
                },
            ),
        ]
    })
}

#[derive(Serialize)]
struct ProjectView {
    #[serde(flatten)]
    project: Project,
    ready_batch_ids: Vec<String>,
}

fn project_view(project: Project) -> ToolResult<ProjectView> {
    let ready_batch_ids = project
        .batches
        .iter()
        .filter(|batch| project.batch_ready(batch))
        .map(|batch| batch.id.clone())
        .collect();
    Ok(ProjectView {
        project,
        ready_batch_ids,
    })
}

#[derive(Serialize)]
struct ShotPacket<'a> {
    project_id: &'a str,
    project_title: &'a str,
    revision: u64,
    fps: u32,
    outline: &'a str,
    shot: &'a Shot,
    start_frame: u64,
    scene: Option<&'a Scene>,
    location: Option<&'a Location>,
    characters: Vec<&'a Character>,
    primary_reference_asset_id: Option<&'a str>,
    reference_asset_ids: Vec<&'a str>,
    track_entries: Vec<PacketEntry<'a>>,
    batch: Option<PacketBatch<'a>>,
    media: Vec<MediaPath<'a>>,
}

#[derive(Serialize)]
struct PacketEntry<'a> {
    track_id: &'a str,
    track_title: &'a str,
    role: TrackRole,
    #[serde(flatten)]
    entry: &'a TrackEntry,
}

#[derive(Serialize)]
struct PacketBatch<'a> {
    #[serde(flatten)]
    batch: &'a Batch,
    /// This shot's position in the batch and its resolved source frames `[from, to)`.
    segment_index: usize,
    from_frame: u32,
    to_frame: u32,
    ready: bool,
    upstream_approved_take: Option<&'a Take>,
}

#[derive(Serialize)]
struct MediaPath<'a> {
    #[serde(flatten)]
    asset: &'a Asset,
    path: PathBuf,
}

fn shot_packet<'a>(
    store: &Store,
    project: &'a Project,
    shot_id: &str,
) -> ToolResult<ShotPacket<'a>> {
    let shot = project
        .shot(shot_id)
        .ok_or_else(|| RpcError::ToolFailed(format!("找不到镜头 {shot_id}")))?;
    let start_frame = project
        .draft
        .shots
        .iter()
        .take_while(|item| item.id != shot_id)
        .map(|item| u64::from(item.duration_frames))
        .sum();
    let scene = project
        .draft
        .scenes
        .iter()
        .find(|item| item.id == shot.scene_id);
    let location = scene.and_then(|scene| {
        project
            .draft
            .locations
            .iter()
            .find(|item| item.id == scene.location_id)
    });
    let characters = project.shot_characters(shot_id);
    let reference_asset_ids = project.shot_references(shot_id);
    let track_entries: Vec<_> = project
        .entries_covering(shot_id)
        .into_iter()
        .map(|(track, entry): (&Track, &TrackEntry)| PacketEntry {
            track_id: &track.id,
            track_title: &track.title,
            role: track.role,
            entry,
        })
        .collect();
    let batch = project.batch_of(shot_id).map(|batch| {
        let segment_index = batch
            .segments
            .iter()
            .position(|item| item.shot_id == shot_id)
            .unwrap_or(0);
        let (from_frame, to_frame) = project.segment_ranges(batch)[segment_index];
        PacketBatch {
            batch,
            segment_index,
            from_frame,
            to_frame,
            ready: project.batch_ready(batch),
            upstream_approved_take: batch
                .after
                .as_deref()
                .and_then(|id| project.batch(id))
                .and_then(|upstream| project.approved_take(upstream)),
        }
    });

    let mut ids: Vec<&str> = Vec::new();
    for character in &characters {
        ids.extend(character.image_asset_ids.iter().map(String::as_str));
        ids.extend(
            character
                .audio_refs
                .iter()
                .map(|audio| audio.asset_id.as_str()),
        );
    }
    for item in &track_entries {
        let entry = item.entry;
        for list in [
            &entry.image_asset_ids,
            &entry.audio_asset_ids,
            &entry.video_asset_ids,
        ] {
            ids.extend(list.iter().map(String::as_str));
        }
    }
    if let Some(item) = &batch {
        ids.extend(item.batch.takes.iter().map(|take| take.asset_id.as_str()));
        ids.extend(item.batch.head_asset_id.as_deref());
        ids.extend(
            item.upstream_approved_take
                .map(|take| take.asset_id.as_str()),
        );
    }
    let mut seen = HashSet::new();
    let root = store.project_dir(&project.id)?.join("media");
    let media = ids
        .into_iter()
        .filter(|id| seen.insert(*id))
        .filter_map(|id| project.asset(id))
        .map(|asset| MediaPath {
            asset,
            path: root.join(&asset.filename),
        })
        .collect();
    Ok(ShotPacket {
        project_id: &project.id,
        project_title: &project.title,
        revision: project.revision,
        fps: project.fps,
        outline: &project.draft.outline,
        shot,
        start_frame,
        scene,
        location,
        characters,
        primary_reference_asset_id: reference_asset_ids.first().copied(),
        reference_asset_ids,
        track_entries,
        batch,
        media,
    })
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use serde_json::{Value, json};
    use tempfile::TempDir;

    use super::{serve_io, tools};
    use crate::project::Store;

    fn call(store: &Store, requests: Vec<Value>) -> Vec<Value> {
        let input = requests
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n");
        let mut output = Vec::new();
        serve_io(store, Cursor::new(input.into_bytes()), &mut output).expect("serve_io");
        String::from_utf8(output)
            .expect("utf8")
            .lines()
            .map(|line| serde_json::from_str(line).expect("json response"))
            .collect()
    }

    fn tool(store: &Store, name: &str, arguments: Value) -> (bool, Value) {
        let response = call(
            store,
            vec![json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": arguments } })],
        )
        .remove(0);
        let result = &response["result"];
        let text = result["content"][0]["text"].as_str().expect("tool text");
        let payload = serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_owned()));
        (result["isError"] == true, payload)
    }

    #[test]
    fn every_tool_publishes_an_object_schema() {
        for tool in tools() {
            assert_eq!(tool.schema["type"], "object", "{}", tool.name);
        }
        let apply = tools()
            .iter()
            .find(|tool| tool.name == "apply_changes")
            .unwrap();
        let text = apply.schema.to_string();
        for change in [
            "set_draft",
            "upsert",
            "reorder_shots",
            "upsert_track_entry",
            "add_comment",
        ] {
            assert!(text.contains(change), "apply_changes schema lists {change}");
        }
        assert!(!text.contains("add_asset"), "internal changes stay private");
    }

    #[test]
    fn agents_draft_patch_and_detect_stale_revisions() {
        let dir = TempDir::new().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let responses = call(
            &store,
            vec![
                json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }),
                json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
                json!({ "jsonrpc": "2.0", "id": 2, "method": "resources/read", "params": { "uri": "director://specs/draft" } }),
            ],
        );
        assert_eq!(responses.len(), 2);
        assert_eq!(responses[0]["result"]["protocolVersion"], "2025-03-26");
        assert!(
            responses[1]["result"]["contents"][0]["text"]
                .as_str()
                .unwrap()
                .contains("\"fps\": 24")
        );

        let (_, created) = tool(&store, "create_project", json!({ "title": "Rainy Alley" }));
        let id = created["id"].as_str().unwrap().to_owned();
        let (failed, drafted) = tool(
            &store,
            "apply_changes",
            json!({ "project_id": id, "expected_revision": 0, "changes": [{
                "type": "set_draft",
                "draft": {
                    "outline": "Courier finds a glowing letter.",
                    "characters": [{ "id": "courier", "name": "Courier" }],
                    "locations": [{ "id": "alley", "name": "Alley" }],
                    "scenes": [{ "id": "SC1", "title": "Discovery", "location_id": "alley" }],
                    "shots": [
                        { "id": "S01", "scene_id": "SC1", "title": "Puddle", "duration_frames": 48, "character_ids": ["courier"] },
                        { "id": "S02", "scene_id": "SC1", "title": "Letter", "duration_frames": 24 }
                    ]
                }
            }, {
                "type": "upsert", "collection": "batches",
                "item": { "id": "M01", "segments": [{ "shot_id": "S01" }, { "shot_id": "S02" }] }
            }] }),
        );
        assert!(!failed, "{drafted}");
        assert_eq!(drafted["revision"], 1);

        let (_, packet) = tool(
            &store,
            "get_shot",
            json!({ "project_id": id, "shot_id": "S02" }),
        );
        assert_eq!(packet["batch"]["id"], "M01");
        assert_eq!(packet["batch"]["from_frame"], 48);
        assert_eq!(packet["batch"]["to_frame"], 72);
        let (_, packet) = tool(
            &store,
            "get_shot",
            json!({ "project_id": id, "shot_id": "S01" }),
        );
        assert_eq!(packet["characters"][0]["id"], "courier");

        let (failed, patched) = tool(
            &store,
            "apply_changes",
            json!({ "project_id": id, "expected_revision": 1, "changes": [
                { "type": "upsert", "collection": "shots", "item": { "id": "S02", "title": "Open the letter" } }
            ] }),
        );
        assert!(!failed, "{patched}");
        assert_eq!(patched["draft"]["shots"][1]["title"], "Open the letter");
        assert_eq!(patched["draft"]["shots"][1]["duration_frames"], 24);

        let (failed, conflict) = tool(
            &store,
            "apply_changes",
            json!({ "project_id": id, "expected_revision": 1, "changes": [{ "type": "update_outline", "outline": "Stale" }] }),
        );
        assert!(failed);
        assert_eq!(conflict["code"], "revision_conflict");
        assert_eq!(conflict["actual_revision"], 2);

        let (failed, message) = tool(&store, "check_export", json!({ "project_id": id }));
        assert!(failed);
        assert_eq!(message, "请先为至少一个批次选用通过审查的版本");
    }

    #[test]
    fn mcp_creates_opens_and_closes_external_projects() {
        let dir = TempDir::new().unwrap();
        let external = TempDir::new().unwrap();
        let store = Store::new(dir.path()).unwrap();
        let target_dir = external.path().join("ruins");

        let (failed, created) = tool(
            &store,
            "create_project",
            json!({ "title": "初入遗迹", "premise": "外置目录", "path": target_dir }),
        );
        assert!(!failed, "{created}");
        let id = created["id"].as_str().unwrap().to_owned();
        let db_path = target_dir.join("project.sqlite3");
        assert!(db_path.is_file());

        let (failed, closed) = tool(&store, "close_project", json!({ "project_id": id }));
        assert!(!failed, "{closed}");
        assert_eq!(closed["closed"], id);

        let (_, listed) = tool(&store, "list_projects", json!({}));
        assert_eq!(listed.as_array().unwrap().len(), 0);

        let (failed, opened) = tool(&store, "open_project", json!({ "path": db_path }));
        assert!(!failed, "{opened}");
        assert_eq!(opened["id"], id);
        assert_eq!(opened["title"], "初入遗迹");

        let (_, listed) = tool(&store, "list_projects", json!({}));
        assert_eq!(listed.as_array().unwrap().len(), 1);
    }
}
