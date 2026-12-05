use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs::{self, File, OpenOptions, TryLockError};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const DATABASE: &str = "project.sqlite3";
const DEFAULT_FPS: u32 = 24;

type Result<T> = std::result::Result<T, StoreError>;

#[derive(Debug)]
pub enum StoreError {
    Conflict { expected: u64, actual: u64 },
    DraftInProgress,
    NotFound,
    Invalid(String),
    Other(anyhow::Error),
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict { expected, actual } => {
                write!(
                    f,
                    "项目已更新（提交版本 {expected}，当前版本 {actual}），请刷新后再试"
                )
            }
            Self::DraftInProgress => f.write_str("此项目正在生成草稿，请等待当前生成结束后再试"),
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

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Project {
    pub id: String,
    pub revision: u64,
    pub title: String,
    pub premise: String,
    pub fps: u32,
    pub draft: Draft,
    pub assets: Vec<Asset>,
    pub audio: Vec<AudioCue>,
    #[serde(default)]
    pub generation_batches: Vec<GenerationBatch>,
    #[serde(default)]
    pub custom_tracks: Vec<CustomTrack>,
}

#[derive(Debug, Serialize)]
pub struct ProjectSummary {
    pub id: String,
    pub revision: u64,
    pub title: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
pub struct Draft {
    pub outline: String,
    pub characters: Vec<Character>,
    pub locations: Vec<Subject>,
    pub scenes: Vec<Scene>,
    pub shots: Vec<Shot>,
}

fn new_note_id() -> String {
    Uuid::new_v4().to_string()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CharacterNote {
    #[serde(default = "new_note_id")]
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub content: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CharacterAudioRef {
    pub asset_id: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Character {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub notes: Vec<CharacterNote>,
    #[serde(default)]
    pub image_asset_ids: Vec<String>,
    #[serde(default)]
    pub audio_refs: Vec<CharacterAudioRef>,
    #[serde(default)]
    pub library_card_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Subject {
    pub id: String,
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Scene {
    pub id: String,
    pub title: String,
    pub location_id: String,
    pub description: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransitionKind {
    Cut,
    FrameChain,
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

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct ShotTransition {
    pub kind: TransitionKind,
    #[serde(default)]
    pub duration_frames: Option<u32>,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Shot {
    pub id: String,
    pub scene_id: String,
    pub title: String,
    pub action: String,
    pub camera: String,
    pub duration_frames: u32,
    pub character_ids: Vec<String>,
    pub reference_requirements: Vec<String>,
    #[serde(default)]
    pub reference_asset_ids: Vec<String>,
    #[serde(default)]
    pub takes: Vec<Take>,
    #[serde(default)]
    pub selected_take_id: Option<String>,
    #[serde(default)]
    pub transition_in: Option<ShotTransition>,
    #[serde(default)]
    pub batch_id: Option<String>,
    #[serde(default)]
    pub handoff_from_shot_id: Option<String>,
    #[serde(default)]
    pub handoff_note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_shot_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AssetKind {
    Image,
    Audio,
    Video,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Asset {
    pub id: String,
    pub kind: AssetKind,
    pub name: String,
    pub filename: String,
    pub content_type: String,
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct AudioCue {
    pub id: String,
    pub asset_id: String,
    pub shot_id: String,
    pub offset_frames: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GenerationMode {
    SharedClip,
    FrameChain,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct GenerationBatch {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub note: String,
    pub mode: GenerationMode,
    #[serde(default)]
    pub trial: bool,
    pub segments: Vec<GenerationSegment>,
    #[serde(default)]
    pub handoffs: Vec<FrameHandoff>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct GenerationSegment {
    pub shot_id: String,
    pub from_frame: u32,
    pub to_frame: u32,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct FrameHandoff {
    pub before: String,
    pub after: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub tail_asset_id: Option<String>,
    #[serde(default)]
    pub head_asset_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackModule {
    Text,
    Image,
    Audio,
    Video,
    Character,
    Hook,
}

fn default_track_modules() -> Vec<TrackModule> {
    vec![TrackModule::Image, TrackModule::Text]
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct CustomTrack {
    pub id: String,
    pub title: String,
    #[serde(default = "default_track_modules")]
    pub modules: Vec<TrackModule>,
    #[serde(default)]
    pub hook_target_track_id: Option<String>,
    #[serde(default)]
    pub entries: Vec<CustomTrackEntry>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(from = "CustomTrackEntryFields")]
pub struct CustomTrackEntry {
    pub id: String,
    pub shot_id: String,
    #[serde(default)]
    pub end_shot_id: Option<String>,
    pub label: String,
    pub offset_frames: Option<u32>,
    pub image_asset_id: Option<String>,
    #[serde(default)]
    pub image_asset_ids: Vec<String>,
    #[serde(default)]
    pub audio_asset_ids: Vec<String>,
    #[serde(default)]
    pub video_asset_ids: Vec<String>,
    #[serde(default)]
    pub character_ids: Vec<String>,
    #[serde(default)]
    pub notes: Vec<CharacterNote>,
}

#[derive(Deserialize)]
struct CustomTrackEntryFields {
    id: Option<String>,
    shot_id: String,
    #[serde(default)]
    end_shot_id: Option<String>,
    #[serde(default)]
    label: String,
    offset_frames: Option<u32>,
    image_asset_id: Option<String>,
    #[serde(default)]
    image_asset_ids: Vec<String>,
    #[serde(default)]
    audio_asset_ids: Vec<String>,
    #[serde(default)]
    video_asset_ids: Vec<String>,
    #[serde(default)]
    character_ids: Vec<String>,
    #[serde(default)]
    notes: Vec<CharacterNote>,
}

impl From<CustomTrackEntryFields> for CustomTrackEntry {
    fn from(fields: CustomTrackEntryFields) -> Self {
        let mut image_asset_ids = fields.image_asset_ids;
        if let Some(ref primary) = fields.image_asset_id
            && !image_asset_ids.contains(primary)
        {
            image_asset_ids.insert(0, primary.clone());
        }
        let image_asset_id = fields
            .image_asset_id
            .or_else(|| image_asset_ids.first().cloned());
        Self {
            id: fields.id.unwrap_or_else(|| fields.shot_id.clone()),
            shot_id: fields.shot_id,
            end_shot_id: fields.end_shot_id.filter(|s| !s.trim().is_empty()),
            label: fields.label,
            offset_frames: fields.offset_frames,
            image_asset_id,
            image_asset_ids,
            audio_asset_ids: fields.audio_asset_ids,
            video_asset_ids: fields.video_asset_ids,
            character_ids: fields.character_ids,
            notes: fields.notes,
        }
    }
}

impl FrameHandoff {
    pub fn anchor_ids(&self) -> impl Iterator<Item = &str> {
        self.tail_asset_id
            .as_deref()
            .into_iter()
            .chain(self.head_asset_id.as_deref())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TakeStatus {
    Pending,
    Approved,
    ChangesRequested,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Take {
    pub id: String,
    pub asset_id: String,
    pub version: usize,
    pub status: TakeStatus,
    pub comments: Vec<Comment>,
    #[serde(default)]
    pub source_range: Option<SourceRange>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SourceRange {
    pub batch_id: String,
    pub from_frame: u32,
    pub to_frame: u32,
    pub start_ms: u64,
    pub end_ms: u64,
}

impl Take {
    pub fn duration_ms(&self, asset: &Asset) -> Option<u64> {
        self.source_range
            .as_ref()
            .map_or(asset.duration_ms, |range| {
                range.end_ms.checked_sub(range.start_ms)
            })
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Comment {
    pub id: String,
    pub at_ms: u64,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<ReviewRegion>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub struct ReviewRegion {
    pub left: u16,
    pub top: u16,
    pub right: u16,
    pub bottom: u16,
}

impl ReviewRegion {
    fn validate(&self) -> Result<()> {
        if [self.left, self.top, self.right, self.bottom]
            .into_iter()
            .any(|edge| edge > 10_000)
        {
            return Err(invalid("批注框选区域超出画面范围"));
        }
        if self.left >= self.right || self.top >= self.bottom {
            return Err(invalid("批注框选区域的宽度和高度必须大于零"));
        }
        Ok(())
    }
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Attach {
    Reference {
        shot_id: String,
    },
    Audio {
        shot_id: String,
        offset_frames: u32,
    },
    Take {
        shot_id: String,
    },
    SharedClip {
        batch_id: String,
        ranges: Vec<SourceRange>,
    },
    CustomTrackImage {
        track_id: String,
        entry: CustomTrackEntry,
    },
    CharacterImage {
        character_id: String,
    },
    CharacterAudio {
        character_id: String,
        #[serde(default)]
        label: String,
    },
}

#[allow(clippy::large_enum_variant)]
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Change {
    UpdateProject {
        title: String,
        premise: String,
    },
    SetDraft {
        draft: Draft,
    },
    EditDraft {
        draft: Draft,
    },
    SetGenerationBatches {
        batches: Vec<GenerationBatch>,
    },
    SetCustomTracks {
        tracks: Vec<CustomTrack>,
    },
    AddAsset {
        asset: Asset,
        #[serde(default)]
        attach: Option<Attach>,
    },
    AddReference {
        shot_id: String,
        asset_id: String,
    },
    SetPrimaryReference {
        shot_id: String,
        asset_id: String,
    },
    RemoveReference {
        shot_id: String,
        asset_id: String,
    },
    AddAudio {
        shot_id: String,
        asset_id: String,
        offset_frames: u32,
    },
    MoveAudio {
        cue_id: String,
        offset_frames: u32,
    },
    RemoveAudio {
        cue_id: String,
    },
    SetTakeStatus {
        shot_id: String,
        take_id: String,
        status: TakeStatus,
    },
    SelectTake {
        shot_id: String,
        take_id: String,
    },
    AddComment {
        shot_id: String,
        take_id: String,
        at_ms: u64,
        text: String,
        #[serde(default)]
        region: Option<ReviewRegion>,
    },
    RemoveTake {
        shot_id: String,
        take_id: String,
    },
    SetShotCharacters {
        shot_id: String,
        character_ids: Vec<String>,
    },
    SetShotTransition {
        shot_id: String,
        #[serde(default)]
        transition: Option<ShotTransition>,
    },
    SetShotHandoff {
        shot_id: String,
        #[serde(default)]
        batch_id: Option<String>,
        #[serde(default)]
        handoff_from_shot_id: Option<String>,
        #[serde(default)]
        handoff_note: String,
    },
    SetShotParent {
        shot_id: String,
        #[serde(default)]
        parent_shot_id: Option<String>,
    },
    AddCharacterImage {
        character_id: String,
        asset_id: String,
    },
    RemoveCharacterImage {
        character_id: String,
        asset_id: String,
    },
    SetPrimaryCharacterImage {
        character_id: String,
        asset_id: String,
    },
    AddCharacterAudio {
        character_id: String,
        asset_id: String,
        #[serde(default)]
        label: String,
    },
    RemoveCharacterAudio {
        character_id: String,
        asset_id: String,
    },
}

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
        let mut projects = Vec::new();
        for entry in fs::read_dir(&self.root).context("读取项目目录")? {
            let entry = entry.context("读取项目目录条目")?;
            let name = entry.file_name();
            let Some(id) = name.to_str().filter(|id| is_project_id(id)) else {
                continue;
            };
            if !entry.file_type().context("检查项目目录条目")?.is_dir()
                || !entry.path().join(DATABASE).is_file()
            {
                continue;
            }

            match self.load(id) {
                Ok(project) => projects.push(ProjectSummary {
                    id: project.id,
                    revision: project.revision,
                    title: project.title,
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

    pub fn create(&self, title: String, premise: String) -> Result<Project> {
        nonempty(&title, "项目名称")?;
        nonempty(&premise, "原始剧情")?;
        let project = Project {
            id: Uuid::new_v4().to_string(),
            revision: 0,
            title: title.trim().to_owned(),
            premise,
            fps: DEFAULT_FPS,
            draft: Draft::default(),
            assets: Vec::new(),
            audio: Vec::new(),
            generation_batches: Vec::new(),
            custom_tracks: Vec::new(),
        };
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
        Ok(project)
    }

    pub fn project_dir(&self, id: &str) -> Result<PathBuf> {
        if !is_project_id(id) {
            return Err(StoreError::NotFound);
        }
        let directory = self.root.join(id);
        if !directory.join(DATABASE).is_file() {
            return Err(StoreError::NotFound);
        }
        Ok(directory)
    }

    pub fn load(&self, id: &str) -> Result<Project> {
        read_project(&self.connection(id)?)
    }

    pub fn lock_draft(&self, id: &str) -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.project_dir(id)?.join(".draft.lock"))
            .context("无法打开草稿生成锁")?;
        match file.try_lock() {
            Ok(()) => Ok(file),
            Err(TryLockError::WouldBlock) => Err(StoreError::DraftInProgress),
            Err(TryLockError::Error(error)) => Err(anyhow::Error::new(error)
                .context("无法获取草稿生成锁")
                .into()),
        }
    }

    pub fn apply(&self, id: &str, expected_revision: u64, change: Change) -> Result<Project> {
        let mut connection = self.connection(id)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut project = read_project(&transaction)?;
        if project.revision != expected_revision {
            return Err(StoreError::Conflict {
                expected: expected_revision,
                actual: project.revision,
            });
        }

        project.apply(change)?;
        project.revision += 1;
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
    Ok(serde_json::from_str(&document)?)
}

impl Draft {
    pub fn is_empty(&self) -> bool {
        self.outline.trim().is_empty()
            && self.shots.is_empty()
            && self.scenes.is_empty()
            && self.characters.is_empty()
            && self.locations.is_empty()
    }

    pub fn validate(&self) -> Result<()> {
        let characters = collect_ids(self.characters.iter().map(|item| &item.id), "人物")?;
        let locations = collect_ids(self.locations.iter().map(|item| &item.id), "场景")?;
        let scenes = collect_ids(self.scenes.iter().map(|item| &item.id), "场次")?;
        let shot_ids = collect_ids(self.shots.iter().map(|item| &item.id), "镜头")?;

        for entry in &self.characters {
            nonempty(&entry.name, &format!("条目 {} 的名称", entry.id))?;
            for note in &entry.notes {
                nonempty(&note.title, &format!("人物 {} 的文本块标题", entry.id))?;
            }
        }
        for entry in &self.locations {
            nonempty(&entry.name, &format!("条目 {} 的名称", entry.id))?;
        }
        for scene in &self.scenes {
            nonempty(&scene.title, &format!("场次 {} 的标题", scene.id))?;
            if !locations.contains(scene.location_id.as_str()) {
                return Err(invalid(format!(
                    "场次 {} 的场景 {} 不存在",
                    scene.id, scene.location_id
                )));
            }
        }
        for shot in &self.shots {
            nonempty(&shot.title, &format!("镜头 {} 的标题", shot.id))?;
            if shot.duration_frames == 0 {
                return Err(invalid(format!("镜头 {} 的时长至少为一帧", shot.id)));
            }
            if !scenes.contains(shot.scene_id.as_str()) {
                return Err(invalid(format!(
                    "镜头 {} 的场次 {} 不存在",
                    shot.id, shot.scene_id
                )));
            }
            let mut seen = HashSet::new();
            for id in &shot.character_ids {
                if !characters.contains(id.as_str()) {
                    return Err(invalid(format!(
                        "镜头 {} 的出场人物 {} 不存在",
                        shot.id, id
                    )));
                }
                if !seen.insert(id) {
                    return Err(invalid(format!("镜头 {} 重复关联出场人物 {}", shot.id, id)));
                }
            }
            if let Some(upstream) = shot
                .handoff_from_shot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if upstream == shot.id {
                    return Err(invalid(format!(
                        "镜头 {} 不能以自己作为上游接力镜头",
                        shot.id
                    )));
                }
                if !shot_ids.contains(upstream) {
                    return Err(invalid(format!(
                        "镜头 {} 的上游接力镜头 {} 不存在",
                        shot.id, upstream
                    )));
                }
            }
            if let Some(parent_id) = shot
                .parent_shot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if parent_id == shot.id {
                    return Err(invalid(format!("镜头 {} 不能以自己作为父镜头", shot.id)));
                }
                let Some(parent) = self.shots.iter().find(|s| s.id == parent_id) else {
                    return Err(invalid(format!(
                        "镜头 {} 的父镜头 {} 不存在",
                        shot.id, parent_id
                    )));
                };
                if parent
                    .parent_shot_id
                    .as_deref()
                    .map(str::trim)
                    .is_some_and(|s| !s.is_empty())
                {
                    return Err(invalid(format!(
                        "镜头 {} 的父镜头 {} 已经是二级子镜，最多支持两级层级",
                        shot.id, parent_id
                    )));
                }
            }
        }
        Ok(())
    }
}

impl Project {
    fn apply(&mut self, change: Change) -> Result<()> {
        match change {
            Change::UpdateProject { title, premise } => {
                nonempty(&title, "项目名称")?;
                nonempty(&premise, "原始剧情")?;
                self.title = title.trim().to_owned();
                self.premise = premise;
            }
            Change::SetDraft { draft } => {
                if !self.draft.is_empty() {
                    return Err(invalid("项目已有草稿，请在现有草稿上编辑"));
                }
                nonempty(&draft.outline, "剧情大纲")?;
                if draft.shots.is_empty() {
                    return Err(invalid("生成的草稿缺少镜头"));
                }
                self.update_draft(draft)?;
            }
            Change::EditDraft { draft } => self.update_draft(draft)?,
            Change::SetGenerationBatches { batches } => {
                self.validate_generation_batches(&batches)?;
                self.generation_batches = batches;
            }
            Change::SetCustomTracks { tracks } => self.set_custom_tracks(tracks)?,
            Change::AddAsset { asset, attach } => {
                self.add_asset(asset, attach)?;
            }
            Change::AddReference { shot_id, asset_id } => {
                self.add_reference(&shot_id, asset_id)?;
            }
            Change::SetPrimaryReference { shot_id, asset_id } => {
                self.asset(&asset_id, AssetKind::Image)?;
                let shot = self.shot_mut(&shot_id)?;
                let index = shot.reference_index(&asset_id)?;
                shot.reference_asset_ids[..=index].rotate_right(1);
            }
            Change::RemoveReference { shot_id, asset_id } => {
                let shot = self.shot_mut(&shot_id)?;
                let index = shot.reference_index(&asset_id)?;
                shot.reference_asset_ids.remove(index);
            }
            Change::AddAudio {
                shot_id,
                asset_id,
                offset_frames,
            } => self.add_audio(shot_id, asset_id, offset_frames)?,
            Change::MoveAudio {
                cue_id,
                offset_frames,
            } => {
                let index = self.cue_index(&cue_id)?;
                let shot_id = &self.audio[index].shot_id;
                self.validate_audio_offset(shot_id, offset_frames)?;
                self.audio[index].offset_frames = offset_frames;
            }
            Change::RemoveAudio { cue_id } => {
                let index = self.cue_index(&cue_id)?;
                self.audio.remove(index);
            }
            Change::SetTakeStatus {
                shot_id,
                take_id,
                status,
            } => {
                let shot = self.shot_mut(&shot_id)?;
                shot.take_mut(&take_id)?.status = status;
                if status != TakeStatus::Approved
                    && shot.selected_take_id.as_deref() == Some(&take_id)
                {
                    shot.selected_take_id = None;
                }
            }
            Change::SelectTake { shot_id, take_id } => {
                let shot = self.shot_mut(&shot_id)?;
                if shot.take_mut(&take_id)?.status != TakeStatus::Approved {
                    return Err(invalid("请先把这个视频版本标记为通过"));
                }
                shot.selected_take_id = Some(take_id);
            }
            Change::AddComment {
                shot_id,
                take_id,
                at_ms,
                text,
                region,
            } => self.add_comment(&shot_id, &take_id, at_ms, text, region)?,
            Change::RemoveTake { shot_id, take_id } => self.remove_take(&shot_id, &take_id)?,
            Change::SetShotCharacters {
                shot_id,
                character_ids,
            } => self.set_shot_characters(&shot_id, character_ids)?,
            Change::SetShotTransition {
                shot_id,
                mut transition,
            } => {
                if let Some(ref mut item) = transition {
                    item.note = item.note.trim().to_owned();
                }
                let shot = self.shot_mut(&shot_id)?;
                shot.transition_in = transition;
            }
            Change::SetShotHandoff {
                shot_id,
                batch_id,
                handoff_from_shot_id,
                handoff_note,
            } => {
                let batch_id = batch_id
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
                let handoff_from_shot_id = handoff_from_shot_id
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
                if let Some(ref upstream) = handoff_from_shot_id {
                    if upstream == &shot_id {
                        return Err(invalid(format!(
                            "镜头 {shot_id} 不能以自己作为上游接力镜头"
                        )));
                    }
                    if !self.draft.shots.iter().any(|s| &s.id == upstream) {
                        return Err(invalid(format!(
                            "镜头 {shot_id} 的上游接力镜头 {upstream} 不存在"
                        )));
                    }
                }
                let shot = self.shot_mut(&shot_id)?;
                shot.batch_id = batch_id;
                shot.handoff_from_shot_id = handoff_from_shot_id;
                shot.handoff_note = handoff_note.trim().to_owned();
            }
            Change::SetShotParent {
                shot_id,
                parent_shot_id,
            } => {
                let mut resolved_parent = parent_shot_id
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty());
                if !self.draft.shots.iter().any(|s| s.id == shot_id) {
                    return Err(invalid(format!("镜头 {shot_id} 不存在")));
                }
                if let Some(ref pid) = resolved_parent {
                    let Some(target) = self.draft.shots.iter().find(|s| &s.id == pid) else {
                        return Err(invalid(format!("目标父镜头 {pid} 不存在")));
                    };
                    // If dropped onto a level-2 child, resolve to its level-1 parent.
                    if let Some(grandparent) = target
                        .parent_shot_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        resolved_parent = Some(grandparent.to_owned());
                    }
                }
                if resolved_parent.as_deref() == Some(shot_id.as_str()) {
                    return Err(invalid(format!("镜头 {shot_id} 不能设为自己的子镜")));
                }
                if let Some(ref target_parent) = resolved_parent {
                    // Flatten any existing children of `shot_id` under the new parent (max 2 levels).
                    for child in &mut self.draft.shots {
                        if child.parent_shot_id.as_deref() == Some(shot_id.as_str()) {
                            child.parent_shot_id = Some(target_parent.clone());
                        }
                    }
                }
                let shot = self.shot_mut(&shot_id)?;
                shot.parent_shot_id = resolved_parent;
            }
            Change::AddCharacterImage {
                character_id,
                asset_id,
            } => self.add_character_image(&character_id, asset_id)?,
            Change::RemoveCharacterImage {
                character_id,
                asset_id,
            } => {
                let character = self.character_mut(&character_id)?;
                let index = character
                    .image_asset_ids
                    .iter()
                    .position(|id| id == &asset_id)
                    .ok_or_else(|| invalid(format!("人物 {character_id} 未关联这张图片")))?;
                character.image_asset_ids.remove(index);
            }
            Change::SetPrimaryCharacterImage {
                character_id,
                asset_id,
            } => {
                self.asset(&asset_id, AssetKind::Image)?;
                let character = self.character_mut(&character_id)?;
                let index = character
                    .image_asset_ids
                    .iter()
                    .position(|id| id == &asset_id)
                    .ok_or_else(|| invalid(format!("人物 {character_id} 未关联这张图片")))?;
                character.image_asset_ids[..=index].rotate_right(1);
            }
            Change::AddCharacterAudio {
                character_id,
                asset_id,
                label,
            } => self.add_character_audio(&character_id, asset_id, label)?,
            Change::RemoveCharacterAudio {
                character_id,
                asset_id,
            } => {
                let character = self.character_mut(&character_id)?;
                let index = character
                    .audio_refs
                    .iter()
                    .position(|item| item.asset_id == asset_id)
                    .ok_or_else(|| invalid(format!("人物 {character_id} 未关联这段音频")))?;
                character.audio_refs.remove(index);
            }
        }
        Ok(())
    }

    fn validate_generation_batches(&self, batches: &[GenerationBatch]) -> Result<()> {
        collect_ids(batches.iter().map(|batch| &batch.id), "生成批次")?;
        let shot_ids: HashSet<_> = self
            .draft
            .shots
            .iter()
            .map(|shot| shot.id.as_str())
            .collect();
        for batch in batches {
            batch.validate(&shot_ids)?;
            for asset_id in batch.handoffs.iter().flat_map(FrameHandoff::anchor_ids) {
                self.asset(asset_id, AssetKind::Image)?;
            }
        }
        Ok(())
    }

    fn set_custom_tracks(&mut self, mut tracks: Vec<CustomTrack>) -> Result<()> {
        collect_ids(tracks.iter().map(|track| &track.id), "自定义轨道")?;
        let lengths: HashMap<_, _> = self
            .draft
            .shots
            .iter()
            .map(|shot| (shot.id.as_str(), shot.duration_frames))
            .collect();
        for track in &mut tracks {
            nonempty(&track.title, "自定义轨道名称")?;
            track.title = track.title.trim().to_owned();
            if track.modules.is_empty() {
                track.modules = default_track_modules();
            } else {
                let mut seen = HashSet::new();
                track.modules.retain(|m| seen.insert(*m));
            }
            collect_ids(track.entries.iter().map(|entry| &entry.id), "自定义标记")?;
            for entry in &mut track.entries {
                let duration = lengths.get(entry.shot_id.as_str()).copied();
                self.normalize_custom_entry(entry, &track.title, duration)?;
            }
        }
        self.custom_tracks = tracks;
        Ok(())
    }

    fn normalize_custom_entry(
        &self,
        entry: &mut CustomTrackEntry,
        track_title: &str,
        duration: Option<u32>,
    ) -> Result<()> {
        let shot_id = &entry.shot_id;
        let duration = duration
            .ok_or_else(|| invalid(format!("自定义轨道 {track_title} 的镜头 {shot_id} 不存在")))?;
        if let Some(ref end_id) = entry.end_shot_id
            && !self.draft.shots.iter().any(|s| &s.id == end_id)
        {
            return Err(invalid(format!(
                "自定义轨道 {track_title} 的结束镜头 {end_id} 不存在"
            )));
        }
        if entry.offset_frames.is_some_and(|offset| offset >= duration) {
            return Err(invalid(format!(
                "自定义轨道 {track_title} 的标记 {} 超出镜头 {shot_id} 的时长",
                entry.id
            )));
        }
        if let Some(id) = &entry.image_asset_id
            && !entry.image_asset_ids.contains(id)
        {
            entry.image_asset_ids.insert(0, id.clone());
        }
        entry.image_asset_id = entry.image_asset_ids.first().cloned();
        for id in &entry.image_asset_ids {
            self.asset(id, AssetKind::Image)?;
        }
        for id in &entry.audio_asset_ids {
            self.asset(id, AssetKind::Audio)?;
        }
        for id in &entry.video_asset_ids {
            self.asset(id, AssetKind::Video)?;
        }
        let valid_chars: HashSet<_> = self
            .draft
            .characters
            .iter()
            .map(|c| c.id.as_str())
            .collect();
        for cid in &entry.character_ids {
            if !valid_chars.contains(cid.as_str()) {
                return Err(invalid(format!(
                    "自定义轨道 {track_title} 引用的角色 {cid} 不存在"
                )));
            }
        }
        for note in &mut entry.notes {
            note.title = note.title.trim().to_owned();
            nonempty(
                &note.title,
                &format!("自定义轨道 {track_title} 的文本块标题"),
            )?;
        }
        entry.label = entry.label.trim().to_owned();
        Ok(())
    }

    fn attach_custom_track_asset(
        &mut self,
        track_id: &str,
        mut entry: CustomTrackEntry,
        asset_id: String,
        kind: AssetKind,
    ) -> Result<()> {
        let index = self
            .custom_tracks
            .iter()
            .position(|track| track.id == track_id)
            .ok_or_else(|| invalid(format!("自定义轨道 {track_id} 不存在")))?;
        let track_title = self.custom_tracks[index].title.clone();
        let duration = self
            .draft
            .shots
            .iter()
            .find(|shot| shot.id == entry.shot_id)
            .map(|shot| shot.duration_frames);
        collect_ids(std::iter::once(&entry.id), "自定义标记")?;
        if let Some(existing) = self.custom_tracks[index]
            .entries
            .iter()
            .find(|item| item.id == entry.id)
        {
            if entry.image_asset_ids.is_empty() {
                entry.image_asset_ids = existing.image_asset_ids.clone();
            }
            if entry.audio_asset_ids.is_empty() {
                entry.audio_asset_ids = existing.audio_asset_ids.clone();
            }
            if entry.video_asset_ids.is_empty() {
                entry.video_asset_ids = existing.video_asset_ids.clone();
            }
            if entry.character_ids.is_empty() {
                entry.character_ids = existing.character_ids.clone();
            }
            if entry.notes.is_empty() {
                entry.notes = existing.notes.clone();
            }
        }
        match kind {
            AssetKind::Image => {
                entry.image_asset_ids.retain(|id| id != &asset_id);
                entry.image_asset_ids.insert(0, asset_id.clone());
                entry.image_asset_id = Some(asset_id);
            }
            AssetKind::Audio => {
                if !entry.audio_asset_ids.contains(&asset_id) {
                    entry.audio_asset_ids.push(asset_id);
                }
            }
            AssetKind::Video => {
                if !entry.video_asset_ids.contains(&asset_id) {
                    entry.video_asset_ids.push(asset_id);
                }
            }
        }
        self.normalize_custom_entry(&mut entry, &track_title, duration)?;
        let entries = &mut self.custom_tracks[index].entries;
        if let Some(existing) = entries.iter_mut().find(|existing| existing.id == entry.id) {
            *existing = entry;
        } else {
            entries.push(entry);
        }
        Ok(())
    }

    fn update_draft(&mut self, mut draft: Draft) -> Result<()> {
        draft.validate()?;
        let new_lengths: HashMap<_, _> = draft
            .shots
            .iter()
            .map(|shot| (shot.id.as_str(), shot.duration_frames))
            .collect();
        for batch in &self.generation_batches {
            if let Some(segment) = batch
                .segments
                .iter()
                .find(|segment| !new_lengths.contains_key(segment.shot_id.as_str()))
            {
                return Err(invalid(format!(
                    "镜头 {} 仍属于生成批次 {}，请先解除关联",
                    segment.shot_id, batch.id
                )));
            }
        }
        for cue in &self.audio {
            match new_lengths.get(cue.shot_id.as_str()) {
                Some(length) if cue.offset_frames < *length => (),
                Some(_) => {
                    return Err(invalid(format!(
                        "镜头 {} 缩短后容不下已有音轨，请先调整音轨起点",
                        cue.shot_id
                    )));
                }
                None => {
                    return Err(invalid(format!("请先移除镜头 {} 的音轨", cue.shot_id)));
                }
            }
        }

        let old_shots: HashMap<_, _> = self
            .draft
            .shots
            .iter()
            .map(|shot| (shot.id.as_str(), shot))
            .collect();
        for old in &self.draft.shots {
            if !new_lengths.contains_key(old.id.as_str()) && !old.takes.is_empty() {
                return Err(invalid(format!("镜头 {} 已有视频版本，不能删除", old.id)));
            }
        }

        for track in &self.custom_tracks {
            for entry in &track.entries {
                if let (Some(&duration), Some(offset)) =
                    (new_lengths.get(entry.shot_id.as_str()), entry.offset_frames)
                    && offset >= duration
                {
                    return Err(invalid(format!(
                        "自定义轨道 {} 的标记 {} 会超出缩短后的镜头 {}，请先移动标记",
                        track.title, entry.id, entry.shot_id
                    )));
                }
            }
        }
        for track in &mut self.custom_tracks {
            track
                .entries
                .retain(|entry| new_lengths.contains_key(entry.shot_id.as_str()));
        }
        let new_shot_ids: HashSet<String> = new_lengths.keys().map(|id| (*id).to_owned()).collect();
        for shot in &mut draft.shots {
            shot.batch_id = shot
                .batch_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            shot.handoff_from_shot_id = shot
                .handoff_from_shot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            shot.handoff_note = shot.handoff_note.trim().to_owned();
            shot.parent_shot_id = shot
                .parent_shot_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
            if let Some(old) = old_shots.get(shot.id.as_str()) {
                shot.reference_asset_ids
                    .clone_from(&old.reference_asset_ids);
                shot.takes.clone_from(&old.takes);
                shot.selected_take_id.clone_from(&old.selected_take_id);
                if shot.transition_in.is_none() {
                    shot.transition_in.clone_from(&old.transition_in);
                }
                if shot.parent_shot_id.is_none()
                    && let Some(ref old_parent) = old.parent_shot_id
                    && new_shot_ids.contains(old_parent)
                {
                    shot.parent_shot_id = Some(old_parent.clone());
                }
            } else {
                shot.reference_asset_ids.clear();
                shot.takes.clear();
                shot.selected_take_id = None;
            }
        }
        for character in &draft.characters {
            for asset_id in &character.image_asset_ids {
                self.asset(asset_id, AssetKind::Image)?;
            }
            for audio in &character.audio_refs {
                self.asset(&audio.asset_id, AssetKind::Audio)?;
            }
        }
        self.draft = draft;
        Ok(())
    }

    fn add_asset(&mut self, asset: Asset, attach: Option<Attach>) -> Result<()> {
        asset.validate()?;
        if self
            .assets
            .iter()
            .any(|item| item.id == asset.id || item.filename == asset.filename)
        {
            return Err(invalid("项目已有同 ID 或同存储文件名的素材"));
        }

        let id = asset.id.clone();
        let kind = asset.kind;
        self.assets.push(asset);
        match attach {
            None => Ok(()),
            Some(Attach::Reference { shot_id }) => self.add_reference(&shot_id, id),
            Some(Attach::Audio {
                shot_id,
                offset_frames,
            }) => self.add_audio(shot_id, id, offset_frames),
            Some(Attach::Take { shot_id }) => self.add_take(&shot_id, id, None),
            Some(Attach::SharedClip { batch_id, ranges }) => {
                self.add_shared_clip(&batch_id, ranges, id)
            }
            Some(Attach::CustomTrackImage { track_id, entry }) => {
                self.attach_custom_track_asset(&track_id, entry, id, kind)
            }
            Some(Attach::CharacterImage { character_id }) => {
                self.add_character_image(&character_id, id)
            }
            Some(Attach::CharacterAudio {
                character_id,
                label,
            }) => self.add_character_audio(&character_id, id, label),
        }
    }

    fn character_mut(&mut self, character_id: &str) -> Result<&mut Character> {
        self.draft
            .characters
            .iter_mut()
            .find(|item| item.id == character_id)
            .ok_or_else(|| invalid(format!("人物 {character_id} 不存在")))
    }

    fn add_character_image(&mut self, character_id: &str, asset_id: String) -> Result<()> {
        self.asset(&asset_id, AssetKind::Image)?;
        let character = self.character_mut(character_id)?;
        if character.image_asset_ids.contains(&asset_id) {
            return Err(invalid(format!("人物 {character_id} 已关联这张图片")));
        }
        character.image_asset_ids.push(asset_id);
        Ok(())
    }

    fn add_character_audio(
        &mut self,
        character_id: &str,
        asset_id: String,
        label: String,
    ) -> Result<()> {
        self.asset(&asset_id, AssetKind::Audio)?;
        let character = self.character_mut(character_id)?;
        if character
            .audio_refs
            .iter()
            .any(|item| item.asset_id == asset_id)
        {
            return Err(invalid(format!("人物 {character_id} 已关联这段音频")));
        }
        character.audio_refs.push(CharacterAudioRef {
            asset_id,
            label: label.trim().to_owned(),
        });
        Ok(())
    }

    fn remove_take(&mut self, shot_id: &str, take_id: &str) -> Result<()> {
        let shot = self.shot_mut(shot_id)?;
        let index = shot
            .takes
            .iter()
            .position(|item| item.id == take_id)
            .ok_or_else(|| invalid(format!("视频版本 {take_id} 不存在")))?;
        shot.takes.remove(index);
        if shot.selected_take_id.as_deref() == Some(take_id) {
            shot.selected_take_id = None;
        }
        Ok(())
    }

    fn set_shot_characters(&mut self, shot_id: &str, character_ids: Vec<String>) -> Result<()> {
        let valid: HashSet<_> = self
            .draft
            .characters
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        let mut seen = HashSet::new();
        for id in &character_ids {
            if !valid.contains(id.as_str()) {
                return Err(invalid(format!("人物 {id} 不存在")));
            }
            if !seen.insert(id.as_str()) {
                return Err(invalid(format!("镜头 {shot_id} 重复关联人物 {id}")));
            }
        }
        let shot = self.shot_mut(shot_id)?;
        shot.character_ids = character_ids;
        Ok(())
    }

    fn add_reference(&mut self, shot_id: &str, asset_id: String) -> Result<()> {
        self.asset(&asset_id, AssetKind::Image)?;
        let shot = self.shot_mut(shot_id)?;
        if shot.reference_asset_ids.contains(&asset_id) {
            return Err(invalid(format!("镜头 {shot_id} 已关联这张参考图")));
        }
        shot.reference_asset_ids.push(asset_id);
        Ok(())
    }

    fn add_audio(&mut self, shot_id: String, asset_id: String, offset_frames: u32) -> Result<()> {
        self.asset(&asset_id, AssetKind::Audio)?;
        self.validate_audio_offset(&shot_id, offset_frames)?;
        self.audio.push(AudioCue {
            id: Uuid::new_v4().to_string(),
            asset_id,
            shot_id,
            offset_frames,
        });
        Ok(())
    }

    fn validate_audio_offset(&self, shot_id: &str, offset_frames: u32) -> Result<()> {
        let shot = self
            .draft
            .shots
            .iter()
            .find(|shot| shot.id == shot_id)
            .ok_or_else(|| invalid(format!("镜头 {shot_id} 不存在")))?;
        if offset_frames >= shot.duration_frames {
            return Err(invalid(format!("音轨起点超出镜头 {shot_id} 的时长")));
        }
        Ok(())
    }

    fn cue_index(&self, id: &str) -> Result<usize> {
        self.audio
            .iter()
            .position(|cue| cue.id == id)
            .ok_or_else(|| invalid(format!("音轨 {id} 不存在")))
    }

    fn add_take(
        &mut self,
        shot_id: &str,
        asset_id: String,
        source_range: Option<SourceRange>,
    ) -> Result<()> {
        self.asset(&asset_id, AssetKind::Video)?;
        let shot = self.shot_mut(shot_id)?;
        let next_version = shot.takes.iter().map(|t| t.version).max().unwrap_or(0) + 1;
        shot.takes.push(Take {
            id: Uuid::new_v4().to_string(),
            asset_id,
            version: next_version,
            status: TakeStatus::Pending,
            comments: Vec::new(),
            source_range,
        });
        Ok(())
    }

    fn add_shared_clip(
        &mut self,
        batch_id: &str,
        ranges: Vec<SourceRange>,
        asset_id: String,
    ) -> Result<()> {
        let asset = self.asset(&asset_id, AssetKind::Video)?;
        let duration = asset
            .duration_ms
            .ok_or_else(|| invalid("共用视频缺少有效时长"))?;
        let batch = self
            .generation_batches
            .iter()
            .find(|batch| batch.id == batch_id)
            .ok_or_else(|| invalid(format!("生成批次 {batch_id} 不存在")))?;
        if batch.mode != GenerationMode::SharedClip {
            return Err(invalid(format!("生成批次 {batch_id} 未使用共用生成视频")));
        }
        if ranges.is_empty() || ranges.len() != batch.segments.len() {
            return Err(invalid(format!(
                "共用视频片段数与生成批次 {batch_id} 不一致"
            )));
        }
        let mut previous_end = 0;
        for (range, segment) in ranges.iter().zip(&batch.segments) {
            if range.batch_id != batch_id
                || range.from_frame != segment.from_frame
                || range.to_frame != segment.to_frame
            {
                return Err(invalid(format!(
                    "镜头 {} 的源帧区间与生成批次 {batch_id} 不一致",
                    segment.shot_id
                )));
            }
            if range.start_ms < previous_end
                || range.start_ms >= range.end_ms
                || range.end_ms > duration
            {
                return Err(invalid(format!(
                    "镜头 {} 的共用视频时间区间重叠、无效或超出视频时长",
                    segment.shot_id
                )));
            }
            previous_end = range.end_ms;
        }
        let shot_ids: Vec<_> = batch
            .segments
            .iter()
            .map(|segment| segment.shot_id.clone())
            .collect();
        for (shot_id, range) in shot_ids.iter().zip(ranges) {
            self.add_take(shot_id, asset_id.clone(), Some(range))?;
        }
        Ok(())
    }

    fn add_comment(
        &mut self,
        shot_id: &str,
        take_id: &str,
        at_ms: u64,
        text: String,
        region: Option<ReviewRegion>,
    ) -> Result<()> {
        nonempty(&text, "审查意见")?;
        if let Some(region) = region {
            region.validate()?;
        }
        let shot = self
            .draft
            .shots
            .iter()
            .find(|shot| shot.id == shot_id)
            .ok_or_else(|| invalid(format!("镜头 {shot_id} 不存在")))?;
        let take = &shot.takes[shot.take_index(take_id)?];
        let duration = take.duration_ms(self.asset(&take.asset_id, AssetKind::Video)?);
        if duration.is_none_or(|duration| {
            at_ms > duration || (take.source_range.is_some() && at_ms == duration)
        }) {
            return Err(invalid(if take.source_range.is_some() {
                "批注时间点超出共用视频片段时长"
            } else {
                "批注时间点超出视频时长"
            }));
        }
        self.shot_mut(shot_id)?
            .take_mut(take_id)?
            .comments
            .push(Comment {
                id: Uuid::new_v4().to_string(),
                at_ms,
                text: text.trim().to_owned(),
                region,
            });
        Ok(())
    }

    pub fn shot_approved_take(&self, shot_id: &str) -> Option<&Take> {
        let shot = self.draft.shots.iter().find(|s| s.id == shot_id)?;
        if let Some(selected_id) = shot.selected_take_id.as_deref()
            && let Some(take) = shot
                .takes
                .iter()
                .find(|t| t.id == selected_id && t.status == TakeStatus::Approved)
        {
            return Some(take);
        }
        shot.takes
            .iter()
            .filter(|t| t.status == TakeStatus::Approved)
            .max_by_key(|t| t.version)
    }

    pub fn shot_ready_to_generate(&self, shot: &Shot) -> bool {
        match shot.handoff_from_shot_id.as_deref() {
            Some(upstream_id) => self.shot_approved_take(upstream_id).is_some(),
            None => true,
        }
    }

    fn shot_mut(&mut self, id: &str) -> Result<&mut Shot> {
        self.draft
            .shots
            .iter_mut()
            .find(|shot| shot.id == id)
            .ok_or_else(|| invalid(format!("镜头 {id} 不存在")))
    }

    fn asset(&self, id: &str, kind: AssetKind) -> Result<&Asset> {
        let asset = self
            .assets
            .iter()
            .find(|asset| asset.id == id)
            .ok_or_else(|| invalid(format!("素材 {id} 不存在")))?;
        if asset.kind != kind {
            return Err(invalid(format!("素材 {} 的类型与用途不匹配", asset.name)));
        }
        Ok(asset)
    }
}

impl GenerationBatch {
    fn validate(&self, shot_ids: &HashSet<&str>) -> Result<()> {
        let id = &self.id;
        nonempty(&self.title, &format!("生成批次 {id} 的名称"))?;
        if self.segments.is_empty() {
            return Err(invalid(format!("生成批次 {id} 至少需要一个镜头")));
        }
        let mut indices = HashMap::new();
        let mut previous_end = 0;
        for (index, segment) in self.segments.iter().enumerate() {
            let shot_id = segment.shot_id.as_str();
            if !shot_ids.contains(shot_id) {
                return Err(invalid(format!("生成批次 {id} 的镜头 {shot_id} 不存在")));
            }
            if indices.insert(shot_id, index).is_some() {
                return Err(invalid(format!("生成批次 {id} 重复包含镜头 {shot_id}")));
            }
            if segment.from_frame >= segment.to_frame {
                return Err(invalid(format!(
                    "生成批次 {id} 的镜头 {shot_id} 结束帧必须晚于起始帧"
                )));
            }
            if self.mode == GenerationMode::SharedClip && segment.from_frame < previous_end {
                return Err(invalid(format!(
                    "生成批次 {id} 的镜头 {shot_id} 源区间重叠或顺序有误"
                )));
            }
            previous_end = segment.to_frame;
        }

        if self.mode == GenerationMode::SharedClip && !self.handoffs.is_empty() {
            return Err(invalid(format!(
                "生成批次 {id} 的共用视频区间不能设置首尾帧接力"
            )));
        }
        let mut edges = HashSet::new();
        for handoff in &self.handoffs {
            let before = handoff.before.as_str();
            let after = handoff.after.as_str();
            let consecutive = indices
                .get(before)
                .zip(indices.get(after))
                .is_some_and(|(before, after)| before + 1 == *after);
            if !consecutive {
                return Err(invalid(format!(
                    "生成批次 {id} 的 {before} 到 {after} 必须按生成顺序相邻"
                )));
            }
            if !edges.insert((before, after)) {
                return Err(invalid(format!(
                    "生成批次 {id} 重复设置 {before} 到 {after} 的接力"
                )));
            }
        }
        Ok(())
    }
}

impl Shot {
    fn reference_index(&self, asset_id: &str) -> Result<usize> {
        self.reference_asset_ids
            .iter()
            .position(|id| id == asset_id)
            .ok_or_else(|| invalid(format!("镜头 {} 未关联这张参考图", self.id)))
    }

    fn take_index(&self, id: &str) -> Result<usize> {
        self.takes
            .iter()
            .position(|take| take.id == id)
            .ok_or_else(|| invalid(format!("镜头 {} 的视频版本不存在", self.id)))
    }

    fn take_mut(&mut self, id: &str) -> Result<&mut Take> {
        let index = self.take_index(id)?;
        Ok(&mut self.takes[index])
    }
}

impl Asset {
    fn validate(&self) -> Result<()> {
        if !identifier(&self.id) {
            return Err(invalid("素材 ID 无效"));
        }
        nonempty(&self.name, "素材名称")?;
        if self.filename.starts_with('.')
            || self.filename.len() > 255
            || self.filename.is_empty()
            || !self
                .filename
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        {
            return Err(invalid("素材存储文件名无效"));
        }
        let prefix = match self.kind {
            AssetKind::Image => "image/",
            AssetKind::Audio => "audio/",
            AssetKind::Video => "video/",
        };
        if !self
            .content_type
            .strip_prefix(prefix)
            .is_some_and(|format| {
                !format.is_empty()
                    && format
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b".+-".contains(&byte))
            })
        {
            return Err(invalid("素材 MIME 类型无效"));
        }
        if matches!(self.kind, AssetKind::Audio | AssetKind::Video)
            && self.duration_ms.is_none_or(|duration| duration == 0)
        {
            return Err(invalid("音视频素材需要有效时长"));
        }
        Ok(())
    }
}

fn invalid(message: impl Into<String>) -> StoreError {
    StoreError::Invalid(message.into())
}

fn nonempty(value: &str, name: &str) -> Result<()> {
    if value.trim().is_empty() {
        return Err(invalid(format!("{name}不能为空")));
    }
    Ok(())
}

fn is_project_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
}

fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

fn collect_ids<'a>(ids: impl Iterator<Item = &'a String>, kind: &str) -> Result<HashSet<&'a str>> {
    let mut result = HashSet::new();
    for id in ids {
        if !identifier(id) {
            return Err(invalid(format!("{kind} ID `{id}` 无效")));
        }
        if !result.insert(id.as_str()) {
            return Err(invalid(format!("{kind} ID {id} 重复")));
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests;
