//! Whole-document normalization and validation, run after every list of changes.

use std::collections::{HashMap, HashSet};

use super::{
    Asset, AssetKind, Batch, Project, ReviewRegion, StoreError, TakeStatus, TrackRole, invalid,
};

type Result<T> = std::result::Result<T, StoreError>;

impl Project {
    pub(super) fn normalize(&mut self) {
        trim(&mut self.title);
        for item in &mut self.draft.characters {
            trim(&mut item.name);
            clear_blank(&mut item.library_card_id);
            for audio in &mut item.audio_refs {
                trim(&mut audio.label);
            }
        }
        for item in &mut self.draft.locations {
            trim(&mut item.name);
        }
        for item in &mut self.draft.scenes {
            trim(&mut item.title);
        }
        for shot in &mut self.draft.shots {
            trim(&mut shot.title);
            clear_blank(&mut shot.parent_shot_id);
            if let Some(transition) = &mut shot.transition_in {
                trim(&mut transition.note);
            }
        }
        for track in &mut self.tracks {
            trim(&mut track.title);
            for entry in &mut track.entries {
                trim(&mut entry.label);
                clear_blank(&mut entry.end_shot_id);
                if entry.end_shot_id.as_deref() == Some(entry.shot_id.as_str()) {
                    entry.end_shot_id = None;
                }
            }
        }
        for batch in &mut self.batches {
            trim(&mut batch.title);
            if batch.title.is_empty() {
                batch.title.clone_from(&batch.id);
            }
            clear_blank(&mut batch.after);
            clear_blank(&mut batch.head_asset_id);
        }
    }

    pub(super) fn validate(&self) -> Result<()> {
        nonempty(&self.title, "项目名称")?;
        let assets = self.validate_assets()?;
        let asset = |id: &str, kind: AssetKind, owner: &str| check_asset(&assets, id, kind, owner);

        let draft = &self.draft;
        let characters = unique_ids(draft.characters.iter().map(|item| &item.id), "人物")?;
        let locations = unique_ids(draft.locations.iter().map(|item| &item.id), "场景")?;
        let scenes = unique_ids(draft.scenes.iter().map(|item| &item.id), "场次")?;
        unique_ids(draft.shots.iter().map(|item| &item.id), "镜头")?;
        let shots: HashMap<&str, _> = draft
            .shots
            .iter()
            .map(|shot| (shot.id.as_str(), shot))
            .collect();

        for character in &draft.characters {
            let owner = format!("人物 {} ", character.id);
            nonempty(&character.name, &format!("{owner}的名称"))?;
            for id in &character.image_asset_ids {
                asset(id, AssetKind::Image, &owner)?;
            }
            for audio in &character.audio_refs {
                asset(&audio.asset_id, AssetKind::Audio, &owner)?;
            }
        }
        for location in &draft.locations {
            nonempty(&location.name, &format!("场景 {} 的名称", location.id))?;
        }
        for scene in &draft.scenes {
            nonempty(&scene.title, &format!("场次 {} 的标题", scene.id))?;
            if !locations.contains(scene.location_id.as_str()) {
                return Err(invalid(format!(
                    "场次 {} 的场景 {} 不存在",
                    scene.id, scene.location_id
                )));
            }
        }
        for shot in &draft.shots {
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
            if let Some(parent_id) = shot.parent_shot_id.as_deref() {
                let parent = shots.get(parent_id).ok_or_else(|| {
                    invalid(format!("镜头 {} 的父镜头 {parent_id} 不存在", shot.id))
                })?;
                if parent.id == shot.id || parent.parent_shot_id.is_some() {
                    return Err(invalid(format!(
                        "镜头 {} 的父镜头 {parent_id} 无效：不能是自己，且最多两级",
                        shot.id
                    )));
                }
            }
        }

        unique_ids(self.tracks.iter().map(|track| &track.id), "轨道")?;
        let mut roles = HashSet::new();
        for track in &self.tracks {
            nonempty(&track.title, &format!("轨道 {} 的名称", track.id))?;
            if track.role != TrackRole::Free && !roles.insert(track.role) {
                return Err(invalid(format!(
                    "轨道 {} 的用途与其他轨道重复",
                    track.title
                )));
            }
            unique_ids(
                track.entries.iter().map(|entry| &entry.id),
                &format!("轨道 {} 的条目", track.title),
            )?;
            for entry in &track.entries {
                let owner = format!("轨道「{}」的条目 {} ", track.title, entry.id);
                let shot = shots
                    .get(entry.shot_id.as_str())
                    .ok_or_else(|| invalid(format!("{owner}的镜头 {} 不存在", entry.shot_id)))?;
                if let Some(end) = entry.end_shot_id.as_deref()
                    && !shots.contains_key(end)
                {
                    return Err(invalid(format!("{owner}的结束镜头 {end} 不存在")));
                }
                if entry
                    .offset_frames
                    .is_some_and(|offset| offset >= shot.duration_frames)
                {
                    return Err(invalid(format!(
                        "{owner}的帧位置超出镜头 {} 的时长",
                        shot.id
                    )));
                }
                for id in &entry.image_asset_ids {
                    asset(id, AssetKind::Image, &owner)?;
                }
                for id in &entry.audio_asset_ids {
                    asset(id, AssetKind::Audio, &owner)?;
                }
                for id in &entry.video_asset_ids {
                    asset(id, AssetKind::Video, &owner)?;
                }
                if let Some(id) = entry
                    .character_ids
                    .iter()
                    .find(|id| !characters.contains(id.as_str()))
                {
                    return Err(invalid(format!("{owner}的人物 {id} 不存在")));
                }
            }
        }

        let batch_ids = unique_ids(self.batches.iter().map(|batch| &batch.id), "批次")?;
        let mut generated = HashMap::new();
        for batch in &self.batches {
            let id = &batch.id;
            if batch.segments.is_empty() {
                return Err(invalid(format!("批次 {id} 至少需要一个镜头")));
            }
            for segment in &batch.segments {
                let shot = segment.shot_id.as_str();
                if !shots.contains_key(shot) {
                    return Err(invalid(format!("批次 {id} 的镜头 {shot} 不存在")));
                }
                if let Some(other) = generated.insert(shot, id) {
                    return Err(invalid(format!("镜头 {shot} 同时属于批次 {other} 和 {id}")));
                }
                if segment.from_frame.is_some() != segment.to_frame.is_some() {
                    return Err(invalid(format!(
                        "批次 {id} 的镜头 {shot} 需要同时填写起始帧和结束帧，或都留空"
                    )));
                }
            }
            let mut previous_end = 0;
            for ((from, to), segment) in self.segment_ranges(batch).into_iter().zip(&batch.segments)
            {
                if from >= to || from < previous_end {
                    return Err(invalid(format!(
                        "批次 {id} 的镜头 {} 原片区间 [{from}, {to}) 无效或与前一镜重叠",
                        segment.shot_id
                    )));
                }
                previous_end = to;
            }
            if let Some(after) = batch.after.as_deref()
                && (after == id || !batch_ids.contains(after))
            {
                return Err(invalid(format!("批次 {id} 接力的上游批次 {after} 无效")));
            }
            if let Some(head) = batch.head_asset_id.as_deref() {
                asset(head, AssetKind::Image, &format!("批次 {id} 的首帧"))?;
            }
            validate_takes(batch, &assets)?;
        }
        self.validate_handoff_chain()?;
        Ok(())
    }

    fn validate_assets(&self) -> Result<HashMap<&str, &Asset>> {
        let mut assets = HashMap::new();
        let mut filenames = HashSet::new();
        for asset in &self.assets {
            asset.validate()?;
            if assets.insert(asset.id.as_str(), asset).is_some()
                || !filenames.insert(&asset.filename)
            {
                return Err(invalid(format!(
                    "素材 {} 的 ID 或存储文件名重复",
                    asset.name
                )));
            }
        }
        Ok(assets)
    }

    fn validate_handoff_chain(&self) -> Result<()> {
        let after: HashMap<&str, &str> = self
            .batches
            .iter()
            .filter_map(|batch| Some((batch.id.as_str(), batch.after.as_deref()?)))
            .collect();
        for start in after.keys() {
            let mut seen = HashSet::from([*start]);
            let mut current = *start;
            while let Some(next) = after.get(current) {
                if !seen.insert(next) {
                    return Err(invalid(format!("批次 {start} 的接力形成了循环")));
                }
                current = next;
            }
        }
        Ok(())
    }
}

fn validate_takes(batch: &Batch, assets: &HashMap<&str, &Asset>) -> Result<()> {
    let id = &batch.id;
    unique_ids(
        batch.takes.iter().map(|take| &take.id),
        &format!("批次 {id} 的版本"),
    )?;
    let mut versions = HashSet::new();
    for take in &batch.takes {
        let owner = format!("批次 {id} 的版本 v{:02} ", take.version);
        if !versions.insert(take.version) {
            return Err(invalid(format!("{owner}的版本号重复")));
        }
        let duration = check_asset(assets, &take.asset_id, AssetKind::Video, &owner)?
            .duration_ms
            .unwrap_or(0);
        for comment in &take.comments {
            if comment.at_ms > duration {
                return Err(invalid(format!("{owner}的批注时间超出视频时长")));
            }
            if let Some(region) = comment.region {
                region.validate()?;
            }
        }
    }
    if let Some(selected) = batch.selected_take_id.as_deref()
        && !batch
            .takes
            .iter()
            .any(|take| take.id == selected && take.status == TakeStatus::Approved)
    {
        return Err(invalid(format!("批次 {id} 的选用版本必须存在且已通过")));
    }
    Ok(())
}

fn check_asset<'a>(
    assets: &HashMap<&str, &'a Asset>,
    id: &str,
    kind: AssetKind,
    owner: &str,
) -> Result<&'a Asset> {
    let asset = assets
        .get(id)
        .copied()
        .ok_or_else(|| invalid(format!("{owner}引用的素材 {id} 不存在")))?;
    if asset.kind != kind {
        return Err(invalid(format!(
            "{owner}引用的素材 {} 类型不符",
            asset.name
        )));
    }
    Ok(asset)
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
        let valid_type = self
            .content_type
            .strip_prefix(prefix)
            .is_some_and(|format| {
                !format.is_empty()
                    && format
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b".+-".contains(&byte))
            });
        if !valid_type {
            return Err(invalid("素材 MIME 类型无效"));
        }
        if matches!(self.kind, AssetKind::Audio | AssetKind::Video)
            && self.duration_ms.is_none_or(|ms| ms == 0)
        {
            return Err(invalid("音视频素材需要有效时长"));
        }
        Ok(())
    }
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

fn trim(value: &mut String) {
    let trimmed = value.trim();
    if trimmed.len() != value.len() {
        *value = trimmed.to_owned();
    }
}

fn clear_blank(value: &mut Option<String>) {
    if let Some(text) = value {
        trim(text);
        if text.is_empty() {
            *value = None;
        }
    }
}

pub(super) fn nonempty(value: &str, name: &str) -> Result<()> {
    if value.trim().is_empty() {
        return Err(invalid(format!("{name}不能为空")));
    }
    Ok(())
}

pub(crate) fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

fn unique_ids<'a>(ids: impl Iterator<Item = &'a String>, kind: &str) -> Result<HashSet<&'a str>> {
    let mut result = HashSet::new();
    for id in ids {
        if !identifier(id) {
            return Err(invalid(format!(
                "{kind} ID `{id}` 无效，只能使用字母、数字、下划线或短横线"
            )));
        }
        if !result.insert(id.as_str()) {
            return Err(invalid(format!("{kind} ID {id} 重复")));
        }
    }
    Ok(result)
}
