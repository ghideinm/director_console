use serde_json::{Value, json};

use super::*;

struct TestDirectory(PathBuf);

impl TestDirectory {
    fn store(&self) -> Store {
        Store::new(&self.0).unwrap()
    }
}

impl Default for TestDirectory {
    fn default() -> Self {
        Self(std::env::temp_dir().join(format!("director-test-{}", Uuid::new_v4())))
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn change(value: Value) -> Change {
    serde_json::from_value(value).unwrap()
}

fn draft() -> Change {
    change(json!({
        "type": "set_draft",
        "draft": {
            "outline": "停电以后点一盏灯",
            "characters": [{ "id": "keeper", "name": "值班员" }, { "id": "guest", "name": "访客" }],
            "locations": [{ "id": "station", "name": "值班室" }],
            "scenes": [{ "id": "A", "title": "停电", "location_id": "station" }],
            "shots": [
                { "id": "S01", "scene_id": "A", "title": "点灯", "duration_frames": 48, "character_ids": ["keeper"] },
                { "id": "S02", "scene_id": "A", "title": "敲门", "duration_frames": 24 },
                { "id": "S03", "scene_id": "A", "title": "开门", "duration_frames": 36, "character_ids": ["keeper", "guest"] }
            ]
        }
    }))
}

fn project(store: &Store) -> Project {
    let created = store.create("夜班".into(), "值班员点灯。".into()).unwrap();
    store.apply(&created.id, Some(0), vec![draft()]).unwrap()
}

fn apply(
    store: &Store,
    project: &Project,
    changes: Vec<Value>,
) -> std::result::Result<Project, StoreError> {
    store.apply(
        &project.id,
        Some(project.revision),
        changes.into_iter().map(change).collect(),
    )
}

fn asset(id: &str, kind: AssetKind) -> Asset {
    let (extension, content_type, duration_ms) = match kind {
        AssetKind::Image => ("png", "image/png", None),
        AssetKind::Audio => ("wav", "audio/wav", Some(1_000)),
        AssetKind::Video => ("mp4", "video/mp4", Some(3_000)),
    };
    Asset {
        id: id.into(),
        kind,
        name: format!("{id}.{extension}"),
        filename: format!("{id}.{extension}"),
        content_type: content_type.into(),
        duration_ms,
    }
}

fn add(store: &Store, project: &Project, asset: Asset, attach: Option<Value>) -> Project {
    let attach = attach.map(|value| serde_json::from_value(value).unwrap());
    store
        .apply(
            &project.id,
            Some(project.revision),
            vec![Change::AddAsset { asset, attach }],
        )
        .unwrap()
}

fn invalid_message(result: std::result::Result<Project, StoreError>) -> String {
    match result {
        Err(StoreError::Invalid(message)) => message,
        other => panic!("expected an invalid change, got {other:?}"),
    }
}

#[test]
fn first_draft_moves_shot_cast_onto_the_cast_track() {
    let directory = TestDirectory::default();
    let project = project(&directory.store());
    let cast = project
        .tracks
        .iter()
        .find(|track| track.role == TrackRole::Cast)
        .unwrap();
    assert_eq!(cast.entries.len(), 2);
    let names = |shot| {
        project
            .shot_characters(shot)
            .iter()
            .map(|c| c.id.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(names("S01"), ["keeper"]);
    assert!(names("S02").is_empty());
    assert_eq!(names("S03"), ["keeper", "guest"]);
}

#[test]
fn upsert_patches_by_id_and_positions_items() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let original = project(&store);
    let updated = apply(
        &store,
        &original,
        vec![
            json!({ "type": "upsert", "collection": "shots", "item": { "id": "S02", "camera": "门外特写" } }),
            json!({ "type": "upsert", "collection": "shots", "before": "S02",
                    "item": { "id": "S01b", "scene_id": "A", "title": "灯灭", "duration_frames": 12 } }),
            json!({ "type": "upsert", "collection": "shots", "item": { "id": "S03", "transition_in": { "kind": "dissolve" } } }),
        ],
    )
    .unwrap();
    let ids: Vec<_> = updated
        .draft
        .shots
        .iter()
        .map(|shot| shot.id.as_str())
        .collect();
    assert_eq!(ids, ["S01", "S01b", "S02", "S03"]);
    let s02 = updated.shot("S02").unwrap();
    assert_eq!(
        (s02.title.as_str(), s02.camera.as_str(), s02.duration_frames),
        ("敲门", "门外特写", 24)
    );
    assert_eq!(
        updated
            .shot("S03")
            .unwrap()
            .transition_in
            .as_ref()
            .unwrap()
            .kind,
        TransitionKind::Dissolve
    );
    assert_eq!(
        updated.revision,
        original.revision + 1,
        "one revision for the whole list"
    );

    let message = invalid_message(apply(
        &store,
        &updated,
        vec![json!({ "type": "reorder_shots", "shot_ids": ["S03", "S02", "S01"] })],
    ));
    assert!(message.contains("S01b"), "{message}");
}

#[test]
fn removals_leave_no_dangling_references() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let original = project(&store);

    let message = invalid_message(apply(
        &store,
        &original,
        vec![json!({ "type": "remove", "collection": "characters", "id": "guest" })],
    ));
    assert!(message.contains("guest"), "{message}");

    let with_span = apply(
        &store,
        &original,
        vec![
            json!({ "type": "upsert", "collection": "tracks", "item": { "id": "mood", "title": "情绪" } }),
            json!({ "type": "upsert_track_entry", "track_id": "mood",
                    "entry": { "id": "dark", "shot_id": "S01", "end_shot_id": "S02", "label": "昏暗" } }),
        ],
    )
    .unwrap();
    let message = invalid_message(apply(
        &store,
        &with_span,
        vec![json!({ "type": "remove", "collection": "shots", "id": "S02" })],
    ));
    assert!(
        message.contains("dark") && message.contains("S02"),
        "{message}"
    );

    let removed = apply(
        &store,
        &with_span,
        vec![json!({ "type": "remove", "collection": "shots", "id": "S03" })],
    )
    .unwrap();
    assert!(removed.shot_characters("S03").is_empty());
    let cast = removed
        .tracks
        .iter()
        .find(|track| track.role == TrackRole::Cast)
        .unwrap();
    assert!(
        cast.entries.iter().all(|entry| entry.shot_id != "S03"),
        "single-shot cards go with their shot"
    );

    let current = store.load(&original.id).unwrap();
    assert_eq!(current.revision, removed.revision);
}

#[test]
fn batches_resolve_ranges_and_reject_invalid_plans_atomically() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let original = project(&store);
    let planned = apply(
        &store,
        &original,
        vec![
            json!({ "type": "upsert", "collection": "batches",
                    "item": { "id": "M01", "segments": [{ "shot_id": "S03" }, { "shot_id": "S01", "note": "接住动作" }] } }),
            json!({ "type": "upsert", "collection": "batches",
                    "item": { "id": "M02", "after": "M01", "segments": [{ "shot_id": "S02", "from_frame": 10, "to_frame": 40 }] } }),
        ],
    )
    .unwrap();
    let m01 = planned.batch("M01").unwrap();
    assert_eq!(planned.segment_ranges(m01), [(0, 36), (36, 84)]);
    assert_eq!(planned.batch_of("S01").unwrap().id, "M01");
    assert_eq!(m01.title, "M01");
    assert!(planned.batch_ready(m01));
    assert!(!planned.batch_ready(planned.batch("M02").unwrap()));

    let cases = [
        (
            json!({ "id": "M03", "segments": [{ "shot_id": "S01" }] }),
            "同时属于",
        ),
        (
            json!({ "id": "M02", "segments": [{ "shot_id": "S02", "from_frame": 40, "to_frame": 40 }] }),
            "无效",
        ),
        (json!({ "id": "M01", "after": "M02" }), "循环"),
        (json!({ "id": "M01", "takes": [] }), "审查"),
    ];
    for (item, expected) in cases {
        let message = invalid_message(apply(
            &store,
            &planned,
            vec![
                json!({ "type": "update_outline", "outline": "不应保存" }),
                json!({ "type": "upsert", "collection": "batches", "item": item }),
            ],
        ));
        assert!(message.contains(expected), "{message}");
    }
    let current = store.load(&original.id).unwrap();
    assert_eq!(current.revision, planned.revision);
    assert_eq!(current.draft.outline, "停电以后点一盏灯");
}

#[test]
fn review_happens_on_batch_versions() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let mut current = project(&store);
    current = apply(
        &store,
        &current,
        vec![json!({ "type": "upsert", "collection": "batches",
                     "item": { "id": "M01", "segments": [{ "shot_id": "S01" }, { "shot_id": "S02" }] } })],
    )
    .unwrap();
    current = add(
        &store,
        &current,
        asset("v1", AssetKind::Video),
        Some(json!({ "type": "take", "batch_id": "M01" })),
    );
    current = add(
        &store,
        &current,
        asset("v2", AssetKind::Video),
        Some(json!({ "type": "take", "batch_id": "M01" })),
    );
    let takes = &current.batch("M01").unwrap().takes;
    assert_eq!(
        takes.iter().map(|take| take.version).collect::<Vec<_>>(),
        [1, 2]
    );
    let (first, second) = (takes[0].id.clone(), takes[1].id.clone());

    let message = invalid_message(store.apply(
        &current.id,
        None,
        vec![Change::SelectTake {
            batch_id: "M01".into(),
            take_id: Some(first.clone()),
        }],
    ));
    assert!(message.contains("通过"), "{message}");

    let reviewed = store
        .apply(
            &current.id,
            None,
            vec![
                Change::AddComment {
                    batch_id: "M01".into(),
                    take_id: first.clone(),
                    at_ms: 1_200,
                    text: "  手再慢一点 ".into(),
                    region: Some(ReviewRegion {
                        left: 100,
                        top: 200,
                        right: 4_000,
                        bottom: 5_000,
                    }),
                },
                Change::SetTakeStatus {
                    batch_id: "M01".into(),
                    take_id: second.clone(),
                    status: TakeStatus::Approved,
                },
                Change::SelectTake {
                    batch_id: "M01".into(),
                    take_id: Some(second.clone()),
                },
            ],
        )
        .unwrap();
    let batch = reviewed.batch("M01").unwrap();
    assert_eq!(batch.takes[0].comments[0].text, "手再慢一点");
    assert_eq!(reviewed.approved_take(batch).unwrap().id, second);

    let late = invalid_message(store.apply(
        &current.id,
        None,
        vec![Change::AddComment {
            batch_id: "M01".into(),
            take_id: first,
            at_ms: 3_001,
            text: "超时".into(),
            region: None,
        }],
    ));
    assert!(late.contains("时长"), "{late}");

    let reopened = store
        .apply(
            &current.id,
            None,
            vec![Change::SetTakeStatus {
                batch_id: "M01".into(),
                take_id: second,
                status: TakeStatus::ChangesRequested,
            }],
        )
        .unwrap();
    assert_eq!(reopened.batch("M01").unwrap().selected_take_id, None);
}

#[test]
fn attachments_check_kinds_and_targets() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let mut current = project(&store);
    current = apply(
        &store,
        &current,
        vec![json!({ "type": "upsert", "collection": "batches", "item": { "id": "M01", "segments": [{ "shot_id": "S01" }] } })],
    )
    .unwrap();
    for (asset, attach) in [
        (
            asset("img", AssetKind::Image),
            json!({ "type": "take", "batch_id": "M01" }),
        ),
        (
            asset("vid", AssetKind::Video),
            json!({ "type": "batch_head", "batch_id": "M01" }),
        ),
        (
            asset("img", AssetKind::Image),
            json!({ "type": "take", "batch_id": "missing" }),
        ),
    ] {
        let result = store.apply(
            &current.id,
            Some(current.revision),
            vec![Change::AddAsset {
                asset,
                attach: Some(serde_json::from_value(attach).unwrap()),
            }],
        );
        assert!(matches!(result, Err(StoreError::Invalid(_))));
    }
    assert!(store.load(&current.id).unwrap().assets.is_empty());

    current = add(
        &store,
        &current,
        asset("ref", AssetKind::Image),
        Some(
            json!({ "type": "track_entry", "track_id": "track-cast", "entry": { "id": "cast-S01" } }),
        ),
    );
    let cast = current
        .tracks
        .iter()
        .find(|track| track.role == TrackRole::Cast)
        .unwrap();
    let entry = cast
        .entries
        .iter()
        .find(|entry| entry.id == "cast-S01")
        .unwrap();
    assert_eq!(entry.image_asset_ids, ["ref"]);
    assert_eq!(
        entry.character_ids,
        ["keeper"],
        "patching an entry keeps its other fields"
    );
}

#[test]
fn stale_revisions_are_rejected() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let original = project(&store);
    apply(
        &store,
        &original,
        vec![json!({ "type": "update_project", "title": "夜班二稿" })],
    )
    .unwrap();
    let result = apply(
        &store,
        &original,
        vec![json!({ "type": "update_outline", "outline": "旧稿" })],
    );
    assert!(matches!(
        result,
        Err(StoreError::Conflict {
            expected: 1,
            actual: 2
        })
    ));
    assert_eq!(store.load(&original.id).unwrap().title, "夜班二稿");
    assert_eq!(store.revision(&original.id).unwrap(), 2);
}

/// A version 1 document with every legacy structure the migration has to carry over.
fn legacy_document() -> Value {
    let shot = |id: &str, extra: Value| {
        let mut shot = json!({
            "id": id, "scene_id": "A", "title": id, "action": "", "camera": "", "duration_frames": 24,
            "character_ids": [], "reference_requirements": [], "reference_asset_ids": [], "takes": [],
            "selected_take_id": null
        });
        for (key, value) in extra.as_object().unwrap() {
            shot[key] = value.clone();
        }
        shot
    };
    let take = |id: &str, asset: &str, status: &str, comment_ms: u64| {
        json!({ "id": id, "asset_id": asset, "version": 1, "status": status,
                "comments": [{ "id": format!("c-{id}"), "at_ms": comment_ms, "text": "注意手" }] })
    };
    json!({
        "id": "00000000-0000-4000-8000-000000000000", "revision": 7, "title": "旧项目", "premise": "", "fps": 24,
        "draft": {
            "outline": "",
            "characters": [{ "id": "keeper", "name": "值班员", "description": "" }],
            "locations": [{ "id": "station", "name": "值班室", "description": "" }],
            "scenes": [{ "id": "A", "title": "停电", "location_id": "station", "description": "" }],
            "shots": [
                shot("S01", json!({ "batch_id": "M01", "character_ids": ["keeper"], "reference_asset_ids": ["r1"],
                                    "takes": [take("t1", "v1", "approved", 500)], "selected_take_id": "t1" })),
                shot("S02", json!({ "transition_in": { "kind": "frame_chain", "note": "" } })),
                shot("S03", json!({ "batch_id": "M01", "handoff_from_shot_id": "S01", "handoff_note": "接住动作" })),
                shot("S04", json!({ "handoff_from_shot_id": "S03", "takes": [take("t2", "v2", "pending", 100)] })),
            ]
        },
        "assets": [
            { "id": "r1", "kind": "image", "name": "r1.png", "filename": "r1.png", "content_type": "image/png", "duration_ms": null },
            { "id": "r2", "kind": "image", "name": "r2.png", "filename": "r2.png", "content_type": "image/png", "duration_ms": null },
            { "id": "a1", "kind": "audio", "name": "a1.wav", "filename": "a1.wav", "content_type": "audio/wav", "duration_ms": 900 },
            { "id": "v1", "kind": "video", "name": "v1.mp4", "filename": "v1.mp4", "content_type": "video/mp4", "duration_ms": 2000 },
            { "id": "v2", "kind": "video", "name": "v2.mp4", "filename": "v2.mp4", "content_type": "video/mp4", "duration_ms": 2000 }
        ],
        "audio": [{ "id": "cue1", "asset_id": "a1", "shot_id": "S02", "offset_frames": 3 }],
        "custom_tracks": [
            { "id": "track-story", "title": "剧情", "modules": ["text"], "entries": [] },
            { "id": "track-env", "title": "环境参考", "modules": ["image", "hook"], "hook_target_track_id": "__shots__",
              "entries": [{ "shot_id": "S01", "label": "窗", "offset_frames": null, "image_asset_id": "r2" }] },
            { "id": "track-ref", "title": "参考图", "modules": ["image", "hook"], "entries": [] }
        ]
    })
}

#[test]
fn legacy_documents_upgrade_to_batches_and_tracks() {
    let mut document = legacy_document();
    migrate::upgrade(&mut document).unwrap();
    let project: Project = serde_json::from_value(document).unwrap();
    project.validate().unwrap();
    assert_eq!(project.schema_version, 2);

    let m01 = project.batch("M01").unwrap();
    let order: Vec<_> = m01
        .segments
        .iter()
        .map(|segment| segment.shot_id.as_str())
        .collect();
    assert_eq!(order, ["S01", "S03"]);
    assert_eq!(m01.segments[1].note, "接住动作");
    assert_eq!(project.approved_take(m01).unwrap().asset_id, "v1");
    let own = project.batch_of("S04").unwrap();
    assert_eq!(own.id, "B-S04");
    assert_eq!(
        own.after.as_deref(),
        Some("M01"),
        "a cross-batch handoff becomes a batch handoff"
    );
    assert_eq!(own.takes[0].comments[0].at_ms, 100);
    assert!(project.batch_of("S02").is_none());

    assert_eq!(project.shot_characters("S01")[0].id, "keeper");
    assert_eq!(project.shot_references("S01"), ["r1"]);
    let env = project
        .tracks
        .iter()
        .find(|track| track.id == "track-env")
        .unwrap();
    assert!(env.show_in_shot_detail);
    assert_eq!(env.entries[0].id, "S01");
    assert_eq!(env.entries[0].image_asset_ids, ["r2"]);
    assert_eq!(
        project
            .tracks
            .iter()
            .find(|track| track.id == "track-story")
            .unwrap()
            .role,
        TrackRole::Story
    );
    let sound = project
        .tracks
        .iter()
        .find(|track| track.id == "track-audio")
        .unwrap();
    assert_eq!(sound.entries[0].offset_frames, Some(3));
    assert_eq!(
        project
            .shot("S02")
            .unwrap()
            .transition_in
            .as_ref()
            .unwrap()
            .kind,
        TransitionKind::Cut
    );
}

#[test]
fn toggle_shot_batch_moves_and_toggles_cleanly() {
    let dir = TestDirectory::default();
    let store = dir.store();
    let p = project(&store);

    // Create two batches: B1=[S01], B2=[S02] (after B1), S03 is loose.
    let p = apply(
        &store,
        &p,
        vec![
            json!({ "type": "upsert", "collection": "batches", "item": { "id": "B1", "segments": [{ "shot_id": "S01" }] } }),
            json!({ "type": "upsert", "collection": "batches", "item": { "id": "B2", "after": "B1", "segments": [{ "shot_id": "S02" }] } }),
        ],
    )
    .unwrap();

    // 1. Add loose shot S03 into B1 -> B1=[S01, S03]
    let p = apply(
        &store,
        &p,
        vec![json!({ "type": "toggle_shot_batch", "batch_id": "B1", "shot_id": "S03" })],
    )
    .unwrap();
    let b1 = p.batch("B1").unwrap();
    assert_eq!(
        b1.segments
            .iter()
            .map(|s| s.shot_id.as_str())
            .collect::<Vec<_>>(),
        ["S01", "S03"]
    );

    // 2. Move S02 from B2 into B1 -> inserted in timeline order [S01, S02, S03], empty take-less B2 auto-removed
    let p = apply(
        &store,
        &p,
        vec![json!({ "type": "toggle_shot_batch", "batch_id": "B1", "shot_id": "S02" })],
    )
    .unwrap();
    assert!(p.batch("B2").is_none());
    let b1 = p.batch("B1").unwrap();
    assert_eq!(
        b1.segments
            .iter()
            .map(|s| s.shot_id.as_str())
            .collect::<Vec<_>>(),
        ["S01", "S02", "S03"]
    );

    // 3. Toggle S02 back out of B1 -> becomes loose again, B1=[S01, S03]
    let p = apply(
        &store,
        &p,
        vec![json!({ "type": "toggle_shot_batch", "batch_id": "B1", "shot_id": "S02" })],
    )
    .unwrap();
    assert!(p.batch_of("S02").is_none());
    assert_eq!(
        p.batch("B1")
            .unwrap()
            .segments
            .iter()
            .map(|s| s.shot_id.as_str())
            .collect::<Vec<_>>(),
        ["S01", "S03"]
    );

    // 4. Remove S03 -> B1=[S01]; trying to toggle out the last remaining shot S01 fails cleanly
    let p = apply(
        &store,
        &p,
        vec![json!({ "type": "toggle_shot_batch", "batch_id": "B1", "shot_id": "S03" })],
    )
    .unwrap();
    let err = apply(
        &store,
        &p,
        vec![json!({ "type": "toggle_shot_batch", "batch_id": "B1", "shot_id": "S01" })],
    )
    .unwrap_err();
    assert!(err.to_string().contains("至少需要保留一个镜头"));
}

#[test]
fn set_batch_segments_updates_and_resets_cut_points() {
    let dir = TestDirectory::default();
    let store = dir.store();
    let p = project(&store);
    let p = apply(
        &store,
        &p,
        vec![json!({
            "type": "upsert",
            "collection": "batches",
            "item": {
                "id": "B1",
                "segments": [
                    { "shot_id": "S01", "note": "first" },
                    { "shot_id": "S02", "note": "second" }
                ]
            }
        })],
    )
    .unwrap();

    // Update explicit cut ranges while preserving segment notes
    let p = apply(
        &store,
        &p,
        vec![json!({
            "type": "set_batch_segments",
            "batch_id": "B1",
            "ranges": [
                { "shot_id": "S01", "from_frame": 0, "to_frame": 36 },
                { "shot_id": "S02", "from_frame": 36, "to_frame": 90 }
            ]
        })],
    )
    .unwrap();
    let b1 = p.batch("B1").unwrap();
    assert_eq!(b1.segments[0].from_frame, Some(0));
    assert_eq!(b1.segments[0].to_frame, Some(36));
    assert_eq!(b1.segments[0].note, "first");
    assert_eq!(b1.segments[1].from_frame, Some(36));
    assert_eq!(b1.segments[1].to_frame, Some(90));
    assert_eq!(b1.segments[1].note, "second");

    // Overlapping ranges are rejected by validate()
    assert!(
        apply(
            &store,
            &p,
            vec![json!({
                "type": "set_batch_segments",
                "batch_id": "B1",
                "ranges": [
                    { "shot_id": "S01", "from_frame": 0, "to_frame": 50 },
                    { "shot_id": "S02", "from_frame": 40, "to_frame": 90 }
                ]
            })],
        )
        .is_err()
    );

    // Empty ranges resets all segments back to default planned durations
    let p = apply(
        &store,
        &p,
        vec![json!({
            "type": "set_batch_segments",
            "batch_id": "B1",
            "ranges": []
        })],
    )
    .unwrap();
    let b1 = p.batch("B1").unwrap();
    assert!(
        b1.segments
            .iter()
            .all(|s| s.from_frame.is_none() && s.to_frame.is_none())
    );
}

#[test]
fn external_projects_create_open_update_path_and_close_keep_files() {
    let data_dir = TestDirectory::default();
    let external_root = TestDirectory::default();
    let store = data_dir.store();

    // Create directly at an external directory
    let ext_dir = external_root.0.join("episode-1");
    let created = store
        .create_at("外部项目".into(), "独立存放".into(), Some(ext_dir.clone()))
        .unwrap();
    let db_file = ext_dir.join(DATABASE);
    assert!(db_file.is_file());
    assert!(!data_dir.0.join(&created.id).exists());

    let listed = store.list().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, created.id);
    assert_eq!(listed[0].title, "外部项目");
    assert_eq!(
        listed[0].path.as_deref(),
        Some(ext_dir.canonicalize().unwrap().to_str().unwrap())
    );

    // Close removes it from registry without deleting files on disk
    store.close(&created.id).unwrap();
    assert!(store.list().unwrap().is_empty());
    assert!(db_file.is_file());

    // Open via project.sqlite3 file path re-mounts it
    let opened = store.open(&db_file).unwrap();
    assert_eq!(opened.id, created.id);
    assert_eq!(store.list().unwrap().len(), 1);

    // Moving the folder and calling open() updates the registered path
    let moved_dir = external_root.0.join("episode-1-moved");
    fs::rename(&ext_dir, &moved_dir).unwrap();
    let reopened = store.open(&moved_dir).unwrap();
    assert_eq!(reopened.id, created.id);
    assert_eq!(
        reopened.path.as_deref(),
        Some(moved_dir.canonicalize().unwrap().to_str().unwrap())
    );
    assert_eq!(store.load(&created.id).unwrap().title, "外部项目");

    // Default-dir project cannot be closed via close()
    let internal = store.create("内置项目".into(), String::new()).unwrap();
    assert!(matches!(
        store.close(&internal.id),
        Err(StoreError::Invalid(_))
    ));
}

/// Upgrades copies of real project databases: `DIRECTOR_MIGRATION_SAMPLES=<data dir> cargo test -- --ignored`.
#[test]
#[ignore]
fn real_projects_upgrade_and_validate() {
    let source = std::env::var("DIRECTOR_MIGRATION_SAMPLES")
        .expect("请设置 DIRECTOR_MIGRATION_SAMPLES=<数据目录> 后再运行此 --ignored 迁移校验测试");
    let directory = TestDirectory::default();
    fs::create_dir_all(&directory.0).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let path = entry.unwrap().path();
        let database = path.join(DATABASE);
        if database.is_file() {
            let target = directory.0.join(path.file_name().unwrap());
            fs::create_dir_all(&target).unwrap();
            fs::copy(database, target.join(DATABASE)).unwrap();
        }
    }
    let store = directory.store();
    for summary in store.list().unwrap() {
        let project = store.load(&summary.id).unwrap();
        project
            .validate()
            .unwrap_or_else(|error| panic!("{}: {error}", project.title));
        let takes: usize = project.batches.iter().map(|batch| batch.takes.len()).sum();
        let entries: usize = project.tracks.iter().map(|track| track.entries.len()).sum();
        println!(
            "{}: {} shots, {} batches, {} takes, {} tracks, {} entries",
            project.title,
            project.draft.shots.len(),
            project.batches.len(),
            takes,
            project.tracks.len(),
            entries
        );
        store
            .apply(
                &summary.id,
                Some(project.revision),
                vec![change(
                    json!({ "type": "update_outline", "outline": project.draft.outline }),
                )],
            )
            .unwrap();
    }
}
