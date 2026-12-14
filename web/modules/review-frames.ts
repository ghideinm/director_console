import { timecode } from './html.js';

const frameTables = new Map<string, Promise<number[]>>();
const maxCachedAssets = 8;

/** Presentation times (µs) of every frame of a video, cached per source. */
export function loadFrames(source: string): Promise<number[]> {
  let table = frameTables.get(source);
  if (table) frameTables.delete(source);
  else {
    table = fetch(`${source}/frames`, { cache: 'no-store' }).then(async (response) => {
      const data = (await response.json()) as { error?: string; times_us?: number[] };
      if (!response.ok || !data.times_us?.length) throw new Error(data.error ?? '无法读取视频帧');
      return data.times_us;
    });
    const request = table;
    void request.catch(() => {
      if (frameTables.get(source) === request) frameTables.delete(source);
    });
  }
  frameTables.set(source, table);
  if (frameTables.size > maxCachedAssets) frameTables.delete(frameTables.keys().next().value!);
  return table;
}

/** Seconds to seek to for frame `index`: a whole millisecond inside the frame when possible. */
export function frameSeconds(times: number[], index: number): number {
  const at = times[index]!;
  const next = times[index + 1] ?? at + 1_000;
  const aligned = Math.ceil(at / 1000) * 1000;
  return (aligned < next ? aligned : (at + next) / 2) / 1_000_000;
}

export function frameAt(times: number[], mediaUs: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    const value = times[middle];
    if (value !== undefined && value <= mediaUs) lo = middle + 1;
    else hi = middle;
  }
  return Math.max(0, lo - 1);
}

export function bindReviewFrames(video: HTMLVideoElement, status: HTMLElement): () => void {
  const listeners = new AbortController();
  const { signal } = listeners;
  const startMs = Number(video.dataset.rangeStartMs ?? 0);
  const rangeStart = Number(video.dataset.rangeFromFrame ?? 0);
  let first = rangeStart;
  let last: number;
  let times: number[] | undefined;
  let preparing = false;
  let displayedUs: number | undefined;
  let queued: number[] = [];
  let target: { index: number; seconds: number } | undefined;
  let frameCallback = 0;
  let confirmation = 0;
  const canVerify = typeof video.requestVideoFrameCallback === 'function';

  function report(index: number) {
    const atMs = Math.max(0, Math.round(video.currentTime * 1000) - startMs);
    status.textContent = `第 ${index - first + 1} / ${last - first + 1} 帧 · ${timecode(atMs, true)}`;
  }

  function currentIndex(): number {
    const atUs = displayedUs === undefined || video.seeking ? Math.round(video.currentTime * 1_000_000) : displayedUs;
    return Math.max(first, Math.min(last, frameAt(times!, atUs + 2)));
  }

  function confirm() {
    if (!times || displayedUs === undefined || video.seeking || !video.paused) return;
    const index = frameAt(times, displayedUs + 2);
    const frameUs = times[index];
    if (index < first || index > last || frameUs === undefined || Math.abs(frameUs - displayedUs) > 2) return;
    if (target && target.index !== index) return;
    window.clearTimeout(confirmation);
    target = undefined;
    report(index);
  }

  function observe(_: number, frame: VideoFrameCallbackMetadata) {
    displayedUs = Math.round(frame.mediaTime * 1_000_000);
    confirm();
    frameCallback = video.requestVideoFrameCallback(observe);
  }

  function step(directions: number[]) {
    const base = target?.index ?? currentIndex();
    const index = directions.reduce((cursor, direction) => Math.max(first, Math.min(last, cursor + direction)), base);
    if (index === base && target) return;
    const at = times![index]!;
    if (!target && !video.seeking && displayedUs !== undefined && Math.abs(at - displayedUs) <= 2) {
      report(index);
      return;
    }
    // A whole millisecond inside the frame survives existing timestamped comments.
    const seconds = frameSeconds(times!, index);
    target = { index, seconds };
    status.textContent = `正在定位第 ${index - first + 1} 帧…`;
    window.clearTimeout(confirmation);
    confirmation = window.setTimeout(() => {
      target = undefined;
      status.textContent = '暂时无法确认这一帧，可再按方向键重试。';
    }, 2000);
    video.currentTime = seconds;
  }

  async function prepare() {
    if (times || preparing || !canVerify) return;
    preparing = true;
    status.textContent = '正在读取视频帧…';
    try {
      const frames = await loadFrames(video.src);
      if (signal.aborted) return;
      const firstUs = frames[0] ?? 0;
      first = Math.max(rangeStart, firstUs < 0 ? frameAt(frames, -1) + 1 : 0);
      last = Number(video.dataset.rangeToFrame ?? frames.length) - 1;
      if (first > last || last >= frames.length) throw new Error('视频帧数与当前片段的范围不一致');
      times = frames;
      status.textContent = '← / → 逐帧';
      if (queued.length) step(queued);
      else confirm();
    } catch (error) {
      if (!signal.aborted) status.textContent = error instanceof Error ? error.message : '无法读取视频帧';
    } finally {
      preparing = false;
      queued = [];
    }
  }

  void prepare();
  video.addEventListener(
    'focus',
    () => {
      void prepare();
    },
    { signal },
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight'))
        return;
      const activeTarget = event.target as HTMLElement | null;
      if (activeTarget) {
        if (activeTarget.closest('textarea, input, select, [contenteditable]')) return;
        if (activeTarget.closest('[data-cut-seg]')) return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!canVerify) {
        status.textContent = '当前浏览器无法确认逐帧画面。';
        return;
      }
      video.pause();
      const delta = (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 24 : 1);
      if (times) step([delta]);
      else {
        queued.push(delta);
        void prepare();
      }
    },
    { signal, capture: true },
  );
  video.addEventListener(
    'seeking',
    () => {
      if (target && Math.abs(video.currentTime - target.seconds) > 0.000002) {
        target = undefined;
        window.clearTimeout(confirmation);
        status.textContent = '← / → 逐帧';
      }
    },
    { signal },
  );
  video.addEventListener('seeked', confirm, { signal });
  video.addEventListener('pause', confirm, { signal });
  video.addEventListener(
    'play',
    () => {
      if (video.paused) return;
      target = undefined;
      queued = [];
      window.clearTimeout(confirmation);
      status.textContent = '← / → 逐帧';
    },
    { signal },
  );
  if (canVerify) frameCallback = video.requestVideoFrameCallback(observe);
  return () => {
    listeners.abort();
    if (frameCallback) video.cancelVideoFrameCallback(frameCallback);
    window.clearTimeout(confirmation);
  };
}
