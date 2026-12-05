//! Media files: import with probing, frame-exact timing, thumbnails, batch head frames and the
//! edit package export.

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

use crate::project::{Asset, AssetKind, Attach, Change, Project, Store, StoreError, invalid};

pub const MAX_MEDIA_BYTES: u64 = 512 * 1024 * 1024;

type Result<T> = std::result::Result<T, StoreError>;

#[derive(Serialize)]
pub struct ImportResult {
    pub project: Project,
    pub asset: Asset,
}

/// Copies `file` into the project and registers it, optionally attached somewhere, as one revision.
pub fn import_file(
    store: &Store,
    project_id: &str,
    expected_revision: u64,
    kind: AssetKind,
    file: &Path,
    attach: Option<Attach>,
) -> Result<ImportResult> {
    let name = file
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| invalid("素材缺少文件名"))?;
    let destination = store.project_dir(project_id)?.join("media");
    let staging = stage(&destination)?;
    let source = staging.path().join("upload");
    copy_limited(file, &source)?;
    commit(
        store,
        project_id,
        expected_revision,
        kind,
        name,
        &source,
        &destination,
        attach,
    )
}

fn stage(destination: &Path) -> Result<TempDir> {
    fs::create_dir_all(destination).context("无法创建素材目录")?;
    Ok(tempfile::Builder::new()
        .prefix(".upload-")
        .tempdir_in(destination)
        .context("无法暂存素材")?)
}

pub(crate) fn copy_limited(from: &Path, to: &Path) -> Result<()> {
    let source = File::open(from).with_context(|| format!("无法读取 {}", from.display()))?;
    let mut target = File::create(to).context("无法写入暂存素材")?;
    let size =
        io::copy(&mut source.take(MAX_MEDIA_BYTES + 1), &mut target).context("无法复制素材文件")?;
    if size == 0 || size > MAX_MEDIA_BYTES {
        return Err(invalid("素材大小必须在 1 字节和 512 MB 之间"));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn commit(
    store: &Store,
    project_id: &str,
    expected_revision: u64,
    kind: AssetKind,
    name: &str,
    source: &Path,
    destination: &Path,
    attach: Option<Attach>,
) -> Result<ImportResult> {
    let asset = describe(source, name, kind)?;
    let target = destination.join(&asset.filename);
    fs::rename(source, &target).context("无法保存素材")?;
    let change = Change::AddAsset {
        asset: asset.clone(),
        attach,
    };
    match store.apply(project_id, Some(expected_revision), vec![change]) {
        Ok(project) => Ok(ImportResult { project, asset }),
        Err(error) => {
            let _ = fs::remove_file(target);
            Err(error)
        }
    }
}

/// Probes a staged file and describes it as a new asset with a fresh storage name.
pub(crate) fn describe(source: &Path, name: &str, kind: AssetKind) -> Result<Asset> {
    let name = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let (extension, content_type) = file_format(name, kind)?;
    let probe = probe(source, kind)?;
    let id = Uuid::new_v4().to_string();
    Ok(Asset {
        filename: format!("{id}.{extension}"),
        id,
        kind,
        name: name.to_owned(),
        content_type: content_type.to_owned(),
        duration_ms: probe
            .duration_ms
            .into_iter()
            .chain(probe.stream_end_ms)
            .max(),
    })
}

fn file_format(name: &str, kind: AssetKind) -> Result<(String, &'static str)> {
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
        _ => return Err(invalid("素材扩展名与所选类型不匹配")),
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

struct MediaProbe {
    duration_ms: Option<u64>,
    /// Container duration can exclude the positive start offset of its streams.
    stream_end_ms: Option<u64>,
}

fn probe(path: &Path, kind: AssetKind) -> Result<MediaProbe> {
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
        return Err(invalid("无法读取素材，请检查文件是否损坏"));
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
        return Err(invalid("文件内容与所选素材类型不匹配"));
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
        .ok_or_else(|| invalid("无法确定素材时长"))?;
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

// ---------------------------------------------------------------------------------------------
// Frame timing
// ---------------------------------------------------------------------------------------------

fn read_presentation_frames(
    reader: impl BufRead,
    mut visit: impl FnMut(u32, f64, Option<f64>) -> Result<bool>,
) -> Result<bool> {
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
            .ok_or_else(|| invalid(format!("原片第 {index} 帧缺少可用的顺序时间戳")))?;
        if visit(index, timestamp, duration)? {
            return Ok(true);
        }
        last_timestamp = Some(timestamp);
        index = index
            .checked_add(1)
            .ok_or_else(|| invalid("视频帧数超出可读取范围"))?;
    }
    Ok(false)
}

/// Fills in the media time of each boundary frame; the end of the last frame counts as frame
/// `end_frame` when the video ends there.
fn read_source_frames(
    reader: impl BufRead,
    boundaries: &mut BTreeMap<u32, Option<u64>>,
    end_frame: u32,
) -> Result<bool> {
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
    read: impl FnOnce(&mut dyn BufRead) -> Result<bool>,
) -> Result<()> {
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
        return Err(invalid("视频无法完整解码到所需画面"));
    }
    Ok(())
}

/// Media times in milliseconds of the given frame boundaries of a video.
fn frame_boundaries_ms(
    path: &Path,
    frames: impl IntoIterator<Item = u32>,
) -> Result<BTreeMap<u32, u64>> {
    let mut boundaries: BTreeMap<u32, Option<u64>> =
        frames.into_iter().map(|frame| (frame, None)).collect();
    let Some((&end_frame, _)) = boundaries.last_key_value() else {
        return Ok(BTreeMap::new());
    };
    probe_presentation_frames(path, |reader| {
        read_source_frames(reader, &mut boundaries, end_frame)
    })?;
    boundaries
        .into_iter()
        .map(|(frame, time)| {
            time.map(|time| (frame, time))
                .ok_or_else(|| invalid(format!("原片没有第 {frame} 帧，请核对批次的帧区间")))
        })
        .collect()
}

fn read_frame_times(reader: impl BufRead, times: &mut Vec<i64>) -> Result<bool> {
    // Keep pre-roll ordinals while ensuring the browser receives exact JSON integers.
    const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
    read_presentation_frames(reader, |index, timestamp, _| {
        let micros = (timestamp * 1_000_000.0).round();
        if micros.abs() > MAX_SAFE_INTEGER {
            return Err(invalid(format!("视频第 {index} 帧的时间戳超出可定位范围")));
        }
        let micros = micros as i64;
        if times.last().is_some_and(|&previous| micros <= previous) {
            return Err(invalid(format!(
                "视频第 {index} 帧的时间戳无法与前一帧区分"
            )));
        }
        times.push(micros);
        Ok(false)
    })
}

/// Presentation time of every frame, in microseconds.
pub fn video_frame_times(path: &Path) -> Result<Vec<i64>> {
    probe(path, AssetKind::Video)?;
    let mut times = Vec::new();
    probe_presentation_frames(path, |reader| read_frame_times(reader, &mut times))?;
    if times.is_empty() {
        return Err(invalid("视频中没有可定位的画面"));
    }
    Ok(times)
}

// ---------------------------------------------------------------------------------------------
// Thumbnails and frames
// ---------------------------------------------------------------------------------------------

/// A cached JPEG thumbnail of an image, or the original when one cannot be made.
pub fn thumbnail(source: &Path, asset_id: &str, width: u32) -> PathBuf {
    let width = width.clamp(32, 640);
    let Some(media_dir) = source.parent() else {
        return source.to_path_buf();
    };
    let directory = media_dir.join(".thumbs");
    let path = directory.join(format!("{asset_id}_w{width}.jpg"));
    if path.exists() {
        return path;
    }
    if fs::create_dir_all(&directory).is_err() {
        return source.to_path_buf();
    }
    let temporary = directory.join(format!("{asset_id}_w{width}_{}.tmp.jpg", Uuid::new_v4()));
    let filter = format!("scale='min({width},iw)':-2:flags=lanczos");
    let status = Command::new("ffmpeg")
        .args(["-y", "-v", "error", "-i"])
        .arg(source)
        .args(["-vf", &filter, "-frames:v", "1", "-q:v", "4"])
        .arg(&temporary)
        .status();
    let made =
        matches!(status, Ok(status) if status.success()) && fs::rename(&temporary, &path).is_ok();
    let _ = fs::remove_file(&temporary);
    if made || path.exists() {
        path
    } else {
        source.to_path_buf()
    }
}

/// Writes frame `index` (presentation order) of a video as a PNG.
fn extract_frame(video: &Path, index: u32, output: &Path) -> Result<()> {
    let status = Command::new("ffmpeg")
        .args(["-v", "error", "-y", "-i"])
        .arg(video)
        .args([
            "-vf",
            &format!("select=eq(n\\,{index})"),
            "-fps_mode",
            "passthrough",
            "-frames:v",
            "1",
            "-f",
            "image2",
            "-vcodec",
            "png",
        ])
        .arg(output)
        .status()
        .context("无法启动 ffmpeg，请先安装 FFmpeg")?;
    if !status.success() || !output.is_file() {
        return Err(invalid(format!("无法从视频中取出第 {index} 帧")));
    }
    Ok(())
}

/// Takes the last frame of the upstream batch's approved version and stores it as the head frame
/// of `batch_id`. With an explicit range, the last frame is `to_frame - 1` of the last segment.
pub fn extract_batch_head(
    store: &Store,
    project_id: &str,
    expected_revision: u64,
    batch_id: &str,
) -> Result<ImportResult> {
    let project = store.load(project_id)?;
    let batch = project
        .batch(batch_id)
        .ok_or_else(|| invalid(format!("批次 {batch_id} 不存在")))?;
    let upstream_id = batch
        .after
        .as_deref()
        .ok_or_else(|| invalid(format!("批次 {batch_id} 没有设置接力的上游批次")))?;
    let upstream = project
        .batch(upstream_id)
        .ok_or_else(|| invalid(format!("上游批次 {upstream_id} 不存在")))?;
    let take = project
        .approved_take(upstream)
        .ok_or_else(|| invalid(format!("上游批次 {upstream_id} 还没有通过的视频版本")))?;
    let asset = project
        .asset(&take.asset_id)
        .ok_or_else(|| invalid(format!("上游批次 {upstream_id} 的视频素材缺失")))?;
    let video = store.media_path(project_id, asset)?;
    let index = match upstream
        .segments
        .last()
        .and_then(|segment| segment.to_frame)
    {
        Some(to) => to
            .checked_sub(1)
            .ok_or_else(|| invalid("上游批次的结束帧无效"))?,
        None => u32::try_from(video_frame_times(&video)?.len() - 1).context("视频帧数过多")?,
    };
    let destination = store.project_dir(project_id)?.join("media");
    let staging = stage(&destination)?;
    let source = staging.path().join("upload");
    extract_frame(&video, index, &source)?;
    let name = format!("{upstream_id}-tail-{index}.png");
    let attach = Attach::BatchHead {
        batch_id: batch_id.to_owned(),
    };
    commit(
        store,
        project_id,
        expected_revision,
        AssetKind::Image,
        &name,
        &source,
        &destination,
        Some(attach),
    )
}

// ---------------------------------------------------------------------------------------------
// Edit package
// ---------------------------------------------------------------------------------------------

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
    batch_id: Option<&'a str>,
    selected_version: Option<u32>,
    /// Source video in the package; shared by every shot of the batch.
    file: Option<String>,
    source: Option<SourceWindow>,
}

/// The shot's part of the source video as frames `[from, to)` and media time `[start, end)`.
#[derive(Serialize)]
struct SourceWindow {
    from_frame: u32,
    to_frame: u32,
    start_ms: u64,
    end_ms: u64,
}

struct ExportSource {
    path: PathBuf,
    archive_name: String,
}

fn load_for_export(store: &Store, id: &str, expected_revision: Option<u64>) -> Result<Project> {
    let project = store.load(id)?;
    if let Some(expected) = expected_revision
        && expected != project.revision
    {
        return Err(StoreError::Conflict {
            expected,
            actual: project.revision,
        });
    }
    Ok(project)
}

/// Resolves every selected version to a readable source and frame-exact windows.
fn plan_export<'a>(
    store: &Store,
    project: &'a Project,
) -> Result<(EditManifest<'a>, Vec<ExportSource>)> {
    let mut sources = Vec::new();
    let mut windows = std::collections::HashMap::new();
    for batch in &project.batches {
        let Some(take) = batch
            .selected_take_id
            .as_deref()
            .and_then(|id| batch.takes.iter().find(|take| take.id == id))
        else {
            continue;
        };
        let unavailable = |reason: &str| {
            invalid(format!(
                "批次 {} 的选用版本 v{:02} {reason}，无法导出",
                batch.id, take.version
            ))
        };
        let asset = project
            .asset(&take.asset_id)
            .ok_or_else(|| unavailable("缺少素材记录"))?;
        let path = store.media_path(&project.id, asset)?;
        let metadata = fs::metadata(&path).map_err(|_| unavailable("文件缺失或无法读取"))?;
        if !metadata.is_file() || metadata.len() == 0 {
            return Err(unavailable("文件无效或为空"));
        }
        let ranges = project.segment_ranges(batch);
        let times = frame_boundaries_ms(&path, ranges.iter().flat_map(|&(from, to)| [from, to]))
            .map_err(|error| invalid(format!("批次 {}：{error}", batch.id)))?;
        let extension = asset
            .filename
            .rsplit_once('.')
            .map_or("mp4", |(_, extension)| extension);
        let archive_name = format!("sources/{}-v{:02}.{extension}", batch.id, take.version);
        for (segment, (from, to)) in batch.segments.iter().zip(ranges) {
            let window = SourceWindow {
                from_frame: from,
                to_frame: to,
                start_ms: times[&from],
                end_ms: times[&to],
            };
            windows.insert(
                segment.shot_id.as_str(),
                (take.version, archive_name.clone(), window),
            );
        }
        sources.push(ExportSource { path, archive_name });
    }
    if sources.is_empty() {
        return Err(invalid("请先为至少一个批次选用通过审查的版本"));
    }
    let mut start = 0;
    let shots = project
        .draft
        .shots
        .iter()
        .map(|shot| {
            let mut entry = EditShot {
                shot_id: &shot.id,
                title: &shot.title,
                planned_start_frame: start,
                planned_duration_frames: shot.duration_frames,
                batch_id: project.batch_of(&shot.id).map(|batch| batch.id.as_str()),
                selected_version: None,
                file: None,
                source: None,
            };
            if let Some((version, file, window)) = windows.remove(shot.id.as_str()) {
                entry.selected_version = Some(version);
                entry.file = Some(file);
                entry.source = Some(window);
            }
            start += u64::from(shot.duration_frames);
            entry
        })
        .collect();
    let manifest = EditManifest {
        title: &project.title,
        fps: project.fps,
        revision: project.revision,
        shots,
    };
    Ok((manifest, sources))
}

/// Checks that the edit package can be built; returns the project revision.
pub fn preflight_export(store: &Store, id: &str, expected_revision: Option<u64>) -> Result<u64> {
    let project = load_for_export(store, id, expected_revision)?;
    plan_export(store, &project)?;
    Ok(project.revision)
}

/// Builds the edit package ZIP: each selected source once plus `edit-list.json`.
pub fn export_package(
    store: &Store,
    id: &str,
    expected_revision: Option<u64>,
) -> Result<(File, u64)> {
    let project = load_for_export(store, id, expected_revision)?;
    let (manifest, sources) = plan_export(store, &project)?;
    let temporary = NamedTempFile::new().context("无法创建导出文件")?;
    let mut archive = ZipWriter::new(temporary.into_file());
    let options = SimpleFileOptions::default().large_file(true);
    let mut written = HashSet::new();
    for source in sources {
        if !written.insert(source.archive_name.clone()) {
            continue;
        }
        let mut file = File::open(&source.path).context("无法读取选用视频")?;
        archive
            .start_file(&source.archive_name, options)
            .context("无法写入剪辑素材")?;
        io::copy(&mut file, &mut archive)
            .with_context(|| format!("无法复制 {}", source.archive_name))?;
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
