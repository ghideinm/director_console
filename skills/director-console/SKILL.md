---
name: director-console
description: >-
  Manage local storyboard projects, characters, scenes, shots, tracks, reference
  media, frame-accurate batch video reviews, frame-chain handoffs, and edit-list
  exports using the director-console MCP server. Use whenever creating or editing
  a film/video project, generating a draft from a story premise, importing batch
  videos or track assets, extracting batch head frames, or exporting edit packages.
---

# Director Console Workflow Guide (v2)

You are interacting with **director-console** through its MCP tools — the sole write
entry point for project structure, tracks, batches, assets, and character cards.
Users inspect the project and review batch videos in the local web viewer
(`director-console serve`), which auto-refreshes when revisions change.

## Core Rules

1. **Always carry `expected_revision` and handle conflicts cleanly.**
   - Read the latest state with `get_project` or `get_shot` before making writes.
   - Pass the observed `revision` as `expected_revision` to `apply_changes`,
     `import_media`, `extract_batch_head`, `import_character_card`, and `publish_character`.
   - If a call returns a revision conflict error (`项目已更新`), **never** blind-retry.
     Re-read `get_project`, inspect what changed (e.g. a review comment or status update),
     merge your edits, and retry.

2. **Batches are the generation & review unit; tracks hold all timeline annotations.**
   - A `Batch` contains ordered `segments` (`shot_id`, optional `from_frame`/`to_frame`, `note`)
     that do not have to be contiguous in the final edit.
   - Batch-to-batch handoffs use `batch.after = "<upstream_batch_id>"`. Check `ready_batch_ids`
     from `get_project` to see which batches have approved upstreams ready for `extract_batch_head`.
   - Standalone shots use a 1-segment batch.
   - All reference images, cast assignments, audio, story/scene notes, and custom annotations live
     in `tracks` (`role`: `story | scenes | cast | reference | free`; `show_in_shot_detail: true`
     displays matching track entries directly inside shot details).

3. **Generate drafts directly using `get_draft_spec`.**
   - Call `get_project` to read `premise` and `revision`, then `get_draft_spec` for rules and schema.
   - Submit the conforming `Draft` via `apply_changes` with `[{ "type": "set_draft", "draft": ... }]`.
   - Keep `fps` at **24 fps** (`duration_frames` positive integer) and ASCII IDs (`[A-Za-z0-9_-]`).

4. **Importing media (`import_media`).**
   - Supported formats (max 512 MB; `ffmpeg` & `ffprobe` required on PATH):
     - `image`: JPG, PNG, WebP (attach to `batch_head`, `track_entry`, or `character_image`).
     - `audio`: WAV, MP3, M4A, OGG (attach to `track_entry` or `character_audio`).
     - `video`: MP4, WebM — H.264/AV1 + AAC MP4 recommended (attach to `batch_take` or `track_entry`).
   - Attaching a video to `batch_take` creates a new version on that batch; segment frame windows
     are resolved automatically from planned durations when `from_frame`/`to_frame` are omitted.

5. **Batch video review & frame-chain handoffs.**
   - Comments (`add_comment`), status (`set_take_status`), and selection (`select_take`) operate
     on `(batch_id, take_id)` over the full source clip.
   - Only `approved` takes can be chosen with `select_take`.
   - Call `extract_batch_head` to extract the exact final frame of the `after` batch's approved
     take and attach it as the downstream batch's `head_asset_id`.

6. **Exporting for editing.**
   - Call `check_export` to verify all selected batch takes exist and segment frames resolve.
   - Call `export_edit_package` with `output_path` to write the edit package ZIP (each selected
     source video included once + `edit-list.json` with exact shot source windows).

## Available MCP Tools Summary

- **Projects & Reads**: `list_projects`, `create_project`, `get_project`, `get_shot`, `get_draft_spec`, `get_video_frames`
- **Atomic Writes**: `apply_changes` (batch/shot/track/scene/character/location upserts, removes, `reorder_shots`, `set_draft`, and review actions)
- **Media & Handoffs**: `import_media`, `extract_batch_head`
- **Export**: `check_export`, `export_edit_package`
- **Shared Character Card Library**: `list_character_cards`, `get_character_card`, `save_character_card`, `delete_character_card`, `add_character_card_media`, `remove_character_card_media`, `import_character_card`, `publish_character`
