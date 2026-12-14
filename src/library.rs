//! The character card library shared by all projects, stored next to them in its own database.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use rusqlite::{Connection, OptionalExtension};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use ts_rs::TS;
use uuid::Uuid;

use crate::media;
use crate::project::{
    Asset, AssetKind, Change, Character, CharacterAudioRef, Collection, Note, Project, Store,
    StoreError, invalid,
};

const LIBRARY_DIR: &str = "character-library";
const LIBRARY_DB: &str = "library.sqlite3";

type Result<T> = std::result::Result<T, StoreError>;

#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[ts(export)]
pub struct LibraryAudio {
    pub asset: Asset,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, TS)]
#[ts(export)]
pub struct LibraryCard {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub notes: Vec<Note>,
    #[serde(default)]
    pub images: Vec<Asset>,
    #[serde(default)]
    pub audios: Vec<LibraryAudio>,
}

/// Card fields to save. `image_ids` reorders the existing images; `audio_labels` relabels voices.
#[derive(Debug, Deserialize, JsonSchema)]
pub struct CardPayload {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub notes: Vec<Note>,
    #[serde(default)]
    pub image_ids: Option<Vec<String>>,
    #[serde(default)]
    pub audio_labels: Option<Vec<CharacterAudioRef>>,
}

fn media_dir(store: &Store) -> Result<PathBuf> {
    let dir = store.root().join(LIBRARY_DIR).join("media");
    fs::create_dir_all(&dir).context("创建全局角色卡库目录失败")?;
    Ok(dir)
}

fn open_db(store: &Store) -> Result<Connection> {
    media_dir(store)?;
    let conn = Connection::open(store.root().join(LIBRARY_DIR).join(LIBRARY_DB))?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.execute(
        "CREATE TABLE IF NOT EXISTS cards (id TEXT PRIMARY KEY, document TEXT NOT NULL)",
        [],
    )?;
    Ok(conn)
}

fn write_card(card: &LibraryCard, store: &Store) -> Result<()> {
    open_db(store)?.execute(
        "INSERT OR REPLACE INTO cards (id, document) VALUES (?1, ?2)",
        rusqlite::params![card.id, serde_json::to_string(card)?],
    )?;
    Ok(())
}

fn card_assets(card: &LibraryCard) -> impl Iterator<Item = &Asset> {
    card.images
        .iter()
        .chain(card.audios.iter().map(|audio| &audio.asset))
}

/// Copies an asset file between media directories under a fresh identity.
fn copy_asset(asset: &Asset, from: &Path, to: &Path, copied: &mut Vec<PathBuf>) -> Result<Asset> {
    let id = Uuid::new_v4().to_string();
    let extension = asset
        .filename
        .rsplit_once('.')
        .map_or("bin", |(_, extension)| extension);
    let filename = format!("{id}.{extension}");
    let target = to.join(&filename);
    fs::copy(from.join(&asset.filename), &target)
        .with_context(|| format!("无法复制素材 {}", asset.name))?;
    copied.push(target);
    Ok(Asset {
        id,
        filename,
        ..asset.clone()
    })
}

fn remove_files(paths: impl IntoIterator<Item = PathBuf>) {
    for path in paths {
        let _ = fs::remove_file(path);
    }
}

pub fn list_cards(store: &Store) -> Result<Vec<LibraryCard>> {
    let conn = open_db(store)?;
    let mut statement = conn.prepare("SELECT document FROM cards")?;
    let mut cards = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .map(|row| Ok(serde_json::from_str::<LibraryCard>(&row?)?))
        .collect::<Result<Vec<_>>>()?;
    cards.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.id.cmp(&b.id)));
    Ok(cards)
}

pub fn get_card(store: &Store, card_id: &str) -> Result<LibraryCard> {
    let document: Option<String> = open_db(store)?
        .query_row(
            "SELECT document FROM cards WHERE id = ?1",
            [card_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(serde_json::from_str(
        &document.ok_or(StoreError::NotFound)?,
    )?)
}

/// Creates a card, or updates `card_id`.
pub fn save_card(
    store: &Store,
    card_id: Option<&str>,
    payload: CardPayload,
) -> Result<LibraryCard> {
    let name = payload.name.trim().to_owned();
    if name.is_empty() {
        return Err(invalid("角色卡名称不能为空"));
    }
    let mut card = match card_id {
        Some(id) => get_card(store, id)?,
        None => LibraryCard {
            id: Uuid::new_v4().to_string(),
            name: String::new(),
            description: String::new(),
            notes: Vec::new(),
            images: Vec::new(),
            audios: Vec::new(),
        },
    };
    card.name = name;
    card.description = payload.description.trim().to_owned();
    card.notes = payload.notes;
    if let Some(order) = payload.image_ids {
        let mut used = HashSet::new();
        let (mut ordered, rest): (Vec<_>, Vec<_>) = card
            .images
            .drain(..)
            .partition(|asset| order.contains(&asset.id));
        ordered.sort_by_key(|asset| order.iter().position(|id| id == &asset.id));
        ordered.retain(|asset| used.insert(asset.id.clone()));
        card.images = ordered.into_iter().chain(rest).collect();
    }
    for item in payload.audio_labels.into_iter().flatten() {
        if let Some(audio) = card
            .audios
            .iter_mut()
            .find(|audio| audio.asset.id == item.asset_id)
        {
            audio.label = item.label.trim().to_owned();
        }
    }
    write_card(&card, store)?;
    Ok(card)
}

pub fn delete_card(store: &Store, card_id: &str) -> Result<()> {
    let card = get_card(store, card_id)?;
    let dir = media_dir(store)?;
    open_db(store)?.execute("DELETE FROM cards WHERE id = ?1", [card_id])?;
    remove_files(card_assets(&card).map(|asset| dir.join(&asset.filename)));
    Ok(())
}

pub fn add_card_media(
    store: &Store,
    card_id: &str,
    kind: AssetKind,
    file: &Path,
    label: &str,
) -> Result<LibraryCard> {
    if kind == AssetKind::Video {
        return Err(invalid("角色卡仅支持图片或音频素材"));
    }
    let mut card = get_card(store, card_id)?;
    let name = file
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| invalid("素材缺少文件名"))?;
    let asset = media::describe(file, name, kind)?;
    let target = media_dir(store)?.join(&asset.filename);
    media::copy_limited(file, &target)?;
    match kind {
        AssetKind::Image => card.images.push(asset),
        _ => card.audios.push(LibraryAudio {
            asset,
            label: label.trim().to_owned(),
        }),
    }
    if let Err(error) = write_card(&card, store) {
        remove_files([target]);
        return Err(error);
    }
    Ok(card)
}

pub fn remove_card_media(store: &Store, card_id: &str, asset_id: &str) -> Result<LibraryCard> {
    let mut card = get_card(store, card_id)?;
    let filename = if let Some(index) = card.images.iter().position(|item| item.id == asset_id) {
        card.images.remove(index).filename
    } else if let Some(index) = card
        .audios
        .iter()
        .position(|item| item.asset.id == asset_id)
    {
        card.audios.remove(index).asset.filename
    } else {
        return Err(StoreError::NotFound);
    };
    write_card(&card, store)?;
    remove_files([media_dir(store)?.join(filename)]);
    Ok(card)
}

pub fn card_media_path(store: &Store, card_id: &str, asset_id: &str) -> Result<PathBuf> {
    let card = get_card(store, card_id)?;
    let asset = card_assets(&card)
        .find(|asset| asset.id == asset_id)
        .ok_or(StoreError::NotFound)?;
    Ok(media_dir(store)?.join(&asset.filename))
}

/// Copies a card into the project as a character (new, or replacing `character_id` or the
/// character already linked to the card) in one revision.
pub fn import_card(
    store: &Store,
    project_id: &str,
    expected_revision: u64,
    card_id: &str,
    character_id: Option<String>,
) -> Result<Project> {
    let card = get_card(store, card_id)?;
    let project = store.load(project_id)?;
    let library = media_dir(store)?;
    let destination = store.project_dir(project_id)?.join("media");
    fs::create_dir_all(&destination).context("无法创建项目素材目录")?;

    let mut copied = Vec::new();
    let result = (|| {
        let mut changes = Vec::new();
        let mut image_asset_ids = Vec::new();
        let mut audio_refs = Vec::new();
        for image in &card.images {
            let asset = copy_asset(image, &library, &destination, &mut copied)?;
            image_asset_ids.push(asset.id.clone());
            changes.push(Change::AddAsset {
                asset,
                attach: None,
            });
        }
        for audio in &card.audios {
            let asset = copy_asset(&audio.asset, &library, &destination, &mut copied)?;
            audio_refs.push(CharacterAudioRef {
                asset_id: asset.id.clone(),
                label: audio.label.clone(),
            });
            changes.push(Change::AddAsset {
                asset,
                attach: None,
            });
        }
        let id = character_id
            .or_else(|| {
                project
                    .draft
                    .characters
                    .iter()
                    .find(|item| item.library_card_id.as_deref() == Some(card_id))
                    .map(|item| item.id.clone())
            })
            .unwrap_or_else(|| next_character_id(&project));
        let character = Character {
            id,
            name: card.name.clone(),
            description: card.description.clone(),
            notes: card.notes.clone(),
            image_asset_ids,
            audio_refs,
            library_card_id: Some(card.id.clone()),
        };
        changes.push(upsert_character(&character)?);
        store.apply(project_id, Some(expected_revision), changes)
    })();
    if result.is_err() {
        remove_files(copied);
    }
    result
}

fn next_character_id(project: &Project) -> String {
    let existing: HashSet<_> = project
        .draft
        .characters
        .iter()
        .map(|item| item.id.as_str())
        .collect();
    (project.draft.characters.len() + 1..)
        .map(|number| format!("C{number:02}"))
        .find(|id| !existing.contains(id.as_str()))
        .expect("an unused character ID exists")
}

fn upsert_character(character: &Character) -> Result<Change> {
    let Value::Object(item) = serde_json::to_value(character)? else {
        unreachable!("a character serializes to an object");
    };
    Ok(Change::Upsert {
        collection: Collection::Characters,
        item,
        before: None,
    })
}

/// Saves a project character to the library, replacing the card it is linked to, and links it.
pub fn publish_character(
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
    let source = store.project_dir(project_id)?.join("media");
    let library = media_dir(store)?;
    let previous = character
        .library_card_id
        .as_deref()
        .and_then(|id| get_card(store, id).ok());

    let mut copied = Vec::new();
    let card = (|| {
        let mut images = Vec::new();
        for id in &character.image_asset_ids {
            if let Some(asset) = project.asset(id) {
                images.push(copy_asset(asset, &source, &library, &mut copied)?);
            }
        }
        let mut audios = Vec::new();
        for audio in &character.audio_refs {
            if let Some(asset) = project.asset(&audio.asset_id) {
                audios.push(LibraryAudio {
                    asset: copy_asset(asset, &source, &library, &mut copied)?,
                    label: audio.label.clone(),
                });
            }
        }
        let card = LibraryCard {
            id: previous
                .as_ref()
                .map_or_else(|| Uuid::new_v4().to_string(), |card| card.id.clone()),
            name: character.name.clone(),
            description: character.description.clone(),
            notes: character.notes.clone(),
            images,
            audios,
        };
        write_card(&card, store)?;
        Ok::<_, StoreError>(card)
    })()
    .inspect_err(|_| remove_files(copied))?;
    if let Some(previous) = previous {
        remove_files(card_assets(&previous).map(|asset| library.join(&asset.filename)));
    }
    let mut linked = character.clone();
    linked.library_card_id = Some(card.id.clone());
    let project = store.apply(
        project_id,
        Some(expected_revision),
        vec![upsert_character(&linked)?],
    )?;
    Ok((project, card))
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;
    use crate::project::Store;

    fn temp_store() -> (TempDir, Store) {
        let dir = TempDir::new().unwrap();
        let store = Store::new(dir.path()).unwrap();
        (dir, store)
    }

    fn payload(name: &str, description: &str) -> CardPayload {
        CardPayload {
            name: name.to_owned(),
            description: description.to_owned(),
            notes: vec![Note {
                id: "n1".into(),
                title: "特征".into(),
                content: "风衣、手电".into(),
            }],
            image_ids: None,
            audio_labels: None,
        }
    }

    #[test]
    fn card_crud_validates_names_sorts_and_deletes() {
        let (_dir, store) = temp_store();
        assert!(matches!(
            save_card(&store, None, payload("   ", "")),
            Err(StoreError::Invalid(_))
        ));

        let b = save_card(&store, None, payload(" 值班员 ", "夜班守门")).unwrap();
        let a = save_card(&store, None, payload("访客", "敲门人")).unwrap();
        assert_eq!(b.name, "值班员");

        let listed = list_cards(&store).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, b.id);
        assert_eq!(listed[1].id, a.id);

        let updated = save_card(&store, Some(&b.id), payload("老值班员", "更新简介")).unwrap();
        assert_eq!(updated.id, b.id);
        assert_eq!(updated.name, "老值班员");
        assert_eq!(updated.description, "更新简介");

        assert!(matches!(
            remove_card_media(&store, &b.id, "missing-asset"),
            Err(StoreError::NotFound)
        ));
        assert!(matches!(
            add_card_media(&store, &b.id, AssetKind::Video, Path::new("clip.mp4"), ""),
            Err(StoreError::Invalid(_))
        ));

        delete_card(&store, &b.id).unwrap();
        assert!(matches!(get_card(&store, &b.id), Err(StoreError::NotFound)));
    }

    #[test]
    fn import_card_and_publish_character_link_and_enforce_revisions() {
        let (_dir, store) = temp_store();
        let project = store.create("夜班".into(), "停电值班".into()).unwrap();
        let card = save_card(&store, None, payload("值班员", "初始设定")).unwrap();

        let err = import_card(&store, &project.id, 99, &card.id, None).unwrap_err();
        assert!(matches!(
            err,
            StoreError::Conflict {
                expected: 99,
                actual: 0
            }
        ));

        let imported = import_card(&store, &project.id, project.revision, &card.id, None).unwrap();
        assert_eq!(imported.revision, 1);
        assert_eq!(imported.draft.characters.len(), 1);
        let character = &imported.draft.characters[0];
        assert_eq!(character.id, "C01");
        assert_eq!(character.library_card_id.as_deref(), Some(card.id.as_str()));

        // Re-importing the same card updates the linked character instead of duplicating it.
        let _ = save_card(&store, Some(&card.id), payload("值班员", "二版设定")).unwrap();
        let reimported =
            import_card(&store, &project.id, imported.revision, &card.id, None).unwrap();
        assert_eq!(reimported.draft.characters.len(), 1);
        assert_eq!(reimported.draft.characters[0].description, "二版设定");

        // Publishing back updates the linked card in place and preserves revision concurrency.
        let patched = store
            .apply(
                &project.id,
                Some(reimported.revision),
                vec![Change::Upsert {
                    collection: Collection::Characters,
                    item: serde_json::json!({ "id": "C01", "description": "终版设定" })
                        .as_object()
                        .unwrap()
                        .clone(),
                    before: None,
                }],
            )
            .unwrap();
        let (published_project, published_card) =
            publish_character(&store, &project.id, patched.revision, "C01").unwrap();
        assert_eq!(published_card.id, card.id);
        assert_eq!(published_card.description, "终版设定");
        assert_eq!(published_project.revision, patched.revision + 1);
        assert_eq!(list_cards(&store).unwrap().len(), 1);
    }
}
