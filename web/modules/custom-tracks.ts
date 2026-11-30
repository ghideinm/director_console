import { mediaUrl } from './project.js';
import type { CustomTrack, CustomTrackEntry, Project } from './project.js';
import { escapeHtml } from './view.js';

function entryEditor(project: Project, track: CustomTrack, entry?: CustomTrackEntry, activeShotId?: string): string {
  const trackId = escapeHtml(track.id);
  const entryId = escapeHtml(entry?.id ?? '');
  const selectedId = entry?.shot_id ?? activeShotId;
  const shot = project.draft.shots.find((item) => item.id === selectedId) ?? project.draft.shots[0];
  const pictures = project.assets.filter((asset) => asset.kind === 'image');
  const image = pictures.find((asset) => asset.id === entry?.image_asset_id);
  return `<form class="stack card" data-form="custom-entry" data-track-id="${trackId}" data-entry-id="${entryId}">
    <div class="panel-heading"><h3>${entry ? '编辑标注' : '添加标注'}</h3><button type="button" class="button button-small"
      data-action="timeline-open" data-kind="custom" data-id="${trackId}">返回轨道</button></div>
    <label class="field">镜头<select name="shot_id" required>${project.draft.shots.map((item) =>
      `<option value="${escapeHtml(item.id)}" ${item.id === shot?.id ? 'selected' : ''}>${escapeHtml(item.id)} · ${escapeHtml(item.title)}</option>`).join('')}</select></label>
    <label class="field">镜内帧<input type="number" name="offset_frames" min="0" max="${(shot?.duration_frames ?? 1) - 1}" step="1"
      value="${entry?.offset_frames ?? ''}" placeholder="留空表示整镜"><span class="meta">从镜头起始帧 0 开始计数。</span></label>
    <label class="field">文字标注<textarea name="label" rows="2">${escapeHtml(entry?.label ?? '')}</textarea></label>
    <label class="field">使用项目图片<select name="image_asset_id"><option value="">无配图</option>${pictures.map((asset) =>
      `<option value="${escapeHtml(asset.id)}" ${asset.id === image?.id ? 'selected' : ''}>${escapeHtml(asset.name)}</option>`).join('')}</select></label>
    <label class="field">或选择本地图片<input name="file" type="file" accept="image/jpeg,image/png,image/webp"></label>
    <button type="button" class="button button-small" data-custom-clear-file hidden>清除所选文件</button>
    <div class="custom-entry-preview" ${image ? '' : 'hidden'}>
      <button class="timeline-image-preview" type="button" data-action="timeline-preview-image" data-asset="${escapeHtml(image?.id ?? '')}" aria-label="查看原图">
        <img ${image ? `src="${escapeHtml(mediaUrl(project, image.id))}"` : ''} alt="${escapeHtml(image?.name ?? '')}">
      </button>
    </div>
    <div class="actions">${entry ? `<button type="button" class="button button-quiet" data-action="timeline-entry-delete"
      data-id="${trackId}" data-item-id="${entryId}">移除标注</button>` : ''}
      <button type="submit" class="button button-primary" ${shot ? '' : 'disabled'}>保存标注</button></div>
  </form>`;
}

export function customTrackEditor(project: Project, track?: CustomTrack, entryId?: string, activeShotId?: string): string {
  if (track && entryId !== undefined) {
    return entryEditor(project, track, track.entries.find((item) => item.id === entryId), activeShotId);
  }
  const id = escapeHtml(track?.id ?? '');
  const entries = track?.entries ?? [];
  const actions = track ? `<div class="actions">
    <button type="button" class="button button-primary" data-action="timeline-custom-entry-add" data-id="${id}"
      ${project.draft.shots.length ? '' : 'disabled'}>添加标注</button>
    <button type="button" class="button button-quiet" data-action="timeline-custom-delete" data-id="${id}">删除轨道</button>
  </div>` : '';
  return `<form class="card stack" data-form="custom-track" data-track-id="${id}">
    <label class="field">轨道名称<input name="title" value="${escapeHtml(track?.title ?? '')}" placeholder="例如灯光、道具" required></label>
    <div class="actions"><button type="submit" class="button ${track ? '' : 'button-primary'}">保存轨道</button></div>
  </form>${actions}${track ? `<h3>轨道标注</h3>${entries.length ? `<ul class="timeline-panel-list timeline-track-entries">${entries.map((item) => `<li>
    <button class="button" type="button" data-action="timeline-open" data-kind="custom" data-id="${id}" data-item-id="${escapeHtml(item.id)}" data-shot-id="${escapeHtml(item.shot_id)}">
    ${escapeHtml(item.shot_id)} · ${item.offset_frames == null ? '整镜' : `第 ${item.offset_frames} 帧`}${item.label ? ` · ${escapeHtml(item.label)}` : ''}</button></li>`).join('')}</ul>`
    : '<p class="empty-text">暂无标注</p>'}` : ''}`;
}

export function bindCustomTrackEditor(root: HTMLElement, project: Project): (() => void) | undefined {
  const form = root.querySelector<HTMLFormElement>('form[data-form=custom-entry]');
  if (!form) return;
  const shots = form.querySelector<HTMLSelectElement>('[name=shot_id]')!;
  const point = form.querySelector<HTMLInputElement>('[name=offset_frames]')!;
  const assets = form.querySelector<HTMLSelectElement>('[name=image_asset_id]')!;
  const file = form.querySelector<HTMLInputElement>('[name=file]')!;
  const clear = form.querySelector<HTMLButtonElement>('[data-custom-clear-file]')!;
  const preview = form.querySelector<HTMLElement>('.custom-entry-preview')!;
  const button = preview.querySelector('button')!;
  const image = preview.querySelector('img')!;
  let objectUrl: string | undefined;
  const release = () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
  };

  shots.addEventListener('change', () => {
    const shot = project.draft.shots.find((item) => item.id === shots.value);
    if (shot) point.max = String(shot.duration_frames - 1);
  });
  const show = () => {
    release();
    const selected = file.files?.[0];
    const asset = project.assets.find((item) => item.id === assets.value);
    if (selected) objectUrl = URL.createObjectURL(selected);
    const src = objectUrl ?? (asset ? mediaUrl(project, asset.id) : undefined);
    preview.hidden = !src;
    clear.hidden = !selected;
    button.disabled = !!selected;
    button.dataset.asset = asset?.id ?? '';
    image.alt = selected?.name ?? asset?.name ?? '';
    if (src) image.src = src;
    else image.removeAttribute('src');
  };
  file.addEventListener('change', show);
  assets.addEventListener('change', () => {
    file.value = '';
    show();
  });
  clear.addEventListener('click', () => {
    file.value = '';
    show();
    file.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return release;
}
