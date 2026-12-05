export type Tab = 'overview' | 'review';
export type AssetKind = 'image' | 'audio' | 'video';
export type TakeStatus = 'pending' | 'approved' | 'changes_requested';

export interface ProjectSummary { id: string; title: string; revision: number }
export interface Entity { id: string; name: string; description: string }
export interface CharacterNote { id: string; title: string; content: string }
export interface CharacterAudioRef { asset_id: string; label: string }
export interface Character extends Entity {
  notes?: CharacterNote[];
  image_asset_ids?: string[];
  audio_refs?: CharacterAudioRef[];
  library_card_id?: string | null;
}
export interface LibraryAudio { asset: Asset; label: string }
export interface LibraryCard {
  id: string;
  name: string;
  description: string;
  notes: CharacterNote[];
  images: Asset[];
  audios: LibraryAudio[];
}
export interface Scene { id: string; title: string; location_id: string; description: string }
export interface ReviewRegion { left: number; top: number; right: number; bottom: number }
interface Comment { id: string; at_ms: number; text: string; region?: ReviewRegion | null }
export interface SourceRange { batch_id: string; from_frame: number; to_frame: number; start_ms: number; end_ms: number }
export interface Take {
  id: string;
  asset_id: string;
  version: number;
  status: TakeStatus;
  comments: Comment[];
  source_range?: SourceRange | null;
}
export type TransitionKind =
  | 'cut'
  | 'frame_chain'
  | 'dissolve'
  | 'fade_black'
  | 'fade_white'
  | 'wipe'
  | 'whip_pan'
  | 'match_cut'
  | 'jump_cut'
  | 'j_cut'
  | 'l_cut';

export interface ShotTransition {
  kind: TransitionKind;
  duration_frames?: number | null;
  note: string;
}

export interface Shot {
  id: string;
  scene_id: string;
  title: string;
  action: string;
  camera: string;
  duration_frames: number;
  character_ids: string[];
  reference_requirements: string[];
  reference_asset_ids: string[];
  takes: Take[];
  selected_take_id: string | null;
  transition_in?: ShotTransition | null;
  batch_id?: string | null;
  handoff_from_shot_id?: string | null;
  handoff_note?: string;
  parent_shot_id?: string | null;
}
export interface Draft { outline: string; characters: Character[]; locations: Entity[]; scenes: Scene[]; shots: Shot[] }
export interface Asset { id: string; kind: AssetKind; name: string; filename: string; duration_ms: number | null }
interface AudioCue { id: string; asset_id: string; shot_id: string; offset_frames: number }
export type TrackModule = 'text' | 'image' | 'audio' | 'video' | 'character' | 'hook';
export const HOOK_TARGET_SHOTS = '__shots__';

export interface CustomTrackEntry {
  id: string;
  shot_id: string;
  end_shot_id?: string | null;
  label: string;
  offset_frames: number | null;
  image_asset_id: string | null;
  image_asset_ids?: string[];
  audio_asset_ids?: string[];
  video_asset_ids?: string[];
  character_ids?: string[];
  notes?: CharacterNote[];
}
export interface CustomTrack {
  id: string;
  title: string;
  modules?: TrackModule[];
  hook_target_track_id?: string | null;
  entries: CustomTrackEntry[];
}
export interface Project extends ProjectSummary { premise: string; fps: number; draft: Draft; assets: Asset[]; audio: AudioCue[]; custom_tracks: CustomTrack[] }
export interface TimedShot { shot: Shot; start: number; end: number }
export interface TimedAudioCue { cue: AudioCue; shot: Shot; asset?: Asset; start: number; end?: number }
interface SceneGroup { scene: Scene; shots: Shot[]; start: number; end: number }
export type Change =
  | { type: 'edit_draft'; draft: Draft }
  | { type: 'set_custom_tracks'; tracks: CustomTrack[] }
  | { type: 'update_project'; title: string; premise: string }
  | { type: 'add_reference'; shot_id: string; asset_id: string }
  | { type: 'remove_reference'; shot_id: string; asset_id: string }
  | { type: 'set_primary_reference'; shot_id: string; asset_id: string }
  | { type: 'move_audio'; cue_id: string; offset_frames: number }
  | { type: 'remove_audio'; cue_id: string }
  | { type: 'set_take_status'; shot_id: string; take_id: string; status: TakeStatus }
  | { type: 'select_take'; shot_id: string; take_id: string }
  | { type: 'remove_take'; shot_id: string; take_id: string }
  | { type: 'set_shot_characters'; shot_id: string; character_ids: string[] }
  | { type: 'set_shot_transition'; shot_id: string; transition: ShotTransition | null }
  | { type: 'set_shot_handoff'; shot_id: string; batch_id: string | null; handoff_from_shot_id: string | null; handoff_note: string }
  | { type: 'set_shot_parent'; shot_id: string; parent_shot_id: string | null }
  | { type: 'add_character_image'; character_id: string; asset_id: string }
  | { type: 'remove_character_image'; character_id: string; asset_id: string }
  | { type: 'set_primary_character_image'; character_id: string; asset_id: string }
  | { type: 'add_character_audio'; character_id: string; asset_id: string; label: string }
  | { type: 'remove_character_audio'; character_id: string; asset_id: string }
  | { type: 'add_comment'; shot_id: string; take_id: string; at_ms: number; text: string; region?: ReviewRegion };

export function projectUrl(id: string): string {
  return `/api/projects/${encodeURIComponent(id)}`;
}

export function mediaUrl(item: Project, assetId: string, width?: number): string {
  const base = `${projectUrl(item.id)}/media/${encodeURIComponent(assetId)}`;
  return width ? `${base}?w=${Math.round(width)}` : base;
}

export function libraryMediaUrl(cardId: string, assetId: string): string {
  return `/api/character-cards/${encodeURIComponent(cardId)}/media/${encodeURIComponent(assetId)}`;
}

export function characterPrimaryImage(item: Project, character: Character): Asset | undefined {
  for (const id of character.image_asset_ids ?? []) {
    const asset = assetById(item, id);
    if (asset?.kind === 'image') return asset;
  }
  return undefined;
}

export function assetById(item: Project, id: string): Asset | undefined {
  return item.assets.find((item) => item.id === id);
}

export function referenceImages(item: Project, shot: Shot): Asset[] {
  return shot.reference_asset_ids.map((id) => assetById(item, id)).filter((asset): asset is Asset => asset?.kind === 'image');
}

export function referenceImage(item: Project, shot: Shot): Asset | undefined {
  return referenceImages(item, shot)[0];
}

export function selectedTake(shot: Shot): Take | undefined {
  return shot.takes.find((item) => item.id === shot.selected_take_id);
}

export function takeDurationMs(take: Take, asset: Asset): number | null {
  const range = take.source_range;
  return range ? range.end_ms - range.start_ms : asset.duration_ms;
}

export function latestTake(shot: Shot): Take | undefined {
  let latest: Take | undefined;
  for (const take of shot.takes) {
    if (!latest || take.version > latest.version) latest = take;
  }
  return latest;
}

export function reviewedTake(shot: Shot, preferred?: string | null): Take | undefined {
  return shot.takes.find((item) => item.id === preferred) ?? selectedTake(shot) ?? latestTake(shot);
}

export function reviewOwnerShot(item: Project, shot: Shot): Shot {
  const bid = shot.batch_id?.trim();
  if (bid && shot.takes.length === 0) {
    const leader = item.draft.shots.find((s) => (s.batch_id?.trim() || null) === bid && s.takes.length > 0);
    if (leader) return leader;
  }
  return shot;
}

export function shotApprovedTake(shot: Shot): Take | undefined {
  const selected = selectedTake(shot);
  if (selected?.status === 'approved') return selected;
  let best: Take | undefined;
  for (const take of shot.takes) {
    if (take.status === 'approved' && (!best || take.version > best.version)) best = take;
  }
  return best;
}

export function batchToneIndex(batchId: string): number {
  let hash = 0;
  for (let i = 0; i < batchId.length; i += 1) hash = (hash * 31 + batchId.charCodeAt(i)) >>> 0;
  return hash % 6;
}

export interface ShotHandoffInfo {
  batchId: string | null;
  upstreamId: string | null;
  upstreamApproved: boolean;
  ready: boolean;
  note: string;
  chain: Shot[];
  indexInChain: number;
}

export function shotHandoffInfo(item: Project, shot: Shot): ShotHandoffInfo {
  const batchId = shot.batch_id?.trim() || null;
  const upstreamId = shot.handoff_from_shot_id?.trim() || null;
  const upstreamShot = upstreamId ? item.draft.shots.find((s) => s.id === upstreamId) : undefined;
  const upstreamApproved = upstreamShot ? !!shotApprovedTake(upstreamShot) : true;
  const ready = !upstreamId || upstreamApproved;
  const chain = batchId ? item.draft.shots.filter((s) => (s.batch_id?.trim() || null) === batchId) : [];
  const indexInChain = chain.findIndex((s) => s.id === shot.id);
  return {
    batchId,
    upstreamId,
    upstreamApproved,
    ready,
    note: shot.handoff_note?.trim() ?? '',
    chain,
    indexInChain,
  };
}

export function projectBatches(item: Project): { id: string; shots: Shot[]; tone: number }[] {
  const map = new Map<string, Shot[]>();
  for (const shot of item.draft?.shots ?? []) {
    const id = shot.batch_id?.trim();
    if (!id) continue;
    const list = map.get(id) ?? [];
    list.push(shot);
    map.set(id, list);
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map(([id, shots]) => ({ id, shots, tone: batchToneIndex(id) }));
}

export interface BatchRailCell {
  lane: number;
  batchId: string;
  tone: number;
  kind: 'single' | 'start' | 'mid' | 'end' | 'pass';
}

export interface BatchRailLayout {
  laneCount: number;
  byShotIndex: Map<number, BatchRailCell[]>;
}

/**
 * Pure algorithmic interval-graph lane allocator for M-batches in strict shot order.
 * Overlapping M-batches are assigned distinct vertical rail lanes; shots spanned by a
 * batch but not belonging to it receive a dashed 'pass' segment on that batch's lane.
 */
export function computeBatchRails(shots: Shot[]): BatchRailLayout {
  const membersByBatch = new Map<string, number[]>();
  shots.forEach((shot, index) => {
    const id = shot.batch_id?.trim();
    if (!id) return;
    const list = membersByBatch.get(id) ?? [];
    list.push(index);
    membersByBatch.set(id, list);
  });

  const spans = [...membersByBatch.entries()].map(([batchId, indices]) => ({
    batchId,
    tone: batchToneIndex(batchId),
    start: indices[0],
    end: indices[indices.length - 1],
    members: new Set(indices),
    lane: 0,
  }));

  // Outer (earlier start, longer span) batches get outer-left lanes so inner batches nest cleanly
  spans.sort((a, b) =>
    (a.start - b.start)
    || ((b.end - b.start) - (a.end - a.start))
    || a.batchId.localeCompare(b.batchId, undefined, { numeric: true, sensitivity: 'base' }),
  );

  const laneEnds: number[] = [];
  for (const span of spans) {
    let assigned = -1;
    for (let l = 0; l < laneEnds.length; l += 1) {
      if (laneEnds[l] < span.start) {
        assigned = l;
        break;
      }
    }
    if (assigned < 0) {
      assigned = laneEnds.length;
      laneEnds.push(span.end);
    } else {
      laneEnds[assigned] = span.end;
    }
    span.lane = assigned;
  }

  const byShotIndex = new Map<number, BatchRailCell[]>();
  for (const span of spans) {
    for (let i = span.start; i <= span.end; i += 1) {
      const isMember = span.members.has(i);
      let kind: BatchRailCell['kind'] = 'pass';
      if (isMember) {
        if (span.start === span.end) kind = 'single';
        else if (i === span.start) kind = 'start';
        else if (i === span.end) kind = 'end';
        else kind = 'mid';
      }
      const list = byShotIndex.get(i) ?? [];
      list.push({ lane: span.lane, batchId: span.batchId, tone: span.tone, kind });
      byShotIndex.set(i, list);
    }
  }

  return { laneCount: laneEnds.length, byShotIndex };
}

export interface HookedEntryGroup {
  track: CustomTrack;
  entries: CustomTrackEntry[];
}

export function hookedEntriesForNode(
  item: Project,
  targetTrackId: string,
  startShotId: string,
  endShotId?: string | null,
): HookedEntryGroup[] {
  const indexById = new Map(item.draft.shots.map((s, i) => [s.id, i]));
  const a0 = indexById.get(startShotId);
  if (a0 === undefined) return [];
  const a1 = endShotId ? (indexById.get(endShotId) ?? a0) : a0;
  const lo = Math.min(a0, a1);
  const hi = Math.max(a0, a1);

  const groups: HookedEntryGroup[] = [];
  for (const track of item.custom_tracks ?? []) {
    if (track.id === targetTrackId) continue;
    const mods = track.modules ?? [];
    if (!mods.includes('hook')) continue;
    const target = track.hook_target_track_id?.trim() || HOOK_TARGET_SHOTS;
    if (target !== targetTrackId) continue;
    const matched = track.entries.filter((entry) => {
      const b0 = indexById.get(entry.shot_id);
      if (b0 === undefined) return false;
      const b1 = entry.end_shot_id ? (indexById.get(entry.end_shot_id) ?? b0) : b0;
      return Math.min(b0, b1) <= hi && Math.max(b0, b1) >= lo;
    });
    if (matched.length) groups.push({ track, entries: matched });
  }
  return groups;
}

export function timedShots(item: Project): TimedShot[] {
  let start = 0;
  return (item.draft?.shots ?? []).map((shot) => {
    const end = start + shot.duration_frames;
    const timing = { shot, start, end };
    start = end;
    return timing;
  });
}

export function timedAudioCues(item: Project, timing = timedShots(item)): TimedAudioCue[] {
  const byShot = new Map(timing.map((part) => [part.shot.id, part]));
  const byAsset = new Map(item.assets.map((asset) => [asset.id, asset]));
  const total = timing.at(-1)?.end ?? 0;
  return item.audio.flatMap((cue) => {
    const part = byShot.get(cue.shot_id);
    if (!part) return [];
    const asset = byAsset.get(cue.asset_id);
    const start = part.start + cue.offset_frames;
    const end = asset?.duration_ms ? Math.min(total, start + asset.duration_ms * item.fps / 1000) : undefined;
    return [{ cue, shot: part.shot, asset, start, end }];
  });
}

export function sceneGroups(item: Project, timing: TimedShot[]): SceneGroup[] {
  const groups: SceneGroup[] = [];
  for (const { shot, start, end } of timing) {
    const tail = groups.at(-1);
    if (tail?.scene.id === shot.scene_id) {
      tail.shots.push(shot);
      tail.end = end;
      continue;
    }
    const scene = item.draft.scenes.find((scene) => scene.id === shot.scene_id);
    if (scene) groups.push({ scene, shots: [shot], start, end });
  }
  return groups;
}
