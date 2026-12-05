/** The review page: one batch's source video, its versions, notes and decisions. */

import { Html, html, stagePlaceholder, timecode } from './html.js';
import {
  assetById, batchById, batchReady, batchTone, latestTake, mediaUrl, segmentRanges, selectedTake, shotReferences,
  statusClass, statuses, takeCode,
} from './model.js';
import type { Batch, Project, ReviewRegion, Take } from './model.js';
import { bindReviewFrames, frameAt, frameSeconds, loadFrames } from './review-frames.js';
import { bindReviewRegion, readReviewMark, showReviewRegion } from './review-region.js';

export type ReviewAction =
  | { type: 'set_take_status'; batch_id: string; take_id: string; status: Take['status'] }
  | { type: 'select_take'; batch_id: string; take_id: string | null }
  | { type: 'add_comment'; batch_id: string; take_id: string; at_ms: number; text: string; region?: ReviewRegion };

function sidebar(project: Project, current?: Batch): Html {
  const batched = new Set(project.batches.flatMap((batch) => batch.segments.map((segment) => segment.shot_id)));
  const loose = project.draft.shots.filter((shot) => !batched.has(shot.id));
  return html`<aside class="shot-sidebar"><div class="sidebar-toolbar"><h2>生成批次</h2><span class="shot-count">${project.batches.length} 批</span></div>
    <div class="scene-groups">${project.batches.map((batch) => {
      const take = selectedTake(batch) ?? latestTake(batch);
      return html`<section class="scene-group"><div class="shot-item-wrap"><button class="shot-item" type="button" data-action="review-batch" data-id="${batch.id}" aria-current="${batch.id === current?.id}">
        <span class="shot-code batch-tone-${batchTone(batch.id)}">${batch.id}</span>
        <span class="shot-item-text"><strong>${batch.title}</strong><small class="meta">${batch.segments.map((segment) => segment.shot_id).join(' → ')}${batch.after ? ` · 接 ${batch.after}` : ''}</small></span>
        <span class="shot-status" data-status="${take ? statusClass(take.status) : 'missing'}" title="${take ? `${takeCode(take)} ${statuses[take.status]}` : '尚无视频'}"></span></button></div></section>`;
    })}</div>
    ${loose.length > 0 && html`<p class="sidebar-empty">${loose.length} 个镜头尚未分批：${loose.map((shot) => shot.id).join('、')}</p>`}</aside>`;
}

function versionInfo(batch: Batch, take: Take): Html {
  const selected = selectedTake(batch);
  const latest = latestTake(batch);
  const roles = [selected?.id === take.id ? '选用' : '', latest?.id === take.id ? '最新' : ''].filter(Boolean);
  return html`<div class="heading-detail review-version-info"><span class="pill status-${statusClass(take.status)}">正在看 ${takeCode(take)} · ${statuses[take.status]}${roles.length > 0 && ` · ${roles.join(' · ')}`}</span>
    ${selected && selected.id !== take.id && html`<span class="meta">选用 ${takeCode(selected)}</span>`}
    ${latest && latest.id !== take.id && latest.id !== selected?.id && html`<span class="meta">最新 ${takeCode(latest)} · ${statuses[latest.status]}</span>`}</div>`;
}

/** Shot boundaries inside the source video, in source frames; times come from the video's frame index. */
function segmentStrip(project: Project, batch: Batch): Html {
  const ranges = segmentRanges(project, batch);
  return html`<div class="review-batch-chain" role="group" aria-label="原片中的镜头"><div class="review-chain-steps">${batch.segments.map((segment, index) => {
    const [from, to] = ranges[index]!;
    const shot = project.draft.shots.find((item) => item.id === segment.shot_id);
    return html`${index > 0 && html`<span class="chain-arrow" aria-hidden="true">→</span>`}<button type="button" class="chain-step" data-action="seek-frame" data-frame="${from}"
      data-from="${from}" data-to="${to}" data-shot="${segment.shot_id}" title="${segment.shot_id} · ${shot?.title ?? ''} · 原片第 ${from}–${to - 1} 帧${segment.note ? ` · ${segment.note}` : ''}"
      style="flex-grow:${to - from}">${segment.shot_id}</button>`;
  })}</div></div>`;
}

function inspector(project: Project, batch: Batch, take: Take): Html {
  const latest = latestTake(batch);
  return html`<section class="inspector-section"><h3>视频版本</h3><ul class="take-list">${batch.takes.map((entry) => html`<li>
      <button class="take-button" type="button" data-action="take" data-id="${entry.id}" aria-current="${entry.id === take.id}" title="${assetById(project, entry.asset_id)?.name ?? '素材缺失'}">
        <span class="take-id">${takeCode(entry)}</span><span class="take-name">${assetById(project, entry.asset_id)?.name ?? '素材缺失'}</span>
        <span class="status-${statusClass(entry.status)}">${statuses[entry.status]}${batch.selected_take_id === entry.id && ' · 选用'}${latest?.id === entry.id && ' · 最新'}</span></button></li>`)}</ul></section>
    <section class="inspector-section"><h3>${takeCode(take)} 审查意见</h3><form class="stack" data-form="comment">
      <input type="hidden" name="region_mark">
      <div class="actions"><button type="button" class="button button-small" data-action="draw-review-region" aria-pressed="false" disabled>框选画面</button>
        <button type="button" class="button button-small" data-action="clear-review-region" hidden>清除框选</button></div>
      <p class="meta" data-review-region-status role="status" hidden></p>
      <label class="field">时间点 <output id="review-clock" class="meta">00:00.000</output> <output id="review-shot" class="meta"></output><textarea name="text" rows="3" placeholder="写下这版视频需要调整的地方" required></textarea></label>
      <div class="actions"><button type="submit" class="button">添加意见</button></div></form>
      ${take.comments.length > 0 && html`<ul class="notes">${take.comments.map((comment) => html`<li class="note">
        <button type="button" class="note-time meta" data-action="seek-video" data-ms="${comment.at_ms}" ${comment.region && html`data-review-region="${JSON.stringify(comment.region)}"`}>${timecode(comment.at_ms, true)}</button>${comment.region && html` <span class="meta">画面框选</span>`}<p>${comment.text}</p></li>`)}</ul>`}</section>
    <section class="inspector-section"><h3>审查决定</h3><div class="actions">
      <button type="button" class="button button-small" data-action="take-status" data-status="approved" aria-pressed="${take.status === 'approved'}">通过</button>
      <button type="button" class="button button-small" data-action="take-status" data-status="changes_requested" aria-pressed="${take.status === 'changes_requested'}">返工</button>
      <button type="button" class="button button-primary button-small" data-action="select-take" ${(take.id === batch.selected_take_id || take.status !== 'approved') && 'disabled'}>${take.id === batch.selected_take_id ? '已选用' : '选用此版'}</button></div></section>`;
}

export function reviewView(project: Project, batchId: string | null, takeId: string | null): Html {
  const batch = batchById(project, batchId) ?? project.batches.find((item) => item.takes.length) ?? project.batches[0];
  if (!batch) {
    return html`<div class="workspace">${sidebar(project)}<main class="main-panel"><div class="empty-state"><h2>还没有生成批次</h2><p>Agent 建立批次并导入视频后，可以在这里逐版审查。</p></div></main></div>`;
  }
  const take = batch.takes.find((item) => item.id === takeId) ?? selectedTake(batch) ?? latestTake(batch);
  const asset = take && assetById(project, take.asset_id);
  const upstream = batchById(project, batch.after);
  const poster = batch.segments[0] && shotReferences(project, batch.segments[0].shot_id)[0];
  const main = html`<div class="panel-heading editor-bar"><div class="heading-detail"><span class="shot-code">${batch.id}</span><h1 id="review-batch-title" tabindex="-1">${batch.title}</h1>${take && versionInfo(batch, take)}</div></div>
    ${upstream && html`<p class="meta">接力：首帧取自 ${upstream.id} 的尾帧 · ${batchReady(project, batch) ? '上游已通过' : '等待上游通过'}${batch.head_asset_id ? ' · 已有首帧' : ''}</p>`}
    ${segmentStrip(project, batch)}
    <div class="stage">${take && asset
      ? html`<video id="review-video" controls preload="metadata" tabindex="0" playsinline data-take-id="${take.id}" data-asset="${asset.id}" src="${mediaUrl(project, asset.id)}" ${poster && html`poster="${mediaUrl(project, poster.id)}"`} aria-label="${batch.id} ${takeCode(take)}"></video>
        <div class="review-region-surface" data-review-surface aria-hidden="true" hidden><div class="review-region-box" data-review-box hidden></div></div>`
      : stagePlaceholder('等待视频', 'Agent 用 import_media 把生成的视频导入这个批次后即可审查')}</div>
    ${take && asset && html`<p class="meta review-frame-status" data-review-frame-status>点击画面后用 ← / → 逐帧</p>
      <div class="review-media"><p class="media-filename">${asset.name}</p><p class="meta">时长 ${timecode(asset.duration_ms ?? 0, true)} · 共 ${segmentRanges(project, batch).at(-1)![1]} 帧计划</p></div>`}`;
  return html`<div class="workspace" data-batch="${batch.id}">${sidebar(project, batch)}<main class="main-panel">${main}</main>
    <aside class="inspector" id="inspector" aria-label="审查">${take ? inspector(project, batch, take) : html`<p class="empty-text">尚无视频版本。</p>`}</aside></div>`;
}

export function currentVideo(): HTMLVideoElement | null {
  return document.querySelector<HTMLVideoElement>('#review-video');
}

function nowMs(video: HTMLVideoElement): number {
  // Browser seeks can quantize a millisecond boundary down by one microsecond.
  return Math.max(0, Math.floor(video.currentTime * 1000 + 0.0011));
}

/** Wires the player: clock, current shot, frame stepping and region drawing. Returns a cleanup. */
export function bindReview(notify: (message: string, error: boolean) => void, resumeAt?: number): (() => void) | undefined {
  const video = currentVideo();
  const form = document.querySelector<HTMLFormElement>('form[data-form="comment"]');
  if (!video || !form) return undefined;
  const clock = document.querySelector<HTMLOutputElement>('#review-clock');
  const shot = document.querySelector<HTMLOutputElement>('#review-shot');
  const segments = [...document.querySelectorAll<HTMLButtonElement>('.chain-step[data-from]')];
  let times: number[] | undefined;
  void loadFrames(video.src).then((loaded) => { times = loaded; update(); }).catch(() => undefined);
  const update = () => {
    if (clock) clock.value = timecode(nowMs(video), true);
    if (!times) return;
    const frame = frameAt(times, Math.round(video.currentTime * 1_000_000) + 2);
    const active = segments.find((item) => Number(item.dataset.from) <= frame && frame < Number(item.dataset.to));
    for (const item of segments) item.classList.toggle('is-current', item === active);
    if (shot) shot.value = active ? `· ${active.dataset.shot}` : '';
  };
  video.addEventListener('timeupdate', update);
  video.addEventListener('seeked', update);
  video.addEventListener('error', () => notify('浏览器无法播放这个视频。请试试 H.264 编码的 MP4。', true));
  if (resumeAt) video.addEventListener('loadedmetadata', () => { video.currentTime = resumeAt; }, { once: true });
  const status = document.querySelector<HTMLElement>('[data-review-frame-status]');
  const releaseRegion = bindReviewRegion(video, form, () => nowMs(video));
  const releaseFrames = status ? bindReviewFrames(video, status) : undefined;
  update();
  return () => {
    releaseRegion();
    releaseFrames?.();
  };
}

/** Seeks a video to a source frame using its frame index. */
export async function seekFrame(video: HTMLVideoElement, frame: number): Promise<void> {
  const times = await loadFrames(video.src);
  video.pause();
  video.currentTime = frameSeconds(times, Math.max(0, Math.min(times.length - 1, frame)));
}

export function seekVideo(milliseconds: number, region?: ReviewRegion): void {
  const video = currentVideo();
  if (!video) return;
  video.pause();
  video.currentTime = milliseconds / 1000;
  showReviewRegion(video, milliseconds, region);
}

export function commentAction(batch: Batch, take: Take, text: string, form: HTMLFormElement): ReviewAction {
  const video = currentVideo();
  video?.pause();
  const mark = readReviewMark(form);
  return { type: 'add_comment', batch_id: batch.id, take_id: take.id, at_ms: mark?.atMs ?? (video ? nowMs(video) : 0), text, region: mark?.region };
}
