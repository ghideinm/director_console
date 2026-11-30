import type { Project, Shot, Take, TakeStatus } from './project.js';

export const statuses: Record<TakeStatus, string> = { pending: '待审', approved: '通过', changes_requested: '返工' };

export function escapeHtml(value: string | number): string {
  const escaped: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value).replace(/[&<>"']/g, (character) => escaped[character]);
}

export function timecode(milliseconds: number, precise = false): string {
  const whole = Math.max(0, Math.floor(milliseconds));
  const minutes = String(Math.floor(whole / 60_000)).padStart(2, '0');
  const seconds = String(Math.floor((whole / 1000) % 60)).padStart(2, '0');
  return `${minutes}:${seconds}${precise ? `.${String(whole % 1000).padStart(3, '0')}` : ''}`;
}

export function frameSeconds(frames: number, fps: number): string {
  return (frames / fps).toFixed(2).replace(/\.?0+$/, '');
}

export function videoTiming(shot: Shot, fps: number, actualMs: number | null): { text: string; difference: string } {
  const frameMs = 1000 / fps;
  const plannedMs = shot.duration_frames * frameMs;
  const delta = actualMs === null ? 0 : actualMs - plannedMs;
  // Import records duration to the nearest millisecond.
  const difference = Math.abs(delta) >= frameMs - 1 ? (delta < 0 ? '偏短' : '偏长') : '';
  const actual = actualMs === null ? '未知' : timecode(actualMs, true);
  return { text: `计划 ${timecode(Math.round(plannedMs), true)} · 实际 ${actual}`, difference };
}

export function takeCode(take: Take): string { return `v${String(take.version).padStart(2, '0')}`; }

export function statusClass(status: TakeStatus): string { return status === 'changes_requested' ? 'revise' : status; }

export function stagePlaceholder(title: string, help: string): string {
  return `<div class="stage-placeholder"><span class="stage-icon" aria-hidden="true"></span><strong>${title}</strong><span>${help}</span></div>`;
}

export function noShots(message: string): string {
  return `<div class="empty-state"><h2>还没有分镜</h2><p>${message}</p><button type="button" data-action="tab" data-tab="draft" class="button">返回剧情与分镜</button></div>`;
}

function info(label: string, value: string): string {
  return `<div class="info-block"><div class="info-label">${label}</div><p class="description">${escapeHtml(value || '待补')}</p></div>`;
}

export function shotDetails(item: Project, shot: Shot): string {
  const draft = item.draft;
  const scene = draft.scenes.find((item) => item.id === shot.scene_id);
  const location = draft.locations.find((item) => item.id === scene?.location_id);
  const names = shot.character_ids.map((id) => draft.characters.find((item) => item.id === id)?.name ?? `${id}（缺少设定）`);
  return `<section class="inspector-section">${info('出场人物', names.join('、') || '无')}${info('场景', location?.name ?? '')}${info('画面动作', shot.action)}${info('机位与镜头运动', shot.camera)}</section>`;
}
