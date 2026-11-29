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
        characters: vec![Subject {
            id: "keeper".into(),
            name: "值班员".into(),
            description: "夜班".into(),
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
