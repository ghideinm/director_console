mod draft;
mod media;
mod project;
mod server;

use std::collections::HashSet;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use anyhow::Context;
use clap::{Parser, Subcommand, ValueEnum};
use serde::Serialize;

use media::{ImportOptions, Intake, MAX_UPLOAD_BYTES};
use project::{
    Asset, AssetKind, AudioCue, Change, FrameHandoff, GenerationBatch, Project, Scene, Shot, Store,
    StoreError, Subject,
};

#[derive(Parser)]
#[command(version, about = "本地导演控制台和项目命令行入口")]
struct Arguments {
    #[arg(
        long,
        global = true,
        default_value = concat!(env!("CARGO_MANIFEST_DIR"), "/projects")
    )]
    data_dir: PathBuf,
    #[command(subcommand)]
    command: Option<Action>,
}

#[derive(Subcommand)]
enum Action {
    /// 启动浏览器控制台
    Serve {
        #[arg(long, default_value_t = 7356)]
        port: u16,
    },
    /// 列出项目和当前版本
    List,
    /// 新建项目，剧情可由文件或标准输入读取
    Create {
        #[arg(long)]
        title: String,
        #[arg(long)]
        story: PathBuf,
    },
    /// 读取项目，或读取单镜与其制作、审查素材
    Show {
        id: String,
        #[arg(long)]
        shot: Option<String>,
    },
    /// 根据已保存的剧情生成草稿
    Draft {
        id: String,
        #[arg(long)]
        revision: u64,
    },
    /// 在指定项目版本上应用一个 JSON 修改
    Apply {
        id: String,
        #[arg(long)]
        revision: u64,
        #[arg(long)]
        change: PathBuf,
    },
    /// 导入素材，可挂接到单镜或共用原片批次
    Import {
        id: String,
        #[arg(long)]
        revision: u64,
        #[arg(long, value_enum)]
        kind: Kind,
        #[arg(long)]
        shot: Option<String>,
        /// 按已保存的批次区间给各镜导入待审版本
        #[arg(long, conflicts_with = "shot")]
        batch: Option<String>,
        #[arg(long, default_value_t = 0)]
        offset_frames: u32,
        file: PathBuf,
    },
}

#[derive(Clone, ValueEnum)]
enum Kind {
    Image,
    Audio,
    Video,
}

impl From<Kind> for AssetKind {
    fn from(value: Kind) -> Self {
        match value {
            Kind::Image => Self::Image,
            Kind::Audio => Self::Audio,
            Kind::Video => Self::Video,
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Arguments::parse();
    let store = Store::new(args.data_dir)?;
    match args.command.unwrap_or(Action::Serve { port: 7356 }) {
        Action::Serve { port } => server::serve(store, port).await,
        Action::List => print_json(&store.list()?),
        Action::Create { title, story } => print_json(&store.create(title, read_text(&story)?)?),
        Action::Show { id, shot } => {
            let project = store.load(&id)?;
            if let Some(shot_id) = shot {
                let root = store.project_dir(&id)?;
                print_json(&shot_packet(&project, &shot_id, &root)?)
            } else {
                print_json(&project)
            }
        }
        Action::Draft { id, revision } => print_json(&generate_draft(&store, &id, revision)?),
        Action::Apply {
            id,
            revision,
            change,
        } => {
            let change = serde_json::from_str(&read_text(&change)?).context("无法解析修改 JSON")?;
            print_json(&media::apply(&store, &id, revision, change)?)
        }
        Action::Import {
            id,
            revision,
            kind,
            shot,
            batch,
            offset_frames,
            file,
        } => {
            let name = file
                .file_name()
                .and_then(|name| name.to_str())
                .context("素材缺少文件名")?;
            let intake = Intake::open(&store, &id)?;
            let source =
                fs::File::open(&file).with_context(|| format!("无法读取 {}", file.display()))?;
            let mut target = fs::File::create(intake.source())?;
            let size = io::copy(&mut source.take(MAX_UPLOAD_BYTES + 1), &mut target)?;
            anyhow::ensure!(size <= MAX_UPLOAD_BYTES, "素材超过 512 MB");
            drop(target);
            let options = ImportOptions {
                expected_revision: revision,
                kind: kind.into(),
                shot_id: shot,
                offset_frames,
                custom_track_entry: None,
                generation_batch_id: batch,
            };
            print_json(&intake.commit(&store, &id, name, options)?)
        }
    }
}

fn read_text(path: &Path) -> anyhow::Result<String> {
    if path == Path::new("-") {
        let mut text = String::new();
        io::stdin().read_to_string(&mut text)?;
        Ok(text)
    } else {
        fs::read_to_string(path).with_context(|| format!("无法读取 {}", path.display()))
    }
}

fn print_json(value: &impl Serialize) -> anyhow::Result<()> {
    serde_json::to_writer_pretty(io::stdout().lock(), value)?;
    println!();
    Ok(())
}

fn generate_draft(store: &Store, id: &str, expected_revision: u64) -> Result<Project, StoreError> {
    let _draft_lock = store.lock_draft(id)?;
    let project = store.load(id)?;
    if project.revision != expected_revision {
        return Err(StoreError::Conflict {
            expected: expected_revision,
            actual: project.revision,
        });
    }
    if !project.draft.is_empty() {
        return Err(StoreError::Invalid(
            "项目已有草稿，请在现有草稿上编辑".into(),
        ));
    }
    if project.premise.trim().is_empty() {
        return Err(StoreError::Invalid("请输入剧情梗概".into()));
    }
    let draft = draft::generate(&project.premise)?;
    store.apply(id, expected_revision, Change::SetDraft { draft })
}

#[derive(Serialize)]
struct ShotPacket<'a> {
    project_id: &'a str,
    project_title: &'a str,
    revision: u64,
    fps: u32,
    outline: &'a str,
    shot: &'a Shot,
    scene: &'a Scene,
    location: &'a Subject,
    characters: Vec<&'a Subject>,
    audio: Vec<&'a AudioCue>,
    primary_reference_asset_id: Option<&'a str>,
    media: Vec<ShotAsset<'a>>,
    generation_batches: Vec<&'a GenerationBatch>,
}

#[derive(Serialize)]
struct ShotAsset<'a> {
    #[serde(flatten)]
    asset: &'a Asset,
    path: PathBuf,
}

fn shot_packet<'a>(
    project: &'a Project,
    shot_id: &str,
    root: &Path,
) -> anyhow::Result<ShotPacket<'a>> {
    let shot = project
        .draft
        .shots
        .iter()
        .find(|item| item.id == shot_id)
        .with_context(|| format!("找不到镜头 {shot_id}"))?;
    let scene = project
        .draft
        .scenes
        .iter()
        .find(|item| item.id == shot.scene_id)
        .context("镜头缺少场次")?;
    let location = project
        .draft
        .locations
        .iter()
        .find(|item| item.id == scene.location_id)
        .context("场次缺少场景")?;
    let characters = project
        .draft
        .characters
        .iter()
        .filter(|item| shot.character_ids.contains(&item.id))
        .collect();
    let audio: Vec<_> = project
        .audio
        .iter()
        .filter(|cue| cue.shot_id == shot_id)
        .collect();
    let generation_batches: Vec<_> = project
        .generation_batches
        .iter()
        .filter(|batch| batch.segments.iter().any(|item| item.shot_id == shot_id))
        .collect();
    let anchor_ids: HashSet<_> = generation_batches
        .iter()
        .flat_map(|batch| &batch.handoffs)
        .flat_map(FrameHandoff::anchor_ids)
        .collect();
    let primary_reference_asset_id = shot
        .reference_asset_ids
        .iter()
        .find(|id| {
            project
                .assets
                .iter()
                .any(|asset| &asset.id == *id && asset.kind == AssetKind::Image)
        })
        .map(String::as_str);
    let media = project
        .assets
        .iter()
        .filter(|asset| {
            shot.reference_asset_ids.contains(&asset.id)
                || shot.takes.iter().any(|take| take.asset_id == asset.id)
                || audio.iter().any(|cue| cue.asset_id == asset.id)
                || anchor_ids.contains(asset.id.as_str())
        })
        .map(|asset| ShotAsset {
            asset,
            path: root.join("media").join(&asset.filename),
        })
        .collect();
    Ok(ShotPacket {
        project_id: &project.id,
        project_title: &project.title,
        revision: project.revision,
        fps: project.fps,
        outline: &project.draft.outline,
        shot,
        scene,
        location,
        characters,
        audio,
        primary_reference_asset_id,
        media,
        generation_batches,
    })
}
