//! Project documents, their persistence and the derived views shared by the web console and MCP.
//!
//! A project is one JSON document stored in a single-row SQLite table. Every write loads the
//! document, applies a list of [`Change`]s, normalizes and validates the whole document, and
//! commits it with the next revision in one transaction.

mod change;
mod validate;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fmt;
use std::fs::{self};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

pub use change::{Attach, Change, Collection, DraftInput, SegmentRangeInput};

const DATABASE: &str = "project.sqlite3";
const REGISTRY: &str = "registry.json";
const DEFAULT_FPS: u32 = 24;
pub const SCHEMA_VERSION: u32 = 2;

type Result<T> = std::result::Result<T, StoreError>;

#[derive(Debug)]
pub enum StoreError {
    Conflict { expected: u64, actual: u64 },
    NotFound,
    Invalid(String),
    Other(anyhow::Error),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict { expected, actual } => write!(
                f,
                "项目已更新（提交版本 {expected}，当前版本 {actual}），请读取最新版本后再试"
            ),
            Self::NotFound => f.write_str("项目不存在"),
            Self::Invalid(message) => f.write_str(message),
            Self::Other(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for StoreError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Other(error) => Some(error.as_ref()),
            _ => None,
        }
    }
}

impl From<anyhow::Error> for StoreError {
    fn from(error: anyhow::Error) -> Self {
        Self::Other(error)
    }
}

impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Other(error.into())
    }
}

impl From<serde_json::Error> for StoreError {
    fn from(error: serde_json::Error) -> Self {
        Self::Other(error.into())
    }
}

pub(crate) fn invalid(message: impl Into<String>) -> StoreError {
    StoreError::Invalid(message.into())
}

// ---------------------------------------------------------------------------------------------
// Document model
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Project {
    pub schema_version: u32,
    pub id: String,
    #[ts(type = "number")]
    pub revision: u64,
    pub title: String,
    pub premise: String,
    pub fps: u32,
    pub draft: Draft,
    /// Generation units. Every video version belongs to a batch, which covers one or more shots.
    #[serde(default)]
    pub batches: Vec<Batch>,
    /// Everything attached to the shot timeline: story, scenes, cast, references, notes, sound.
    #[serde(default)]
    pub tracks: Vec<Track>,
    #[serde(default)]
    pub assets: Vec<Asset>,
}

#[derive(Debug, Serialize, TS)]
#[ts(export)]
pub struct ProjectSummary {
    pub id: String,
    #[ts(type = "number")]
    pub revision: u64,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Draft {
    #[serde(default)]
    pub outline: String,
    #[serde(default)]
    pub characters: Vec<Character>,
    #[serde(default)]
    pub locations: Vec<Location>,
    #[serde(default)]
    pub scenes: Vec<Scene>,
    /// Shots in edit order.
    #[serde(default)]
    pub shots: Vec<Shot>,
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Note {
    #[serde(default = "new_id")]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub content: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct CharacterAudioRef {
    pub asset_id: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Character {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub notes: Vec<Note>,
    /// Image assets; the first one is the primary portrait.
    #[serde(default)]
    pub image_asset_ids: Vec<String>,
    #[serde(default)]
    pub audio_refs: Vec<CharacterAudioRef>,
    #[serde(default)]
    pub library_card_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Location {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Scene {
    pub id: String,
    pub title: String,
    pub location_id: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum TransitionKind {
    Cut,
    Dissolve,
    FadeBlack,
    FadeWhite,
    Wipe,
    WhipPan,
    MatchCut,
    JumpCut,
    JCut,
    LCut,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct ShotTransition {
    pub kind: TransitionKind,
    #[serde(default)]
    pub duration_frames: Option<u32>,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Shot {
    pub id: String,
    pub scene_id: String,
    pub title: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub camera: String,
    pub duration_frames: u32,
    #[serde(default)]
    pub reference_requirements: Vec<String>,
    #[serde(default)]
    pub transition_in: Option<ShotTransition>,
    /// Groups inserts and cutaways under a main shot (at most two levels).
    #[serde(default)]
    pub parent_shot_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    Image,
    Audio,
    Video,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Asset {
    pub id: String,
    pub kind: AssetKind,
    pub name: String,
    pub filename: String,
    pub content_type: String,
    #[ts(type = "number | null")]
    pub duration_ms: Option<u64>,
}

/// One generation: a single source video covering `segments` in generation order. The shots need
/// not be adjacent in the edit. Review happens on the whole source video.
#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Batch {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub note: String,
    pub segments: Vec<Segment>,
    /// Frame handoff: this batch starts from the last frame of the `after` batch.
    #[serde(default)]
    pub after: Option<String>,
    /// Image used as the first frame of this batch.
    #[serde(default)]
    pub head_asset_id: Option<String>,
    /// Video versions. Managed by import and review changes only.
    #[serde(default)]
    pub takes: Vec<Take>,
    #[serde(default)]
    pub selected_take_id: Option<String>,
}

/// A shot's part of the source video, as `[from_frame, to_frame)`. When the range is omitted it
/// follows the previous segment for the shot's planned duration.
#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Segment {
    pub shot_id: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub from_frame: Option<u32>,
    #[serde(default)]
    pub to_frame: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum TakeStatus {
    Pending,
    Approved,
    ChangesRequested,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Take {
    pub id: String,
    pub asset_id: String,
    pub version: u32,
    pub status: TakeStatus,
    #[serde(default)]
    pub comments: Vec<Comment>,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Comment {
    pub id: String,
    /// Media time in the source video.
    #[ts(type = "number")]
    pub at_ms: u64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<ReviewRegion>,
}

/// Rectangle in ten-thousandths of the frame size.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct ReviewRegion {
    pub left: u16,
    pub top: u16,
    pub right: u16,
    pub bottom: u16,
}

#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Deserialize, Serialize, JsonSchema, TS,
)]
#[ts(export)]
#[serde(rename_all = "snake_case")]
pub enum TrackRole {
    /// A user-defined track.
    #[default]
    Free,
    /// Story beats shown above the shots.
    Story,
    /// Scene cards shown above the shots.
    Scenes,
    /// Which characters appear in which shots.
    Cast,
    /// Reference images; the first image covering a shot is its primary reference.
    Reference,
}

#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct Track {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub role: TrackRole,
    /// Show the entries covering a shot in that shot's detail panel.
    #[serde(default)]
    pub show_in_shot_detail: bool,
    #[serde(default)]
    pub entries: Vec<TrackEntry>,
}

/// A card on a track. It covers the shots from `shot_id` to `end_shot_id` in edit order, or one
/// frame of `shot_id` when `offset_frames` is set.
#[derive(Debug, Clone, Deserialize, Serialize, JsonSchema, TS)]
#[ts(export)]
pub struct TrackEntry {
    pub id: String,
    pub shot_id: String,
    #[serde(default)]
    pub end_shot_id: Option<String>,
    #[serde(default)]
    pub offset_frames: Option<u32>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub image_asset_ids: Vec<String>,
    #[serde(default)]
    pub audio_asset_ids: Vec<String>,
    #[serde(default)]
    pub video_asset_ids: Vec<String>,
    #[serde(default)]
    pub character_ids: Vec<String>,
    #[serde(default)]
    pub notes: Vec<Note>,
}

// ---------------------------------------------------------------------------------------------
// Derived views
// ---------------------------------------------------------------------------------------------

impl Draft {
    pub fn is_empty(&self) -> bool {
        self.outline.trim().is_empty()
            && self.shots.is_empty()
            && self.scenes.is_empty()
            && self.characters.is_empty()
            && self.locations.is_empty()
    }
}

impl Project {
    pub fn shot(&self, id: &str) -> Option<&Shot> {
        self.draft.shots.iter().find(|shot| shot.id == id)
    }

    pub fn asset(&self, id: &str) -> Option<&Asset> {
        self.assets.iter().find(|asset| asset.id == id)
    }

    pub fn batch(&self, id: &str) -> Option<&Batch> {
        self.batches.iter().find(|batch| batch.id == id)
    }

    /// The batch that generates `shot_id`.
    pub fn batch_of(&self, shot_id: &str) -> Option<&Batch> {
        self.batches
            .iter()
            .find(|batch| batch.segments.iter().any(|item| item.shot_id == shot_id))
    }

    pub fn shot_positions(&self) -> HashMap<&str, usize> {
        self.draft
            .shots
            .iter()
            .enumerate()
            .map(|(index, shot)| (shot.id.as_str(), index))
            .collect()
    }

    /// Entries of all tracks whose shot range contains `shot_id`.
    pub fn entries_covering(&self, shot_id: &str) -> Vec<(&Track, &TrackEntry)> {
        let positions = self.shot_positions();
        let Some(&target) = positions.get(shot_id) else {
            return Vec::new();
        };
        self.tracks
            .iter()
            .flat_map(|track| track.entries.iter().map(move |entry| (track, entry)))
            .filter(|(_, entry)| {
                entry_span(&positions, entry)
                    .is_some_and(|(from, to)| from <= target && target <= to)
            })
            .collect()
    }

    /// Characters in the shot according to the cast track.
    pub fn shot_characters(&self, shot_id: &str) -> Vec<&Character> {
        let mut ids: Vec<&str> = Vec::new();
        for (track, entry) in self.entries_covering(shot_id) {
            if track.role == TrackRole::Cast {
                for id in &entry.character_ids {
                    if !ids.contains(&id.as_str()) {
                        ids.push(id);
                    }
                }
            }
        }
        ids.into_iter()
            .filter_map(|id| self.draft.characters.iter().find(|item| item.id == id))
            .collect()
    }

    /// Reference images for the shot; the first is the primary reference.
    pub fn shot_references(&self, shot_id: &str) -> Vec<&str> {
        let mut ids: Vec<&str> = Vec::new();
        for (track, entry) in self.entries_covering(shot_id) {
            if track.role == TrackRole::Reference {
                for id in &entry.image_asset_ids {
                    if !ids.contains(&id.as_str()) {
                        ids.push(id);
                    }
                }
            }
        }
        ids
    }

    /// Resolved `[from, to)` source frames for every segment of the batch, in generation order.
    pub fn segment_ranges(&self, batch: &Batch) -> Vec<(u32, u32)> {
        let mut next = 0;
        batch
            .segments
            .iter()
            .map(|segment| {
                let planned = self.shot(&segment.shot_id).map_or(1, |s| s.duration_frames);
                let from = segment.from_frame.unwrap_or(next);
                let to = segment.to_frame.unwrap_or(from.saturating_add(planned));
                next = to;
                (from, to)
            })
            .collect()
    }

    /// The selected version when approved, otherwise the newest approved version.
    pub fn approved_take<'a>(&self, batch: &'a Batch) -> Option<&'a Take> {
        batch
            .selected_take_id
            .as_deref()
            .and_then(|id| batch.takes.iter().find(|take| take.id == id))
            .filter(|take| take.status == TakeStatus::Approved)
            .or_else(|| {
                batch
                    .takes
                    .iter()
                    .filter(|take| take.status == TakeStatus::Approved)
                    .max_by_key(|take| take.version)
            })
    }

    /// A batch can be generated once the batch it hands off from has an approved version.
    pub fn batch_ready(&self, batch: &Batch) -> bool {
        batch
            .after
            .as_deref()
            .and_then(|id| self.batch(id))
            .is_none_or(|upstream| self.approved_take(upstream).is_some())
    }
}

/// Edit-order positions covered by an entry, inclusive.
pub(crate) fn entry_span(
    positions: &HashMap<&str, usize>,
    entry: &TrackEntry,
) -> Option<(usize, usize)> {
    let start = *positions.get(entry.shot_id.as_str())?;
    let end = entry
        .end_shot_id
        .as_deref()
        .and_then(|id| positions.get(id).copied())
        .unwrap_or(start);
    Some((start.min(end), start.max(end)))
}

// ---------------------------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct Store {
    root: PathBuf,
}

impl Store {
    pub fn new(root: impl AsRef<Path>) -> Result<Self> {
        let root = root.as_ref();
        fs::create_dir_all(root).with_context(|| format!("创建项目目录 {}", root.display()))?;
        let root = root
            .canonicalize()
            .with_context(|| format!("打开项目目录 {}", root.display()))?;
        Ok(Self { root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn list(&self) -> Result<Vec<ProjectSummary>> {
        let registry = self.read_registry()?;
        let mut seen = HashSet::new();
        let mut projects = Vec::new();
        for (id, dir) in &registry {
            if !is_project_id(id) || !dir.join(DATABASE).is_file() {
                continue;
            }
            match load_from_dir(dir) {
                Ok(project) if project.id == *id => {
                    seen.insert(project.id.clone());
                    projects.push(ProjectSummary {
                        id: project.id,
                        revision: project.revision,
                        title: project.title,
                        path: Some(dir.display().to_string()),
                    });
                }
                Ok(_) | Err(StoreError::NotFound) => continue,
                Err(error) => return Err(error),
            }
        }
        for entry in fs::read_dir(&self.root).context("读取项目目录")? {
            let entry = entry.context("读取项目目录条目")?;
            let name = entry.file_name();
            let Some(id) = name.to_str().filter(|id| is_project_id(id)) else {
                continue;
            };
            if seen.contains(id) || !entry.path().join(DATABASE).is_file() {
                continue;
            }
            match self.load(id) {
                Ok(project) => projects.push(ProjectSummary {
                    id: project.id,
                    revision: project.revision,
                    title: project.title,
                    path: None,
                }),
                Err(StoreError::NotFound) => continue,
                Err(error) => return Err(error),
            }
        }
        projects.sort_by(|left, right| {
            left.title
                .cmp(&right.title)
                .then_with(|| left.id.cmp(&right.id))
        });
        Ok(projects)
    }

    #[cfg(test)]
    pub fn create(&self, title: String, premise: String) -> Result<Project> {
        self.create_at(title, premise, None)
    }

    pub fn create_at(
        &self,
        title: String,
        premise: String,
        path: Option<PathBuf>,
    ) -> Result<Project> {
        validate::nonempty(&title, "项目名称")?;
        let project = Project {
            schema_version: SCHEMA_VERSION,
            id: new_id(),
            revision: 0,
            title: title.trim().to_owned(),
            premise,
            fps: DEFAULT_FPS,
            draft: Draft::default(),
            batches: Vec::new(),
            tracks: Vec::new(),
            assets: Vec::new(),
        };
        let Some(raw_path) = path else {
            let pending = self.root.join(format!(".create-{}", project.id));
            fs::create_dir(&pending).context("创建项目目录")?;
            let result = initialize(&pending.join(DATABASE), &project).and_then(|()| {
                fs::rename(&pending, self.root.join(&project.id)).context("保存新建项目")?;
                Ok(())
            });
            if let Err(error) = result {
                let _ = fs::remove_dir_all(pending);
                return Err(error);
            }
            return Ok(project);
        };

        let target_dir = resolve_create_dir(&raw_path)?;
        if target_dir.join(DATABASE).exists() {
            return Err(invalid(format!(
                "{} 已存在项目数据库，请使用打开项目功能",
                target_dir.display()
            )));
        }
        fs::create_dir_all(&target_dir)
            .with_context(|| format!("创建项目目录 {}", target_dir.display()))?;
        let canonical = target_dir
            .canonicalize()
            .with_context(|| format!("打开项目目录 {}", target_dir.display()))?;
        let pending_db = canonical.join(format!(".create-{}.sqlite3", project.id));
        let result = initialize(&pending_db, &project).and_then(|()| {
            fs::rename(&pending_db, canonical.join(DATABASE)).context("保存新建项目")?;
            Ok(())
        });
        if let Err(error) = result {
            let _ = fs::remove_file(pending_db);
            return Err(error);
        }
        if !self.is_default_project_dir(&project.id, &canonical) {
            let mut registry = self.read_registry()?;
            registry.insert(project.id.clone(), canonical);
            self.write_registry(&registry)?;
        }
        Ok(project)
    }

    pub fn open(&self, path: &Path) -> Result<ProjectSummary> {
        let dir = resolve_existing_project_dir(path)?;
        let project = load_from_dir(&dir)?;
        if !is_project_id(&project.id) {
            return Err(invalid("项目文件中的项目 ID 无效"));
        }
        let external = !self.is_default_project_dir(&project.id, &dir);
        if external {
            let mut registry = self.read_registry()?;
            registry.insert(project.id.clone(), dir.clone());
            self.write_registry(&registry)?;
        }
        Ok(ProjectSummary {
            id: project.id,
            revision: project.revision,
            title: project.title,
            path: external.then(|| dir.display().to_string()),
        })
    }

    pub fn close(&self, id: &str) -> Result<()> {
        if !is_project_id(id) {
            return Err(StoreError::NotFound);
        }
        let mut registry = self.read_registry()?;
        if registry.remove(id).is_some() {
            self.write_registry(&registry)?;
            return Ok(());
        }
        if self.root.join(id).join(DATABASE).is_file() {
            return Err(invalid(
                "该项目位于默认数据目录中，仅外部挂载的项目可移出列表",
            ));
        }
        Err(StoreError::NotFound)
    }

    pub fn project_dir(&self, id: &str) -> Result<PathBuf> {
        if !is_project_id(id) {
            return Err(StoreError::NotFound);
        }
        if let Some(dir) = self.read_registry()?.remove(id)
            && dir.join(DATABASE).is_file()
        {
            return Ok(dir);
        }
        let directory = self.root.join(id);
        if !directory.join(DATABASE).is_file() {
            return Err(StoreError::NotFound);
        }
        Ok(directory)
    }

    fn is_default_project_dir(&self, id: &str, canonical_dir: &Path) -> bool {
        self.root
            .join(id)
            .canonicalize()
            .is_ok_and(|default_dir| default_dir == canonical_dir)
    }

    fn read_registry(&self) -> Result<BTreeMap<String, PathBuf>> {
        let path = self.root.join(REGISTRY);
        if !path.is_file() {
            return Ok(BTreeMap::new());
        }
        let raw = fs::read_to_string(&path).context("读取项目索引文件失败")?;
        Ok(serde_json::from_str(&raw).context("解析项目索引文件失败")?)
    }

    fn write_registry(&self, registry: &BTreeMap<String, PathBuf>) -> Result<()> {
        let pending = self.root.join(format!(".registry-{}.tmp", Uuid::new_v4()));
        let bytes = serde_json::to_vec_pretty(registry)?;
        fs::write(&pending, bytes).context("写入项目索引文件失败")?;
        let target = self.root.join(REGISTRY);
        if let Err(error) = fs::rename(&pending, &target) {
            let _ = fs::remove_file(&pending);
            return Err(anyhow::Error::new(error)
                .context("保存项目索引文件失败")
                .into());
        }
        Ok(())
    }

    pub fn media_path(&self, id: &str, asset: &Asset) -> Result<PathBuf> {
        Ok(self.project_dir(id)?.join("media").join(&asset.filename))
    }

    pub fn load(&self, id: &str) -> Result<Project> {
        read_project(&self.connection(id)?)
    }

    /// The current revision, without parsing the whole document.
    pub fn revision(&self, id: &str) -> Result<u64> {
        let revision: i64 = self.connection(id)?.query_row(
            "SELECT json_extract(document, '$.revision') FROM project WHERE singleton = 1",
            [],
            |row| row.get(0),
        )?;
        Ok(u64::try_from(revision).context("项目修订号无效")?)
    }

    /// Applies `changes` atomically as one new revision. With `expected_revision`, the write is
    /// rejected when the project has moved on; without it, the changes apply to the latest state.
    pub fn apply(
        &self,
        id: &str,
        expected_revision: Option<u64>,
        changes: Vec<Change>,
    ) -> Result<Project> {
        if changes.is_empty() {
            return Err(invalid("没有要提交的修改"));
        }
        let mut connection = self.connection(id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut project = read_project(&transaction)?;
        if let Some(expected) = expected_revision
            && project.revision != expected
        {
            return Err(StoreError::Conflict {
                expected,
                actual: project.revision,
            });
        }
        for change in changes {
            project.apply(change)?;
        }
        project.normalize();
        project.validate()?;
        project.revision += 1;
        project.schema_version = SCHEMA_VERSION;
        transaction.execute(
            "UPDATE project SET document = ?1 WHERE singleton = 1",
            [serde_json::to_string(&project)?],
        )?;
        transaction.commit()?;
        Ok(project)
    }

    fn connection(&self, id: &str) -> Result<Connection> {
        let connection = Connection::open_with_flags(
            self.project_dir(id)?.join(DATABASE),
            OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?;
        connection.busy_timeout(Duration::from_secs(5))?;
        Ok(connection)
    }
}

fn initialize(path: &Path, project: &Project) -> Result<()> {
    let mut connection = Connection::open(path)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    let transaction = connection.transaction()?;
    transaction.execute(
        "CREATE TABLE project (
             singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
             document TEXT NOT NULL
         )",
        [],
    )?;
    transaction.execute(
        "INSERT INTO project (singleton, document) VALUES (1, ?1)",
        [serde_json::to_string(project)?],
    )?;
    transaction.commit()?;
    Ok(())
}

fn read_project(connection: &Connection) -> Result<Project> {
    let document: String = connection.query_row(
        "SELECT document FROM project WHERE singleton = 1",
        [],
        |row| row.get(0),
    )?;
    let project: Project = serde_json::from_str(&document)?;
    if project.schema_version != SCHEMA_VERSION {
        return Err(invalid(format!(
            "不支持的项目文档版本 {}（当前版本 {SCHEMA_VERSION}）",
            project.schema_version
        )));
    }
    Ok(project)
}

fn load_from_dir(dir: &Path) -> Result<Project> {
    let connection =
        Connection::open_with_flags(dir.join(DATABASE), OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    read_project(&connection)
}

fn expand_user_path(raw: &Path) -> PathBuf {
    let Some(text) = raw.to_str() else {
        return raw.to_path_buf();
    };
    let trimmed = text.trim();
    if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
        && let Some(home) = env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
    {
        return PathBuf::from(home).join(rest);
    }
    PathBuf::from(trimmed)
}

fn resolve_create_dir(raw: &Path) -> Result<PathBuf> {
    let expanded = expand_user_path(raw);
    if expanded.as_os_str().is_empty() {
        return Err(invalid("项目路径不能为空"));
    }
    if expanded.file_name().is_some_and(|name| name == DATABASE) {
        let parent = expanded
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .ok_or_else(|| invalid("请指定有效的项目目录路径"))?;
        return Ok(parent.to_path_buf());
    }
    if expanded.is_file() {
        return Err(invalid("目标路径是已有文件，请指定目录路径"));
    }
    Ok(expanded)
}

fn resolve_existing_project_dir(raw: &Path) -> Result<PathBuf> {
    let expanded = expand_user_path(raw);
    if expanded.as_os_str().is_empty() {
        return Err(invalid("请提供项目目录或 project.sqlite3 路径"));
    }
    let dir = if expanded.is_file() {
        if expanded.file_name().is_none_or(|name| name != DATABASE) {
            return Err(invalid(format!("请指定项目目录或 {DATABASE} 文件")));
        }
        expanded
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .ok_or_else(|| invalid("无法定位项目所在目录"))?
            .to_path_buf()
    } else if expanded.is_dir() {
        if !expanded.join(DATABASE).is_file() {
            return Err(invalid(format!(
                "未在 {} 中找到 {DATABASE}",
                expanded.display()
            )));
        }
        expanded
    } else {
        return Err(invalid(format!("路径不存在：{}", expanded.display())));
    };
    Ok(dir
        .canonicalize()
        .with_context(|| format!("无法打开项目目录 {}", dir.display()))?)
}

fn is_project_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}

#[cfg(test)]
mod tests;
