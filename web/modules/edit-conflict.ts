import { assetById } from './project.js';
import type { Change, CustomTrack, CustomTrackEntry, Draft, Project, Shot, Take } from './project.js';

function equal(first: unknown, second: unknown): boolean {
  if (first === second) return true;
  if (!first || !second || typeof first !== 'object' || typeof second !== 'object') return false;
  if (Array.isArray(first)) {
    return Array.isArray(second) && first.length === second.length && first.every((value, index) => equal(value, second[index]));
  }
  if (Array.isArray(second)) return false;
  const left = first as Record<string, unknown>;
  const right = second as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && equal(left[key], right[key]));
}

type RecordMerge<T> = (base: T | undefined, local: T | undefined, latest: T | undefined) => T | null | undefined;

function mergeRecord<T>(base: T | undefined, local: T | undefined, latest: T | undefined): T | null | undefined {
  if (equal(local, base)) return latest;
  if (equal(latest, base)) return local;
  if (base !== undefined && equal(local, latest)) return latest;
  return null;
}

function mergeList<T extends { id: string }>(
  base: T[], local: T[], latest: T[], merge: RecordMerge<T> = mergeRecord,
): T[] | null {
  const baseOrder = base.map(({ id }) => id);
  const localOrder = local.map(({ id }) => id);
  const latestOrder = latest.map(({ id }) => id);
  const byBase = new Map(base.map((item) => [item.id, item]));
  const byLocal = new Map(local.map((item) => [item.id, item]));
  const byLatest = new Map(latest.map((item) => [item.id, item]));
  if (byBase.size !== base.length || byLocal.size !== local.length || byLatest.size !== latest.length) return null;

  let order: string[];
  if (equal(localOrder, baseOrder)) order = latestOrder;
  else if (equal(latestOrder, baseOrder) || equal(localOrder, latestOrder)) order = localOrder;
  else if (equal(baseOrder, localOrder.slice(0, base.length)) && equal(baseOrder, latestOrder.slice(0, base.length))) {
    // Independent appends preserve the order already saved and add local records after it.
    order = [...latestOrder, ...localOrder.slice(base.length).filter((id) => !byLatest.has(id))];
  } else return null;

  const records = new Map<string, T>();
  for (const id of new Set([...baseOrder, ...localOrder, ...latestOrder])) {
    const value = merge(byBase.get(id), byLocal.get(id), byLatest.get(id));
    if (value === null) return null;
    if (value !== undefined) records.set(id, value);
  }
  return order.flatMap((id) => records.get(id) ?? []);
}

function authoredShot(shot: Shot | undefined) {
  if (!shot) return undefined;
  const { id, scene_id, title, action, camera, duration_frames, character_ids, reference_requirements } = shot;
  return { id, scene_id, title, action, camera, duration_frames, character_ids, reference_requirements };
}

function findShot(project: Project, id: string): Shot | undefined {
  return project.draft.shots.find((shot) => shot.id === id);
}

export function unchangedShot(base: Project, latest: Project, shotId: string): boolean {
  const before = findShot(base, shotId);
  return base.id === latest.id && !!before && equal(authoredShot(before), authoredShot(findShot(latest, shotId)));
}

export function unchangedBatch(base: Project, latest: Project, batchId: string): boolean {
  const before = base.generation_batches.find((batch) => batch.id === batchId);
  return base.id === latest.id && !!before && equal(before, latest.generation_batches.find((batch) => batch.id === batchId));
}

function mergeShot(base: Shot | undefined, local: Shot | undefined, latest: Shot | undefined): Shot | null | undefined {
  if (!base || !local || !latest) return mergeRecord(base, local, latest);
  const authored = mergeRecord(authoredShot(base), authoredShot(local), authoredShot(latest));
  return authored ? { ...latest, ...authored } : null;
}

function mergeDraft(base: Draft, local: Draft, latest: Draft): Draft | null {
  const outline = mergeRecord(base.outline, local.outline, latest.outline);
  const characters = mergeList(base.characters, local.characters, latest.characters);
  const locations = mergeList(base.locations, local.locations, latest.locations);
  const scenes = mergeList(base.scenes, local.scenes, latest.scenes);
  const shots = mergeList(base.shots, local.shots, latest.shots, mergeShot);
  if (outline == null || !characters || !locations || !scenes || !shots) return null;
  return { outline, characters, locations, scenes, shots };
}

function mergeTrack(base: CustomTrack | undefined, local: CustomTrack | undefined, latest: CustomTrack | undefined) {
  if (!base || !local || !latest) return mergeRecord(base, local, latest);
  const title = mergeRecord(base.title, local.title, latest.title);
  const entries = mergeList(base.entries, local.entries, latest.entries);
  return title == null || !entries ? null : { ...latest, title, entries };
}

export function canRetryMarkerImage(base: Project, latest: Project, trackId: string, entry: CustomTrackEntry): boolean {
  if (latest.revision < base.revision || !unchangedShot(base, latest, entry.shot_id)) return false;
  const duration = findShot(latest, entry.shot_id)!.duration_frames;
  if (entry.offset_frames !== null
    && (!Number.isInteger(entry.offset_frames) || entry.offset_frames < 0 || entry.offset_frames >= duration)) return false;
  const before = base.custom_tracks.find((track) => track.id === trackId);
  const current = latest.custom_tracks.find((track) => track.id === trackId);
  if (!before || !current) return false;
  const oldEntry = before.entries.find((item) => item.id === entry.id);
  const currentEntry = current.entries.find((item) => item.id === entry.id);
  return equal(oldEntry, currentEntry) && (!oldEntry || unchangedShot(base, latest, oldEntry.shot_id));
}

function unchangedAsset(base: Project, latest: Project, id: string): boolean {
  const before = assetById(base, id);
  return !!before && equal(before, assetById(latest, id));
}

function takeIdentity(take: Take | undefined) {
  return take && { id: take.id, asset_id: take.asset_id, version: take.version };
}

function canRemoveShots(base: Project, local: Draft, latest: Project): boolean {
  const localIds = new Set(local.shots.map((shot) => shot.id));
  const latestIds = new Set(latest.draft.shots.map((shot) => shot.id));
  const removing = new Set(base.draft.shots.map((shot) => shot.id).filter((id) => !localIds.has(id) && latestIds.has(id)));
  if (!removing.size) return true;
  // Draft deletion prunes markers, so check this side effect before rebasing it.
  const markers = (project: Project) => project.custom_tracks.flatMap((track) => track.entries
    .filter((entry) => removing.has(entry.shot_id)).map((entry) => ({ trackId: track.id, entry })));
  return equal(markers(base), markers(latest));
}

export function rebaseChange(base: Project, change: Change, latest: Project): Change | null {
  if (base.id !== latest.id || latest.revision < base.revision) return null;
  switch (change.type) {
    case 'update_project': {
      const title = mergeRecord(base.title, change.title, latest.title);
      const premise = mergeRecord(base.premise, change.premise, latest.premise);
      return title == null || premise == null ? null : { ...change, title, premise };
    }
    case 'edit_draft': {
      if (!canRemoveShots(base, change.draft, latest)) return null;
      const draft = mergeDraft(base.draft, change.draft, latest.draft);
      return draft && { ...change, draft };
    }
    case 'set_generation_batches': {
      const batches = mergeList(base.generation_batches, change.batches, latest.generation_batches);
      return batches && { ...change, batches };
    }
    case 'set_custom_tracks': {
      const tracks = mergeList(base.custom_tracks, change.tracks, latest.custom_tracks, mergeTrack);
      return tracks && { ...change, tracks };
    }
    case 'add_reference':
    case 'remove_reference':
    case 'set_primary_reference': {
      if (!unchangedShot(base, latest, change.shot_id) || !unchangedAsset(base, latest, change.asset_id)) return null;
      const previous = findShot(base, change.shot_id)!.reference_asset_ids;
      const updated = findShot(latest, change.shot_id)!.reference_asset_ids;
      const wasAttached = previous.includes(change.asset_id);
      const isAttached = updated.includes(change.asset_id);
      if (wasAttached !== isAttached || isAttached === (change.type === 'add_reference')) return null;
      const samePrimary = previous[0] === updated[0];
      if (change.type === 'set_primary_reference' && !samePrimary) return null;
      if (change.type === 'remove_reference' && !samePrimary
        && (previous[0] === change.asset_id || updated[0] === change.asset_id)) return null;
      return change;
    }
    case 'move_audio':
    case 'remove_audio': {
      const before = base.audio.find(({ id }) => id === change.cue_id);
      const current = latest.audio.find(({ id }) => id === change.cue_id);
      return before && equal(before, current)
        && unchangedShot(base, latest, before.shot_id)
        && unchangedAsset(base, latest, before.asset_id) ? change : null;
    }
    case 'set_take_status':
    case 'select_take':
    case 'add_comment': {
      const before = findShot(base, change.shot_id);
      const current = findShot(latest, change.shot_id);
      const oldTake = before?.takes.find((take) => take.id === change.take_id);
      const currentTake = current?.takes.find((take) => take.id === change.take_id);
      if (!oldTake || !unchangedAsset(base, latest, oldTake.asset_id)) return null;
      if (change.type === 'add_comment') {
        return equal(takeIdentity(oldTake), takeIdentity(currentTake)) ? change : null;
      }
      return equal(oldTake, currentTake) && before?.selected_take_id === current?.selected_take_id ? change : null;
    }
    default:
      return null;
  }
}
