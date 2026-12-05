---
name: director-console
description: >-
  Manage local storyboard projects, characters, scenes, shots, reference media,
  frame-accurate video reviews, generation batches, and edit-list exports using
  the director-console MCP server. Use whenever creating or editing a film/video
  project, generating a draft from a story premise, importing shot assets,
  handling frame-chain handoffs, or exporting selected takes.
---

# Director Console Workflow Guide

You are interacting with **director-console** through its MCP tools (or CLI).
Users may edit the same project concurrently in the local web console
(`director-console serve`), so strict revision handling and schema rules apply.

## Core Rules

1. **Always carry `expected_revision` and handle conflicts cleanly.**
   - Read the latest state with `get_project` or `get_shot` before making writes.
   - Pass the observed `revision` as `expected_revision` to `apply_change` and
     `import_media`.
   - If a call returns a revision conflict error (`项目已更新`), **never** blind-retry
     with the new revision. Re-read `get_project` / `get_shot`, inspect what the
     user changed in the meantime, merge your intended edits, and then retry.

2. **Generate drafts directly using `get_draft_spec` (no nested CLI).**
   - When asked to generate a storyboard draft from a project's `premise`:
     1. Call `get_project` to read `premise` and `revision` (confirm `draft` is empty).
     2. Call `get_draft_spec` (or read `director://specs/draft`) to obtain the
        exact creative rules and JSON Schema.
     3. Produce a conforming `Draft` JSON object yourself and submit it via
        `apply_change` with `change: { "type": "set_draft", "draft": ... }`.
   - Keep `fps` assumptions at **24 fps** (`duration_frames` must be a positive
     integer).
   - All IDs (`characters`, `locations`, `scenes`, `shots`) must use only ASCII
     letters, digits, `_`, or `-`, and be unique within each entity list.
   - `scene.location_id`, `shot.scene_id`, and `shot.character_ids` must refer
     to real IDs defined in the same draft.

3. **Importing media (`import_media`).**
   - Always use `import_media` instead of `apply_change` with `add_asset`.
   - Supported formats (max 512 MB per file; `ffprobe` required on PATH):
     - `image`: JPG, PNG, WebP (attach to `shot_id` as reference, or to a
       custom track via `custom_track_id` + `custom_entry`).
     - `audio`: WAV, MP3, M4A, OGG (attach to `shot_id` with optional
       `offset_frames`).
     - `video`: MP4, WebM — H.264 / AAC MP4 recommended for browser playback
       (attach to `shot_id` as a reviewable take, or to `generation_batch_id`
       for a `shared_clip` batch).

4. **Generation batches & frame-chain handoffs (`frame_chain` / `shared_clip`).**
   - Call `get_shot` to inspect `generation_batches`, `handoffs`,
     `primary_reference_asset_id`, and absolute local paths in `media`.
   - In `frame_chain` mode, when a handoff (`before` -> `after`) requires
     continuing from the previous shot's selected take:
     - Read the `before` shot with `get_shot` and inspect its `selected_take_id`.
     - If the selected take comes from a `shared_clip` batch (`source_range` is
       present), extract the tail frame at `source_range.to_frame - 1` from the
       shared video asset.
     - Otherwise extract the final frame of the selected take's video asset
       (you can inspect exact frame timestamps with `get_video_frames`).
   - Do not modify `source_range` on existing takes; re-importing onto a
     `shared_clip` batch creates a new take version.

5. **Video review comments & regions.**
   - For a take belonging to a `shared_clip` batch, `Comment.at_ms` is relative
     to the shot segment's start (`source_range.start_ms`), not the beginning of
     the full source video.
   - `ReviewRegion` (`left`, `top`, `right`, `bottom`) uses normalized
     `0..=10000` coordinates with `left < right` and `top < bottom`.
   - Only `approved` takes can be chosen with `select_take`.

6. **Exporting for editing.**
   - Run `check_export` first if you want to verify all selected takes exist on
     disk and are readable.
   - Call `export_edit_package` with `output_path` to write the ZIP containing
     the selected media files and `edit-list.json`.

## Available MCP Tools Summary

- `list_projects` — list project IDs, titles, and current revisions.
- `create_project` — create a project from `title` and `premise`.
- `get_project` — load full project JSON (draft, assets, audio, batches, tracks).
- `get_shot` — load a shot packet with scene/location/character context and local media paths.
- `get_draft_spec` — fetch draft prompt rules and JSON Schema.
- `apply_change` — apply any `Change` mutation (`set_draft`, `edit_draft`, `set_generation_batches`, `set_custom_tracks`, `add_reference`, `set_primary_reference`, `remove_reference`, `add_audio`, `move_audio`, `remove_audio`, `set_take_status`, `select_take`, `add_comment`, `update_project`).
- `import_media` — import local image/audio/video into a shot, custom track, or shared-clip batch.
- `get_video_frames` — read presentation timestamps (`times_us`) of a video asset.
- `check_export` — preflight check for edit-list export.
- `export_edit_package` — write the edit-list ZIP archive to a local path.
