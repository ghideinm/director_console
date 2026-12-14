//! The changes a client can submit, and how each one edits the document. Changes only edit;
//! normalization and all cross-reference checks run afterwards on the whole document.

use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use uuid::Uuid;

use super::{
    Asset, AssetKind, Batch, Character, Comment, Draft, Location, Project, ReviewRegion, Scene,
    Segment, Shot, Take, TakeStatus, Track, TrackEntry, TrackRole, invalid,
};

type Result<T> = std::result::Result<T, super::StoreError>;

/// One edit. A list of changes is applied atomically as a single revision.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Change {
    /// Rename the project or rewrite its premise. Omitted fields stay unchanged.
    UpdateProject {
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        premise: Option<String>,
    },
    /// Write the first draft of a project that has none yet. `character_ids` on shots become
    /// entries of the cast track.
    SetDraft {
        draft: DraftInput,
    },
    UpdateOutline {
        outline: String,
    },
    /// Create an item, or patch an existing one with the same `id` (JSON merge patch: given
    /// fields replace, `null` clears, omitted fields stay). With `before`, the item is placed
    /// before that item; new items are appended otherwise.
    Upsert {
        collection: Collection,
        item: Map<String, Value>,
        #[serde(default)]
        before: Option<String>,
    },
    /// Delete an item. Removing a shot also removes track entries that cover only that shot.
    Remove {
        collection: Collection,
        id: String,
    },
    /// Put all shots in a new edit order.
    ReorderShots {
        shot_ids: Vec<String>,
    },
    /// Create or patch (merge patch) one entry of a track.
    UpsertTrackEntry {
        track_id: String,
        entry: Map<String, Value>,
    },
    RemoveTrackEntry {
        track_id: String,
        entry_id: String,
    },
    SetTakeStatus {
        batch_id: String,
        take_id: String,
        status: TakeStatus,
    },
    /// Choose the version used in the edit (it must be approved), or clear the choice.
    SelectTake {
        batch_id: String,
        #[serde(default)]
        take_id: Option<String>,
    },
    AddComment {
        batch_id: String,
        take_id: String,
        at_ms: u64,
        text: String,
        #[serde(default)]
        region: Option<ReviewRegion>,
    },
    RemoveTake {
        batch_id: String,
        take_id: String,
    },
    /// Remove a reference image from reference track entries (and clear/promote batch head_asset_id).
    RemoveReferenceImage {
        asset_id: String,
        #[serde(default)]
        shot_id: Option<String>,
        #[serde(default)]
        batch_id: Option<String>,
    },
    /// Toggle a shot's membership in `batch_id`: remove if already in it, otherwise move into it
    /// in timeline order (cleaning up an emptied old batch that has no takes).
    ToggleShotBatch {
        batch_id: String,
        shot_id: String,
    },
    /// Set explicit `[from_frame, to_frame)` cut ranges for segments of `batch_id`, or clear all
    /// explicit ranges to revert to planned shot durations when `ranges` is empty.
    SetBatchSegments {
        batch_id: String,
        ranges: Vec<SegmentRangeInput>,
    },
    /// Registers an imported file. Only produced by the import path.
    #[serde(skip_deserializing)]
    #[schemars(skip)]
    AddAsset {
        asset: Asset,
        attach: Option<Attach>,
    },
}

#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct SegmentRangeInput {
    pub shot_id: String,
    #[serde(default)]
    pub from_frame: Option<u32>,
    #[serde(default)]
    pub to_frame: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Collection {
    Shots,
    Characters,
    Locations,
    Scenes,
    Tracks,
    Batches,
}

/// Where an imported file goes.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Attach {
    /// A new video version of a batch.
    Take { batch_id: String },
    /// The first-frame image of a batch.
    BatchHead { batch_id: String },
    /// Add the file to a track entry, creating or patching the entry.
    TrackEntry {
        track_id: String,
        entry: Map<String, Value>,
    },
    /// A portrait image or voice sample of a character.
    Character {
        character_id: String,
        #[serde(default)]
        label: String,
    },
}

#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct DraftInput {
    pub outline: String,
    #[serde(default)]
    pub characters: Vec<Character>,
    #[serde(default)]
    pub locations: Vec<Location>,
    #[serde(default)]
    pub scenes: Vec<Scene>,
    pub shots: Vec<ShotInput>,
}

#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct ShotInput {
    #[serde(flatten)]
    pub shot: Shot,
    #[serde(default)]
    pub character_ids: Vec<String>,
}

trait Identified {
    fn id(&self) -> &str;
}

macro_rules! identified {
    ($($type:ty),*) => {
        $(impl Identified for $type {
            fn id(&self) -> &str {
                &self.id
            }
        })*
    };
}

identified!(
    Shot, Character, Location, Scene, Track, Batch, TrackEntry, Take
);

impl Project {
    pub(super) fn apply(&mut self, change: Change) -> Result<()> {
        match change {
            Change::UpdateProject { title, premise } => {
                if let Some(title) = title {
                    self.title = title;
                }
                if let Some(premise) = premise {
                    self.premise = premise;
                }
            }
            Change::SetDraft { draft } => self.set_draft(draft)?,
            Change::UpdateOutline { outline } => self.draft.outline = outline,
            Change::Upsert {
                collection,
                item,
                before,
            } => {
                let before = before.as_deref();
                match collection {
                    Collection::Shots => upsert(&mut self.draft.shots, item, before, "镜头")?,
                    Collection::Characters => {
                        upsert(&mut self.draft.characters, item, before, "人物")?
                    }
                    Collection::Locations => {
                        upsert(&mut self.draft.locations, item, before, "场景")?
                    }
                    Collection::Scenes => upsert(&mut self.draft.scenes, item, before, "场次")?,
                    Collection::Tracks => upsert(&mut self.tracks, item, before, "轨道")?,
                    Collection::Batches => {
                        if item.contains_key("takes") || item.contains_key("selected_take_id") {
                            return Err(invalid("批次的视频版本和选用只能通过导入与审查修改"));
                        }
                        upsert(&mut self.batches, item, before, "批次")?;
                    }
                }
            }
            Change::Remove { collection, id } => match collection {
                Collection::Shots => {
                    remove(&mut self.draft.shots, &id, "镜头")?;
                    for track in &mut self.tracks {
                        track.entries.retain(|entry| {
                            entry.shot_id != id
                                || entry.end_shot_id.as_ref().is_some_and(|end| end != &id)
                        });
                    }
                }
                Collection::Characters => remove(&mut self.draft.characters, &id, "人物")?,
                Collection::Locations => remove(&mut self.draft.locations, &id, "场景")?,
                Collection::Scenes => remove(&mut self.draft.scenes, &id, "场次")?,
                Collection::Tracks => remove(&mut self.tracks, &id, "轨道")?,
                Collection::Batches => {
                    if self.batch_mut(&id)?.takes.is_empty() {
                        remove(&mut self.batches, &id, "批次")?;
                    } else {
                        return Err(invalid(format!("批次 {id} 已有视频版本，请先删除这些版本")));
                    }
                }
            },
            Change::ReorderShots { shot_ids } => {
                let mut shots = Vec::with_capacity(self.draft.shots.len());
                for id in &shot_ids {
                    let index = position(&self.draft.shots, id, "镜头")?;
                    shots.push(self.draft.shots.swap_remove(index));
                }
                if let Some(rest) = self.draft.shots.first() {
                    return Err(invalid(format!("新镜序缺少镜头 {}", rest.id)));
                }
                self.draft.shots = shots;
            }
            Change::UpsertTrackEntry { track_id, entry } => {
                upsert(
                    &mut self.track_mut(&track_id)?.entries,
                    entry,
                    None,
                    "轨道条目",
                )?;
            }
            Change::RemoveTrackEntry { track_id, entry_id } => {
                remove(
                    &mut self.track_mut(&track_id)?.entries,
                    &entry_id,
                    "轨道条目",
                )?;
            }
            Change::SetTakeStatus {
                batch_id,
                take_id,
                status,
            } => {
                let batch = self.batch_mut(&batch_id)?;
                take_mut(batch, &take_id)?.status = status;
                if status != TakeStatus::Approved
                    && batch.selected_take_id.as_deref() == Some(&take_id)
                {
                    batch.selected_take_id = None;
                }
            }
            Change::SelectTake { batch_id, take_id } => {
                let batch = self.batch_mut(&batch_id)?;
                if let Some(id) = &take_id
                    && take_mut(batch, id)?.status != TakeStatus::Approved
                {
                    return Err(invalid("请先把这个视频版本标记为通过"));
                }
                batch.selected_take_id = take_id;
            }
            Change::AddComment {
                batch_id,
                take_id,
                at_ms,
                text,
                region,
            } => {
                if text.trim().is_empty() {
                    return Err(invalid("审查意见不能为空"));
                }
                take_mut(self.batch_mut(&batch_id)?, &take_id)?
                    .comments
                    .push(Comment {
                        id: Uuid::new_v4().to_string(),
                        at_ms,
                        text: text.trim().to_owned(),
                        region,
                    });
            }
            Change::RemoveTake { batch_id, take_id } => {
                let batch = self.batch_mut(&batch_id)?;
                remove(&mut batch.takes, &take_id, "视频版本")?;
                if batch.selected_take_id.as_deref() == Some(&take_id) {
                    batch.selected_take_id = None;
                }
            }
            Change::RemoveReferenceImage {
                asset_id,
                shot_id,
                batch_id,
            } => {
                let mut removed = false;
                let target_pos = shot_id
                    .as_deref()
                    .and_then(|sid| self.shot_positions().get(sid).copied());
                let positions: std::collections::HashMap<String, usize> = self
                    .draft
                    .shots
                    .iter()
                    .enumerate()
                    .map(|(i, s)| (s.id.clone(), i))
                    .collect();
                for track in &mut self.tracks {
                    if track.role != TrackRole::Reference {
                        continue;
                    }
                    for entry in &mut track.entries {
                        if let Some(pos) = target_pos {
                            let start = positions.get(&entry.shot_id).copied();
                            let end = entry
                                .end_shot_id
                                .as_deref()
                                .and_then(|id| positions.get(id).copied())
                                .or(start);
                            let covers = start
                                .zip(end)
                                .is_some_and(|(a, b)| a.min(b) <= pos && pos <= a.max(b));
                            if !covers {
                                continue;
                            }
                        }
                        let before = entry.image_asset_ids.len();
                        entry.image_asset_ids.retain(|id| id != &asset_id);
                        if entry.image_asset_ids.len() < before {
                            removed = true;
                        }
                    }
                }
                let batch_indices: Vec<usize> = self
                    .batches
                    .iter()
                    .enumerate()
                    .filter(|(_, batch)| {
                        batch.head_asset_id.as_deref() == Some(asset_id.as_str())
                            && batch_id
                                .as_deref()
                                .is_none_or(|bid| bid == batch.id.as_str())
                            && shot_id.as_deref().is_none_or(|sid| {
                                batch.segments.iter().any(|seg| seg.shot_id == sid)
                            })
                    })
                    .map(|(idx, _)| idx)
                    .collect();
                for idx in batch_indices {
                    let first_shot = self.batches[idx]
                        .segments
                        .first()
                        .map(|seg| seg.shot_id.clone());
                    let next_head = first_shot
                        .as_deref()
                        .and_then(|sid| self.shot_references(sid).first().copied())
                        .map(str::to_owned);
                    self.batches[idx].head_asset_id = next_head;
                    removed = true;
                }
                if !removed {
                    return Err(invalid("参考图不存在或已被移除"));
                }
            }
            Change::ToggleShotBatch { batch_id, shot_id } => {
                self.toggle_shot_batch(&batch_id, &shot_id)?;
            }
            Change::SetBatchSegments { batch_id, ranges } => {
                self.set_batch_segments(&batch_id, ranges)?;
            }
            Change::AddAsset { asset, attach } => {
                let (id, kind) = (asset.id.clone(), asset.kind);
                self.assets.push(asset);
                if let Some(attach) = attach {
                    self.attach(id, kind, attach)?;
                }
            }
        }
        Ok(())
    }

    fn set_draft(&mut self, input: DraftInput) -> Result<()> {
        if !self.draft.is_empty() {
            return Err(invalid("项目已有草稿，请改用 upsert 等修改逐项编辑"));
        }
        if input.shots.is_empty() {
            return Err(invalid("草稿至少需要一个镜头"));
        }
        let mut cast = Vec::new();
        let mut shots = Vec::with_capacity(input.shots.len());
        for ShotInput {
            shot,
            character_ids,
        } in input.shots
        {
            if !character_ids.is_empty() {
                cast.push(TrackEntry {
                    id: format!("cast-{}", shot.id),
                    shot_id: shot.id.clone(),
                    end_shot_id: None,
                    offset_frames: None,
                    label: String::new(),
                    image_asset_ids: Vec::new(),
                    audio_asset_ids: Vec::new(),
                    video_asset_ids: Vec::new(),
                    character_ids,
                    notes: Vec::new(),
                });
            }
            shots.push(shot);
        }
        self.draft = Draft {
            outline: input.outline,
            characters: input.characters,
            locations: input.locations,
            scenes: input.scenes,
            shots,
        };
        if !cast.is_empty() {
            self.role_track(TrackRole::Cast).entries.extend(cast);
        }
        Ok(())
    }

    /// The track with `role`, created with its default name when missing.
    pub(crate) fn role_track(&mut self, role: TrackRole) -> &mut Track {
        let index = match self.tracks.iter().position(|track| track.role == role) {
            Some(index) => index,
            None => {
                let (id, title) = match role {
                    TrackRole::Story => ("track-story", "剧情"),
                    TrackRole::Scenes => ("track-scenes", "场次"),
                    TrackRole::Cast => ("track-cast", "角色"),
                    TrackRole::Reference => ("track-ref", "参考图"),
                    TrackRole::Free => ("track-free", "轨道"),
                };
                let mut id = id.to_owned();
                while self.tracks.iter().any(|track| track.id == id) {
                    id.push('-');
                    id.push('1');
                }
                self.tracks.push(Track {
                    id,
                    title: title.to_owned(),
                    role,
                    show_in_shot_detail: role != TrackRole::Free,
                    entries: Vec::new(),
                });
                self.tracks.len() - 1
            }
        };
        &mut self.tracks[index]
    }

    fn attach(&mut self, asset_id: String, kind: AssetKind, attach: Attach) -> Result<()> {
        match attach {
            Attach::Take { batch_id } => {
                if kind != AssetKind::Video {
                    return Err(invalid("只有视频可以作为批次的版本"));
                }
                let batch = self.batch_mut(&batch_id)?;
                let version = batch
                    .takes
                    .iter()
                    .map(|take| take.version)
                    .max()
                    .unwrap_or(0)
                    + 1;
                batch.takes.push(Take {
                    id: Uuid::new_v4().to_string(),
                    asset_id,
                    version,
                    status: TakeStatus::Pending,
                    comments: Vec::new(),
                });
            }
            Attach::BatchHead { batch_id } => {
                if kind != AssetKind::Image {
                    return Err(invalid("批次首帧必须是图片"));
                }
                self.batch_mut(&batch_id)?.head_asset_id = Some(asset_id);
            }
            Attach::TrackEntry { track_id, entry } => {
                let entry_id = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| invalid("轨道条目缺少 id"))?
                    .to_owned();
                let entries = &mut self.track_mut(&track_id)?.entries;
                upsert(entries, entry, None, "轨道条目")?;
                let index = position(entries, &entry_id, "轨道条目")?;
                let entry = &mut entries[index];
                let list = match kind {
                    AssetKind::Image => &mut entry.image_asset_ids,
                    AssetKind::Audio => &mut entry.audio_asset_ids,
                    AssetKind::Video => &mut entry.video_asset_ids,
                };
                list.push(asset_id);
            }
            Attach::Character {
                character_id,
                label,
            } => {
                let character = self
                    .draft
                    .characters
                    .iter_mut()
                    .find(|item| item.id == character_id)
                    .ok_or_else(|| invalid(format!("人物 {character_id} 不存在")))?;
                match kind {
                    AssetKind::Image => character.image_asset_ids.push(asset_id),
                    AssetKind::Audio => character.audio_refs.push(super::CharacterAudioRef {
                        asset_id,
                        label: label.trim().to_owned(),
                    }),
                    AssetKind::Video => return Err(invalid("人物只能关联图片或音频")),
                }
            }
        }
        Ok(())
    }

    fn track_mut(&mut self, id: &str) -> Result<&mut Track> {
        let index = position(&self.tracks, id, "轨道")?;
        Ok(&mut self.tracks[index])
    }

    fn batch_mut(&mut self, id: &str) -> Result<&mut Batch> {
        let index = position(&self.batches, id, "批次")?;
        Ok(&mut self.batches[index])
    }

    fn toggle_shot_batch(&mut self, batch_id: &str, shot_id: &str) -> Result<()> {
        let shot_pos = position(&self.draft.shots, shot_id, "镜头")?;
        let target_idx = position(&self.batches, batch_id, "批次")?;

        if let Some(seg_idx) = self.batches[target_idx]
            .segments
            .iter()
            .position(|seg| seg.shot_id == shot_id)
        {
            if self.batches[target_idx].segments.len() <= 1 {
                return Err(invalid(format!(
                    "批次 {batch_id} 仅剩 {shot_id} 一个镜头，至少需要保留一个镜头"
                )));
            }
            self.batches[target_idx].segments.remove(seg_idx);
            return Ok(());
        }

        let mut moved_note = String::new();
        let mut remove_empty_old: Option<(usize, String, Option<String>)> = None;
        for (idx, batch) in self.batches.iter_mut().enumerate() {
            if idx == target_idx {
                continue;
            }
            if let Some(seg_idx) = batch.segments.iter().position(|seg| seg.shot_id == shot_id) {
                if batch.segments.len() <= 1 && !batch.takes.is_empty() {
                    return Err(invalid(format!(
                        "原批次 {} 仅剩 {shot_id} 且已有视频版本，请先删除视频版本后再移出",
                        batch.id
                    )));
                }
                let removed = batch.segments.remove(seg_idx);
                moved_note = removed.note;
                if batch.segments.is_empty() {
                    remove_empty_old = Some((idx, batch.id.clone(), batch.after.clone()));
                }
                break;
            }
        }

        let mut target_idx = target_idx;
        if let Some((old_idx, old_id, old_after)) = remove_empty_old {
            self.batches.remove(old_idx);
            if old_idx < target_idx {
                target_idx -= 1;
            }
            for batch in &mut self.batches {
                if batch.after.as_deref() == Some(old_id.as_str()) {
                    batch.after = old_after
                        .as_deref()
                        .filter(|after| *after != batch.id.as_str())
                        .map(str::to_owned);
                }
            }
        }

        let positions: std::collections::HashMap<&str, usize> = self
            .draft
            .shots
            .iter()
            .enumerate()
            .map(|(i, s)| (s.id.as_str(), i))
            .collect();
        let insert_at = self.batches[target_idx]
            .segments
            .iter()
            .position(|seg| {
                positions
                    .get(seg.shot_id.as_str())
                    .copied()
                    .unwrap_or(usize::MAX)
                    > shot_pos
            })
            .unwrap_or(self.batches[target_idx].segments.len());

        self.batches[target_idx].segments.insert(
            insert_at,
            Segment {
                shot_id: shot_id.to_owned(),
                from_frame: None,
                to_frame: None,
                note: moved_note,
            },
        );

        let mut previous_end = 0u32;
        for seg in &mut self.batches[target_idx].segments {
            let planned = self
                .draft
                .shots
                .iter()
                .find(|s| s.id == seg.shot_id)
                .map_or(1, |s| s.duration_frames);
            if let (Some(from), Some(to)) = (seg.from_frame, seg.to_frame) {
                if from < previous_end || from >= to {
                    seg.from_frame = None;
                    seg.to_frame = None;
                    previous_end = previous_end.saturating_add(planned);
                } else {
                    previous_end = to;
                }
            } else {
                previous_end = previous_end.saturating_add(planned);
            }
        }
        Ok(())
    }

    fn set_batch_segments(&mut self, batch_id: &str, ranges: Vec<SegmentRangeInput>) -> Result<()> {
        let batch = self.batch_mut(batch_id)?;
        if ranges.is_empty() {
            for seg in &mut batch.segments {
                seg.from_frame = None;
                seg.to_frame = None;
            }
            return Ok(());
        }
        for range in ranges {
            let Some(seg) = batch
                .segments
                .iter_mut()
                .find(|s| s.shot_id == range.shot_id)
            else {
                return Err(invalid(format!(
                    "批次 {batch_id} 中不存在镜头 {}",
                    range.shot_id
                )));
            };
            seg.from_frame = range.from_frame;
            seg.to_frame = range.to_frame;
        }
        Ok(())
    }
}

fn take_mut<'a>(batch: &'a mut Batch, id: &str) -> Result<&'a mut Take> {
    let index = position(&batch.takes, id, "视频版本")?;
    Ok(&mut batch.takes[index])
}

fn position<T: Identified>(items: &[T], id: &str, kind: &str) -> Result<usize> {
    items
        .iter()
        .position(|item| item.id() == id)
        .ok_or_else(|| invalid(format!("{kind} {id} 不存在")))
}

fn remove<T: Identified>(items: &mut Vec<T>, id: &str, kind: &str) -> Result<()> {
    let index = position(items, id, kind)?;
    items.remove(index);
    Ok(())
}

/// Inserts a new item or merge-patches the existing item with the same id.
fn upsert<T: Identified + Serialize + DeserializeOwned>(
    items: &mut Vec<T>,
    patch: Map<String, Value>,
    before: Option<&str>,
    kind: &str,
) -> Result<()> {
    let id = patch
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| invalid(format!("{kind}缺少 id")))?
        .to_owned();
    let existing = items.iter().position(|item| item.id() == id);
    let mut value = match existing {
        Some(index) => serde_json::to_value(&items[index])?,
        None => Value::Object(Map::new()),
    };
    merge(&mut value, Value::Object(patch));
    let item: T = serde_json::from_value(value)
        .map_err(|error| invalid(format!("{kind} {id} 的字段无效：{error}")))?;
    match (existing, before) {
        (Some(index), None) => items[index] = item,
        (existing, Some(anchor)) => {
            if anchor == id {
                return Err(invalid(format!("{kind} {id} 不能放在自己之前")));
            }
            if let Some(index) = existing {
                items.remove(index);
            }
            let target = position(items, anchor, kind)?;
            items.insert(target, item);
        }
        (None, None) => items.push(item),
    }
    Ok(())
}

/// RFC 7386 JSON merge patch.
fn merge(target: &mut Value, patch: Value) {
    match (target, patch) {
        (Value::Object(target), Value::Object(patch)) => {
            for (key, value) in patch {
                if value.is_null() {
                    target.remove(&key);
                } else {
                    merge(target.entry(key).or_insert(Value::Null), value);
                }
            }
        }
        (target, patch) => *target = patch,
    }
}
