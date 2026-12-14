/** The review page: one batch's source video, its versions, notes and decisions. */

import { type Html, html, stagePlaceholder, timecode } from './html.js';
import type { Batch, Project, ReviewRegion, Shot, Take } from './model.js';
import {
  assetById,
  batchById,
  batchOf,
  batchReady,
  batchTone,
  computeBatchRails,
  latestTake,
  mediaUrl,
  segmentRanges,
  selectedTake,
  shotReferences,
  statusClass,
  statuses,
  takeCode,
} from './model.js';
import { shotInfoSection } from './overview.js';
import { bindReviewFrames, frameAt, frameSeconds, loadFrames } from './review-frames.js';
import type { PinController, SegmentRangePayload } from './review-pins.js';
import { bindReviewPins, pinTimeline } from './review-pins.js';
import { bindReviewRegion, readReviewMark, showReviewRegion } from './review-region.js';
import { transitionSpec } from './transitions.js';

export type ReviewAction =
  | { type: 'set_take_status'; batch_id: string; take_id: string; status: Take['status'] }
  | { type: 'select_take'; batch_id: string; take_id: string | null }
  | { type: 'add_comment'; batch_id: string; take_id: string; at_ms: number; text: string; region?: ReviewRegion }
  | { type: 'remove_take'; batch_id: string; take_id: string }
  | { type: 'remove_reference_image'; asset_id: string; shot_id?: string; batch_id?: string }
  | { type: 'toggle_shot_batch'; batch_id: string; shot_id: string }
  | { type: 'set_batch_segments'; batch_id: string; ranges: SegmentRangePayload[] };

function sidebar(project: Project, currentBatch?: Batch, currentShotId?: string | null): Html {
  const allShots = project.draft.shots;
  const indexById = new Map(allShots.map((s, i) => [s.id, i]));
  const rails = computeBatchRails(project);
  const sortedBatches = [...project.batches].sort((a, b) =>
    a.id.localeCompare(b.id, undefined, { numeric: true, sensitivity: 'base' }),
  );
  const activeBatchId = currentBatch?.id ?? null;

  const batchStrip =
    sortedBatches.length > 0 &&
    html`<div class="sidebar-batch-strip" role="group" aria-label="生成批次快速定位">${sortedBatches.map(
      (batch) =>
        html`<button type="button" class="shot-batch-pill batch-tone-${batchTone(batch.id)}${batch.id === activeBatchId ? ' is-active' : ''}" data-action="review-batch" data-id="${batch.id}" title="${batch.id} · ${batch.segments.map((s) => s.shot_id).join(' → ')}">${batch.id} <span class="batch-count">${batch.segments.length}</span></button>`,
    )}</div>`;

  const scenes = project.draft.scenes;
  const shotsByScene = new Map<string, Shot[]>();
  for (const shot of allShots) {
    const list = shotsByScene.get(shot.scene_id) ?? [];
    list.push(shot);
    shotsByScene.set(shot.scene_id, list);
  }

  const groups = scenes.map((scene, sceneIdx) => {
    const sceneShots = shotsByScene.get(scene.id) ?? [];
    if (!sceneShots.length) return '';
    return html`<section class="scene-group"><div class="scene-label"><span class="meta">${String(sceneIdx + 1).padStart(2, '0')}</span><span title="${scene.title}">${scene.title}</span></div><div class="shot-group">${sceneShots.map(
      (shot) => {
        const idx = indexById.get(shot.id) ?? 0;
        const batch = batchOf(project, shot.id);
        const take = batch ? (selectedTake(batch) ?? latestTake(batch)) : undefined;
        const tone = batch ? batchTone(batch.id) : null;
        const cells = rails.byShotIndex.get(idx) ?? [];
        const cellByLane = new Map(cells.map((c) => [c.lane, c]));
        const isSelected = currentShotId ? shot.id === currentShotId : !!batch && batch.id === activeBatchId;

        // Between-shot transition connector card (read-only, shared with Overview)
        let connector: Html | '' = '';
        if (idx > 0) {
          const prevShot = allShots[idx - 1]!;
          const tr = shot.transition_in;
          const spec = transitionSpec(tr?.kind);
          const isCustom = !!tr && tr.kind !== 'cut';
          const durText = tr?.duration_frames ? ` ${tr.duration_frames}帧` : '';
          const prevCells = new Map((rails.byShotIndex.get(idx - 1) ?? []).map((c) => [c.lane, c]));
          const bridge =
            rails.laneCount > 0 &&
            html`<div class="shot-rail-gutter" style="--rail-lanes:${rails.laneCount}" aria-hidden="true">${Array.from(
              { length: rails.laneCount },
              (_, l) => {
                const cur = cellByLane.get(l);
                const prev = prevCells.get(l);
                if (!cur || !prev || cur.batchId !== prev.batchId) return html`<span class="rail-lane"></span>`;
                const kind = cur.kind === 'pass' || prev.kind === 'pass' ? 'pass' : 'mid-line';
                return html`<span class="rail-lane rail-tone-${cur.tone} rail-${kind}${cur.batchId === activeBatchId ? ' is-rail-highlighted' : ''}"></span>`;
              },
            )}</div>`;
          connector = html`<div class="shot-transition-connector">${bridge}<span class="review-transition-card tone-${spec.tone}${isCustom ? ' is-custom' : ''}" title="${prevShot.id} → ${shot.id}：${spec.name}${durText}${tr?.note ? ` · ${tr.note}` : ''}"><span class="transition-glyph tone-${spec.tone}">${spec.badge}</span><span class="review-transition-name">${spec.name}${durText}</span></span></div>`;
        }

        const gutter =
          rails.laneCount > 0 &&
          html`<div class="shot-rail-gutter" style="--rail-lanes:${rails.laneCount}" aria-hidden="true">${Array.from(
            { length: rails.laneCount },
            (_, l) => {
              const cell = cellByLane.get(l);
              if (!cell) return html`<span class="rail-lane"></span>`;
              return html`<span class="rail-lane rail-tone-${cell.tone} rail-${cell.kind}${cell.batchId === activeBatchId ? ' is-rail-highlighted' : ''}" title="${cell.batchId}"></span>`;
            },
          )}</div>`;

        const rowClass = `shot-rail-row ${batch && tone !== null ? `is-mounted batch-side-${tone}` : 'is-standalone'}`;
        const sec = (shot.duration_frames / project.fps).toFixed(2).replace(/\.?0+$/, '');
        const statusTitle = take
          ? `${batch!.id} · ${takeCode(take)} ${statuses[take.status]}`
          : batch
            ? `${batch.id} · 尚无视频`
            : '尚未分批';

        const itemTitle = `${shot.id} · ${shot.title}（Shift+左键并入/移出当前批次）`;

        return html`${connector}<div class="${rowClass}">${gutter}<div class="shot-item-wrap"><button class="shot-item" type="button" data-action="${batch ? 'review-shot' : 'review-loose-shot'}" data-id="${shot.id}" aria-current="${isSelected}" title="${itemTitle}">
        <span class="shot-code">${shot.id}</span>
        <span class="shot-item-text"><strong>${shot.title}</strong><small class="meta">${sec} 秒${batch && tone !== null && html`<span class="shot-inline-batch batch-tone-${tone}">${batch.id}</span>`}</small></span>
        <span class="shot-status" data-status="${take ? statusClass(take.status) : 'missing'}" title="${statusTitle}"></span></button></div></div>`;
      },
    )}</div></section>`;
  });

  return html`<aside class="shot-sidebar"><div class="sidebar-toolbar"><h2>分镜审查</h2><span class="shot-count">${allShots.length} 镜 · ${project.batches.length} 批</span></div>
    ${batchStrip}
    ${allShots.length ? html`<div class="scene-groups">${groups}</div>` : html`<p class="sidebar-empty">等待生成分镜</p>`}</aside>`;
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
  return html`<div class="review-batch-chain" role="group" aria-label="原片中的镜头"><div class="review-chain-steps">${batch.segments.map(
    (segment, index) => {
      const [from, to] = ranges[index]!;
      const shot = project.draft.shots.find((item) => item.id === segment.shot_id);
      return html`${index > 0 && html`<span class="chain-arrow" aria-hidden="true">→</span>`}<button type="button" class="chain-step" data-action="seek-frame" data-frame="${from}"
      data-from="${from}" data-to="${to}" data-shot="${segment.shot_id}" title="${segment.shot_id} · ${shot?.title ?? ''} · 原片第 ${from}–${to - 1} 帧${segment.note ? ` · ${segment.note}` : ''}"
      style="flex-grow:${to - from}">${segment.shot_id}</button>`;
    },
  )}</div></div>`;
}

function inspector(project: Project, batch: Batch, take: Take): Html {
  const latest = latestTake(batch);
  const renderTakeRow = (entry: Take) => html`<li class="take-row">
      <button class="take-button" type="button" data-action="take" data-id="${entry.id}" aria-current="${entry.id === take.id}" title="${assetById(project, entry.asset_id)?.name ?? '素材缺失'}">
        <span class="take-id">${takeCode(entry)}</span><span class="take-name">${assetById(project, entry.asset_id)?.name ?? '素材缺失'}</span>
        <span class="status-${statusClass(entry.status)}">${statuses[entry.status]}${batch.selected_take_id === entry.id && ' · 选用'}${latest?.id === entry.id && ' · 最新'}</span></button>
      <button class="take-delete" type="button" data-action="delete-take" data-batch="${batch.id}" data-id="${entry.id}" data-label="${takeCode(entry)}" title="删除此版本" aria-label="删除 ${takeCode(entry)}">×</button></li>`;
  const activeTakes = batch.takes.filter(
    (entry) => entry.status !== 'changes_requested' || entry.id === batch.selected_take_id,
  );
  const reworkTakes = batch.takes.filter(
    (entry) => entry.status === 'changes_requested' && entry.id !== batch.selected_take_id,
  );
  const reworkOpen = reworkTakes.some((entry) => entry.id === take.id);
  return html`<section class="inspector-section"><h3>视频版本</h3>
      ${activeTakes.length > 0 && html`<ul class="take-list">${activeTakes.map(renderTakeRow)}</ul>`}
      ${reworkTakes.length > 0 && html`<details class="take-rework-group" ${reworkOpen && 'open'}><summary class="take-rework-summary">返工版本（${reworkTakes.length}）</summary><ul class="take-list">${reworkTakes.map(renderTakeRow)}</ul></details>`}</section>
    <section class="inspector-section"><h3>${takeCode(take)} 审查意见</h3><form class="stack" data-form="comment">
      <input type="hidden" name="region_mark">
      <div class="actions"><button type="button" class="button button-small" data-action="draw-review-region" aria-pressed="false" disabled>框选画面</button>
        <button type="button" class="button button-small" data-action="clear-review-region" hidden>清除框选</button></div>
      <p class="meta" data-review-region-status role="status" hidden></p>
      <label class="field">时间点 <output id="review-clock" class="meta">00:00.000</output> <output id="review-shot" class="meta"></output><textarea name="text" rows="3" placeholder="写下这版视频需要调整的地方" required></textarea></label>
      <div class="actions"><button type="submit" class="button">添加意见</button></div></form>
      ${
        take.comments.length > 0 &&
        html`<ul class="notes">${take.comments.map(
          (comment) => html`<li class="note">
        <button type="button" class="note-time meta" data-action="seek-video" data-ms="${comment.at_ms}" ${comment.region && html`data-review-region="${JSON.stringify(comment.region)}"`}>${timecode(comment.at_ms, true)}</button>${comment.region && html` <span class="meta">画面框选</span>`}<p>${comment.text}</p></li>`,
        )}</ul>`
      }</section>
    <section class="inspector-section"><h3>审查决定</h3><div class="actions">
      <button type="button" class="button button-small" data-action="take-status" data-status="approved" aria-pressed="${take.status === 'approved'}">通过</button>
      <button type="button" class="button button-small" data-action="take-status" data-status="changes_requested" aria-pressed="${take.status === 'changes_requested'}">返工</button>
      <button type="button" class="button button-primary button-small" data-action="select-take" ${(take.id === batch.selected_take_id || take.status !== 'approved') && 'disabled'}>${take.id === batch.selected_take_id ? '已选用' : '选用此版'}</button></div></section>`;
}

export function reviewView(
  project: Project,
  batchId: string | null,
  takeId: string | null,
  shotId: string | null = null,
): Html {
  const explicitLoose = !batchId && shotId ? project.draft.shots.find((s) => s.id === shotId) : undefined;
  if (explicitLoose && !batchOf(project, explicitLoose.id)) {
    return html`<div class="workspace">${sidebar(project, undefined, explicitLoose.id)}<main class="main-panel">
      <div class="panel-heading editor-bar"><div class="heading-detail"><span class="shot-code">${explicitLoose.id}</span><h1 tabindex="-1">${explicitLoose.title}</h1></div></div>
      <div class="stage">${stagePlaceholder('尚未归入生成批次', '该镜头目前是独立分镜；由 Agent 通过 MCP 建立批次并导入视频后即可在此审查')}</div>
    </main><aside class="inspector" id="inspector" aria-label="分镜信息">${shotInfoSection(project, explicitLoose)}</aside></div>`;
  }
  const batch = batchById(project, batchId) ?? project.batches.find((item) => item.takes.length) ?? project.batches[0];
  if (!batch) {
    return html`<div class="workspace">${sidebar(project, undefined, shotId)}<main class="main-panel"><div class="empty-state"><h2>还没有生成批次</h2><p>Agent 建立批次并导入视频后，可以在这里逐版审查。</p></div></main></div>`;
  }
  const activeShot =
    (shotId && batch.segments.some((s) => s.shot_id === shotId)
      ? project.draft.shots.find((s) => s.id === shotId)
      : project.draft.shots.find((s) => s.id === batch.segments[0]?.shot_id)) ?? undefined;
  const take = batch.takes.find((item) => item.id === takeId) ?? selectedTake(batch) ?? latestTake(batch);
  const asset = take && assetById(project, take.asset_id);
  const upstream = batchById(project, batch.after);
  const poster = batch.segments[0] && shotReferences(project, batch.segments[0].shot_id)[0];
  const showPins = Boolean(take && asset && batch.segments.length >= 1);
  const main = html`<div class="panel-heading editor-bar"><div class="heading-detail"><span class="shot-code">${batch.id}</span><h1 id="review-batch-title" tabindex="-1">${batch.title}</h1>${take && versionInfo(batch, take)}</div></div>
    ${upstream && html`<p class="meta">接力：首帧取自 ${upstream.id} 的尾帧 · ${batchReady(project, batch) ? '上游已通过' : '等待上游通过'}${batch.head_asset_id ? ' · 已有首帧' : ''}</p>`}
    ${!showPins && segmentStrip(project, batch)}
    <div class="stage">${
      take && asset
        ? html`<video id="review-video" controls preload="metadata" tabindex="0" playsinline data-take-id="${take.id}" data-asset="${asset.id}" src="${mediaUrl(project, asset.id)}" ${poster && html`poster="${mediaUrl(project, poster.id)}"`} aria-label="${batch.id} ${takeCode(take)}"></video>
        <div class="review-region-surface" data-review-surface aria-hidden="true" hidden><div class="review-region-box" data-review-box hidden></div></div>`
        : stagePlaceholder('等待视频', 'Agent 用 import_media 把生成的视频导入这个批次后即可审查')
    }</div>
    ${showPins && pinTimeline(project, batch, asset!.duration_ms ?? 0)}
    ${
      take &&
      asset &&
      html`<div class="review-footer-bar"><p class="meta review-frame-status" data-review-frame-status>点击画面后用 ← / → 逐帧</p>
      <div class="review-media"><span class="media-filename">${asset.name}</span><span class="meta">时长 ${timecode(asset.duration_ms ?? 0, true)} · 共 ${segmentRanges(project, batch).at(-1)![1]} 帧计划</span></div></div>`
    }`;
  return html`<div class="workspace" data-batch="${batch.id}">${sidebar(project, batch, activeShot?.id ?? shotId)}<main class="main-panel">${main}</main>
    <aside class="inspector" id="inspector" aria-label="审查">${take ? inspector(project, batch, take) : html`<p class="empty-text">尚无视频版本。</p>`}${activeShot && shotInfoSection(project, activeShot)}</aside></div>`;
}

export function currentVideo(): HTMLVideoElement | null {
  return document.querySelector<HTMLVideoElement>('#review-video');
}

function nowMs(video: HTMLVideoElement): number {
  // Browser seeks can quantize a millisecond boundary down by one microsecond.
  return Math.max(0, Math.floor(video.currentTime * 1000 + 0.0011));
}

let activePinController: PinController | undefined;

export function currentPinSummary(): string | null {
  return activePinController?.summaryText() ?? null;
}

/** Wires the player: clock, current shot, frame stepping, region drawing, and cut pins. Returns a cleanup. */
export function bindReview(
  project: Project,
  batch: Batch | undefined,
  notify: (message: string, error: boolean) => void,
  onCommitSegments: (batchId: string, ranges: SegmentRangePayload[]) => void,
  resumeAt?: number,
): (() => void) | undefined {
  const video = currentVideo();
  const form = document.querySelector<HTMLFormElement>('form[data-form="comment"]');
  if (!video || !form) return undefined;
  const clock = document.querySelector<HTMLOutputElement>('#review-clock');
  const shot = document.querySelector<HTMLOutputElement>('#review-shot');
  const segments = [...document.querySelectorAll<HTMLButtonElement>('.chain-step[data-from]')];
  let times: number[] | undefined;
  const pins = batch ? bindReviewPins(project, batch, video, onCommitSegments) : undefined;
  activePinController = pins;
  void loadFrames(video.src)
    .then((loaded) => {
      times = loaded;
      pins?.setFrames(loaded);
      update();
    })
    .catch(() => undefined);
  const update = () => {
    if (clock) clock.value = timecode(nowMs(video), true);
    const pinShot = pins?.updatePlayhead();
    if (pinShot !== undefined) {
      if (shot) shot.value = pinShot ? `· ${pinShot}` : '';
      return;
    }
    if (!times) return;
    const frame = frameAt(times, Math.round(video.currentTime * 1_000_000) + 2);
    const active = segments.find((item) => Number(item.dataset.from) <= frame && frame < Number(item.dataset.to));
    for (const item of segments) item.classList.toggle('is-current', item === active);
    if (shot) shot.value = active ? `· ${active.dataset.shot}` : '';
  };
  video.addEventListener('timeupdate', update);
  video.addEventListener('seeked', update);
  video.addEventListener('loadedmetadata', update);
  video.addEventListener('error', () => notify('浏览器无法播放这个视频。请试试 H.264 编码的 MP4。', true));
  if (resumeAt)
    video.addEventListener(
      'loadedmetadata',
      () => {
        video.currentTime = resumeAt;
      },
      { once: true },
    );
  const status = document.querySelector<HTMLElement>('[data-review-frame-status]');
  const releaseRegion = bindReviewRegion(video, form, () => nowMs(video));
  const releaseFrames = status ? bindReviewFrames(video, status) : undefined;
  const onSpaceToggle = (event: KeyboardEvent) => {
    if (event.code !== 'Space' || event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
    const target = event.target as HTMLElement | null;
    if (target) {
      if (target.closest('textarea, input, select, [contenteditable]')) return;
      if (target.closest('button, a') && !target.closest('[data-pin-panel]')) return;
    }
    event.preventDefault();
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };
  document.addEventListener('keydown', onSpaceToggle);
  update();
  return () => {
    document.removeEventListener('keydown', onSpaceToggle);
    if (activePinController === pins) activePinController = undefined;
    pins?.cleanup();
    releaseRegion();
    releaseFrames?.();
  };
}

/** Seeks a video to a source frame using its frame index. */
export async function seekFrame(video: HTMLVideoElement, frame: number): Promise<void> {
  const times = await loadFrames(video.src);
  if (video.readyState < 1) {
    await new Promise<void>((resolve) => {
      video.addEventListener('loadedmetadata', () => resolve(), { once: true });
    });
  }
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
  return {
    type: 'add_comment',
    batch_id: batch.id,
    take_id: take.id,
    at_ms: mark?.atMs ?? (video ? nowMs(video) : 0),
    text,
    region: mark?.region,
  };
}
