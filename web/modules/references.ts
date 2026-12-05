import { mediaUrl, referenceImages, shotHandoffInfo } from './project.js';
import type { Asset, Project, Shot } from './project.js';
import { escapeHtml } from './view.js';

export function referencesPanel(item: Project, shot: Shot, editable = true): string {
  const resources = referenceImages(item, shot);
  const handoff = shotHandoffInfo(item, shot);
  const extractBtn = editable && handoff.upstreamId
    ? `<button type="button" class="button button-small${handoff.upstreamApproved ? ' button-primary' : ''}" data-action="extract-handoff-frame" data-shot-id="${escapeHtml(shot.id)}" ${handoff.upstreamApproved ? '' : 'disabled'} title="${escapeHtml(handoff.upstreamApproved ? `从 ${handoff.upstreamId} 已通过视频提取尾帧并设为本镜主参考图` : `需先在视频审查中将上游 ${handoff.upstreamId} 标记为通过`)}">取 ${escapeHtml(handoff.upstreamId)} 尾帧作首帧</button>`
    : '';
  const add = editable ? `<div class="actions">${extractBtn}<button type="button" class="button button-small" data-action="upload" data-kind="image">添加图片</button></div>` : '';
  const requirements = editable && shot.reference_requirements.length
    ? `<div class="info-block"><div class="info-label">所需画面</div><p class="description">${escapeHtml(shot.reference_requirements.join('\n'))}</p></div>` : '';
  const thumbnails = resources.map((asset, index) => {
    const name = escapeHtml(asset.name);
    const id = escapeHtml(asset.id);
    const primary = index === 0
      ? `<span class="reference-primary" data-reference-primary="${id}">主图</span>`
      : editable ? `<button type="button" class="button button-small" data-action="set-primary-reference" data-id="${id}"
        data-shot-id="${escapeHtml(shot.id)}" aria-label="将 ${name} 设为主图">设为主图</button>` : '';
    const remove = editable
      ? `<button type="button" class="button button-small" data-action="remove-reference" data-id="${id}" aria-label="移除 ${name}">移除</button>` : '';
    return `<figure class="reference-card"><button type="button" class="reference-thumb" data-action="preview-reference" data-id="${escapeHtml(shot.id)}" data-asset="${id}" aria-label="预览 ${name}">
      <img src="${escapeHtml(mediaUrl(item, asset.id))}" alt="" loading="lazy" decoding="async"></button>
      <figcaption><span class="reference-name" title="${name}">${name}</span>${primary}${remove}</figcaption></figure>`;
  }).join('');
  return `<section class="inspector-section references-panel"><div class="panel-heading"><h3>参考图</h3>${add}</div>
    ${resources.length ? `<div class="reference-gallery">${thumbnails}</div>` : '<p class="empty-text">待补参考图</p>'}${requirements}</section>`;
}

const dialog = document.querySelector<HTMLDialogElement>('#reference-preview')!;
const image = dialog.querySelector<HTMLImageElement>('#reference-preview-image')!;
const name = dialog.querySelector<HTMLElement>('#reference-preview-name')!;
const position = dialog.querySelector<HTMLOutputElement>('#reference-preview-position')!;
const original = dialog.querySelector<HTMLAnchorElement>('#reference-preview-original')!;
const error = dialog.querySelector<HTMLElement>('#reference-preview-error')!;
const previous = dialog.querySelector<HTMLButtonElement>('[data-action=reference-preview-prev]')!;
const next = dialog.querySelector<HTMLButtonElement>('[data-action=reference-preview-next]')!;
let gallery: { name: string; url: string }[] = [];
let index = 0;

function showImage(): void {
  const entry = gallery[index];
  name.textContent = entry.name;
  position.value = `${index + 1} / ${gallery.length}`;
  image.alt = entry.name;
  image.src = entry.url;
  image.hidden = false;
  error.hidden = true;
  original.href = entry.url;
  previous.disabled = index === 0;
  next.disabled = index === gallery.length - 1;
}

function moveImage(direction: number): void {
  const candidate = index + direction;
  if (candidate < 0 || candidate >= gallery.length) return;
  index = candidate;
  showImage();
}

export function openReferencePreview(item: Project, shot: Shot, assetId: string): void {
  openImagePreview(item, referenceImages(item, shot), assetId);
}

export function openImagePreview(item: Project, resources: Asset[], assetId: string): void {
  const selected = resources.findIndex((asset) => asset.id === assetId);
  if (selected < 0) return;
  gallery = resources.map((asset) => ({ name: asset.name, url: mediaUrl(item, asset.id) }));
  index = selected;
  showImage();
  if (!dialog.open) dialog.showModal();
}

dialog.querySelector('#reference-preview-close')!.addEventListener('click', () => dialog.close());
previous.addEventListener('click', () => moveImage(-1));
next.addEventListener('click', () => moveImage(1));
dialog.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  event.stopPropagation();
  moveImage(event.key === 'ArrowLeft' ? -1 : 1);
});
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  image.removeAttribute('src');
  gallery = [];
});
image.addEventListener('error', () => {
  if (!dialog.open) return;
  image.hidden = true;
  error.hidden = false;
});
