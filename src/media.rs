use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::Context;
use serde::{Deserialize, Serialize};
use tempfile::{NamedTempFile, TempDir};
use uuid::Uuid;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

use crate::project::{
    Asset, AssetKind, Attach, Change, CustomTrackEntry, GenerationBatch, GenerationMode, Project,
    SourceRange, Store, StoreError, TakeStatus,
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
            generation_batch_id,
            character_id,
            character_audio_label,
        } = options;
        let source = self.source();
        let size = fs::metadata(&source).context("无法读取暂存素材")?.len();
        if size == 0 || size > MAX_UPLOAD_BYTES {
            return Err(StoreError::Invalid(
                "素材大小必须在 1 字节和 512 MB 之间".into(),
            ));
        }
        let name = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
        let (extension, content_type) = file_format(name, kind)?;
        let media = probe(&source, kind)?;
        let mut duration_ms = media.duration_ms;
        let attach = match (generation_batch_id, custom_track_entry, character_id) {
            (Some(batch_id), None, None)
                if kind == AssetKind::Video && shot_id.is_none() && offset_frames == 0 =>
            {
                let project = store.load(project_id)?;
                if project.revision != expected_revision {
                    return Err(StoreError::Conflict {
                        expected: expected_revision,
                        actual: project.revision,
                    });
                }
                let batch = project
                    .generation_batches
                    .iter()
                    .find(|batch| batch.id == batch_id && batch.mode == GenerationMode::SharedClip)
                    .ok_or_else(|| StoreError::Invalid(format!("找不到共用原片批次 {batch_id}")))?;
                let ranges = source_ranges(&source, batch)?;
                // Container duration can exclude the positive start offset of its streams.
                duration_ms = duration_ms
                    .into_iter()
                    .chain(media.stream_end_ms)
                    .chain(ranges.iter().map(|range| range.end_ms))
                    .max();
                Some(Attach::SharedClip { batch_id, ranges })
            }
            (Some(_), _, _) => {
                return Err(StoreError::Invalid("共用原片批次只能单独导入视频".into()));
            }
            (None, Some((track_id, entry)), None) if shot_id.is_none() => {
                Some(Attach::CustomTrackImage { track_id, entry })
            }
            (None, Some(_), _) => {
                return Err(StoreError::Invalid(
                    "自定义轨道素材不能同时挂载到分镜".into(),
                ));
            }
            (None, None, Some(character_id)) if shot_id.is_none() => match kind {
                AssetKind::Image => Some(Attach::CharacterImage { character_id }),
                AssetKind::Audio => Some(Attach::CharacterAudio {
                    character_id,
                    label: character_audio_label.unwrap_or_default(),
                }),
                AssetKind::Video => {
                    return Err(StoreError::Invalid("角色卡只支持挂载图片或音频素材".into()));
                }
            },
            (None, None, Some(_)) => {
                return Err(StoreError::Invalid("角色卡素材不能同时挂载到分镜".into()));
            }
            (None, None, None) => shot_id.map(|shot_id| match kind {
                AssetKind::Image => Attach::Reference { shot_id },
                AssetKind::Audio => Attach::Audio {
                    shot_id,
                    offset_frames,
                },
                AssetKind::Video => Attach::Take { shot_id },
            }),
        };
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
    pub generation_batch_id: Option<String>,
    pub character_id: Option<String>,
    pub character_audio_label: Option<String>,
}

pub fn import_file(
    store: &Store,
    project_id: &str,
    file: &Path,
    options: ImportOptions,
) -> Result<ImportResult, StoreError> {
    let name = file
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| StoreError::Invalid("素材缺少文件名".into()))?;
    let intake = Intake::open(store, project_id)?;
    let source = File::open(file).with_context(|| format!("无法读取 {}", file.display()))?;
    let mut target = File::create(intake.source()).context("无法写入暂存素材")?;
    let size = io::copy(&mut source.take(MAX_UPLOAD_BYTES + 1), &mut target)
        .context("无法复制素材文件")?;
    if size > MAX_UPLOAD_BYTES {
        return Err(StoreError::Invalid("素材超过 512 MB".into()));
    }
    drop(target);
    intake.commit(store, project_id, name, options)
}

pub(crate) fn file_format(
    name: &str,
    kind: AssetKind,
) -> Result<(String, &'static str), StoreError> {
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
    start_time: Option<String>,
    duration: Option<String>,
}

#[derive(Deserialize)]
struct Format {
    format_name: String,
    duration: Option<String>,
}

pub(crate) struct MediaProbe {
    pub(crate) duration_ms: Option<u64>,
    #[allow(dead_code)]
    pub(crate) stream_end_ms: Option<u64>,
}

pub(crate) fn probe(path: &Path, kind: AssetKind) -> Result<MediaProbe, StoreError> {
    let output = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-show_entries",
            "stream=codec_type,codec_name,start_time,duration:format=format_name,duration",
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
        return Ok(MediaProbe {
            duration_ms: None,
            stream_end_ms: None,
        });
    }
    let duration_ms = data
        .format
        .duration
        .as_deref()
        .and_then(finite_seconds)
        .filter(|value| *value > 0.0)
        .map(|seconds| (seconds * 1000.0).round().max(1.0) as u64)
        .ok_or_else(|| StoreError::Invalid("无法确定素材时长".into()))?;
    let stream_end_ms = data
        .streams
        .iter()
        .filter_map(|stream| {
            let start = finite_seconds(stream.start_time.as_deref()?)?;
            let duration = finite_seconds(stream.duration.as_deref()?)?;
            (duration > 0.0).then(|| boundary_ms(start + duration))
        })
        .max();
    Ok(MediaProbe {
        duration_ms: Some(duration_ms),
        stream_end_ms,
    })
}

fn finite_seconds(value: &str) -> Option<f64> {
    value.parse::<f64>().ok().filter(|value| value.is_finite())
}

fn boundary_ms(seconds: f64) -> u64 {
    // Seek at or just after the frame's timestamp rather than the preceding frame.
    (seconds * 1000.0 - 0.000_001).ceil() as u64
}

fn read_presentation_frames(
    reader: impl BufRead,
    mut visit: impl FnMut(u32, f64, Option<f64>) -> Result<bool, StoreError>,
) -> Result<bool, StoreError> {
    let mut index = 0_u32;
    let mut last_timestamp = None;
    for line in reader.lines() {
        let line = line.context("无法读取原片帧信息")?;
        let Some(frame) = line.strip_prefix("frame|") else {
            continue;
        };
        let mut timestamp = None;
        let mut duration = None;
        for (key, value) in frame.split('|').filter_map(|field| field.split_once('=')) {
            match key {
                "best_effort_timestamp_time" => timestamp = finite_seconds(value),
                "duration_time" | "pkt_duration_time" if duration.is_none() => {
                    duration = finite_seconds(value).filter(|&value| value > 0.0);
                }
                _ => {}
            }
        }
        let timestamp = timestamp
            .filter(|&time| last_timestamp.is_none_or(|previous| time > previous))
            .ok_or_else(|| StoreError::Invalid(format!("原片第 {index} 帧缺少可用的顺序时间戳")))?;
        if visit(index, timestamp, duration)? {
            return Ok(true);
        }
        last_timestamp = Some(timestamp);
        index = index
            .checked_add(1)
            .ok_or_else(|| StoreError::Invalid("视频帧数超出可读取范围".into()))?;
    }
    Ok(false)
}

fn read_source_frames(
    reader: impl BufRead,
    boundaries: &mut BTreeMap<u32, Option<u64>>,
    end_frame: u32,
) -> Result<bool, StoreError> {
    let mut next = 0;
    let mut last_end = None;
    let stopped = read_presentation_frames(reader, |index, timestamp, duration| {
        if let Some(point) = boundaries.get_mut(&index) {
            *point = Some(boundary_ms(timestamp));
        }
        if index == end_frame {
            return Ok(true);
        }
        next = index + 1;
        last_end = duration.map(|duration| timestamp + duration);
        Ok(false)
    })?;
    if !stopped
        && next == end_frame
        && let Some(last_end) = last_end
    {
        boundaries.insert(next, Some(boundary_ms(last_end)));
    }
    Ok(stopped)
}

fn probe_presentation_frames(
    path: &Path,
    read: impl FnOnce(&mut dyn BufRead) -> Result<bool, StoreError>,
) -> Result<(), StoreError> {
    let errors = tempfile::tempfile().context("无法暂存原片探测日志")?;
    let mut reader = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file",
            "-select_streams",
            "V:0",
            "-show_frames",
            "-show_entries",
            "frame=best_effort_timestamp_time,duration_time,pkt_duration_time",
            "-of",
            "compact=p=1:nk=0",
        ])
        .arg(path)
        .stdout(Stdio::piped())
        .stderr(errors.try_clone().context("无法复制原片探测日志")?)
        .spawn()
        .context("无法启动 ffprobe，请先安装 FFmpeg")?;
    let stdout = reader.stdout.take().expect("ffprobe stdout is piped");
    let mut frames_reader = BufReader::new(stdout);
    let frames = read(&mut frames_reader);
    // Both normal early completion and parse errors can leave ffprobe decoding more frames.
    if !matches!(frames, Ok(false)) {
        let _ = reader.kill();
    }
    drop(frames_reader);
    let status = reader.wait().context("无法完成原片探测")?;
    if (!frames? && !status.success())
        || errors.metadata().context("无法读取原片探测日志")?.len() > 0
    {
        return Err(StoreError::Invalid("视频无法完整解码到所需画面".into()));
    }
    Ok(())
}

fn source_ranges(path: &Path, batch: &GenerationBatch) -> Result<Vec<SourceRange>, StoreError> {
    let mut boundaries: BTreeMap<_, _> = batch
        .segments
        .iter()
        .flat_map(|segment| [(segment.from_frame, None), (segment.to_frame, None)])
        .collect();
    let end_frame = *boundaries
        .last_key_value()
        .context("共用原片批次没有镜头")?
        .0;
    probe_presentation_frames(path, |reader| {
        read_source_frames(reader, &mut boundaries, end_frame)
    })?;
    batch
        .segments
        .iter()
        .map(|segment| {
            let point = |frame| {
                boundaries[&frame].ok_or_else(|| {
                    StoreError::Invalid(format!(
                        "镜头 {} 所需的原片边界 {frame} 不存在或没有时间戳，请核对源视频帧数",
                        segment.shot_id
                    ))
                })
            };
            Ok(SourceRange {
                batch_id: batch.id.clone(),
                from_frame: segment.from_frame,
                to_frame: segment.to_frame,
                start_ms: point(segment.from_frame)?,
                end_ms: point(segment.to_frame)?,
            })
        })
        .collect()
}

fn read_frame_times(reader: impl BufRead, times: &mut Vec<i64>) -> Result<bool, StoreError> {
    // Keep pre-roll ordinals while ensuring the browser receives exact JSON integers.
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    read_presentation_frames(reader, |index, timestamp, _| {
        let micros = (timestamp * 1_000_000.0).round();
        if micros.abs() > MAX_SAFE_INTEGER {
            return Err(StoreError::Invalid(format!(
                "视频第 {index} 帧的时间戳超出可定位范围"
            )));
        }
        let micros = micros as i64;
        if times.last().is_some_and(|&previous| micros <= previous) {
            return Err(StoreError::Invalid(format!(
                "视频第 {index} 帧的时间戳无法与前一帧区分"
            )));
        }
        times.push(micros);
        Ok(false)
    })
}

pub fn video_frame_times(path: &Path) -> Result<Vec<i64>, StoreError> {
    probe(path, AssetKind::Video)?;
    let mut times = Vec::new();
    probe_presentation_frames(path, |reader| read_frame_times(reader, &mut times))?;
    if times.is_empty() {
        return Err(StoreError::Invalid("视频中没有可定位的画面".into()));
    }
    Ok(times)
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
    #[serde(skip_serializing_if = "Option::is_none")]
    source_range: Option<&'a SourceRange>,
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
    let mut shared_sources = HashSet::new();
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
            source_range: None,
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
            let source_range = take.source_range.as_ref();
            let (archive_name, include) = if let Some(range) = source_range {
                (
                    format!("sources/{}-{}", range.batch_id, asset.filename),
                    shared_sources.insert(&asset.id),
                )
            } else {
                let extension = asset.filename.rsplit_once('.').context("素材缺少扩展名")?.1;
                (
                    format!(
                        "clips/{:03}-{}-v{:02}.{extension}",
                        index + 1,
                        shot.id,
                        take.version
                    ),
                    true,
                )
            };
            entry.file = Some(archive_name.clone());
            entry.selected_version = Some(take.version);
            entry.video_duration_ms = take.duration_ms(asset);
            entry.source_range = source_range;
            if include {
                clips.push(ExportClip {
                    path: media_dir.join(&asset.filename),
                    archive_name,
                    shot_id: &shot.id,
                    version: take.version,
                });
            }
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

pub fn extract_last_frame_for_handoff(
    store: &Store,
    project_id: &str,
    shot_id: &str,
    expected_revision: u64,
) -> Result<ImportResult, StoreError> {
    let project = store.load(project_id)?;
    if project.revision != expected_revision {
        return Err(StoreError::Conflict {
            expected: expected_revision,
            actual: project.revision,
        });
    }
    let shot = project
        .draft
        .shots
        .iter()
        .find(|s| s.id == shot_id)
        .ok_or_else(|| StoreError::Invalid(format!("镜头 {shot_id} 不存在")))?;
    let upstream_id = shot
        .handoff_from_shot_id
        .as_deref()
        .ok_or_else(|| StoreError::Invalid(format!("镜头 {shot_id} 未设置上游接力镜头")))?
        .to_owned();
    let upstream_take = project
        .shot_approved_take(&upstream_id)
        .ok_or_else(|| {
            StoreError::Invalid(format!(
                "上游镜头 {upstream_id} 尚无审核通过的视频版本，请先审核通过后再抽尾帧"
            ))
        })?
        .clone();
    let upstream_asset = project
        .assets
        .iter()
        .find(|a| a.id == upstream_take.asset_id && a.kind == AssetKind::Video)
        .ok_or_else(|| StoreError::Invalid(format!("上游镜头 {upstream_id} 的视频素材文件缺失")))?;
    let video_path = store
        .project_dir(project_id)?
        .join("media")
        .join(&upstream_asset.filename);
    if !video_path.is_file() {
        return Err(StoreError::Invalid(format!(
            "上游镜头 {upstream_id} 的视频文件不存在"
        )));
    }

    let intake = Intake::open(store, project_id)?;
    let out_path = intake.source();
    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-v", "error", "-y"]);
    if let Some(range) = &upstream_take.source_range {
        let seek_sec = range.end_ms.saturating_sub(60) as f64 / 1000.0;
        cmd.args(["-ss", &format!("{seek_sec:.3}")]);
    } else {
        cmd.args(["-sseof", "-0.15"]);
    }
    let status = cmd
        .arg("-i")
        .arg(&video_path)
        .args([
            "-update",
            "1",
            "-frames:v",
            "1",
            "-f",
            "image2",
            "-vcodec",
            "png",
        ])
        .arg(&out_path)
        .status()
        .context("无法启动 ffmpeg 提取尾帧，请先安装 FFmpeg")?;
    if !status.success() {
        return Err(StoreError::Invalid(format!(
            "无法从上游镜头 {upstream_id} 提取尾帧"
        )));
    }

    let filename = format!("handoff_{upstream_id}_to_{shot_id}.png");
    let imported = intake.commit(
        store,
        project_id,
        &filename,
        ImportOptions {
            expected_revision,
            kind: AssetKind::Image,
            shot_id: Some(shot_id.to_owned()),
            offset_frames: 0,
            custom_track_entry: None,
            generation_batch_id: None,
            character_id: None,
            character_audio_label: None,
        },
    )?;

    let mut project = store.apply(
        project_id,
        imported.project.revision,
        Change::SetPrimaryReference {
            shot_id: shot_id.to_owned(),
            asset_id: imported.asset.id.clone(),
        },
    )?;

    // Also keep the unified `track-ref` timeline track in sync if it exists.
    if project.custom_tracks.iter().any(|t| t.id == "track-ref") {
        let mut tracks = project.custom_tracks.clone();
        if let Some(ref_track) = tracks.iter_mut().find(|t| t.id == "track-ref") {
            if let Some(entry) = ref_track.entries.iter_mut().find(|e| e.shot_id == shot_id) {
                entry.image_asset_id = Some(imported.asset.id.clone());
                entry.image_asset_ids.retain(|id| id != &imported.asset.id);
                entry.image_asset_ids.insert(0, imported.asset.id.clone());
                if entry.label.is_empty() {
                    entry.label = format!("{shot_id} 接力首帧");
                }
            } else {
                ref_track.entries.push(CustomTrackEntry {
                    id: format!("ref-{shot_id}"),
                    shot_id: shot_id.to_owned(),
                    end_shot_id: None,
                    label: format!("{shot_id} 接力首帧"),
                    offset_frames: None,
                    image_asset_id: Some(imported.asset.id.clone()),
                    image_asset_ids: vec![imported.asset.id.clone()],
                    audio_asset_ids: Vec::new(),
                    video_asset_ids: Vec::new(),
                    character_ids: Vec::new(),
                    notes: Vec::new(),
                });
            }
        }
        project = store.apply(
            project_id,
            project.revision,
            Change::SetCustomTracks { tracks },
        )?;
    }

    Ok(ImportResult {
        project,
        asset: imported.asset,
    })
}

#[cfg(test)]
mod tests {
    use super::{read_frame_times, read_source_frames};
    use std::collections::BTreeMap;

    #[test]
    fn source_frames_keep_positive_timestamps_and_the_actual_video_end() {
        let frames = concat!(
            "frame|best_effort_timestamp_time=1.000000|duration_time=0.041667\n",
            "frame|best_effort_timestamp_time=1.041667|duration_time=0.041667|pkt_duration_time=N/A\n",
        );
        let mut boundaries = BTreeMap::from([(0, None), (1, None), (2, None)]);
        assert!(!read_source_frames(frames.as_bytes(), &mut boundaries, 2).unwrap());
        assert_eq!(
            boundaries,
            BTreeMap::from([(0, Some(1000)), (1, Some(1042)), (2, Some(1084))])
        );
    }

    #[test]
    fn frame_index_keeps_pre_roll_and_variable_presentation_times() {
        let frames = concat!(
            "frame|best_effort_timestamp_time=-0.025001|duration_time=0.040000\n",
            "frame|best_effort_timestamp_time=0.000000|duration_time=0.040000\n",
            "frame|best_effort_timestamp_time=0.050001|duration_time=0.040000\n",
            "frame|best_effort_timestamp_time=1.083333|duration_time=0.040000\n",
        );
        let mut times = Vec::new();
        assert!(!read_frame_times(frames.as_bytes(), &mut times).unwrap());
        assert_eq!(times, [-25_001, 0, 50_001, 1_083_333]);
    }

    #[test]
    fn frame_index_rejects_missing_or_unordered_presentation_times() {
        for timestamp in ["N/A", "0.000000", "-0.016000"] {
            let frames = format!(
                "frame|best_effort_timestamp_time=0.000000\nframe|best_effort_timestamp_time={timestamp}\n"
            );
            let error = read_frame_times(frames.as_bytes(), &mut Vec::new()).unwrap_err();
            assert!(error.to_string().contains("顺序时间戳"));
        }
    }
}
