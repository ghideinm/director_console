use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::media::{self, MAX_UPLOAD_BYTES};
use crate::project::{
    Asset, AssetKind, Change, Character, CharacterAudioRef, CharacterNote, Project, Store,
    StoreError,
};

const LIBRARY_DIR: &str = "character-library";
const LIBRARY_DB: &str = "library.sqlite3";

type Result<T> = std::result::Result<T, StoreError>;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct LibraryAudio {
    pub asset: Asset,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct LibraryCard {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub notes: Vec<CharacterNote>,
    #[serde(default)]
    pub images: Vec<Asset>,
    #[serde(default)]
    pub audios: Vec<LibraryAudio>,
}

#[derive(Debug, Deserialize)]
pub struct CardPayload {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub notes: Vec<CharacterNote>,
    #[serde(default)]
    pub image_ids: Option<Vec<String>>,
    #[serde(default)]
    pub audio_labels: Option<Vec<AudioLabelUpdate>>,
}

#[derive(Debug, Deserialize)]
pub struct AudioLabelUpdate {
    pub asset_id: String,
    #[serde(default)]
    pub label: String,
}

fn invalid(message: impl Into<String>) -> StoreError {
    StoreError::Invalid(message.into())
}

fn library_dir(store: &Store) -> Result<PathBuf> {
    let dir = store.root().join(LIBRARY_DIR);
    fs::create_dir_all(dir.join("media")).context("创建全局角色卡库目录失败")?;
    Ok(dir)
}

fn open_db(store: &Store) -> Result<Connection> {
    let dir = library_dir(store)?;
    let conn = Connection::open(dir.join(LIBRARY_DB))?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute(
        "CREATE TABLE IF NOT EXISTS cards (
            id TEXT PRIMARY KEY,
            document TEXT NOT NULL
        )",
        [],
    )?;
    Ok(conn)
}

fn validate_notes(notes: &mut [CharacterNote]) -> Result<()> {
    for note in notes {
        note.title = note.title.trim().to_owned();
        if note.title.is_empty() {
            return Err(invalid("角色卡文本块标题不能为空"));
        }
        if note.id.trim().is_empty() {
            note.id = Uuid::new_v4().to_string();
        }
    }
    Ok(())
}

pub fn list_cards(store: &Store) -> Result<Vec<LibraryCard>> {
    let conn = open_db(store)?;
    let mut stmt = conn.prepare("SELECT document FROM cards")?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
    let mut cards = Vec::new();
    for row in rows {
        let doc = row?;
        cards.push(serde_json::from_str::<LibraryCard>(&doc)?);
    }
    cards.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    Ok(cards)
}

pub fn get_card(store: &Store, card_id: &str) -> Result<LibraryCard> {
    let conn = open_db(store)?;
    let doc: Option<String> = conn
        .query_row(
            "SELECT document FROM cards WHERE id = ?1",
            [card_id],
            |row| row.get(0),
        )
        .optional()?;
    let Some(doc) = doc else {
        return Err(StoreError::NotFound);
    };
    Ok(serde_json::from_str(&doc)?)
}

fn save_card(conn: &Connection, card: &LibraryCard) -> Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO cards (id, document) VALUES (?1, ?2)",
        rusqlite::params![card.id, serde_json::to_string(card)?],
    )?;
    Ok(())
}

pub fn create_card(store: &Store, mut payload: CardPayload) -> Result<LibraryCard> {
    let name = payload.name.trim().to_owned();
    if name.is_empty() {
        return Err(invalid("角色卡名称不能为空"));
    }
    validate_notes(&mut payload.notes)?;
    let card = LibraryCard {
        id: Uuid::new_v4().to_string(),
        name,
        description: payload.description.trim().to_owned(),
        notes: payload.notes,
        images: Vec::new(),
        audios: Vec::new(),
    };
    let conn = open_db(store)?;
    save_card(&conn, &card)?;
    Ok(card)
}

pub fn update_card(store: &Store, card_id: &str, mut payload: CardPayload) -> Result<LibraryCard> {
    let name = payload.name.trim().to_owned();
    if name.is_empty() {
        return Err(invalid("角色卡名称不能为空"));
    }
    validate_notes(&mut payload.notes)?;
    let conn = open_db(store)?;
    let mut card = get_card(store, card_id)?;
    card.name = name;
    card.description = payload.description.trim().to_owned();
    card.notes = payload.notes;
    if let Some(order) = payload.image_ids {
        let mut reordered = Vec::with_capacity(card.images.len());
        let mut used = HashSet::new();
        for id in order {
            if let Some(asset) = card.images.iter().find(|item| item.id == id)
                && used.insert(id)
            {
                reordered.push(asset.clone());
            }
        }
        for asset in &card.images {
            if !used.contains(&asset.id) {
                reordered.push(asset.clone());
            }
        }
        card.images = reordered;
    }
    if let Some(labels) = payload.audio_labels {
        for item in labels {
            if let Some(audio) = card
                .audios
                .iter_mut()
                .find(|entry| entry.asset.id == item.asset_id)
            {
                audio.label = item.label.trim().to_owned();
            }
        }
    }
    save_card(&conn, &card)?;
    Ok(card)
}

pub fn delete_card(store: &Store, card_id: &str) -> Result<()> {
    let card = get_card(store, card_id)?;
    let media_dir = library_dir(store)?.join("media");
    let conn = open_db(store)?;
    conn.execute("DELETE FROM cards WHERE id = ?1", [card_id])?;
    for img in &card.images {
        let _ = fs::remove_file(media_dir.join(&img.filename));
    }
    for audio in &card.audios {
        let _ = fs::remove_file(media_dir.join(&audio.asset.filename));
    }
    Ok(())
}

pub fn add_card_media(
    store: &Store,
    card_id: &str,
    kind: AssetKind,
    name: &str,
    source: &Path,
    label: String,
) -> Result<(LibraryCard, Asset)> {
    if !matches!(kind, AssetKind::Image | AssetKind::Audio) {
        return Err(invalid("角色卡仅支持图片或音频素材"));
    }
    let size = fs::metadata(source).context("无法读取上传素材")?.len();
    if size == 0 || size > MAX_UPLOAD_BYTES {
        return Err(invalid("素材大小必须在 1 字节和 512 MB 之间"));
    }
    let name = name.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let (extension, content_type) = media::file_format(name, kind)?;
    let probed = media::probe(source, kind)?;
    let mut card = get_card(store, card_id)?;
    let media_dir = library_dir(store)?.join("media");
    let id = Uuid::new_v4().to_string();
    let filename = format!("{id}.{extension}");
    let target = media_dir.join(&filename);
    fs::copy(source, &target).context("无法保存角色卡素材")?;
    let asset = Asset {
        id,
        kind,
        name: name.to_owned(),
        filename,
        content_type: content_type.to_owned(),
        duration_ms: probed.duration_ms,
    };
    match kind {
        AssetKind::Image => card.images.push(asset.clone()),
        AssetKind::Audio => card.audios.push(LibraryAudio {
            asset: asset.clone(),
            label: label.trim().to_owned(),
        }),
        AssetKind::Video => unreachable!(),
    }
    let conn = open_db(store)?;
    if let Err(error) = save_card(&conn, &card) {
        let _ = fs::remove_file(target);
        return Err(error);
    }
    Ok((card, asset))
}

pub fn remove_card_media(store: &Store, card_id: &str, asset_id: &str) -> Result<LibraryCard> {
    let mut card = get_card(store, card_id)?;
    let media_dir = library_dir(store)?.join("media");
    let removed_filename =
        if let Some(pos) = card.images.iter().position(|item| item.id == asset_id) {
            card.images.remove(pos).filename
        } else if let Some(pos) = card
            .audios
            .iter()
            .position(|item| item.asset.id == asset_id)
        {
            card.audios.remove(pos).asset.filename
        } else {
            return Err(StoreError::NotFound);
        };
    let conn = open_db(store)?;
    save_card(&conn, &card)?;
    let _ = fs::remove_file(media_dir.join(removed_filename));
    Ok(card)
}

pub fn card_media_path(store: &Store, card_id: &str, asset_id: &str) -> Result<(Asset, PathBuf)> {
    let card = get_card(store, card_id)?;
    let media_dir = library_dir(store)?.join("media");
    if let Some(asset) = card.images.into_iter().find(|item| item.id == asset_id) {
        let path = media_dir.join(&asset.filename);
        return Ok((asset, path));
    }
    if let Some(audio) = card
        .audios
        .into_iter()
        .find(|item| item.asset.id == asset_id)
    {
        let path = media_dir.join(&audio.asset.filename);
        return Ok((audio.asset, path));
    }
    Err(StoreError::NotFound)
}

pub fn import_card_to_project(
    store: &Store,
    project_id: &str,
    expected_revision: u64,
    card_id: &str,
    target_character_id: Option<String>,
) -> Result<Project> {
    let card = get_card(store, card_id)?;
    let mut project = store.load(project_id)?;
    if project.revision != expected_revision {
        return Err(StoreError::Conflict {
            expected: expected_revision,
            actual: project.revision,
        });
    }

    let lib_media = library_dir(store)?.join("media");
    let proj_media = store.project_dir(project_id)?.join("media");
    fs::create_dir_all(&proj_media).context("无法创建项目素材目录")?;

    let mut copied_files = Vec::new();
    let mut new_image_ids = Vec::new();
    let mut new_audio_refs = Vec::new();
    let mut rev = expected_revision;

    let copy_asset = |src_asset: &Asset, copied: &mut Vec<PathBuf>| -> Result<Asset> {
        let src_path = lib_media.join(&src_asset.filename);
        let ext = Path::new(&src_asset.filename)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("bin");
        let new_id = Uuid::new_v4().to_string();
        let new_filename = format!("{new_id}.{ext}");
        let dst_path = proj_media.join(&new_filename);
        fs::copy(&src_path, &dst_path)
            .with_context(|| format!("无法复制角色卡素材 {}", src_asset.name))?;
        copied.push(dst_path);
        Ok(Asset {
            id: new_id,
            kind: src_asset.kind,
            name: src_asset.name.clone(),
            filename: new_filename,
            content_type: src_asset.content_type.clone(),
            duration_ms: src_asset.duration_ms,
        })
    };

    for img in &card.images {
        let asset = copy_asset(img, &mut copied_files)?;
        let asset_id = asset.id.clone();
        project = store.apply(
            project_id,
            rev,
            Change::AddAsset {
                asset,
                attach: None,
            },
        )?;
        rev = project.revision;
        new_image_ids.push(asset_id);
    }
    for audio in &card.audios {
        let asset = copy_asset(&audio.asset, &mut copied_files)?;
        let asset_id = asset.id.clone();
        project = store.apply(
            project_id,
            rev,
            Change::AddAsset {
                asset,
                attach: None,
            },
        )?;
        rev = project.revision;
        new_audio_refs.push(CharacterAudioRef {
            asset_id,
            label: audio.label.clone(),
        });
    }

    let mut draft = project.draft.clone();
    let existing_index = if let Some(ref target_id) = target_character_id {
        draft.characters.iter().position(|c| &c.id == target_id)
    } else {
        draft
            .characters
            .iter()
            .position(|c| c.library_card_id.as_deref() == Some(card_id))
    };

    if let Some(index) = existing_index {
        let character = &mut draft.characters[index];
        character.name = card.name.clone();
        character.description = card.description.clone();
        character.notes = card.notes.clone();
        character.image_asset_ids = new_image_ids;
        character.audio_refs = new_audio_refs;
        character.library_card_id = Some(card.id.clone());
    } else {
        let mut next_num = draft.characters.len() + 1;
        let existing_ids: HashSet<_> = draft.characters.iter().map(|c| c.id.as_str()).collect();
        let mut char_id = format!("C{next_num:02}");
        while existing_ids.contains(char_id.as_str()) {
            next_num += 1;
            char_id = format!("C{next_num:02}");
        }
        draft.characters.push(Character {
            id: char_id,
            name: card.name.clone(),
            description: card.description.clone(),
            notes: card.notes.clone(),
            image_asset_ids: new_image_ids,
            audio_refs: new_audio_refs,
            library_card_id: Some(card.id.clone()),
        });
    }

    store.apply(project_id, rev, Change::EditDraft { draft })
}

pub fn publish_character_to_library(
    store: &Store,
    project_id: &str,
    expected_revision: u64,
    character_id: &str,
) -> Result<(Project, LibraryCard)> {
    let project = store.load(project_id)?;
    if project.revision != expected_revision {
        return Err(StoreError::Conflict {
            expected: expected_revision,
            actual: project.revision,
        });
    }
    let character = project
        .draft
        .characters
        .iter()
        .find(|item| item.id == character_id)
        .ok_or_else(|| invalid(format!("人物 {character_id} 不存在")))?;

    let proj_media = store.project_dir(project_id)?.join("media");
    let lib_media = library_dir(store)?.join("media");

    let card_id = match character.library_card_id.as_deref() {
        Some(existing_id) if get_card(store, existing_id).is_ok() => existing_id.to_owned(),
        _ => Uuid::new_v4().to_string(),
    };

    let mut lib_images = Vec::new();
    for asset_id in &character.image_asset_ids {
        let Some(asset) = project
            .assets
            .iter()
            .find(|a| a.id == *asset_id && a.kind == AssetKind::Image)
        else {
            continue;
        };
        let ext = Path::new(&asset.filename)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png");
        let new_id = Uuid::new_v4().to_string();
        let new_filename = format!("{new_id}.{ext}");
        fs::copy(
            proj_media.join(&asset.filename),
            lib_media.join(&new_filename),
        )
        .with_context(|| format!("无法发布图片素材 {}", asset.name))?;
        lib_images.push(Asset {
            id: new_id,
            kind: AssetKind::Image,
            name: asset.name.clone(),
            filename: new_filename,
            content_type: asset.content_type.clone(),
            duration_ms: asset.duration_ms,
        });
    }

    let mut lib_audios = Vec::new();
    for audio_ref in &character.audio_refs {
        let Some(asset) = project
            .assets
            .iter()
            .find(|a| a.id == audio_ref.asset_id && a.kind == AssetKind::Audio)
        else {
            continue;
        };
        let ext = Path::new(&asset.filename)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("mp3");
        let new_id = Uuid::new_v4().to_string();
        let new_filename = format!("{new_id}.{ext}");
        fs::copy(
            proj_media.join(&asset.filename),
            lib_media.join(&new_filename),
        )
        .with_context(|| format!("无法发布音频素材 {}", asset.name))?;
        lib_audios.push(LibraryAudio {
            asset: Asset {
                id: new_id,
                kind: AssetKind::Audio,
                name: asset.name.clone(),
                filename: new_filename,
                content_type: asset.content_type.clone(),
                duration_ms: asset.duration_ms,
            },
            label: audio_ref.label.clone(),
        });
    }

    let old_card = get_card(store, &card_id).ok();
    let card = LibraryCard {
        id: card_id.clone(),
        name: character.name.clone(),
        description: character.description.clone(),
        notes: character.notes.clone(),
        images: lib_images,
        audios: lib_audios,
    };
    let conn = open_db(store)?;
    save_card(&conn, &card)?;

    if let Some(old) = old_card {
        for img in old.images {
            let _ = fs::remove_file(lib_media.join(img.filename));
        }
        for audio in old.audios {
            let _ = fs::remove_file(lib_media.join(audio.asset.filename));
        }
    }

    let mut draft = project.draft.clone();
    if let Some(target) = draft
        .characters
        .iter_mut()
        .find(|item| item.id == character_id)
    {
        target.library_card_id = Some(card_id);
    }
    let updated = store.apply(project_id, expected_revision, Change::EditDraft { draft })?;
    Ok((updated, card))
}
