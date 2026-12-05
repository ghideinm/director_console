//! Upgrades stored documents to the current schema. Runs on every read; the upgraded document
//! is written back with the next change.
//!
//! Version 1 (no `schema_version`) kept batches, handoffs, cast, references and takes on shots,
//! plus separate `generation_batches`, `audio` cues and `custom_tracks`. Version 2 moves all
//! timeline content into `tracks` and all generation and review data into `batches`.

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result};
use serde_json::{Map, Value, json};

pub fn upgrade(document: &mut Value) -> Result<()> {
    let version = document
        .get("schema_version")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    if version < 2 {
        v1_to_v2(document.as_object_mut().context("项目文档不是对象")?)?;
    }
    Ok(())
}

fn text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn strings(value: &Value, key: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn take_array(object: &mut Map<String, Value>, key: &str) -> Vec<Value> {
    match object.remove(key) {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

fn unique(id: String, used: &mut HashSet<String>) -> String {
    let mut candidate = id.clone();
    let mut counter = 2;
    while !used.insert(candidate.clone()) {
        candidate = format!("{id}-{counter}");
        counter += 1;
    }
    candidate
}

#[derive(Default)]
struct BatchPlan {
    id: String,
    title: String,
    note: String,
    segments: Vec<Value>,
    after: Option<String>,
}

fn v1_to_v2(project: &mut Map<String, Value>) -> Result<()> {
    let mut shots = {
        let draft = project
            .get_mut("draft")
            .and_then(Value::as_object_mut)
            .context("项目缺少草稿")?;
        take_array(draft, "shots")
    };
    let old_batches = take_array(project, "generation_batches");
    let audio = take_array(project, "audio");
    let mut tracks = take_array(project, "custom_tracks");

    let shot_ids: Vec<String> = shots.iter().filter_map(|shot| text(shot, "id")).collect();
    let mut plans: Vec<BatchPlan> = Vec::new();
    let mut batch_of: HashMap<String, usize> = HashMap::new();

    // Explicit generation batches from the first batch editor keep their ranges.
    for batch in &old_batches {
        let Some(id) = text(batch, "id") else {
            continue;
        };
        let mut plan = BatchPlan {
            title: text(batch, "title").unwrap_or_else(|| id.clone()),
            note: text(batch, "note").unwrap_or_default(),
            id,
            ..BatchPlan::default()
        };
        for segment in batch
            .get("segments")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let Some(shot_id) = text(segment, "shot_id") else {
                continue;
            };
            if batch_of.contains_key(&shot_id) {
                continue;
            }
            batch_of.insert(shot_id.clone(), plans.len());
            plan.segments.push(json!({
                "shot_id": shot_id,
                "note": text(segment, "label").unwrap_or_default(),
                "from_frame": segment.get("from_frame"),
                "to_frame": segment.get("to_frame"),
            }));
        }
        if !plan.segments.is_empty() {
            plans.push(plan);
        }
    }

    // Shot-level batch labels, in generation order: an upstream shot comes before its successors.
    let upstream: HashMap<String, String> = shots
        .iter()
        .filter_map(|shot| Some((text(shot, "id")?, text(shot, "handoff_from_shot_id")?)))
        .collect();
    let label: HashMap<String, String> = shots
        .iter()
        .filter_map(|shot| Some((text(shot, "id")?, text(shot, "batch_id")?)))
        .collect();
    let notes: HashMap<String, String> = shots
        .iter()
        .filter_map(|shot| Some((text(shot, "id")?, text(shot, "handoff_note")?)))
        .collect();
    let mut placed = HashSet::new();
    for shot_id in &shot_ids {
        let mut chain = vec![shot_id.clone()];
        let mut current = shot_id.clone();
        while let Some(previous) = upstream.get(&current) {
            if label.get(previous) != label.get(shot_id) || chain.contains(previous) {
                break;
            }
            chain.push(previous.clone());
            current = previous.clone();
        }
        for id in chain.into_iter().rev() {
            if batch_of.contains_key(&id) || !placed.insert(id.clone()) {
                continue;
            }
            let Some(batch_id) = label.get(&id) else {
                continue;
            };
            let index = match plans.iter().position(|plan| &plan.id == batch_id) {
                Some(index) => index,
                None => {
                    plans.push(BatchPlan {
                        id: batch_id.clone(),
                        title: batch_id.clone(),
                        ..BatchPlan::default()
                    });
                    plans.len() - 1
                }
            };
            batch_of.insert(id.clone(), index);
            plans[index].segments.push(json!({
                "shot_id": id,
                "note": notes.get(&id).cloned().unwrap_or_default(),
            }));
        }
    }

    // A shot that has videos or hands off without a batch becomes a batch of its own.
    let has_takes = |shot: &Value| {
        shot.get("takes")
            .and_then(Value::as_array)
            .is_some_and(|t| !t.is_empty())
    };
    let handoff_sources: HashSet<&String> = upstream.values().collect();
    let mut used_batch_ids: HashSet<String> = plans.iter().map(|plan| plan.id.clone()).collect();
    for shot in &shots {
        let Some(id) = text(shot, "id") else { continue };
        if batch_of.contains_key(&id)
            || !(has_takes(shot) || handoff_sources.contains(&id) || upstream.contains_key(&id))
        {
            continue;
        }
        let batch_id = unique(format!("B-{id}"), &mut used_batch_ids);
        batch_of.insert(id.clone(), plans.len());
        plans.push(BatchPlan {
            title: batch_id.clone(),
            id: batch_id,
            note: String::new(),
            segments: vec![
                json!({ "shot_id": id, "note": notes.get(&id).cloned().unwrap_or_default() }),
            ],
            after: None,
        });
    }

    // Handoffs that cross batches become batch handoffs.
    for (shot_id, previous) in &upstream {
        if let (Some(&to), Some(&from)) = (batch_of.get(shot_id), batch_of.get(previous))
            && to != from
            && plans[to].after.is_none()
        {
            plans[to].after = Some(plans[from].id.clone());
        }
    }

    // Takes move to their batch. Takes of one shared source become one version; comments that were
    // relative to a shot's range move onto the source timeline.
    let mut batch_takes: Vec<Vec<Value>> = vec![Vec::new(); plans.len()];
    let mut batch_selected: Vec<Option<String>> = vec![None; plans.len()];
    for shot in &shots {
        let Some(id) = text(shot, "id") else { continue };
        let Some(&index) = batch_of.get(&id) else {
            continue;
        };
        let selected = text(shot, "selected_take_id");
        let mut takes: Vec<&Value> = shot
            .get("takes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .collect();
        takes.sort_by_key(|take| take.get("version").and_then(Value::as_u64).unwrap_or(0));
        for take in takes {
            let Some(asset_id) = text(take, "asset_id") else {
                continue;
            };
            let offset = take
                .get("source_range")
                .and_then(|range| range.get("start_ms"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let comments: Vec<Value> = take
                .get("comments")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|comment| {
                    let mut comment = comment.clone();
                    let at = comment.get("at_ms").and_then(Value::as_u64).unwrap_or(0) + offset;
                    comment["at_ms"] = json!(at);
                    comment
                })
                .collect();
            let status = take
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending");
            let list = &mut batch_takes[index];
            let merged = match list
                .iter_mut()
                .find(|item| item["asset_id"] == asset_id.as_str())
            {
                Some(existing) => {
                    let rank = |status: &str| match status {
                        "approved" => 2,
                        "changes_requested" => 1,
                        _ => 0,
                    };
                    if rank(status) > rank(existing["status"].as_str().unwrap_or("pending")) {
                        existing["status"] = json!(status);
                    }
                    if let Some(items) = existing["comments"].as_array_mut() {
                        items.extend(comments);
                    }
                    existing["id"].as_str().unwrap_or_default().to_owned()
                }
                None => {
                    let take_id =
                        text(take, "id").unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                    let version = list.len() + 1;
                    list.push(json!({
                        "id": take_id,
                        "asset_id": asset_id,
                        "version": version,
                        "status": status,
                        "comments": comments,
                    }));
                    take_id
                }
            };
            if selected.as_deref() == text(take, "id").as_deref() && batch_selected[index].is_none()
            {
                batch_selected[index] = Some(merged);
            }
        }
    }
    let batches: Vec<Value> = plans
        .into_iter()
        .zip(batch_takes)
        .zip(batch_selected)
        .map(|((plan, takes), selected)| {
            let selected = selected.filter(|id| {
                takes
                    .iter()
                    .any(|take| take["id"] == id.as_str() && take["status"] == "approved")
            });
            json!({
                "id": plan.id,
                "title": plan.title,
                "note": plan.note,
                "segments": plan.segments,
                "after": plan.after,
                "head_asset_id": null,
                "takes": takes,
                "selected_take_id": selected,
            })
        })
        .collect();

    // Tracks: built-in roles replace well-known IDs; hooks onto shots become shot-detail cards.
    let mut taken_roles = HashSet::new();
    for track in &mut tracks {
        let object = track.as_object_mut().context("轨道不是对象")?;
        let id = object.get("id").and_then(Value::as_str).unwrap_or_default();
        let title = object
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim();
        let role = match (id, title) {
            ("track-story", _) | (_, "剧情") => "story",
            ("track-scenes", _) | (_, "场次") => "scenes",
            ("track-cast", _) => "cast",
            ("track-ref", _) => "reference",
            _ => "free",
        };
        let role = if role != "free" && taken_roles.insert(role) {
            role
        } else {
            "free"
        };
        let modules = strings(&Value::Object(object.clone()), "modules");
        let hook_target = object
            .get("hook_target_track_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let detail = modules.iter().any(|item| item == "hook")
            && (hook_target.is_empty() || hook_target == "__shots__");
        object.remove("modules");
        object.remove("hook_target_track_id");
        object.insert("role".into(), json!(role));
        object.insert("show_in_shot_detail".into(), json!(detail));
        let mut used = HashSet::new();
        for entry in object
            .get_mut("entries")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let Some(entry) = entry.as_object_mut() else {
                continue;
            };
            let shot_id = entry
                .get("shot_id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            let id = entry
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .map_or(shot_id, str::to_owned);
            entry.insert("id".into(), json!(unique(id, &mut used)));
            let mut images = strings(&Value::Object(entry.clone()), "image_asset_ids");
            if let Some(primary) = entry
                .remove("image_asset_id")
                .and_then(|value| value.as_str().map(str::to_owned))
                && !images.contains(&primary)
            {
                images.insert(0, primary);
            }
            entry.insert("image_asset_ids".into(), json!(images));
        }
    }

    // Cast and reference images move from shots onto their role tracks.
    let mut cast: Vec<(String, Vec<String>)> = Vec::new();
    let mut references: Vec<(String, Vec<String>)> = Vec::new();
    for shot in &shots {
        let Some(id) = text(shot, "id") else { continue };
        let characters = strings(shot, "character_ids");
        if !characters.is_empty() {
            cast.push((id.clone(), characters));
        }
        let images = strings(shot, "reference_asset_ids");
        if !images.is_empty() {
            references.push((id, images));
        }
    }
    merge_into_role(
        &mut tracks,
        "cast",
        "track-cast",
        "角色",
        "cast",
        cast,
        "character_ids",
        false,
    );
    merge_into_role(
        &mut tracks,
        "reference",
        "track-ref",
        "参考图",
        "ref",
        references,
        "image_asset_ids",
        true,
    );

    if !audio.is_empty() {
        let mut used = HashSet::new();
        let entries: Vec<Value> = audio
            .iter()
            .filter_map(|cue| {
                Some(json!({
                    "id": unique(text(cue, "id")?, &mut used),
                    "shot_id": text(cue, "shot_id")?,
                    "offset_frames": cue.get("offset_frames"),
                    "audio_asset_ids": [text(cue, "asset_id")?],
                }))
            })
            .collect();
        let mut used_track_ids: HashSet<String> = tracks
            .iter()
            .filter_map(|track| text(track, "id"))
            .collect();
        tracks.push(json!({
            "id": unique("track-audio".into(), &mut used_track_ids),
            "title": "声音",
            "role": "free",
            "show_in_shot_detail": false,
            "entries": entries,
        }));
    }

    for shot in &mut shots {
        let Some(object) = shot.as_object_mut() else {
            continue;
        };
        for key in [
            "batch_id",
            "handoff_from_shot_id",
            "handoff_note",
            "character_ids",
            "reference_asset_ids",
            "takes",
            "selected_take_id",
        ] {
            object.remove(key);
        }
        if let Some(transition) = object
            .get_mut("transition_in")
            .and_then(Value::as_object_mut)
            && transition.get("kind").and_then(Value::as_str) == Some("frame_chain")
        {
            transition.insert("kind".into(), json!("cut"));
        }
    }

    let draft = project
        .get_mut("draft")
        .and_then(Value::as_object_mut)
        .context("项目缺少草稿")?;
    draft.insert("shots".into(), Value::Array(shots));
    project.insert("batches".into(), Value::Array(batches));
    project.insert("tracks".into(), Value::Array(tracks));
    project.insert("schema_version".into(), json!(2));
    Ok(())
}

/// Merges per-shot lists into the entries of the track with `role`, creating the track if needed.
/// Each shot's values go into its first single-shot entry, or a new entry `{prefix}-{shot}`.
#[allow(clippy::too_many_arguments)]
fn merge_into_role(
    tracks: &mut Vec<Value>,
    role: &str,
    default_id: &str,
    title: &str,
    prefix: &str,
    per_shot: Vec<(String, Vec<String>)>,
    field: &str,
    shot_values_first: bool,
) {
    if per_shot.is_empty() {
        return;
    }
    let index = match tracks.iter().position(|track| track["role"] == role) {
        Some(index) => index,
        None => {
            let mut used: HashSet<String> = tracks
                .iter()
                .filter_map(|track| text(track, "id"))
                .collect();
            tracks.push(json!({
                "id": unique(default_id.into(), &mut used),
                "title": title,
                "role": role,
                "show_in_shot_detail": true,
                "entries": [],
            }));
            tracks.len() - 1
        }
    };
    let track = &mut tracks[index];
    if !track["entries"].is_array() {
        track["entries"] = json!([]);
    }
    let entries = track["entries"]
        .as_array_mut()
        .expect("entries is an array");
    let mut used: HashSet<String> = entries
        .iter()
        .filter_map(|entry| text(entry, "id"))
        .collect();
    for (shot_id, values) in per_shot {
        let existing = entries.iter_mut().find(|entry| {
            entry["shot_id"] == shot_id.as_str()
                && text(entry, "end_shot_id").is_none_or(|end| end == shot_id)
                && entry.get("offset_frames").is_none_or(Value::is_null)
        });
        match existing {
            Some(entry) => {
                let current = strings(entry, field);
                let (first, second) = if shot_values_first {
                    (values, current)
                } else {
                    (current, values)
                };
                let mut merged: Vec<String> = Vec::new();
                for value in first.into_iter().chain(second) {
                    if !merged.contains(&value) {
                        merged.push(value);
                    }
                }
                entry[field] = json!(merged);
            }
            None => {
                let mut entry = json!({ "id": unique(format!("{prefix}-{shot_id}"), &mut used), "shot_id": shot_id });
                entry[field] = json!(values);
                entries.push(entry);
            }
        }
    }
}
