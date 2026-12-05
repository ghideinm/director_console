import { HOOK_TARGET_SHOTS } from './project.js';
import type { Project, Shot, Take, TakeStatus } from './project.js';
import { hookedCardsSection } from './custom-tracks.js';

export const statuses: Record<TakeStatus, string> = { pending: '待审', approved: '通过', changes_requested: '返工' };

export function escapeHtml(value: string | number): string {
  const escaped: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value).replace(/[&<>"']/g, (character) => escaped[character]);
}

function inlineMd(escaped: string): string {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

/** Lightweight, XSS-safe Markdown renderer for pruned card notes and Hook previews. */
export function renderMarkdown(source: string): string {
  const text = source.trim();
  if (!text) return '';
  const lines = escapeHtml(text).split(/\r?\n/);
  const out: string[] = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) { closeList(); continue; }
    if (/^---+$/.test(line.trim())) { closeList(); out.push('<hr>'); continue; }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) {
      closeList();
      const level = heading[1]!.length + 2; // h3..h5 inside card
      out.push(`<h${level}>${inlineMd(heading[2]!)}</h${level}>`);
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet) {
      if (!inList) { out.push('<ul>'); inList = true; }
      out.push(`<li>${inlineMd(bullet[1]!)}</li>`);
      continue;
    }
    const quote = /^&gt;\s?(.*)$/.exec(line);
    if (quote) {
      closeList();
      out.push(`<blockquote>${inlineMd(quote[1]!)}</blockquote>`);
      continue;
    }
    closeList();
    out.push(`<p>${inlineMd(line)}</p>`);
  }
  closeList();
  return `<div class="md-body">${out.join('')}</div>`;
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
  return `<section class="inspector-section">${info('场景', location?.name ?? '')}${info('画面动作', shot.action)}${info('机位与镜头运动', shot.camera)}${hookedCardsSection(item, HOOK_TARGET_SHOTS, shot.id)}</section>`;
}
