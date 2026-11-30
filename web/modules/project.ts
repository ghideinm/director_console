export type Tab = 'overview' | 'draft' | 'generation' | 'preview' | 'review';
export type AssetKind = 'image' | 'audio' | 'video';
export type TakeStatus = 'pending' | 'approved' | 'changes_requested';

export interface ProjectSummary { id: string; title: string; revision: number }
export interface Entity { id: string; name: string; description: string }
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
}
export interface Draft { outline: string; characters: Entity[]; locations: Entity[]; scenes: Scene[]; shots: Shot[] }
export interface Asset { id: string; kind: AssetKind; name: string; filename: string; duration_ms: number | null }
interface AudioCue { id: string; asset_id: string; shot_id: string; offset_frames: number }
export type GenerationMode = 'shared_clip' | 'frame_chain';
export interface GenerationSegment {
  shot_id: string;
  from_frame: number;
  to_frame: number;
  label: string;
}
export interface GenerationHandoff {
  before: string;
  after: string;
  note: string;
  tail_asset_id: string | null;
  head_asset_id: string | null;
}
export interface GenerationBatch {
  id: string;
  title: string;
  note: string;
  mode: GenerationMode;
  trial: boolean;
  segments: GenerationSegment[];
  handoffs: GenerationHandoff[];
}
export interface CustomTrackEntry {
  id: string;
  shot_id: string;
  label: string;
  offset_frames: number | null;
  image_asset_id: string | null;
}
export interface CustomTrack { id: string; title: string; entries: CustomTrackEntry[] }
export interface Project extends ProjectSummary { premise: string; fps: number; draft: Draft; assets: Asset[]; audio: AudioCue[]; generation_batches: GenerationBatch[]; custom_tracks: CustomTrack[] }
export interface TimedShot { shot: Shot; start: number; end: number }
export interface TimedAudioCue { cue: AudioCue; shot: Shot; asset?: Asset; start: number; end?: number }
interface SceneGroup { scene: Scene; shots: Shot[]; start: number; end: number }
export type Change =
  | { type: 'edit_draft'; draft: Draft }
  | { type: 'set_generation_batches'; batches: GenerationBatch[] }
  | { type: 'set_custom_tracks'; tracks: CustomTrack[] }
  | { type: 'update_project'; title: string; premise: string }
  | { type: 'add_reference'; shot_id: string; asset_id: string }
  | { type: 'remove_reference'; shot_id: string; asset_id: string }
  | { type: 'set_primary_reference'; shot_id: string; asset_id: string }
  | { type: 'move_audio'; cue_id: string; offset_frames: number }
  | { type: 'remove_audio'; cue_id: string }
  | { type: 'set_take_status'; shot_id: string; take_id: string; status: TakeStatus }
  | { type: 'select_take'; shot_id: string; take_id: string }
  | { type: 'add_comment'; shot_id: string; take_id: string; at_ms: number; text: string; region?: ReviewRegion };

export function projectUrl(id: string): string {
  return `/api/projects/${encodeURIComponent(id)}`;
}

export function mediaUrl(item: Project, assetId: string): string {
  return `${projectUrl(item.id)}/media/${encodeURIComponent(assetId)}`;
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
