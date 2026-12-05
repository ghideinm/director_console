import { assetById, batchToneIndex, latestTake, mediaUrl, referenceImage, reviewOwnerShot, selectedTake, shotApprovedTake, shotHandoffInfo, takeDurationMs } from './project.js';
import type { Asset, Change, Project, ReviewRegion, Shot, Take } from './project.js';
import { bindReviewFrames } from './review-frames.js';
import { bindReviewRegion, readReviewMark, showReviewRegion } from './review-region.js';
import { escapeHtml, noShots, stagePlaceholder, statusClass, statuses, takeCode, timecode, videoTiming } from './view.js';

export const reviewFrameStatus = '<p class="meta review-frame-status" data-review-frame-status>点击画面后用 ← / → 逐帧</p>';

export function videoPlayer(item: Project, shot: Shot, take: Take, asset: Asset, art?: Asset, id = 'review-video'): string {
  const range = take.source_range;
  const behavior = range ? `preload="auto" data-range-start-ms="${range.start_ms}" data-range-end-ms="${range.end_ms}" data-range-from-frame="${range.from_frame}" data-range-to-frame="${range.to_frame}" data-source-hidden`
    : 'controls preload="metadata"';
  const video = `<video id="${escapeHtml(id)}" ${behavior} tabindex="0" playsinline data-asset="${escapeHtml(asset.id)}" data-take-id="${escapeHtml(take.id)}" src="${escapeHtml(mediaUrl(item, asset.id))}" ${art ? `poster="${escapeHtml(mediaUrl(item, art.id))}"` : ''} aria-label="${escapeHtml(shot.title)} ${takeCode(take)}"></video>
    <div class="review-region-surface" data-review-surface aria-hidden="true" hidden><div class="review-region-box" data-review-box hidden></div></div>`;
  if (!range) return video;
  const duration = range.end_ms - range.start_ms;
  return `${video}<div class="review-range-controls" role="group" aria-label="片段播放">
    <button type="button" class="button button-small" data-range-play>播放</button>
    <input type="range" data-range-seek min="0" max="${duration - 1}" value="0" step="1" aria-label="片段内播放位置">
    <span class="meta"><output data-range-clock>00:00.000</output> / ${timecode(duration, true)}</span>
  </div>`;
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
    ${take.source_range ? `<span class="meta">原片 ${escapeHtml(take.source_range.batch_id)} · 源帧 ${take.source_range.from_frame}–${take.source_range.to_frame - 1}</span>` : ''}
  </div>`;
}

export function reviewView(item: Project, shot: Shot | undefined, take: Take | undefined): string {
  if (!shot) return noShots('先创建分镜，再把视频导入对应镜头。');
  const owner = reviewOwnerShot(item, shot);
  const inherited = owner.id !== shot.id;
  const asset = take ? assetById(item, take.asset_id) : undefined;
  const art = referenceImage(item, shot) ?? (inherited ? referenceImage(item, owner) : undefined);
  const timing = take && asset ? videoTiming(owner, item.fps, takeDurationMs(take, asset)) : undefined;
  const handoff = shotHandoffInfo(item, shot);
  const inheritBar = inherited
    ? `<div class="review-inherit-bar" role="region" aria-label="同批次共用视频">
        <span class="inherit-badge">共用原片</span>
        <span>审查视频、状态与意见同步自同批次主镜 <strong>${escapeHtml(owner.id)}</strong> · ${escapeHtml(owner.title)}</span>
        <div class="actions">
          <button type="button" class="button button-small" data-action="shot" data-id="${escapeHtml(owner.id)}">跳转 ${escapeHtml(owner.id)}</button>
        </div>
      </div>`
    : '';
  const chainBar = handoff.batchId || handoff.upstreamId
    ? `<div class="review-batch-chain" role="region" aria-label="批次接力进度">
        ${handoff.batchId ? `<span class="shot-batch-pill batch-tone-${batchToneIndex(handoff.batchId)}">${escapeHtml(handoff.batchId)} 接力链</span>` : '<span class="shot-batch-pill batch-tone-0">首尾帧接力</span>'}
        <div class="review-chain-steps">${(handoff.chain.length ? handoff.chain : [shot]).map((member, idx) => {
          const approved = !!shotApprovedTake(member);
          const current = member.id === shot.id;
          return `${idx > 0 ? '<span class="chain-arrow" aria-hidden="true">→</span>' : ''}<button type="button" class="chain-step${current ? ' is-current' : ''}${approved ? ' is-approved' : ''}" data-action="shot" data-id="${escapeHtml(member.id)}" aria-current="${current}" title="${escapeHtml(`${member.id} · ${member.title}${approved ? '（已通过）' : ''}`)}">${escapeHtml(member.id)}${approved ? ' ✓' : ''}</button>`;
        }).join('')}</div>
        ${handoff.upstreamId ? `<button type="button" class="button button-small${handoff.upstreamApproved ? ' button-primary' : ''}" data-action="extract-handoff-frame" data-shot-id="${escapeHtml(shot.id)}" ${handoff.upstreamApproved ? '' : 'disabled'}>${handoff.upstreamApproved ? `取 ${escapeHtml(handoff.upstreamId)} 尾帧作首帧` : `等 ${escapeHtml(handoff.upstreamId)} 审过`}</button>` : ''}
      </div>`
    : '';
  return `<div class="panel-heading editor-bar"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h1 id="review-shot-title" tabindex="-1">${escapeHtml(shot.title)}</h1>${reviewVersionInfo(owner, take)}</div>
    <button type="button" class="button ${asset ? '' : 'button-primary'}" data-action="upload" data-kind="video">${inherited ? `给父镜 ${escapeHtml(owner.id)} 导入视频` : '导入视频版本'}</button></div>
    ${inheritBar}
    ${chainBar}
    <div class="stage">${take && asset
      ? videoPlayer(item, owner, take, asset, art)
      : stagePlaceholder('等待分镜视频', inherited ? `父镜 ${owner.id} 尚未导入视频` : '导入这一镜的 MP4 或 WebM 开始审查')}</div>
    ${take && asset ? reviewFrameStatus : ''}
    ${asset && timing ? `<div class="review-media"><p class="media-filename">${escapeHtml(asset.name)}</p><p class="meta">${timing.text}${timing.difference ? ` · <strong class="edit-checklist-issue">${timing.difference}</strong>` : ''}</p></div>` : ''}`;
}

export function reviewPanel(item: Project, shot: Shot, take: Take | undefined): string {
  const owner = reviewOwnerShot(item, shot);
  const inherited = owner.id !== shot.id;
  if (!take) return `<section class="inspector-section"><h3>视频版本${inherited ? ` <span class="meta">（继承自 ${escapeHtml(owner.id)}）</span>` : ''}</h3><p class="empty-text">${inherited ? `父镜 ${escapeHtml(owner.id)} 尚未导入视频。` : '导入后可切换版本并添加时间点意见。'}</p></section>`;
  const latest = latestTake(owner);
  const choices = owner.takes.map((entry) => {
    const name = assetById(item, entry.asset_id)?.name ?? '素材缺失';
    return `<li><button class="take-button" type="button" data-action="take" data-id="${escapeHtml(entry.id)}" aria-current="${entry.id === take.id}" title="${escapeHtml(name)}"><span class="take-id">${takeCode(entry)}</span><span class="take-name">${escapeHtml(name)}</span><span class="status-${statusClass(entry.status)}">${statuses[entry.status]}${owner.selected_take_id === entry.id ? ' · 选用' : ''}${latest?.id === entry.id ? ' · 最新' : ''}</span></button></li>`;
  }).join('');
  const notes = take.comments.map((comment) => {
    const time = timecode(comment.at_ms, true);
    const region = comment.region ? ` data-review-region="${escapeHtml(JSON.stringify(comment.region))}" aria-label="定位到 ${time} 的画面框选"` : '';
    return `<li class="note"><button type="button" class="note-time meta" data-action="seek-video" data-ms="${comment.at_ms}"${region}>${time}</button>${comment.region ? ' <span class="meta">画面框选</span>' : ''}<p>${escapeHtml(comment.text)}</p></li>`;
  }).join('');
  return `<section class="inspector-section"><h3>视频版本${inherited ? ` <span class="meta">（继承自 ${escapeHtml(owner.id)}）</span>` : ''}</h3><ul class="take-list">${choices}</ul></section>
    <section class="inspector-section"><h3>${takeCode(take)} 审查意见${inherited ? ` <span class="meta">（同步到 ${escapeHtml(owner.id)}）</span>` : ''}</h3><form class="stack" data-form="comment">
      <input type="hidden" name="region_mark">
      <div class="actions"><button type="button" class="button button-small" data-action="draw-review-region" aria-pressed="false" disabled>框选画面</button>
        <button type="button" class="button button-small" data-action="clear-review-region" hidden>清除框选</button></div>
      <p class="meta" data-review-region-status role="status" hidden></p>
      <label class="field">时间点 <output id="review-clock" class="meta">00:00.000</output><textarea name="text" rows="3" placeholder="写下这版视频需要调整的地方" required></textarea></label>
      <div class="actions"><button type="submit" class="button">添加意见</button></div>
    </form>${notes ? `<ul class="notes">${notes}</ul>` : ''}</section>
    <section class="inspector-section"><h3>审查决定${inherited ? ` <span class="meta">（作用于 ${escapeHtml(owner.id)}）</span>` : ''}</h3><div class="actions">
      <button type="button" class="button button-small" data-action="take-status" data-status="approved" aria-pressed="${take.status === 'approved'}">通过</button>
      <button type="button" class="button button-small" data-action="take-status" data-status="changes_requested" aria-pressed="${take.status === 'changes_requested'}">返工</button>
      <button type="button" class="button button-primary button-small" data-action="select-take" ${take.id === owner.selected_take_id || take.status !== 'approved' ? 'disabled' : ''}>${take.id === owner.selected_take_id ? '已选用' : '选用此版'}</button>
    </div></section>`;
}

export function currentVideo(): HTMLVideoElement | null {
  return document.querySelector('video#timeline-review-video') ?? document.querySelector('#review-video');
}

export function videoPosition(): { take: string | undefined; time: number } {
  const video = currentVideo();
  return { take: video?.dataset.takeId, time: video?.currentTime ?? 0 };
}

function reviewOffsetMs(video: HTMLVideoElement): number {
  const start = Number(video.dataset.rangeStartMs ?? 0);
  const end = video.dataset.rangeEndMs === undefined ? Infinity : Number(video.dataset.rangeEndMs) - start - 1;
  // Browser seeks can quantize a millisecond boundary down by one microsecond.
  return Math.max(0, Math.min(end, Math.floor(video.currentTime * 1000 - start + 0.0011)));
}

function reportClock(video: HTMLVideoElement): number {
  const offset = reviewOffsetMs(video);
  const output = video === currentVideo() ? document.querySelector<HTMLOutputElement>('#review-clock') : null;
  if (output) output.value = timecode(offset, true);
  return offset;
}

function bindRange(video: HTMLVideoElement, remembered: number | undefined, notify: (message: string, error: boolean) => void): void {
  const startMs = Number(video.dataset.rangeStartMs);
  const endMs = Number(video.dataset.rangeEndMs);
  const start = startMs / 1000;
  const end = endMs / 1000;
  const last = (endMs - 1) / 1000;
  const controls = video.parentElement!.querySelector('.review-range-controls')!;
  const play = controls.querySelector<HTMLButtonElement>('[data-range-play]')!;
  const seek = controls.querySelector<HTMLInputElement>('[data-range-seek]')!;
  const clock = controls.querySelector<HTMLOutputElement>('[data-range-clock]')!;
  let wanted: number | undefined = Math.min(last, Math.max(start, remembered ?? start));
  let attemptedDuration: number | undefined;
  let animation = 0;
  let presented = 0;

  function redraw() {
    if (!video.isConnected) return;
    const at = reportClock(video);
    clock.value = timecode(at, true);
    seek.value = String(at);
    play.textContent = video.paused ? '播放' : '暂停';
    video.toggleAttribute('data-source-hidden', video.seeking || video.currentTime < start - 0.0005 || video.currentTime >= end);
  }

  function settle() {
    if (!video.isConnected || video.readyState < HTMLMediaElement.HAVE_METADATA || video.seeking) return;
    if (wanted !== undefined) {
      if (Math.abs(video.currentTime - wanted) < 0.0005) wanted = undefined;
      else if (attemptedDuration !== video.duration) {
        attemptedDuration = video.duration;
        video.currentTime = wanted;
      }
    }
    redraw();
  }

  function setPosition(seconds: number) {
    wanted = Math.max(start, Math.min(last, seconds));
    attemptedDuration = undefined;
    settle();
  }

  function enforceEnd(seconds = video.currentTime) {
    if (seconds >= last && !video.paused) {
      video.pause();
      setPosition(last);
    }
  }

  function tick() {
    if (!video.isConnected) return;
    enforceEnd();
    redraw();
    if (!video.paused) animation = requestAnimationFrame(tick);
  }

  function checkFrame(_: number, frame: VideoFrameCallbackMetadata) {
    if (!video.isConnected || video.paused) return;
    enforceEnd(frame.mediaTime);
    if (!video.paused) presented = video.requestVideoFrameCallback(checkFrame);
  }

  play.addEventListener('click', () => {
    if (!video.paused) video.pause();
    else {
      if (video.ended || video.currentTime >= last) setPosition(start);
      void video.play().catch(() => {
        if (video.isConnected) notify('无法播放这个原片片段。', true);
      });
    }
  });
  seek.addEventListener('input', () => {
    video.pause();
    setPosition((startMs + seek.valueAsNumber) / 1000);
  });
  video.addEventListener('play', () => {
    if (video.currentTime >= last || video.currentTime < start - 0.0005) setPosition(start);
    cancelAnimationFrame(animation);
    animation = requestAnimationFrame(tick);
    if (typeof video.requestVideoFrameCallback === 'function') {
      presented = video.requestVideoFrameCallback(checkFrame);
    }
  });
  video.addEventListener('pause', () => {
    cancelAnimationFrame(animation);
    if (presented) video.cancelVideoFrameCallback(presented);
    redraw();
  });
  video.addEventListener('seeking', () => {
    if (wanted === undefined && video.currentTime < start - 0.0005) {
      wanted = start;
      attemptedDuration = undefined;
    } else if (wanted === undefined && video.currentTime >= end) {
      video.pause();
      wanted = last;
      attemptedDuration = undefined;
    }
    redraw();
  });
  for (const event of ['loadedmetadata', 'durationchange', 'seeked']) video.addEventListener(event, settle);
  video.addEventListener('timeupdate', () => { enforceEnd(); redraw(); });
  settle();
}

export function restoreVideo(position: ReturnType<typeof videoPosition>, notify: (message: string, error: boolean) => void): (() => void) | undefined {
  const active = currentVideo();
  for (const video of document.querySelectorAll<HTMLVideoElement>('video#review-video, video#timeline-review-video')) {
    const remembered = active === video && position.take === video.dataset.takeId ? position.time : undefined;
    if (video.dataset.rangeStartMs !== undefined) bindRange(video, remembered, notify);
    else {
      if (remembered) video.currentTime = remembered;
      video.addEventListener('timeupdate', () => { if (video.isConnected) reportClock(video); });
    }
    video.addEventListener('error', () => {
      if (video === currentVideo()) notify('浏览器无法播放这个视频。请试试 H.264 编码的 MP4。', true);
    });
  }
  const form = document.querySelector<HTMLFormElement>('form[data-form="comment"]');
  const status = document.querySelector<HTMLElement>('[data-review-frame-status]');
  if (active && form) {
    const releaseRegion = bindReviewRegion(active, form, () => reviewOffsetMs(active));
    const releaseFrames = status && bindReviewFrames(active, status);
    return () => { releaseRegion(); releaseFrames?.(); };
  }
}

export function seekVideo(milliseconds: number, region?: ReviewRegion): void {
  const video = currentVideo();
  if (!video) return;
  video.pause();
  video.currentTime = (milliseconds + Number(video.dataset.rangeStartMs ?? 0)) / 1000;
  showReviewRegion(video, milliseconds, region);
}

export function reviewComment(shot: Shot, take: Take, text: string, form: HTMLFormElement): Change {
  const video = currentVideo();
  video?.pause();
  const mark = readReviewMark(form);
  const at = mark?.atMs ?? (video ? reviewOffsetMs(video) : 0);
  return { type: 'add_comment', shot_id: shot.id, take_id: take.id, at_ms: at, text, region: mark?.region };
}
