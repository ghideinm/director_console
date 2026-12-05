/** Project types (generated from the Rust model) and the derived views the console shows. */

import type { Asset } from '../generated/Asset';
import type { Batch } from '../generated/Batch';
import type { Character } from '../generated/Character';
import type { Project } from '../generated/Project';
import type { Shot } from '../generated/Shot';
import type { Take } from '../generated/Take';
import type { TakeStatus } from '../generated/TakeStatus';
import type { Track } from '../generated/Track';
import type { TrackEntry } from '../generated/TrackEntry';

export type { Asset, Batch, Character, Project, Shot, Take, TakeStatus, Track, TrackEntry };
export type { LibraryCard } from '../generated/LibraryCard';
export type { ProjectSummary } from '../generated/ProjectSummary';
export type { ReviewRegion } from '../generated/ReviewRegion';
export type { TransitionKind } from '../generated/TransitionKind';

export interface TimedShot { shot: Shot; index: number; start: number; end: number }

export const statuses: Record<TakeStatus, string> = { pending: '待审', approved: '通过', changes_requested: '返工' };

export function statusClass(status: TakeStatus): string {
  return status === 'changes_requested' ? 'revise' : status;
}

export function takeCode(take: Take): string {
  return `v${String(take.version).padStart(2, '0')}`;
}

export function projectUrl(id: string): string {
  return `/api/projects/${encodeURIComponent(id)}`;
}

export function mediaUrl(project: Project, assetId: string, width?: number): string {
  const base = `${projectUrl(project.id)}/media/${encodeURIComponent(assetId)}`;
  return width ? `${base}?w=${Math.round(width)}` : base;
}

export function libraryMediaUrl(cardId: string, assetId: string): string {
  return `/api/character-cards/${encodeURIComponent(cardId)}/media/${encodeURIComponent(assetId)}`;
}

export function assetById(project: Project, id: string): Asset | undefined {
  return project.assets.find((asset) => asset.id === id);
}

export function assets(project: Project, ids: readonly string[]): Asset[] {
  return ids.map((id) => assetById(project, id)).filter((asset): asset is Asset => !!asset);
}

export function timedShots(project: Project): TimedShot[] {
  let start = 0;
  return project.draft.shots.map((shot, index) => {
    const timing = { shot, index, start, end: start + shot.duration_frames };
    start = timing.end;
    return timing;
  });
}

/** Edit-order positions an entry covers, inclusive. */
export function entrySpan(positions: Map<string, number>, entry: TrackEntry): [number, number] | undefined {
  const start = positions.get(entry.shot_id);
  if (start === undefined) return undefined;
  const end = entry.end_shot_id ? positions.get(entry.end_shot_id) ?? start : start;
  return [Math.min(start, end), Math.max(start, end)];
}

export function entriesCovering(project: Project, shotId: string): { track: Track; entry: TrackEntry }[] {
  const positions = new Map(project.draft.shots.map((shot, index) => [shot.id, index]));
  const target = positions.get(shotId);
  if (target === undefined) return [];
  return project.tracks.flatMap((track) => track.entries
    .filter((entry) => {
      const span = entrySpan(positions, entry);
      return !!span && span[0] <= target && target <= span[1];
    })
    .map((entry) => ({ track, entry })));
}

export function shotCharacters(project: Project, shotId: string): Character[] {
  const ids = new Set(entriesCovering(project, shotId)
    .filter(({ track }) => track.role === 'cast')
    .flatMap(({ entry }) => entry.character_ids));
  return project.draft.characters.filter((character) => ids.has(character.id));
}

/** Reference images of a shot; the first is the primary reference. */
export function shotReferences(project: Project, shotId: string): Asset[] {
  const ids = new Set(entriesCovering(project, shotId)
    .filter(({ track }) => track.role === 'reference')
    .flatMap(({ entry }) => entry.image_asset_ids));
  return assets(project, [...ids]).filter((asset) => asset.kind === 'image');
}

export function characterPortrait(project: Project, character: Character): Asset | undefined {
  return assets(project, character.image_asset_ids).find((asset) => asset.kind === 'image');
}

export function batchById(project: Project, id: string | null | undefined): Batch | undefined {
  return id ? project.batches.find((batch) => batch.id === id) : undefined;
}

export function batchOf(project: Project, shotId: string): Batch | undefined {
  return project.batches.find((batch) => batch.segments.some((segment) => segment.shot_id === shotId));
}

/** Resolved `[from, to)` source frames per segment, mirroring the server. */
export function segmentRanges(project: Project, batch: Batch): [number, number][] {
  let next = 0;
  return batch.segments.map((segment) => {
    const planned = project.draft.shots.find((shot) => shot.id === segment.shot_id)?.duration_frames ?? 1;
    const from = segment.from_frame ?? next;
    const to = segment.to_frame ?? from + planned;
    next = to;
    return [from, to];
  });
}

export function latestTake(batch: Batch): Take | undefined {
  return batch.takes.reduce<Take | undefined>((latest, take) => (!latest || take.version > latest.version ? take : latest), undefined);
}

export function selectedTake(batch: Batch): Take | undefined {
  return batch.takes.find((take) => take.id === batch.selected_take_id);
}

/** The version to show: the requested one, else the selected one, else the newest. */
export function shownTake(batch: Batch, preferred?: string | null): Take | undefined {
  return batch.takes.find((take) => take.id === preferred) ?? selectedTake(batch) ?? latestTake(batch);
}

export function approvedTake(batch: Batch): Take | undefined {
  const selected = selectedTake(batch);
  if (selected?.status === 'approved') return selected;
  return batch.takes.filter((take) => take.status === 'approved').sort((a, b) => b.version - a.version)[0];
}

export function batchReady(project: Project, batch: Batch): boolean {
  const upstream = batchById(project, batch.after);
  return !upstream || !!approvedTake(upstream);
}

export function batchTone(batchId: string): number {
  let hash = 0;
  for (let i = 0; i < batchId.length; i += 1) hash = (hash * 31 + batchId.charCodeAt(i)) >>> 0;
  return hash % 6;
}
