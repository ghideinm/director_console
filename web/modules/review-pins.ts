/** Dual-sided IN/OUT shot-trim pushpins and draggable playhead beneath the review video player. */

import { type Html, html, timecode } from './html.js';
import type { Batch, Project } from './model.js';
import { segmentRanges } from './model.js';
import { frameAt, frameSeconds } from './review-frames.js';

export interface SegmentRangePayload {
  shot_id: string;
  from_frame: number | null;
  to_frame: number | null;
}

export type FrameRange = [number, number];
type PinSide = 'start' | 'end';

function plannedDurations(project: Project, batch: Batch): number[] {
  return batch.segments.map((seg) =>
    Math.max(1, project.draft.shots.find((s) => s.id === seg.shot_id)?.duration_frames ?? 1),
  );
}

export function hasCustomSegments(batch: Batch): boolean {
  return batch.segments.some((seg) => seg.from_frame !== null && seg.to_frame !== null);
}

/**
 * Computes `[from, to)` frame ranges per segment inside `[0, totalFrames]`.
 * - If explicit `from_frame`/`to_frame` exist on the batch, preserves exact gaps and head/tail trims.
 * - Otherwise distributes contiguously across `[0, totalFrames]` proportionally to planned shot durations.
 */
export function resolveSegmentFrameRanges(project: Project, batch: Batch, totalFrames: number): FrameRange[] {
  const n = batch.segments.length;
  const total = Math.max(n, Math.round(totalFrames));

  if (hasCustomSegments(batch)) {
    const saved = segmentRanges(project, batch);
    const out: FrameRange[] = [];
    let prevEnd = 0;
    for (let i = 0; i < n; i += 1) {
      const remainingAfter = n - 1 - i;
      const maxTo = total - remainingAfter;
      const [rawFrom, rawTo] = saved[i]!;
      const from = Math.max(prevEnd, Math.min(maxTo - 1, rawFrom));
      const to = Math.max(from + 1, Math.min(maxTo, rawTo));
      out.push([from, to]);
      prevEnd = to;
    }
    return out;
  }

  const planned = plannedDurations(project, batch);
  const sumPlanned = planned.reduce((a, b) => a + b, 0);
  const out: FrameRange[] = [];
  let prevEnd = 0;
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    acc += planned[i]!;
    const remainingAfter = n - 1 - i;
    const maxTo = total - remainingAfter;
    const to = i === n - 1 ? total : Math.max(prevEnd + 1, Math.min(maxTo, Math.round((acc / sumPlanned) * total)));
    out.push([prevEnd, to]);
    prevEnd = to;
  }
  return out;
}

function frameMs(frame: number, fps: number, times?: number[]): number {
  if (times && times.length > 0) {
    if (frame <= 0) return 0;
    if (frame < times.length) return Math.round(times[frame]! / 1000);
    const step = times.length >= 2 ? times[times.length - 1]! - times[times.length - 2]! : 1_000_000 / fps;
    return Math.round((times[times.length - 1]! + step * (frame - times.length + 1)) / 1000);
  }
  return Math.round((frame / Math.max(1, fps)) * 1000);
}

function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

function fmtTcShort(ms: number): string {
  const full = timecode(ms, true); // MM:SS.mmm
  return full.slice(0, -1); // MM:SS.mm
}

export function formatRangesSummary(batch: Batch, ranges: FrameRange[], fps: number, times?: number[]): string {
  let keptMs = 0;
  const parts = batch.segments.map((seg, i) => {
    const [from, to] = ranges[i]!;
    const startMs = frameMs(from, fps, times);
    const endMs = frameMs(to, fps, times);
    const durMs = Math.max(0, endMs - startMs);
    keptMs += durMs;
    return `${seg.shot_id} ${fmtTcShort(startMs)}–${fmtTcShort(endMs)} (${fmtSec(durMs)})`;
  });
  return `分镜切点调整（${batch.id}，有效共 ${fmtSec(keptMs)}）：${parts.join(' | ')}`;
}

function totalKeptMs(ranges: FrameRange[], fps: number, times?: number[]): number {
  return ranges.reduce((sum, [from, to]) => sum + Math.max(0, frameMs(to, fps, times) - frameMs(from, fps, times)), 0);
}

/** Renders the dual-sided IN/OUT pushpin bar directly underneath the video player. */
export function pinTimeline(project: Project, batch: Batch, durationMs: number): Html | '' {
  if (batch.segments.length < 1) return '';
  const plannedTotal = plannedDurations(project, batch).reduce((a, b) => a + b, 0);
  const estTotal =
    durationMs > 0
      ? Math.max(batch.segments.length, Math.round((durationMs / 1000) * project.fps))
      : Math.max(batch.segments.length, plannedTotal);
  const ranges = resolveSegmentFrameRanges(project, batch, estTotal);
  const custom = hasCustomSegments(batch);
  const keptMs = totalKeptMs(ranges, project.fps);
  const fullMs = frameMs(estTotal, project.fps);

  const segmentsHtml = batch.segments.map((seg, i) => {
    const [from, to] = ranges[i]!;
    const leftPct = (from / estTotal) * 100;
    const widthPct = ((to - from) / estTotal) * 100;
    const shot = project.draft.shots.find((s) => s.id === seg.shot_id);
    const durMs = Math.max(0, frameMs(to, project.fps) - frameMs(from, project.fps));
    const plannedSec = shot ? `${(shot.duration_frames / project.fps).toFixed(2)}s` : '';
    return html`<div class="pin-segment pin-seg-tone-${i % 6}" data-pin-seg="${i}" data-shot="${seg.shot_id}"
      style="left:${leftPct.toFixed(4)}%;width:${widthPct.toFixed(4)}%"
      title="${seg.shot_id}${shot ? ` · ${shot.title}` : ''} · 当前 ${fmtSec(durMs)}${plannedSec ? `（计划 ${plannedSec}）` : ''} · 第 ${from}–${to - 1} 帧">
      <span class="pin-seg-id">${seg.shot_id}</span>
      <span class="pin-seg-dur" data-pin-dur="${i}">${fmtSec(durMs)}</span>
    </div>`;
  });

  const pinsHtml = batch.segments.map((seg, i) => {
    const [from, to] = ranges[i]!;
    const startPct = (from / estTotal) * 100;
    const endPct = (to / estTotal) * 100;
    const startMs = frameMs(from, project.fps);
    const endMs = frameMs(to, project.fps);
    return html`<button type="button" class="cut-pin cut-pin-start" data-cut-seg="${i}" data-cut-side="start"
      style="left:${startPct.toFixed(4)}%"
      aria-label="拖动调整 ${seg.shot_id} 开头"
      title="${seg.shot_id} 开头（向右缩进裁掉片头，向左可顺推前一镜结尾；支持 ←/→ 微调）">
      <span class="cut-pin-line" aria-hidden="true"></span>
      <span class="cut-pin-head" aria-hidden="true"></span>
      <span class="cut-pin-tip" data-pin-tip="${i}-start">${seg.shot_id} 开头 · ${fmtTcShort(startMs)} · #${from}</span>
    </button><button type="button" class="cut-pin cut-pin-end" data-cut-seg="${i}" data-cut-side="end"
      style="left:${endPct.toFixed(4)}%"
      aria-label="拖动调整 ${seg.shot_id} 结尾"
      title="${seg.shot_id} 结尾（向左缩进裁掉片尾留空隙，向右可顺推后一镜开头；支持 ←/→ 微调）">
      <span class="cut-pin-line" aria-hidden="true"></span>
      <span class="cut-pin-head" aria-hidden="true"></span>
      <span class="cut-pin-tip" data-pin-tip="${i}-end">${seg.shot_id} 结尾 · ${fmtTcShort(endMs)} · #${to}</span>
    </button>`;
  });

  const statusText = custom
    ? `已手动校准双边切点 · 有效 ${fmtSec(keptMs)} / 原片 ${fmtSec(fullMs)}（青蓝=开头，金黄=结尾，红=播放头）`
    : `默认按分镜计划时长分配 · 共 ${fmtSec(fullMs)}（青蓝=开头图钉，金黄=结尾图钉，红=播放头）`;

  return html`<div class="review-pin-panel" data-pin-panel data-batch-id="${batch.id}" data-fps="${project.fps}" data-total-frames="${estTotal}" data-custom="${custom}">
    <div class="review-pin-track" data-pin-track>
      <div class="review-pin-segments" data-pin-segments>${segmentsHtml}</div>
      <button type="button" class="review-pin-playhead" data-pin-playhead style="left:0%"
        aria-label="拖动红色进度条定位播放位置" title="左右拖动红色进度头，或直接点按分段条任意位置跳转播放">
        <span class="playhead-tip" data-playhead-tip>00:00.00 · #0</span>
      </button>
      ${pinsHtml}
    </div>
    <div class="review-pin-toolbar">
      <span class="meta review-pin-status${custom ? ' is-custom' : ''}" data-pin-status>${statusText}</span>
      <div class="review-pin-actions">
        <button type="button" class="button button-small" data-action="insert-pin-note">将当前分段写入意见</button>
        <button type="button" class="button button-small" data-action="reset-batch-pins" ${!custom && 'disabled'}>恢复默认</button>
      </div>
    </div>
  </div>`;
}

export interface PinController {
  setFrames: (times: number[]) => void;
  updatePlayhead: () => string | null;
  summaryText: () => string;
  cleanup: () => void;
}

/**
 * Applies a single handle move (`segIdx`, `side`, `nextFrame`) while maintaining strict ordering
 * `0 <= from_0 < to_0 <= from_1 < to_1 <= ... <= totalFrames`:
 * - Pulling inward trims this segment independently, leaving an unused gap.
 * - Pushing outward past an adjacent touching segment gently ripples that neighbor's edge.
 */
function movePinHandle(
  ranges: FrameRange[],
  segIdx: number,
  side: PinSide,
  desiredFrame: number,
  totalFrames: number,
): boolean {
  const n = ranges.length;
  const cur = ranges[segIdx]!;
  if (side === 'start') {
    const minFrame = segIdx > 0 ? ranges[segIdx - 1]![0] + 1 : 0;
    const maxFrame = cur[1] - 1;
    const next = Math.max(minFrame, Math.min(maxFrame, desiredFrame));
    if (next === cur[0]) return false;
    cur[0] = next;
    // Gently pull previous segment's end left if we crossed into it
    if (segIdx > 0 && ranges[segIdx - 1]![1] > next) {
      ranges[segIdx - 1]![1] = next;
    }
    return true;
  }
  const minFrame = cur[0] + 1;
  const maxFrame = segIdx < n - 1 ? ranges[segIdx + 1]![1] - 1 : totalFrames;
  const next = Math.max(minFrame, Math.min(maxFrame, desiredFrame));
  if (next === cur[1]) return false;
  cur[1] = next;
  // Gently push next segment's start right if we crossed into it
  if (segIdx < n - 1 && ranges[segIdx + 1]![0] < next) {
    ranges[segIdx + 1]![0] = next;
  }
  return true;
}

/** Wires dual-sided IN/OUT pin dragging, live scrubbing, playhead dragging, and keyboard nudging. */
export function bindReviewPins(
  project: Project,
  batch: Batch,
  video: HTMLVideoElement,
  onCommit: (batchId: string, ranges: SegmentRangePayload[]) => void,
): PinController | undefined {
  const panel = document.querySelector<HTMLElement>('[data-pin-panel]');
  const track = panel?.querySelector<HTMLElement>('[data-pin-track]');
  if (!panel || !track || batch.segments.length < 1) return undefined;

  const fps = project.fps;
  let times: number[] | undefined;
  let totalFrames = Number(panel.dataset.totalFrames) || batch.segments.length;
  let ranges = resolveSegmentFrameRanges(project, batch, totalFrames);
  let activeDrag: { segIdx: number; side: PinSide; startSnapshot: string } | null = null;
  let scrubbingPlayhead = false;
  let scrubResumePlaying = false;
  let activePointerId: number | null = null;
  let keyCommitTimer = 0;

  const segEls = [...panel.querySelectorAll<HTMLElement>('[data-pin-seg]')];
  const durEls = [...panel.querySelectorAll<HTMLElement>('[data-pin-dur]')];
  const playhead = panel.querySelector<HTMLButtonElement>('[data-pin-playhead]');
  const playheadTip = panel.querySelector<HTMLElement>('[data-playhead-tip]');
  const statusEl = panel.querySelector<HTMLElement>('[data-pin-status]');
  const chainSteps = [...document.querySelectorAll<HTMLButtonElement>('.chain-step[data-from]')];

  const pinEl = (segIdx: number, side: PinSide): HTMLButtonElement | null =>
    panel.querySelector<HTMLButtonElement>(`[data-cut-seg="${segIdx}"][data-cut-side="${side}"]`);
  const tipEl = (segIdx: number, side: PinSide): HTMLElement | null =>
    panel.querySelector<HTMLElement>(`[data-pin-tip="${segIdx}-${side}"]`);

  const renderLayout = () => {
    panel.dataset.totalFrames = String(totalFrames);
    for (let i = 0; i < batch.segments.length; i += 1) {
      const [from, to] = ranges[i]!;
      const leftPct = (from / totalFrames) * 100;
      const widthPct = ((to - from) / totalFrames) * 100;
      const seg = batch.segments[i]!;
      const segEl = segEls[i];
      if (segEl) {
        segEl.style.left = `${leftPct.toFixed(4)}%`;
        segEl.style.width = `${widthPct.toFixed(4)}%`;
        const shot = project.draft.shots.find((s) => s.id === seg.shot_id);
        const durMs = Math.max(0, frameMs(to, fps, times) - frameMs(from, fps, times));
        const plannedSec = shot ? `${(shot.duration_frames / fps).toFixed(2)}s` : '';
        segEl.title = `${seg.shot_id}${shot ? ` · ${shot.title}` : ''} · 当前 ${fmtSec(durMs)}${plannedSec ? `（计划 ${plannedSec}）` : ''} · 第 ${from}–${to - 1} 帧`;
        if (durEls[i]) durEls[i]!.textContent = fmtSec(durMs);
      }
      const startPin = pinEl(i, 'start');
      const endPin = pinEl(i, 'end');
      if (startPin) startPin.style.left = `${leftPct.toFixed(4)}%`;
      if (endPin) endPin.style.left = `${((to / totalFrames) * 100).toFixed(4)}%`;
      const sTip = tipEl(i, 'start');
      if (sTip) sTip.textContent = `${seg.shot_id} 开头 · ${fmtTcShort(frameMs(from, fps, times))} · #${from}`;
      const eTip = tipEl(i, 'end');
      if (eTip) eTip.textContent = `${seg.shot_id} 结尾 · ${fmtTcShort(frameMs(to, fps, times))} · #${to}`;

      const step = chainSteps[i];
      if (step) {
        step.dataset.from = String(from);
        step.dataset.to = String(to);
        step.dataset.frame = String(from);
        step.style.flexGrow = String(Math.max(1, to - from));
      }
    }
    if (statusEl) {
      const keptMs = totalKeptMs(ranges, fps, times);
      const fullMs = frameMs(totalFrames, fps, times);
      const custom = panel.dataset.custom === 'true' || activeDrag !== null;
      statusEl.textContent = custom
        ? `已手动校准双边切点 · 有效 ${fmtSec(keptMs)} / 原片 ${fmtSec(fullMs)}（青蓝=开头，金黄=结尾，红=播放头）`
        : `默认按分镜计划时长分配 · 共 ${fmtSec(fullMs)}（青蓝=开头图钉，金黄=结尾图钉，红=播放头）`;
    }
  };

  const updatePlayhead = (): string | null => {
    const ratio =
      video.duration > 0 && Number.isFinite(video.duration)
        ? Math.max(0, Math.min(1, video.currentTime / video.duration))
        : 0;
    if (playhead) playhead.style.left = `${(ratio * 100).toFixed(4)}%`;
    const curFrame =
      times && times.length > 0
        ? frameAt(times, Math.round(video.currentTime * 1_000_000) + 2)
        : Math.min(totalFrames - 1, Math.max(0, Math.round(ratio * totalFrames)));
    if (playheadTip) {
      const curMs = Math.max(0, Math.round(video.currentTime * 1000));
      playheadTip.textContent = `${fmtTcShort(curMs)} · #${curFrame}`;
    }
    let activeShot: string | null = null;
    for (let i = 0; i < segEls.length; i += 1) {
      const [from, to] = ranges[i]!;
      const active = from <= curFrame && curFrame < to;
      segEls[i]!.classList.toggle('is-current', active);
      if (active) activeShot = batch.segments[i]!.shot_id;
    }
    return activeShot;
  };

  const seekByClientX = (clientX: number) => {
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    if (times && times.length > 0) {
      const targetFrame = Math.max(0, Math.min(times.length - 1, Math.round(ratio * (times.length - 1))));
      video.currentTime = frameSeconds(times, targetFrame);
    } else if (video.duration > 0 && Number.isFinite(video.duration)) {
      video.currentTime = ratio * video.duration;
    }
    updatePlayhead();
  };

  const buildPayload = (): SegmentRangePayload[] =>
    batch.segments.map((seg, i) => ({
      shot_id: seg.shot_id,
      from_frame: ranges[i]![0],
      to_frame: ranges[i]![1],
    }));

  const commit = () => {
    onCommit(batch.id, buildPayload());
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const target = event.target as Element;

    const pin = target.closest<HTMLButtonElement>('[data-cut-seg]');
    if (pin) {
      event.preventDefault();
      event.stopPropagation();
      const segIdx = Number(pin.dataset.cutSeg);
      const side = pin.dataset.cutSide as PinSide;
      if (!Number.isInteger(segIdx) || segIdx < 0 || segIdx >= ranges.length) return;
      activeDrag = { segIdx, side, startSnapshot: JSON.stringify(ranges) };
      activePointerId = event.pointerId;
      pin.setPointerCapture(event.pointerId);
      pin.classList.add('is-dragging');
      panel.dataset.dragging = 'true';
      return;
    }

    const onPlayhead = Boolean(target.closest('[data-pin-playhead]'));
    const onSegments = Boolean(target.closest('[data-pin-segments]'));
    if (onPlayhead || onSegments) {
      event.preventDefault();
      scrubbingPlayhead = true;
      scrubResumePlaying = !video.paused;
      activePointerId = event.pointerId;
      video.pause();
      track.setPointerCapture(event.pointerId);
      playhead?.focus({ preventScroll: true });
      playhead?.classList.add('is-dragging');
      panel.dataset.dragging = 'true';
      seekByClientX(event.clientX);
    }
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerId !== activePointerId) return;
    if (scrubbingPlayhead) {
      seekByClientX(event.clientX);
      return;
    }
    if (!activeDrag) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    let desired = Math.round(ratio * totalFrames);
    // Gentle magnetic snap to the current red playhead (within ~8px) so you can park the playhead
    // on the exact cut frame and snap the pin cleanly onto it without moving the playhead.
    if (video.duration > 0 && Number.isFinite(video.duration)) {
      const playRatio = Math.max(0, Math.min(1, video.currentTime / video.duration));
      if (Math.abs(ratio - playRatio) * rect.width <= 8) {
        const playFrame =
          times && times.length > 0
            ? frameAt(times, Math.round(video.currentTime * 1_000_000) + 2)
            : Math.round(playRatio * totalFrames);
        desired = activeDrag.side === 'end' ? Math.min(totalFrames, playFrame + 1) : playFrame;
      }
    }
    if (movePinHandle(ranges, activeDrag.segIdx, activeDrag.side, desired, totalFrames)) {
      renderLayout();
      updatePlayhead();
    }
  };

  const finishDrag = (event: PointerEvent) => {
    if (event.pointerId !== activePointerId) return;
    if (scrubbingPlayhead) {
      playhead?.classList.remove('is-dragging');
      try {
        track.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore if pointer capture was already released.
      }
      const shouldResume = scrubResumePlaying;
      scrubbingPlayhead = false;
      scrubResumePlaying = false;
      activePointerId = null;
      delete panel.dataset.dragging;
      if (shouldResume) void video.play().catch(() => undefined);
      return;
    }
    if (!activeDrag) return;
    const pin = pinEl(activeDrag.segIdx, activeDrag.side);
    pin?.classList.remove('is-dragging');
    try {
      pin?.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture was already released.
    }
    const changed = JSON.stringify(ranges) !== activeDrag.startSnapshot;
    activeDrag = null;
    activePointerId = null;
    delete panel.dataset.dragging;
    if (changed) commit();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as Element;
    const pin = target.closest<HTMLButtonElement>('[data-cut-seg]');
    if (!pin) return;
    const segIdx = Number(pin.dataset.cutSeg);
    const side = pin.dataset.cutSide as PinSide;
    if (!Number.isInteger(segIdx) || segIdx < 0 || segIdx >= ranges.length) return;
    const step = event.shiftKey ? fps : 1;
    let delta = 0;
    if (event.key === 'ArrowLeft') delta = -step;
    else if (event.key === 'ArrowRight') delta = step;
    else return;
    event.preventDefault();
    const curVal = side === 'start' ? ranges[segIdx]![0] : ranges[segIdx]![1];
    if (!movePinHandle(ranges, segIdx, side, curVal + delta, totalFrames)) return;
    renderLayout();
    updatePlayhead();
    window.clearTimeout(keyCommitTimer);
    keyCommitTimer = window.setTimeout(commit, 300);
  };

  track.addEventListener('pointerdown', onPointerDown);
  track.addEventListener('pointermove', onPointerMove);
  track.addEventListener('pointerup', finishDrag);
  track.addEventListener('pointercancel', finishDrag);
  track.addEventListener('keydown', onKeyDown);

  renderLayout();
  updatePlayhead();

  return {
    setFrames(loaded: number[]) {
      times = loaded;
      if (loaded.length >= batch.segments.length) {
        totalFrames = loaded.length;
        ranges = resolveSegmentFrameRanges(project, batch, totalFrames);
        renderLayout();
        updatePlayhead();
      }
    },
    updatePlayhead,
    summaryText() {
      return formatRangesSummary(batch, ranges, fps, times);
    },
    cleanup() {
      window.clearTimeout(keyCommitTimer);
      track.removeEventListener('pointerdown', onPointerDown);
      track.removeEventListener('pointermove', onPointerMove);
      track.removeEventListener('pointerup', finishDrag);
      track.removeEventListener('pointercancel', finishDrag);
      track.removeEventListener('keydown', onKeyDown);
    },
  };
}
