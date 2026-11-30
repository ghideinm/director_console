import { assetById, latestTake, mediaUrl, referenceImage, selectedTake } from './project.js';
import type { Asset, Change, Project, Shot, Take } from './project.js';
import { escapeHtml, noShots, stagePlaceholder, statusClass, statuses, takeCode, timecode, videoTiming } from './view.js';

export function videoPlayer(item: Project, shot: Shot, take: Take, asset: Asset, art?: Asset, id = 'review-video'): string {
  return `<video id="${escapeHtml(id)}" controls preload="metadata" playsinline data-asset="${escapeHtml(asset.id)}" src="${escapeHtml(mediaUrl(item, asset.id))}" ${art ? `poster="${escapeHtml(mediaUrl(item, art.id))}"` : ''} aria-label="${escapeHtml(shot.title)} ${takeCode(take)}"></video>`;
}

export function reviewVersionInfo(shot: Shot, take?: Take): string {
  if (!take) return '';
  const selected = selectedTake(shot);
  const latest = latestTake(shot);
  const roles = [selected?.id === take.id ? '选用' : '', latest?.id === take.id ? '最新' : ''].filter(Boolean);
  const selectedElsewhere = selected && selected.id !== take.id;
  const latestElsewhere = latest && latest.id !== take.id;
  return `<div class="heading-detail review-version-info">
    <span class="pill status-${statusClass(take.status)}">正在看 ${takeCode(take)} · ${statuses[take.status]}${roles.length ? ` · ${roles.join(' · ')}` : ''}</span>
    ${selectedElsewhere ? `<span class="meta">选用 ${takeCode(selected)}${latest?.id === selected.id ? ' · 最新' : ''}</span>` : ''}
    ${latestElsewhere && latest.id !== selected?.id ? `<span class="meta">最新 ${takeCode(latest)} · ${statuses[latest.status]}</span>` : ''}
  </div>`;
}

export function reviewView(item: Project, shot: Shot | undefined, take: Take | undefined): string {
  if (!shot) return noShots('先创建分镜，再把视频导入对应镜头。');
  const asset = take ? assetById(item, take.asset_id) : undefined;
  const art = referenceImage(item, shot);
  const timing = asset ? videoTiming(shot, item.fps, asset.duration_ms) : undefined;
  return `<div class="panel-heading editor-bar"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h1 id="review-shot-title" tabindex="-1">${escapeHtml(shot.title)}</h1>${reviewVersionInfo(shot, take)}</div>
    <button type="button" class="button ${asset ? '' : 'button-primary'}" data-action="upload" data-kind="video">导入视频版本</button></div>
    <div class="stage">${take && asset
      ? videoPlayer(item, shot, take, asset, art)
      : stagePlaceholder('等待分镜视频', '导入这一镜的 MP4 或 WebM 开始审查')}</div>
    ${asset && timing ? `<div class="review-media"><p class="media-filename">${escapeHtml(asset.name)}</p><p class="meta">${timing.text}${timing.difference ? ` · <strong class="edit-checklist-issue">${timing.difference}</strong>` : ''}</p></div>` : ''}`;
}

export function reviewPanel(item: Project, shot: Shot, take: Take | undefined): string {
  if (!take) return '<section class="inspector-section"><h3>视频版本</h3><p class="empty-text">导入后可切换版本并添加时间点意见。</p></section>';
  const latest = latestTake(shot);
  const choices = shot.takes.map((entry) => {
    const name = assetById(item, entry.asset_id)?.name ?? '素材缺失';
    return `<li><button class="take-button" type="button" data-action="take" data-id="${escapeHtml(entry.id)}" aria-current="${entry.id === take.id}" title="${escapeHtml(name)}"><span class="take-id">${takeCode(entry)}</span><span class="take-name">${escapeHtml(name)}</span><span class="status-${statusClass(entry.status)}">${statuses[entry.status]}${shot.selected_take_id === entry.id ? ' · 选用' : ''}${latest?.id === entry.id ? ' · 最新' : ''}</span></button></li>`;
  }).join('');
  const notes = take.comments.map((comment) => `<li class="note"><button type="button" class="note-time meta" data-action="seek-video" data-ms="${comment.at_ms}">${timecode(comment.at_ms, true)}</button><p>${escapeHtml(comment.text)}</p></li>`).join('');
  return `<section class="inspector-section"><h3>视频版本</h3><ul class="take-list">${choices}</ul></section>
    <section class="inspector-section"><h3>${takeCode(take)} 审查意见</h3><form class="stack" data-form="comment">
      <label class="field">时间点 <output id="review-clock" class="meta">00:00.000</output><textarea name="text" rows="3" placeholder="写下这版视频需要调整的地方" required></textarea></label>
      <div class="actions"><button type="submit" class="button">添加意见</button></div>
    </form>${notes ? `<ul class="notes">${notes}</ul>` : ''}</section>
    <section class="inspector-section"><h3>审查决定</h3><div class="actions">
      <button type="button" class="button button-small" data-action="take-status" data-status="approved" aria-pressed="${take.status === 'approved'}">通过</button>
      <button type="button" class="button button-small" data-action="take-status" data-status="changes_requested" aria-pressed="${take.status === 'changes_requested'}">返工</button>
      <button type="button" class="button button-primary button-small" data-action="select-take" ${take.id === shot.selected_take_id || take.status !== 'approved' ? 'disabled' : ''}>${take.id === shot.selected_take_id ? '已选用' : '选用此版'}</button>
    </div></section>`;
}

export function currentVideo(): HTMLVideoElement | null {
  return document.querySelector('video#timeline-review-video') ?? document.querySelector('#review-video');
}

export function videoPosition(): { asset: string | undefined; time: number } {
  const video = currentVideo();
  return { asset: video?.dataset.asset, time: video?.currentTime ?? 0 };
}

export function restoreVideo(position: ReturnType<typeof videoPosition>, notify: (message: string, error: boolean) => void): void {
  const video = currentVideo();
  if (!video) return;
  if (position.asset === video.dataset.asset && position.time > 0) video.currentTime = position.time;
  video.addEventListener('timeupdate', () => {
    if (!video.isConnected) return;
    const output = document.querySelector<HTMLOutputElement>('#review-clock');
    if (output) output.value = timecode(video.currentTime * 1000, true);
  });
  video.addEventListener('error', () => {
    if (video.isConnected) notify('浏览器无法播放这个视频。请试试 H.264 编码的 MP4。', true);
  });
}

export function seekVideo(milliseconds: number): void {
  const video = currentVideo();
  if (!video) return;
  video.pause();
  video.currentTime = milliseconds / 1000;
}

export function reviewComment(shot: Shot, take: Take, text: string): Change {
  const video = currentVideo();
  video?.pause();
  return { type: 'add_comment', shot_id: shot.id, take_id: take.id, at_ms: Math.floor((video?.currentTime ?? 0) * 1000), text };
}
