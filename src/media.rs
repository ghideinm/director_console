use std::fs::{self, File};
use std::io::{self, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::Context;
use serde::{Deserialize, Serialize};
use tempfile::{NamedTempFile, TempDir};
use uuid::Uuid;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

use crate::project::{
    Asset, AssetKind, Attach, Change, CustomTrackEntry, Project, Store, StoreError, TakeStatus,
};

pub const MAX_UPLOAD_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Serialize)]
pub struct ImportResult {
    pub project: Project,
    pub asset: Asset,
}

pub struct Intake {
    pub staging: TempDir,
    pub destination: PathBuf,
}

impl Intake {
    pub fn open(store: &Store, project_id: &str) -> Result<Self, StoreError> {
        let destination = store.project_dir(project_id)?.join("media");
        fs::create_dir_all(&destination).context("无法创建素材目录")?;
        let staging = tempfile::Builder::new()
            .prefix(".upload-")
            .tempdir_in(&destination)
            .context("无法暂存素材")?;
        Ok(Self {
            staging,
            destination,
        })
    }

    pub fn source(&self) -> PathBuf {
        self.staging.path().join("upload")
    }

    pub fn commit(
        self,
        store: &Store,
        project_id: &str,
        name: &str,
        options: ImportOptions,
    ) -> Result<ImportResult, StoreError> {
        let ImportOptions {
            expected_revision,
            kind,
            shot_id,
            offset_frames,
            custom_track_entry,
        } = options;
        let attach = match custom_track_entry {
            Some((track_id, entry)) if kind == AssetKind::Image && shot_id.is_none() => {
                Some(Attach::CustomTrackImage { track_id, entry })
            }
            Some(_) => return Err(StoreError::Invalid("自定义标记只能单独导入图片".into())),
            None => shot_id.map(|shot_id| match kind {
                AssetKind::Image => Attach::Reference { shot_id },
                AssetKind::Audio => Attach::Audio {
                    shot_id,
                    offset_frames,
                },
                AssetKind::Video => Attach::Take { shot_id },
            }),
        };
        let source = self.source();
        let size = fs::metadata(&source).context("无法读取暂存素材")?.len();
        if size == 0 || size > MAX_UPLOAD_BYTES {
            return Err(StoreError::Invalid(
                "素材大小必须在 1 字节和 512 MB 之间".into(),
            ));
        }
        let name = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
        let (extension, content_type) = file_format(name, kind)?;
        let duration_ms = probe(&source, kind)?;
        let id = Uuid::new_v4().to_string();
        let filename = format!("{id}.{extension}");
        let asset = Asset {
            id,
            kind,
            name: name.to_owned(),
            filename,
            content_type: content_type.to_owned(),
            duration_ms,
        };
        let target = self.destination.join(&asset.filename);
        fs::rename(&source, &target).context("无法保存素材")?;
        let result = store.apply(
            project_id,
            expected_revision,
            Change::AddAsset {
                asset: asset.clone(),
                attach,
            },
        );
        match result {
            Ok(project) => Ok(ImportResult { project, asset }),
            Err(error) => {
                let _ = fs::remove_file(target);
                Err(error)
            }
        }
    }
}

pub struct ImportOptions {
    pub expected_revision: u64,
    pub kind: AssetKind,
    pub shot_id: Option<String>,
    pub offset_frames: u32,
    pub custom_track_entry: Option<(String, CustomTrackEntry)>,
}

fn file_format(name: &str, kind: AssetKind) -> Result<(String, &'static str), StoreError> {
    let extension = Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let content_type = match (kind, extension.as_str()) {
        (AssetKind::Image, "jpg" | "jpeg") => "image/jpeg",
        (AssetKind::Image, "png") => "image/png",
        (AssetKind::Image, "webp") => "image/webp",
        (AssetKind::Audio, "wav") => "audio/wav",
        (AssetKind::Audio, "mp3") => "audio/mpeg",
        (AssetKind::Audio, "m4a") => "audio/mp4",
        (AssetKind::Audio, "ogg") => "audio/ogg",
        (AssetKind::Video, "mp4") => "video/mp4",
        (AssetKind::Video, "webm") => "video/webm",
        _ => return Err(StoreError::Invalid("素材扩展名与所选类型不匹配".into())),
    };
    Ok((extension, content_type))
}

#[derive(Deserialize)]
struct Probe {
    streams: Vec<Stream>,
    format: Format,
}

#[derive(Deserialize)]
struct Stream {
    codec_type: String,
    codec_name: Option<String>,
}

#[derive(Deserialize)]
struct Format {
    format_name: String,
    duration: Option<String>,
}

fn probe(path: &Path, kind: AssetKind) -> Result<Option<u64>, StoreError> {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-show_entries",
            "stream=codec_type,codec_name:format=format_name,duration",
            "-of",
            "json",
        ])
        .arg(path)
        .output()
        .context("无法启动 ffprobe，请先安装 FFmpeg")?;
    if !output.status.success() {
        return Err(StoreError::Invalid(
            "无法读取素材，请检查文件是否损坏".into(),
        ));
    }
    let data: Probe = serde_json::from_slice(&output.stdout).context("无法读取素材信息")?;
    let matches_format = |formats: &[&str]| {
        data.format
            .format_name
            .split(',')
            .any(|value| formats.contains(&value))
    };
    let valid = match kind {
        AssetKind::Image => {
            data.streams.len() == 1
                && data.streams[0].codec_type == "video"
                && data.streams[0]
                    .codec_name
                    .as_deref()
                    .is_some_and(|codec| matches!(codec, "png" | "mjpeg" | "webp"))
                && matches_format(&["png_pipe", "jpeg_pipe", "webp_pipe"])
        }
        AssetKind::Audio => {
            data.streams.iter().any(|item| item.codec_type == "audio")
                && matches_format(&["wav", "mp3", "m4a", "ogg"])
        }
        AssetKind::Video => {
            data.streams.iter().any(|item| item.codec_type == "video")
                && matches_format(&["mp4", "webm"])
        }
    };
    if !valid {
        return Err(StoreError::Invalid("文件内容与所选素材类型不匹配".into()));
    }
    if kind == AssetKind::Image {
        return Ok(None);
    }
    let duration_ms = data
        .format
        .duration
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|seconds| (seconds * 1000.0).round().max(1.0) as u64)
        .ok_or_else(|| StoreError::Invalid("无法确定素材时长".into()))?;
    Ok(Some(duration_ms))
}

pub fn apply(
    store: &Store,
    id: &str,
    expected_revision: u64,
    change: Change,
) -> Result<Project, StoreError> {
    if matches!(change, Change::AddAsset { .. }) {
        return Err(StoreError::Invalid("添加素材请使用导入功能".into()));
    }
    store.apply(id, expected_revision, change)
}

#[derive(Serialize)]
struct EditManifest<'a> {
    title: &'a str,
    fps: u32,
    revision: u64,
    shots: Vec<EditShot<'a>>,
}

#[derive(Serialize)]
struct EditShot<'a> {
    shot_id: &'a str,
    title: &'a str,
    planned_start_frame: u64,
    planned_duration_frames: u32,
    selected_version: Option<usize>,
    video_duration_ms: Option<u64>,
    file: Option<String>,
}

struct ExportClip<'a> {
    path: PathBuf,
    archive_name: String,
    shot_id: &'a str,
    version: usize,
}

impl ExportClip<'_> {
    fn open(&self) -> Result<File, StoreError> {
        let unavailable = |reason| {
            StoreError::Invalid(format!(
                "镜头 {} 的选用视频 v{:02} {reason}，无法导出",
                self.shot_id, self.version
            ))
        };
        let file = File::open(&self.path).map_err(|error| {
            let reason = if error.kind() == io::ErrorKind::NotFound {
                "文件缺失"
            } else {
                "文件无法读取"
            };
            unavailable(reason)
        })?;
        let metadata = file.metadata().map_err(|_| unavailable("文件无法读取"))?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err(unavailable("文件无效或为空"));
        }
        Ok(file)
    }
}

fn load_export_project(
    store: &Store,
    id: &str,
    expected_revision: Option<u64>,
) -> Result<(Project, PathBuf), StoreError> {
    let project = store.load(id)?;
    if let Some(expected) = expected_revision
        && expected != project.revision
    {
        return Err(StoreError::Conflict {
            expected,
            actual: project.revision,
        });
    }
    let media_dir = store.project_dir(id)?.join("media");
    Ok((project, media_dir))
}

fn plan_selected_export<'a>(
    project: &'a Project,
    media_dir: &Path,
) -> Result<(EditManifest<'a>, Vec<ExportClip<'a>>), StoreError> {
    let mut shots = Vec::with_capacity(project.draft.shots.len());
    let mut clips = Vec::new();
    let mut start = 0;
    for (index, shot) in project.draft.shots.iter().enumerate() {
        let mut entry = EditShot {
            shot_id: &shot.id,
            title: &shot.title,
            planned_start_frame: start,
            planned_duration_frames: shot.duration_frames,
            selected_version: None,
            video_duration_ms: None,
            file: None,
        };
        if let Some(selected) = &shot.selected_take_id {
            let take = shot
                .takes
                .iter()
                .find(|take| &take.id == selected && take.status == TakeStatus::Approved)
                .ok_or_else(|| {
                    StoreError::Invalid(format!("镜头 {} 缺少通过审查的选用版本", shot.id))
                })?;
            let asset = project
                .assets
                .iter()
                .find(|item| item.id == take.asset_id && item.kind == AssetKind::Video)
                .ok_or_else(|| {
                    StoreError::Invalid(format!(
                        "镜头 {} 的选用视频 v{:02} 缺少素材记录",
                        shot.id, take.version
                    ))
                })?;
            let extension = asset.filename.rsplit_once('.').context("素材缺少扩展名")?.1;
            let archive_name = format!(
                "clips/{:03}-{}-v{:02}.{extension}",
                index + 1,
                shot.id,
                take.version
            );
            entry.file = Some(archive_name.clone());
            entry.selected_version = Some(take.version);
            entry.video_duration_ms = asset.duration_ms;
            clips.push(ExportClip {
                path: media_dir.join(&asset.filename),
                archive_name,
                shot_id: &shot.id,
                version: take.version,
            });
        }
        shots.push(entry);
        start += u64::from(shot.duration_frames);
    }
    if clips.is_empty() {
        return Err(StoreError::Invalid("请先选用至少一个通过审查的版本".into()));
    }
    let manifest = EditManifest {
        title: &project.title,
        fps: project.fps,
        revision: project.revision,
        shots,
    };
    Ok((manifest, clips))
}

pub fn preflight_export(
    store: &Store,
    id: &str,
    expected_revision: Option<u64>,
) -> Result<u64, StoreError> {
    let (project, media_dir) = load_export_project(store, id, expected_revision)?;
    let (_, clips) = plan_selected_export(&project, &media_dir)?;
    for clip in clips {
        clip.open()?;
    }
    Ok(project.revision)
}

pub fn export_selected(
    store: &Store,
    id: &str,
    expected_revision: Option<u64>,
) -> Result<(File, u64), StoreError> {
    let (project, media_dir) = load_export_project(store, id, expected_revision)?;
    let (manifest, clips) = plan_selected_export(&project, &media_dir)?;
    let temporary = NamedTempFile::new().context("无法创建导出文件")?;
    let mut archive = ZipWriter::new(temporary.into_file());
    let options = SimpleFileOptions::default().large_file(true);
    for clip in clips {
        let mut file = clip.open()?;
        archive
            .start_file(&clip.archive_name, options)
            .context("无法写入剪辑素材")?;
        io::copy(&mut file, &mut archive).with_context(|| {
            format!("无法复制镜头 {} 的视频 v{:02}", clip.shot_id, clip.version)
        })?;
    }
    archive
        .start_file("edit-list.json", options)
        .context("无法添加镜序清单")?;
    serde_json::to_writer_pretty(&mut archive, &manifest).context("无法写入镜序清单")?;
    archive.write_all(b"\n").context("无法完成镜序清单")?;
    let mut file = archive.finish().context("无法完成导出")?;
    file.rewind().context("无法读取导出内容")?;
    Ok((file, project.revision))
}
