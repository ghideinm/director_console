import { assetById, mediaUrl } from './project.js';
import type { Asset, Project, Shot, Take, TakeStatus } from './project.js';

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

export function referencesPanel(item: Project, shot: Shot): string {
  const resources = shot.reference_asset_ids.map((id) => assetById(item, id)).filter((asset): asset is Asset => !!asset);
  return `<section class="inspector-section"><div class="panel-heading"><h3>参考图</h3><button type="button" class="button button-small" data-action="upload" data-kind="image">添加图片</button></div>
    ${shot.reference_requirements.length ? `<div class="info-block"><div class="info-label">所需画面</div><p class="description">${escapeHtml(shot.reference_requirements.join('\n'))}</p></div>` : ''}
    ${resources.length ? `<div class="asset-list">${resources.map((asset) => `<div class="asset-row"><a href="${escapeHtml(mediaUrl(item, asset.id))}" target="_blank" rel="noopener">${escapeHtml(asset.name)}</a><button type="button" class="button button-small" data-action="remove-reference" data-id="${escapeHtml(asset.id)}" aria-label="移除 ${escapeHtml(asset.name)}">移除</button></div>`).join('')}</div>` : '<p class="empty-text">待补参考图</p>'}
  </section>`;
}
