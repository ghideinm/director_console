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

fn draft() -> Draft {
    Draft {
        outline: "停电以后点一盏灯".into(),
        characters: vec![Character {
            id: "keeper".into(),
            name: "值班员".into(),
            description: "夜班".into(),
            notes: Vec::new(),
            image_asset_ids: Vec::new(),
            audio_refs: Vec::new(),
            library_card_id: None,
        }],
        locations: vec![Subject {
            id: "station".into(),
            name: "值班室".into(),
            description: "雨夜".into(),
        }],
        scenes: vec![Scene {
            id: "A".into(),
            title: "停电".into(),
            location_id: "station".into(),
            description: "突然变暗".into(),
        }],
        shots: vec![shot("S01"), shot("S02")],
    }
}

fn shot(id: &str) -> Shot {
    Shot {
        id: id.into(),
        scene_id: "A".into(),
        title: "值班员点灯".into(),
        action: "把灯举到窗边".into(),
        camera: "固定中景".into(),
        duration_frames: 96,
        character_ids: vec!["keeper".into()],
        reference_requirements: vec!["值班室的窗户".into()],
        reference_asset_ids: Vec::new(),
        takes: Vec::new(),
        selected_take_id: None,
        transition_in: None,
        batch_id: None,
        handoff_from_shot_id: None,
        handoff_note: String::new(),
        parent_shot_id: None,
    }
}

fn project(store: &Store) -> Project {
    let project = store.create("夜班".into(), "值班员点灯。".into()).unwrap();
    store
        .apply(&project.id, 0, Change::SetDraft { draft: draft() })
        .unwrap()
}

fn apply(store: &Store, project: &Project, change: Change) -> Project {
    store.apply(&project.id, project.revision, change).unwrap()
}

#[test]
fn invalid_draft_and_stale_editor_leave_project_intact() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let other = directory.store();
    let original = project(&store);

    let mut invalid = original.draft.clone();
    invalid.shots[0].character_ids.push("missing".into());
    assert!(matches!(
        other.apply(
            &original.id,
            original.revision,
            Change::EditDraft { draft: invalid }
        ),
        Err(StoreError::Invalid(message)) if message.contains("S01") && message.contains("missing")
    ));

    let updated = apply(
        &store,
        &original,
        Change::UpdateProject {
            title: "夜班第二稿".into(),
            premise: original.premise.clone(),
        },
    );
    assert!(matches!(
        other.apply(
            &original.id,
            original.revision,
            Change::EditDraft {
                draft: original.draft
            }
        ),
        Err(StoreError::Conflict {
            expected: 1,
            actual: 2
        })
    ));

    let listed = other.list().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].title, updated.title);
    assert_eq!(listed[0].revision, updated.revision);
    assert_eq!(other.load(&updated.id).unwrap().premise, original.premise);
}

#[test]
fn invalid_attachment_does_not_register_uploaded_asset() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let original = project(&store);

    let result = store.apply(
        &original.id,
        original.revision,
        Change::AddAsset {
            asset: Asset {
                id: "window".into(),
                kind: AssetKind::Image,
                name: "窗边的灯".into(),
                filename: "window.jpg".into(),
                content_type: "image/jpeg".into(),
                duration_ms: None,
            },
            attach: Some(Attach::Take {
                shot_id: "S01".into(),
            }),
        },
    );

    assert!(matches!(result, Err(StoreError::Invalid(_))));
    let current = store.load(&original.id).unwrap();
    assert_eq!(current.revision, original.revision);
    assert!(current.assets.is_empty());
    assert!(current.draft.shots[0].takes.is_empty());
}

#[test]
fn primary_reference_preserves_other_order_and_survives_reopen() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let mut current = project(&store);
    for id in ["a", "b", "c", "unattached"] {
        current = apply(
            &store,
            &current,
            Change::AddAsset {
                asset: Asset {
                    id: id.into(),
                    kind: AssetKind::Image,
                    name: format!("{id}.png"),
                    filename: format!("{id}.png"),
                    content_type: "image/png".into(),
                    duration_ms: None,
                },
                attach: (id != "unattached").then(|| Attach::Reference {
                    shot_id: "S01".into(),
                }),
            },
        );
    }
    current = apply(
        &store,
        &current,
        Change::AddAsset {
            asset: Asset {
                id: "sound".into(),
                kind: AssetKind::Audio,
                name: "sound.wav".into(),
                filename: "sound.wav".into(),
                content_type: "audio/wav".into(),
                duration_ms: Some(1000),
            },
            attach: None,
        },
    );
    let choose = |asset| {
        serde_json::from_value(serde_json::json!({
            "type": "set_primary_reference",
            "shot_id": "S01",
            "asset_id": asset
        }))
        .unwrap()
    };
    for (asset, reason) in [("unattached", "未关联"), ("sound", "类型与用途不匹配")] {
        assert!(matches!(
            store.apply(&current.id, current.revision, choose(asset)),
            Err(StoreError::Invalid(message)) if message.contains(reason)
        ));
    }
    let unchanged = store.load(&current.id).unwrap();
    assert_eq!(unchanged.revision, current.revision);
    assert_eq!(
        unchanged.draft.shots[0].reference_asset_ids,
        ["a", "b", "c"]
    );

    current = apply(&store, &current, choose("c"));
    current = apply(&store, &current, choose("c"));
    assert_eq!(current.draft.shots[0].reference_asset_ids, ["c", "a", "b"]);
    let mut draft = current.draft.clone();
    draft.shots.swap(0, 1);
    draft.shots[1].reference_asset_ids.reverse();
    apply(&store, &current, Change::EditDraft { draft });
    let reopened = directory.store().load(&current.id).unwrap();
    assert_eq!(reopened.draft.shots[1].id, "S01");
    assert_eq!(reopened.draft.shots[1].reference_asset_ids, ["c", "a", "b"]);

    let fallback = apply(
        &store,
        &reopened,
        Change::RemoveReference {
            shot_id: "S01".into(),
            asset_id: "c".into(),
        },
    );
    assert_eq!(fallback.draft.shots[1].reference_asset_ids, ["a", "b"]);
}

#[test]
fn cue_keeps_shot_anchor_when_draft_is_reordered_and_retimed() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let original = project(&store);
    let with_cue = apply(
        &store,
        &original,
        Change::AddAsset {
            asset: Asset {
                id: "rain".into(),
                kind: AssetKind::Audio,
                name: "雨声".into(),
                filename: "rain.wav".into(),
                content_type: "audio/wav".into(),
                duration_ms: Some(4_000),
            },
            attach: Some(Attach::Audio {
                shot_id: "S01".into(),
                offset_frames: 12,
            }),
        },
    );

    let mut reordered = with_cue.draft.clone();
    reordered.shots.swap(0, 1);
    reordered.shots[0].duration_frames = 72;
    let reordered = apply(&store, &with_cue, Change::EditDraft { draft: reordered });
    assert_eq!(reordered.draft.shots[1].id, "S01");
    assert_eq!(reordered.audio[0].shot_id, "S01");
    assert_eq!(reordered.audio[0].offset_frames, 12);

    let mut too_short = reordered.draft.clone();
    too_short.shots[1].duration_frames = 12;
    assert!(matches!(
        store.apply(
            &reordered.id,
            reordered.revision,
            Change::EditDraft { draft: too_short }
        ),
        Err(StoreError::Invalid(_))
    ));
    assert_eq!(
        store.load(&reordered.id).unwrap().revision,
        reordered.revision
    );
}

#[test]
fn review_versions_and_comments_survive_draft_edit_and_reopen() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let mut project = project(&store);

    for label in ["draft", "revision"] {
        project = apply(
            &store,
            &project,
            Change::AddAsset {
                asset: Asset {
                    id: label.into(),
                    kind: AssetKind::Video,
                    name: format!("{label}.mp4"),
                    filename: format!("{label}.mp4"),
                    content_type: "video/mp4".into(),
                    duration_ms: Some(4_000),
                },
                attach: Some(Attach::Take {
                    shot_id: "S01".into(),
                }),
            },
        );
    }

    let first_id = project.draft.shots[0].takes[0].id.clone();
    let second_id = project.draft.shots[0].takes[1].id.clone();
    project = apply(
        &store,
        &project,
        Change::AddComment {
            shot_id: "S01".into(),
            take_id: first_id,
            at_ms: 2_250,
            text: "请保留开灯时的停顿".into(),
            region: None,
        },
    );
    project = apply(
        &store,
        &project,
        Change::SetTakeStatus {
            shot_id: "S01".into(),
            take_id: second_id.clone(),
            status: TakeStatus::Approved,
        },
    );
    project = apply(
        &store,
        &project,
        Change::SelectTake {
            shot_id: "S01".into(),
            take_id: second_id.clone(),
        },
    );

    let mut edited = project.draft.clone();
    edited.shots[0].title = "备用灯".into();
    edited.shots[0].takes.clear();
    edited.shots[0].selected_take_id = None;
    apply(&store, &project, Change::EditDraft { draft: edited });
    let reopened = directory.store().load(&project.id).unwrap();
    let shot = &reopened.draft.shots[0];

    assert_eq!(shot.title, "备用灯");
    assert_eq!(shot.selected_take_id.as_deref(), Some(second_id.as_str()));
    assert_eq!(shot.takes[0].comments[0].at_ms, 2_250);
    assert_eq!(shot.takes[1].version, 2);
    assert!(shot.takes[1].comments.is_empty());
}

fn shared_clip_batch() -> GenerationBatch {
    serde_json::from_value(serde_json::json!({
        "id": "batch",
        "title": "共用视频",
        "mode": "shared_clip",
        "segments": [
            {"shot_id": "S01", "from_frame": 24, "to_frame": 48},
            {"shot_id": "S02", "from_frame": 60, "to_frame": 120}
        ]
    }))
    .unwrap()
}

fn shared_clip_ranges() -> Vec<SourceRange> {
    [(24, 48, 1000, 2000), (60, 120, 2500, 5000)]
        .into_iter()
        .map(|(from_frame, to_frame, start_ms, end_ms)| SourceRange {
            batch_id: "batch".into(),
            from_frame,
            to_frame,
            start_ms,
            end_ms,
        })
        .collect()
}

fn attach_video(id: &str, attach: Attach) -> Change {
    Change::AddAsset {
        asset: Asset {
            id: id.into(),
            kind: AssetKind::Video,
            name: format!("{id}.mp4"),
            filename: format!("{id}.mp4"),
            content_type: "video/mp4".into(),
            duration_ms: Some(5000),
        },
        attach: Some(attach),
    }
}

#[test]
fn review_rectangles_persist_and_invalid_regions_do_not_write() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let initial = project(&store);
    let mut current = apply(
        &store,
        &initial,
        attach_video(
            "preview",
            Attach::Take {
                shot_id: "S01".into(),
            },
        ),
    );
    let take_id = current.draft.shots[0].takes[0].id.clone();
    let legacy = serde_json::from_value(serde_json::json!({
        "type": "add_comment",
        "shot_id": "S01",
        "take_id": take_id,
        "at_ms": 0,
        "text": "镜头备注"
    }))
    .unwrap();
    current = apply(&store, &current, legacy);
    let valid = ReviewRegion {
        left: 0,
        top: 2_000,
        right: 10_000,
        bottom: 10_000,
    };
    let comment = |region| Change::AddComment {
        shot_id: "S01".into(),
        take_id: take_id.clone(),
        at_ms: 2_300,
        text: "检查这块画面".into(),
        region: Some(region),
    };
    for (region, reason) in [
        (
            ReviewRegion {
                right: 10_001,
                ..valid
            },
            "超出画面",
        ),
        (ReviewRegion { right: 0, ..valid }, "宽度和高度"),
        (
            ReviewRegion {
                bottom: 1_999,
                ..valid
            },
            "宽度和高度",
        ),
    ] {
        assert!(matches!(
            store.apply(&current.id, current.revision, comment(region)),
            Err(StoreError::Invalid(message)) if message.contains(reason)
        ));
    }
    let unchanged = store.load(&current.id).unwrap();
    assert_eq!(unchanged.revision, current.revision);
    assert_eq!(unchanged.draft.shots[0].takes[0].comments.len(), 1);

    apply(&store, &current, comment(valid));
    let reopened = directory.store().load(&current.id).unwrap();
    let comments = &reopened.draft.shots[0].takes[0].comments;
    assert_eq!(comments.len(), 2);
    assert_eq!(comments[1].at_ms, 2_300);
    assert_eq!(comments[1].region, Some(valid));
    assert!(comments[0].region.is_none());
    assert!(
        serde_json::to_value(&comments[0])
            .unwrap()
            .get("region")
            .is_none()
    );
}

#[test]
fn shared_video_creates_pending_takes_with_immutable_ranges_and_relative_notes() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let mut current = project(&store);
    current = apply(
        &store,
        &current,
        Change::SetGenerationBatches {
            batches: vec![shared_clip_batch()],
        },
    );
    current = apply(
        &store,
        &current,
        attach_video(
            "ordinary",
            Attach::Take {
                shot_id: "S01".into(),
            },
        ),
    );
    current = apply(
        &store,
        &current,
        attach_video(
            "source",
            Attach::SharedClip {
                batch_id: "batch".into(),
                ranges: shared_clip_ranges(),
            },
        ),
    );
    let ordinary = &current.draft.shots[0].takes[0];
    assert!(ordinary.source_range.is_none());
    assert_eq!(ordinary.duration_ms(&current.assets[0]), Some(5000));
    let mut old_take = serde_json::to_value(ordinary).unwrap();
    old_take.as_object_mut().unwrap().remove("source_range");
    let old_take: Take = serde_json::from_value(old_take).unwrap();
    assert_eq!(old_take.duration_ms(&current.assets[0]), Some(5000));
    let first = &current.draft.shots[0].takes[1];
    let second = &current.draft.shots[1].takes[0];
    assert_eq!((first.version, second.version), (2, 1));
    assert_eq!(first.status, TakeStatus::Pending);
    assert_eq!(second.status, TakeStatus::Pending);
    assert_eq!(first.asset_id, "source");
    assert_eq!(second.asset_id, "source");
    assert_eq!(current.assets.len(), 2);
    assert_eq!(first.duration_ms(&current.assets[1]), Some(1000));
    assert_eq!(second.duration_ms(&current.assets[1]), Some(2500));

    let first_id = first.id.clone();
    let comment = |at_ms| Change::AddComment {
        shot_id: "S01".into(),
        take_id: first_id.clone(),
        at_ms,
        text: "注意这段".into(),
        region: None,
    };
    assert!(matches!(
        store.apply(&current.id, current.revision, comment(1000)),
        Err(StoreError::Invalid(message)) if message.contains("共用视频片段")
    ));
    current = apply(&store, &current, comment(999));
    let mut edited = shared_clip_batch();
    edited.segments[0].from_frame = 0;
    current = apply(
        &store,
        &current,
        Change::SetGenerationBatches {
            batches: vec![edited],
        },
    );
    let mut draft = current.draft.clone();
    draft.shots.swap(0, 1);
    current = apply(&store, &current, Change::EditDraft { draft });
    apply(
        &store,
        &current,
        Change::SetGenerationBatches { batches: vec![] },
    );
    let reopened = directory.store().load(&current.id).unwrap();
    let take = &reopened.draft.shots[1].takes[1];
    let range = take.source_range.as_ref().unwrap();
    assert_eq!(
        (
            range.batch_id.as_str(),
            range.from_frame,
            range.to_frame,
            range.start_ms,
            range.end_ms
        ),
        ("batch", 24, 48, 1000, 2000)
    );
    assert_eq!(take.comments[0].at_ms, 999);
    assert!(reopened.draft.shots[0].takes[0].comments.is_empty());
}

#[test]
fn invalid_shared_clip_never_registers_asset_or_partial_takes() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let initial = project(&store);
    let mut chain = shared_clip_batch();
    chain.id = "chain".into();
    chain.mode = GenerationMode::FrameChain;
    let current = apply(
        &store,
        &initial,
        Change::SetGenerationBatches {
            batches: vec![shared_clip_batch(), chain],
        },
    );
    let mut overlap = shared_clip_ranges();
    overlap[1].start_ms = 1999;
    let mut out_of_bounds = shared_clip_ranges();
    out_of_bounds[1].end_ms = 5001;
    let mut mismatched = shared_clip_ranges();
    mismatched[1].from_frame = 61;
    let mut wrong_batch = shared_clip_ranges();
    wrong_batch[1].batch_id = "other".into();

    for (batch, ranges) in [
        ("missing", shared_clip_ranges()),
        ("chain", shared_clip_ranges()),
        ("batch", vec![]),
        ("batch", overlap),
        ("batch", out_of_bounds),
        ("batch", mismatched),
        ("batch", wrong_batch),
    ] {
        assert!(matches!(
            store.apply(
                &current.id,
                current.revision,
                attach_video(
                    "rejected",
                    Attach::SharedClip {
                        batch_id: batch.into(),
                        ranges
                    }
                )
            ),
            Err(StoreError::Invalid(_))
        ));
    }
    let reopened = store.load(&current.id).unwrap();
    assert_eq!(reopened.revision, current.revision);
    assert!(reopened.assets.is_empty());
    assert!(
        reopened
            .draft
            .shots
            .iter()
            .all(|shot| shot.takes.is_empty())
    );
}

#[test]
fn old_projects_default_to_no_generation_batches_or_custom_tracks() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let initial = project(&store);
    let mut old_document = serde_json::to_value(&initial).unwrap();
    let fields = old_document.as_object_mut().unwrap();
    fields.remove("generation_batches");
    fields.remove("custom_tracks");
    store
        .connection(&initial.id)
        .unwrap()
        .execute(
            "UPDATE project SET document = ?1 WHERE singleton = 1",
            [old_document.to_string()],
        )
        .unwrap();

    let loaded = store.load(&initial.id).unwrap();
    assert!(loaded.generation_batches.is_empty());
    assert!(loaded.custom_tracks.is_empty());
    assert_eq!(loaded.revision, initial.revision);
}

#[test]
fn custom_tracks_remain_project_local_and_survive_reopen_and_shot_removal() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let initial = project(&store);
    let independent = project(&store);
    let change = serde_json::from_value(serde_json::json!({
        "type": "set_custom_tracks",
        "tracks": [
            {
                "id": "lighting",
                "title": " 灯光核对 ",
                "entries": [{"shot_id": "S01", "label": " 开灯 "}]
            },
            {"id": "lighting2", "title": "灯光核对", "entries": []}
        ]
    }))
    .unwrap();
    let saved = apply(&store, &initial, change);
    let reopened = directory.store().load(&saved.id).unwrap();
    assert_eq!(reopened.custom_tracks[0].title, "灯光核对");
    assert_eq!(reopened.custom_tracks[0].entries[0].label, "开灯");
    assert_eq!(reopened.custom_tracks[0].entries[0].id, "S01");
    assert!(reopened.custom_tracks[0].entries[0].offset_frames.is_none());
    assert!(reopened.custom_tracks[1].entries.is_empty());
    assert!(
        store
            .load(&independent.id)
            .unwrap()
            .custom_tracks
            .is_empty()
    );

    let mut draft = reopened.draft.clone();
    draft.shots.retain(|shot| shot.id != "S01");
    let updated = apply(&store, &reopened, Change::EditDraft { draft });
    assert_eq!(updated.custom_tracks[0].id, "lighting");
    assert!(updated.custom_tracks[0].entries.is_empty());
    assert_eq!(updated.custom_tracks[1].id, "lighting2");
}

#[test]
fn invalid_custom_tracks_do_not_replace_saved_tracks() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let initial = project(&store);
    let saved = apply(
        &store,
        &initial,
        Change::SetCustomTracks {
            tracks: vec![CustomTrack {
                id: "lighting".into(),
                title: "灯光".into(),
                modules: vec![TrackModule::Image, TrackModule::Text],
                hook_target_track_id: None,
                entries: Vec::new(),
            }],
        },
    );
    let invalid_tracks = [
        (
            serde_json::json!([{"id": "missing", "title": "缺失关联", "entries": [{"shot_id": "unknown"}]}]),
            "不存在",
        ),
        (
            serde_json::json!([{"id": "repeat", "title": "重复关联", "entries": [{"shot_id": "S01"}, {"shot_id": "S01"}]}]),
            "ID S01 重复",
        ),
        (
            serde_json::json!([{"id": "same", "title": "轨道一"}, {"id": "same", "title": "轨道二"}]),
            "ID same 重复",
        ),
        (
            serde_json::json!([{"id": "no-title", "title": "  "}]),
            "名称不能为空",
        ),
    ];
    for (tracks, reason) in invalid_tracks {
        let change = serde_json::from_value(serde_json::json!({
            "type": "set_custom_tracks",
            "tracks": tracks
        }))
        .unwrap();
        assert!(matches!(
            store.apply(&saved.id, saved.revision, change),
            Err(StoreError::Invalid(message)) if message.contains(reason)
        ));
    }

    let reopened = store.load(&saved.id).unwrap();
    assert_eq!(reopened.revision, saved.revision);
    assert_eq!(reopened.custom_tracks[0].id, "lighting");
}

#[test]
fn custom_track_supports_multiple_frame_points_and_protects_their_offsets() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let initial = project(&store);
    let change = serde_json::from_value(serde_json::json!({
        "type": "set_custom_tracks",
        "tracks": [{"id": "lighting", "title": "灯光", "entries": [
            {"id": "range", "shot_id": "S01", "offset_frames": null},
            {"id": "head", "shot_id": "S01", "offset_frames": 0},
            {"id": "tail", "shot_id": "S01", "offset_frames": 95}
        ]}]
    }))
    .unwrap();
    let saved = apply(&store, &initial, change);
    let mut draft = saved.draft.clone();
    draft.shots.swap(0, 1);
    let reordered = apply(&store, &saved, Change::EditDraft { draft });
    let entries = &reordered.custom_tracks[0].entries;
    assert_eq!(entries.len(), 3);
    assert_eq!(entries[2].id, "tail");
    assert_eq!(entries[2].shot_id, "S01");
    assert_eq!(entries[2].offset_frames, Some(95));

    let mut shortened = reordered.draft.clone();
    shortened.shots[1].duration_frames = 95;
    assert!(matches!(
        store.apply(
            &reordered.id,
            reordered.revision,
            Change::EditDraft { draft: shortened }
        ),
        Err(StoreError::Invalid(message)) if message.contains("S01") && message.contains("tail")
    ));
    assert_eq!(
        store.load(&reordered.id).unwrap().revision,
        reordered.revision
    );
}

#[test]
fn attaching_custom_track_image_upserts_marker_and_rolls_back_bad_targets() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let initial = project(&store);
    let mut current = apply(
        &store,
        &initial,
        Change::SetCustomTracks {
            tracks: vec![CustomTrack {
                id: "lighting".into(),
                title: "灯光".into(),
                modules: vec![TrackModule::Image, TrackModule::Text],
                hook_target_track_id: None,
                entries: Vec::new(),
            }],
        },
    );
    let attach = |asset_id: &str, track_id: &str, offset_frames: u32| Change::AddAsset {
        asset: Asset {
            id: asset_id.into(),
            kind: AssetKind::Image,
            name: format!("{asset_id}.png"),
            filename: format!("{asset_id}.png"),
            content_type: "image/png".into(),
            duration_ms: None,
        },
        attach: Some(Attach::CustomTrackImage {
            track_id: track_id.into(),
            entry: CustomTrackEntry {
                id: "marker".into(),
                shot_id: "S01".into(),
                end_shot_id: None,
                label: " 点灯 ".into(),
                offset_frames: Some(offset_frames),
                image_asset_id: Some("request-supplied-id".into()),
                image_asset_ids: Vec::new(),
                audio_asset_ids: Vec::new(),
                video_asset_ids: Vec::new(),
                character_ids: Vec::new(),
                notes: Vec::new(),
            },
        }),
    };

    for (track, offset) in [("missing", 5), ("lighting", 96)] {
        assert!(matches!(
            store.apply(&current.id, current.revision, attach("bad", track, offset)),
            Err(StoreError::Invalid(_))
        ));
    }
    assert!(store.load(&current.id).unwrap().assets.is_empty());

    current = apply(&store, &current, attach("older", "lighting", 5));
    current = apply(&store, &current, attach("newer", "lighting", 6));
    let entries = &current.custom_tracks[0].entries;
    assert_eq!(current.assets.len(), 2);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].id, "marker");
    assert_eq!(entries[0].label, "点灯");
    assert_eq!(entries[0].offset_frames, Some(6));
    assert_eq!(entries[0].image_asset_id.as_deref(), Some("newer"));
}

#[test]
fn generation_order_and_shared_clip_windows_survive_draft_edits() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let mut current = project(&store);
    let mut draft = current.draft.clone();
    draft.shots.push(shot("S03"));
    current = apply(&store, &current, Change::EditDraft { draft });
    current = apply(
        &store,
        &current,
        Change::AddAsset {
            asset: Asset {
                id: "anchor".into(),
                kind: AssetKind::Image,
                name: "接力参考图".into(),
                filename: "anchor.png".into(),
                content_type: "image/png".into(),
                duration_ms: None,
            },
            attach: None,
        },
    );

    let change = serde_json::from_value(serde_json::json!({
        "type": "set_generation_batches",
        "batches": [
            {
                "id": "chain",
                "title": "首尾帧接力",
                "mode": "frame_chain",
                "segments": [
                    {"shot_id": "S01", "from_frame": 0, "to_frame": 24},
                    {"shot_id": "S03", "from_frame": 0, "to_frame": 48}
                ],
                "handoffs": [{"before": "S01", "after": "S03", "tail_asset_id": "anchor"}]
            },
            {
                "id": "trial",
                "title": "共用生成试验",
                "mode": "shared_clip",
                "trial": true,
                "segments": [
                    {"shot_id": "S01", "from_frame": 0, "to_frame": 24},
                    {"shot_id": "S02", "from_frame": 24, "to_frame": 72}
                ]
            }
        ]
    }))
    .unwrap();
    current = apply(&store, &current, change);
    let mut draft = current.draft.clone();
    draft.shots.swap(0, 1);
    apply(&store, &current, Change::EditDraft { draft });

    let reopened = directory.store().load(&current.id).unwrap();
    let batches = &reopened.generation_batches;
    assert_eq!(reopened.draft.shots[0].id, "S02");
    assert_eq!(batches[0].segments[0].shot_id, "S01");
    assert_eq!(batches[0].segments[1].shot_id, "S03");
    assert!(!batches[0].trial);
    assert_eq!(
        batches[0].handoffs[0].anchor_ids().collect::<Vec<_>>(),
        ["anchor"]
    );
    assert!(batches[1].trial && batches[1].handoffs.is_empty());
    assert_eq!(batches[1].segments[1].from_frame, 24);

    let mut draft = reopened.draft.clone();
    draft.shots.retain(|shot| shot.id != "S03");
    assert!(matches!(
        store.apply(&reopened.id, reopened.revision, Change::EditDraft { draft }),
        Err(StoreError::Invalid(message)) if message.contains("S03") && message.contains("chain")
    ));
}

#[test]
fn generation_batches_reject_invalid_ranges_edges_and_anchors_atomically() {
    let directory = TestDirectory::default();
    let store = directory.store();
    let initial = project(&store);
    let existing = apply(
        &store,
        &initial,
        Change::AddAsset {
            asset: Asset {
                id: "audio".into(),
                kind: AssetKind::Audio,
                name: "声音".into(),
                filename: "anchor.wav".into(),
                content_type: "audio/wav".into(),
                duration_ms: Some(1_000),
            },
            attach: None,
        },
    );
    let common = serde_json::json!({
        "id": "batch",
        "title": "生成批次",
        "mode": "shared_clip",
        "segments": [
            {"shot_id": "S01", "from_frame": 0, "to_frame": 24},
            {"shot_id": "S02", "from_frame": 24, "to_frame": 48}
        ]
    });
    let reject = |batch, reason: &str| {
        let change = serde_json::from_value(serde_json::json!({
            "type": "set_generation_batches",
            "batches": [batch]
        }))
        .unwrap();
        assert!(matches!(
            store.apply(&existing.id, existing.revision, change),
            Err(StoreError::Invalid(message)) if message.contains(reason)
        ));
    };

    let mut overlapping = common.clone();
    overlapping["segments"][1]["from_frame"] = 23.into();
    reject(overlapping, "重叠");

    let mut missing = common.clone();
    missing["segments"][1]["shot_id"] = "unknown".into();
    reject(missing, "unknown");

    let mut duplicate = common.clone();
    duplicate["segments"][1]["shot_id"] = "S01".into();
    reject(duplicate, "重复");

    let mut invalid_edge = common.clone();
    invalid_edge["mode"] = "frame_chain".into();
    invalid_edge["handoffs"] = serde_json::json!([{"before": "S02", "after": "S01"}]);
    reject(invalid_edge, "按生成顺序相邻");

    let mut wrong_anchor = common;
    wrong_anchor["mode"] = "frame_chain".into();
    wrong_anchor["handoffs"] = serde_json::json!([
        {"before": "S01", "after": "S02", "head_asset_id": "audio"}
    ]);
    reject(wrong_anchor, "类型与用途不匹配");

    let after = store.load(&existing.id).unwrap();
    assert_eq!(after.revision, existing.revision);
    assert!(after.generation_batches.is_empty());
}
