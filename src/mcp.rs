use std::fs::{self, File};
use std::io::{self, BufRead, Write};
use std::path::PathBuf;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::draft;
use crate::media::{self, ImportOptions};
use crate::project::{AssetKind, Change, CustomTrackEntry, Store, StoreError};
use crate::shot_packet;

const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";
const DRAFT_SPEC_URI: &str = "director://specs/draft";

pub fn serve_stdio(store: &Store) -> anyhow::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    serve_io(store, stdin.lock(), stdout.lock())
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
                    "error": StoreError::Conflict { expected, actual }.to_string(),
                    "expected_revision": expected,
                    "actual_revision": actual,
                })
                .to_string(),
            ),
            StoreError::DraftInProgress => Self::ToolFailed(
                json!({
                    "code": "draft_in_progress",
                    "error": error.to_string(),
                })
                .to_string(),
            ),
            other => Self::ToolFailed(other.to_string()),
        }
    }
}

impl From<anyhow::Error> for RpcError {
    fn from(error: anyhow::Error) -> Self {
        Self::ToolFailed(error.to_string())
    }
}

fn handle_request(store: &Store, request: JsonRpcRequest) -> Option<JsonRpcResponse> {
    let id = request.id?;
    let result = match request.method.as_str() {
        "initialize" => Ok(handle_initialize(request.params)),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tool_definitions() })),
        "tools/call" => handle_tool_call(store, request.params),
        "resources/list" => Ok(json!({ "resources": resource_definitions() })),
        "resources/read" => handle_resource_read(request.params),
        other => Err(RpcError::MethodNotFound(format!("未知方法：{other}"))),
    };
    Some(match result {
        Ok(value) => JsonRpcResponse::ok(id, value),
        Err(RpcError::MethodNotFound(msg)) => JsonRpcResponse::error(id, -32601, msg),
        Err(RpcError::InvalidParams(msg)) => JsonRpcResponse::error(id, -32602, msg),
        Err(RpcError::ToolFailed(msg)) => JsonRpcResponse::ok(
            id,
            json!({
                "content": [{ "type": "text", "text": msg }],
                "isError": true
            }),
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
        "capabilities": {
            "tools": {},
            "resources": {}
        },
        "serverInfo": {
            "name": "director-console",
            "version": env!("CARGO_PKG_VERSION")
        },
        "instructions": "Local director-console MCP server. Always read the latest project or shot to obtain its current revision, and pass expected_revision on every write."
    })
}

fn resource_definitions() -> Value {
    json!([
        {
            "uri": DRAFT_SPEC_URI,
            "name": "draft-spec",
            "title": "Storyboard Draft Prompt & Schema",
            "description": "Creative guidelines and strict JSON Schema for authoring a director-console Draft.",
            "mimeType": "application/json"
        }
    ])
}

#[derive(Deserialize)]
struct ReadResourceParams {
    uri: String,
}

fn handle_resource_read(params: Option<Value>) -> Result<Value, RpcError> {
    let params: ReadResourceParams = parse_params(params)?;
    if params.uri != DRAFT_SPEC_URI {
        return Err(RpcError::InvalidParams(format!(
            "未知资源 URI：{}",
            params.uri
        )));
    }
    let body = serde_json::to_string_pretty(&draft_spec_value())
        .map_err(|err| RpcError::ToolFailed(err.to_string()))?;
    Ok(json!({
        "contents": [{
            "uri": DRAFT_SPEC_URI,
            "mimeType": "application/json",
            "text": body
        }]
    }))
}

fn draft_spec_value() -> Value {
    let schema: Value = serde_json::from_str(draft::SCHEMA).unwrap_or(Value::Null);
    json!({
        "fps": 24,
        "instructions": draft::PROMPT,
        "schema": schema
    })
}

#[derive(Deserialize)]
struct ToolCallParams {
    name: String,
    #[serde(default)]
    arguments: Value,
}

fn handle_tool_call(store: &Store, params: Option<Value>) -> Result<Value, RpcError> {
    let params: ToolCallParams = parse_params(params)?;
    let args = if params.arguments.is_null() {
        json!({})
    } else {
        params.arguments
    };
    let output = match params.name.as_str() {
        "list_projects" => serde_json::to_value(store.list()?)
            .map_err(|err| RpcError::ToolFailed(err.to_string()))?,
        "create_project" => {
            #[derive(Deserialize)]
            struct Args {
                title: String,
                premise: String,
            }
            let args: Args = parse_args(args)?;
            serde_json::to_value(store.create(args.title, args.premise)?)
                .map_err(|err| RpcError::ToolFailed(err.to_string()))?
        }
        "get_project" => {
            #[derive(Deserialize)]
            struct Args {
                project_id: String,
            }
            let args: Args = parse_args(args)?;
            let project = store.load(&args.project_id)?;
            let ready_shot_ids: Vec<String> = project
                .draft
                .shots
                .iter()
                .filter(|shot| project.shot_ready_to_generate(shot))
                .map(|shot| shot.id.clone())
                .collect();
            let mut value = serde_json::to_value(&project)
                .map_err(|err| RpcError::ToolFailed(err.to_string()))?;
            if let Some(map) = value.as_object_mut() {
                map.insert("ready_shot_ids".into(), json!(ready_shot_ids));
            }
            value
        }
        "get_shot" => {
            #[derive(Deserialize)]
            struct Args {
                project_id: String,
                shot_id: String,
            }
            let args: Args = parse_args(args)?;
            let project = store.load(&args.project_id)?;
            let root = store.project_dir(&args.project_id)?;
            let packet = shot_packet(&project, &args.shot_id, &root)?;
            let mut value = serde_json::to_value(packet)
                .map_err(|err| RpcError::ToolFailed(err.to_string()))?;
            if let Some(shot) = project.draft.shots.iter().find(|s| s.id == args.shot_id)
                && let Some(map) = value.as_object_mut()
            {
                let upstream_approved = shot
                    .handoff_from_shot_id
                    .as_deref()
                    .map(|id| project.shot_approved_take(id).is_some());
                map.insert(
                    "handoff_status".into(),
                    json!({
                        "batch_id": shot.batch_id,
                        "handoff_from_shot_id": shot.handoff_from_shot_id,
                        "handoff_note": shot.handoff_note,
                        "upstream_approved": upstream_approved,
                        "ready_to_generate": project.shot_ready_to_generate(shot),
                    }),
                );
            }
            value
        }
        "get_draft_spec" => draft_spec_value(),
        "apply_change" => {
            #[derive(Deserialize)]
            struct Args {
                project_id: String,
                expected_revision: u64,
                change: Change,
            }
            let args: Args = parse_args(args)?;
            let project =
                media::apply(store, &args.project_id, args.expected_revision, args.change)?;
            serde_json::to_value(project).map_err(|err| RpcError::ToolFailed(err.to_string()))?
        }
        "import_media" => {
            #[derive(Deserialize)]
            struct Args {
                project_id: String,
                expected_revision: u64,
                kind: AssetKind,
                file_path: PathBuf,
                #[serde(default)]
                shot_id: Option<String>,
                #[serde(default)]
                offset_frames: u32,
                #[serde(default)]
                generation_batch_id: Option<String>,
                #[serde(default)]
                custom_track_id: Option<String>,
                #[serde(default)]
                custom_entry: Option<CustomTrackEntry>,
            }
            let args: Args = parse_args(args)?;
            let custom_track_entry = match (args.custom_track_id, args.custom_entry) {
                (None, None) => None,
                (Some(track_id), Some(entry)) => Some((track_id, entry)),
                _ => {
                    return Err(RpcError::InvalidParams(
                        "custom_track_id 与 custom_entry 必须同时提供".into(),
                    ));
                }
            };
            let options = ImportOptions {
                expected_revision: args.expected_revision,
                kind: args.kind,
                shot_id: args.shot_id,
                offset_frames: args.offset_frames,
                custom_track_entry,
                generation_batch_id: args.generation_batch_id,
                character_id: None,
                character_audio_label: None,
            };
            let result = media::import_file(store, &args.project_id, &args.file_path, options)?;
            serde_json::to_value(result).map_err(|err| RpcError::ToolFailed(err.to_string()))?
        }
        "get_video_frames" => {
            #[derive(Deserialize)]
            struct Args {
                project_id: String,
                asset_id: String,
            }
            let args: Args = parse_args(args)?;
            let project = store.load(&args.project_id)?;
            let asset = project
                .assets
                .iter()
                .find(|asset| asset.id == args.asset_id)
                .ok_or(StoreError::NotFound)?;
            if asset.kind != AssetKind::Video {
                return Err(RpcError::ToolFailed("只有视频素材可以读取逐帧时间".into()));
            }
            let path = store
                .project_dir(&args.project_id)?
                .join("media")
                .join(&asset.filename);
            let times_us = media::video_frame_times(&path)?;
            json!({
                "project_id": args.project_id,
                "asset_id": args.asset_id,
                "times_us": times_us
            })
        }
        "check_export" => {
            #[derive(Deserialize)]
            struct Args {
                project_id: String,
                #[serde(default)]
                expected_revision: Option<u64>,
            }
            let args: Args = parse_args(args)?;
            let revision =
                media::preflight_export(store, &args.project_id, args.expected_revision)?;
            json!({
                "project_id": args.project_id,
                "revision": revision,
                "ready": true
            })
        }
        "export_edit_package" => {
            #[derive(Deserialize)]
            struct Args {
                project_id: String,
                #[serde(default)]
                expected_revision: Option<u64>,
                output_path: PathBuf,
            }
            let args: Args = parse_args(args)?;
            let (mut archive, revision) =
                media::export_selected(store, &args.project_id, args.expected_revision)?;
            if let Some(parent) = args.output_path.parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent)
                    .with_context(|| format!("无法创建导出目录 {}", parent.display()))?;
            }
            let mut out = File::create(&args.output_path)
                .with_context(|| format!("无法创建导出文件 {}", args.output_path.display()))?;
            let bytes = io::copy(&mut archive, &mut out)
                .with_context(|| format!("无法写入导出文件 {}", args.output_path.display()))?;
            out.flush().context("无法刷新导出文件")?;
            json!({
                "project_id": args.project_id,
                "revision": revision,
                "output_path": args.output_path,
                "bytes": bytes
            })
        }
        other => return Err(RpcError::MethodNotFound(format!("未知工具：{other}"))),
    };

    let text = serde_json::to_string_pretty(&output)
        .map_err(|err| RpcError::ToolFailed(err.to_string()))?;
    Ok(json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false
    }))
}

fn parse_params<T: for<'de> Deserialize<'de>>(params: Option<Value>) -> Result<T, RpcError> {
    let value = params.ok_or_else(|| RpcError::InvalidParams("缺少 params".into()))?;
    serde_json::from_value(value).map_err(|err| RpcError::InvalidParams(format!("参数无效：{err}")))
}

fn parse_args<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T, RpcError> {
    serde_json::from_value(value)
        .map_err(|err| RpcError::InvalidParams(format!("工具参数无效：{err}")))
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "list_projects",
            "description": "List all local director-console projects with their IDs, titles, and current revisions.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "create_project",
            "description": "Create a new director-console project from a title and story premise.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Non-empty project title." },
                    "premise": { "type": "string", "description": "Story premise and creative requirements." }
                },
                "required": ["title", "premise"],
                "additionalProperties": false
            }
        },
        {
            "name": "get_project",
            "description": "Load the full project state (revision, fps, draft, assets, audio cues, generation_batches, custom_tracks).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string" }
                },
                "required": ["project_id"],
                "additionalProperties": false
            }
        },
        {
            "name": "get_shot",
            "description": "Load a shot work packet containing revision, scene/location/character details, primary_reference_asset_id, absolute media paths, takes with comments, and generation_batches.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string" },
                    "shot_id": { "type": "string" }
                },
                "required": ["project_id", "shot_id"],
                "additionalProperties": false
            }
        },
        {
            "name": "get_draft_spec",
            "description": "Get the storyboard draft writing instructions and strict JSON Schema so the host agent can author a Draft directly.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "apply_change",
            "description": "Apply a structural, batch, track, reference, audio, or review mutation to a project using optimistic locking (expected_revision). Supported change.type values: update_project, set_draft, edit_draft, set_generation_batches, set_custom_tracks, add_reference, set_primary_reference, remove_reference, add_audio, move_audio, remove_audio, set_take_status, select_take, add_comment.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string" },
                    "expected_revision": { "type": "integer", "minimum": 0 },
                    "change": {
                        "type": "object",
                        "description": "Tagged union with field 'type' (snake_case Change variant) and its payload fields."
                    }
                },
                "required": ["project_id", "expected_revision", "change"],
                "additionalProperties": false
            }
        },
        {
            "name": "import_media",
            "description": "Import a local image, audio, or video file into the project and optionally attach it to a shot, custom track entry, or shared_clip generation batch.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string" },
                    "expected_revision": { "type": "integer", "minimum": 0 },
                    "kind": { "type": "string", "enum": ["image", "audio", "video"] },
                    "file_path": { "type": "string", "description": "Absolute or readable local path to the media file." },
                    "shot_id": { "type": "string" },
                    "offset_frames": { "type": "integer", "minimum": 0 },
                    "generation_batch_id": { "type": "string", "description": "Attach a single shared video to a shared_clip batch." },
                    "custom_track_id": { "type": "string" },
                    "custom_entry": { "type": "object" }
                },
                "required": ["project_id", "expected_revision", "kind", "file_path"],
                "additionalProperties": false
            }
        },
        {
            "name": "get_video_frames",
            "description": "Inspect presentation timestamps (times_us) of every frame in a video asset via ffprobe.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string" },
                    "asset_id": { "type": "string" }
                },
                "required": ["project_id", "asset_id"],
                "additionalProperties": false
            }
        },
        {
            "name": "check_export",
            "description": "Preflight-check whether selected takes exist on disk and match optional expected_revision before exporting.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string" },
                    "expected_revision": { "type": "integer", "minimum": 0 }
                },
                "required": ["project_id"],
                "additionalProperties": false
            }
        },
        {
            "name": "export_edit_package",
            "description": "Export selected takes and edit-list.json as a ZIP package to output_path.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": { "type": "string" },
                    "expected_revision": { "type": "integer", "minimum": 0 },
                    "output_path": { "type": "string", "description": "Destination .zip file path." }
                },
                "required": ["project_id", "output_path"],
                "additionalProperties": false
            }
        }
    ])
}

#[cfg(test)]
mod tests {
    use std::io::Cursor;

    use serde_json::{Value, json};
    use tempfile::TempDir;

    use super::serve_io;
    use crate::project::Store;

    fn run_rpc(store: &Store, requests: Vec<Value>) -> Vec<Value> {
        let input = requests
            .into_iter()
            .map(|req| req.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        let mut output = Vec::new();
        serve_io(store, Cursor::new(input.into_bytes()), &mut output).expect("serve_io");
        let text = String::from_utf8(output).expect("utf8");
        text.lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).expect("json response"))
            .collect()
    }

    fn parse_tool_payload(response: &Value) -> Value {
        let text = response["result"]["content"][0]["text"]
            .as_str()
            .expect("tool text");
        serde_json::from_str(text).expect("tool json payload")
    }

    #[test]
    fn mcp_lifecycle_draft_and_conflict_flow() {
        let dir = TempDir::new().expect("tempdir");
        let store = Store::new(dir.path()).expect("store");

        let responses = run_rpc(
            &store,
            vec![
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": { "protocolVersion": "2025-03-26" }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "method": "notifications/initialized"
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 2,
                    "method": "tools/list"
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 3,
                    "method": "resources/read",
                    "params": { "uri": "director://specs/draft" }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 4,
                    "method": "tools/call",
                    "params": {
                        "name": "create_project",
                        "arguments": {
                            "title": "Rainy Alley",
                            "premise": "A courier spots a glowing letter in a rainy alley."
                        }
                    }
                }),
            ],
        );

        assert_eq!(responses.len(), 4);
        assert_eq!(responses[0]["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(
            responses[1]["result"]["tools"]
                .as_array()
                .expect("tools")
                .len(),
            10
        );
        let spec_text = responses[2]["result"]["contents"][0]["text"]
            .as_str()
            .expect("spec text");
        assert!(spec_text.contains("\"fps\": 24"));

        let created = parse_tool_payload(&responses[3]);
        let project_id = created["id"].as_str().expect("project id").to_owned();
        assert_eq!(created["revision"], 0);

        let draft_responses = run_rpc(
            &store,
            vec![
                json!({
                    "jsonrpc": "2.0",
                    "id": 5,
                    "method": "tools/call",
                    "params": {
                        "name": "apply_change",
                        "arguments": {
                            "project_id": project_id,
                            "expected_revision": 0,
                            "change": {
                                "type": "set_draft",
                                "draft": {
                                    "outline": "Courier finds a glowing letter.",
                                    "characters": [{ "id": "courier", "name": "Courier", "description": "Raincoat." }],
                                    "locations": [{ "id": "alley", "name": "Alley", "description": "Wet stone." }],
                                    "scenes": [{ "id": "SC1", "title": "Discovery", "location_id": "alley", "description": "Night rain." }],
                                    "shots": [{
                                        "id": "S01",
                                        "scene_id": "SC1",
                                        "title": "Pick up letter",
                                        "action": "Courier crouches by the puddle.",
                                        "camera": "Medium shot",
                                        "duration_frames": 48,
                                        "character_ids": ["courier"],
                                        "reference_requirements": ["Wet alley night keyframe"]
                                    }]
                                }
                            }
                        }
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 6,
                    "method": "tools/call",
                    "params": {
                        "name": "get_shot",
                        "arguments": {
                            "project_id": project_id,
                            "shot_id": "S01"
                        }
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 7,
                    "method": "tools/call",
                    "params": {
                        "name": "apply_change",
                        "arguments": {
                            "project_id": project_id,
                            "expected_revision": 0,
                            "change": {
                                "type": "update_project",
                                "title": "Stale",
                                "premise": "Stale"
                            }
                        }
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 8,
                    "method": "tools/call",
                    "params": {
                        "name": "list_projects",
                        "arguments": {}
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 9,
                    "method": "tools/call",
                    "params": {
                        "name": "get_draft_spec",
                        "arguments": {}
                    }
                }),
                json!({
                    "jsonrpc": "2.0",
                    "id": 10,
                    "method": "tools/call",
                    "params": {
                        "name": "check_export",
                        "arguments": {
                            "project_id": project_id,
                            "expected_revision": 1
                        }
                    }
                }),
            ],
        );

        assert_eq!(draft_responses[0]["result"]["isError"], false);
        assert_eq!(parse_tool_payload(&draft_responses[0])["revision"], 1);

        let shot = parse_tool_payload(&draft_responses[1]);
        assert_eq!(shot["shot"]["id"], "S01");
        assert_eq!(shot["revision"], 1);

        assert_eq!(draft_responses[2]["result"]["isError"], true);
        let conflict = parse_tool_payload(&draft_responses[2]);
        assert_eq!(conflict["code"], "revision_conflict");
        assert_eq!(conflict["expected_revision"], 0);
        assert_eq!(conflict["actual_revision"], 1);

        assert_eq!(draft_responses[3]["result"]["isError"], false);
        let projects = parse_tool_payload(&draft_responses[3]);
        assert_eq!(projects.as_array().expect("projects").len(), 1);
        assert_eq!(projects[0]["id"], project_id);

        assert_eq!(draft_responses[4]["result"]["isError"], false);
        let spec = parse_tool_payload(&draft_responses[4]);
        assert_eq!(spec["fps"], 24);

        assert_eq!(draft_responses[5]["result"]["isError"], true);
        assert_eq!(
            draft_responses[5]["result"]["content"][0]["text"],
            "请先选用至少一个通过审查的版本"
        );
    }
}
