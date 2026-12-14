import { timecode } from './html.js';
import type { ReviewRegion } from './model.js';

const scale = 10_000;
interface Mark {
  atMs: number;
  region: ReviewRegion;
}
interface Point {
  x: number;
  y: number;
}
const displayMark = new WeakMap<HTMLVideoElement, (mark: Mark | undefined) => void>();

export function showReviewRegion(video: HTMLVideoElement, atMs: number, region?: ReviewRegion): void {
  displayMark.get(video)?.(region ? { atMs, region } : undefined);
}

export function readReviewMark(form: HTMLFormElement): Mark | undefined {
  const field = form.elements.namedItem('region_mark') as HTMLInputElement | null;
  return field?.value ? (JSON.parse(field.value) as Mark) : undefined;
}

export function bindReviewRegion(video: HTMLVideoElement, form: HTMLFormElement, readTime: () => number): () => void {
  const surface = video.parentElement!.querySelector<HTMLElement>('[data-review-surface]')!;
  const box = surface.querySelector<HTMLElement>('[data-review-box]')!;
  const draw = form.querySelector<HTMLButtonElement>('[data-action="draw-review-region"]')!;
  const clear = form.querySelector<HTMLButtonElement>('[data-action="clear-review-region"]')!;
  const status = form.querySelector<HTMLElement>('[data-review-region-status]')!;
  const field = form.elements.namedItem('region_mark') as HTMLInputElement;
  const listeners = new AbortController();
  const { signal } = listeners;
  let drawing = false;
  let selected: Mark | undefined;
  let drag: { id: number; start: Point; end: Point; atMs: number } | undefined;

  function rectangle(start: Point, end: Point): ReviewRegion {
    return {
      left: Math.min(start.x, end.x),
      top: Math.min(start.y, end.y),
      right: Math.max(start.x, end.x),
      bottom: Math.max(start.y, end.y),
    };
  }

  function update() {
    const ready = !!video.videoWidth && !!video.videoHeight && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    draw.disabled = !ready;
    draw.setAttribute('aria-pressed', String(drawing));
    const label = drawing ? '取消框选' : '框选画面';
    if (draw.textContent !== label) draw.textContent = label;
    const draft = readReviewMark(form);
    clear.hidden = !draft;
    const hint = drawing
      ? '在暂停画面上拖动，标出要修改的位置。'
      : draft
        ? `框选已附在 ${timecode(draft.atMs, true)} 的意见上。`
        : '';
    if (status.textContent !== hint) status.textContent = hint;
    status.hidden = !hint;

    const at = readTime();
    const mark =
      video.paused && !video.seeking
        ? [draft, selected].find((value) => value && Math.abs(value.atMs - at) <= 1)
        : undefined;
    const region = drag ? rectangle(drag.start, drag.end) : mark?.region;
    surface.hidden = !ready || (!drawing && !region);
    surface.toggleAttribute('data-drawing', drawing);
    box.hidden = !region;
    if (region) {
      box.style.left = `${region.left / 100}%`;
      box.style.top = `${region.top / 100}%`;
      box.style.width = `${(region.right - region.left) / 100}%`;
      box.style.height = `${(region.bottom - region.top) / 100}%`;
    }
  }

  function layout() {
    if (video.videoWidth && video.videoHeight) {
      const fit = Math.min(video.clientWidth / video.videoWidth, video.clientHeight / video.videoHeight);
      const width = video.videoWidth * fit;
      const height = video.videoHeight * fit;
      surface.style.left = `${video.offsetLeft + (video.clientWidth - width) / 2}px`;
      surface.style.top = `${video.offsetTop + (video.clientHeight - height) / 2}px`;
      surface.style.width = `${width}px`;
      surface.style.height = `${height}px`;
    }
    update();
  }

  function point(event: PointerEvent): Point {
    const bounds = surface.getBoundingClientRect();
    const normalize = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * scale);
    return {
      x: normalize((event.clientX - bounds.left) / bounds.width),
      y: normalize((event.clientY - bounds.top) / bounds.height),
    };
  }

  function cancelDrawing() {
    drawing = false;
    const pointer = drag?.id;
    drag = undefined;
    if (pointer !== undefined && surface.hasPointerCapture(pointer)) surface.releasePointerCapture(pointer);
    update();
  }

  function saveDraft(mark?: Mark) {
    field.value = mark ? JSON.stringify(mark) : '';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    update();
  }

  displayMark.set(video, (mark) => {
    selected = mark;
    cancelDrawing();
  });
  draw.addEventListener(
    'click',
    () => {
      if (drawing) return cancelDrawing();
      video.pause();
      drawing = true;
      selected = undefined;
      update();
    },
    { signal },
  );
  clear.addEventListener(
    'click',
    () => {
      cancelDrawing();
      selected = undefined;
      draw.focus({ preventScroll: true });
      saveDraft();
    },
    { signal },
  );
  surface.addEventListener(
    'pointerdown',
    (event) => {
      if (!drawing || drag || event.button !== 0 || video.seeking) return;
      const start = point(event);
      drag = { id: event.pointerId, start, end: start, atMs: readTime() };
      surface.setPointerCapture(event.pointerId);
      event.preventDefault();
      update();
    },
    { signal },
  );
  surface.addEventListener(
    'pointermove',
    (event) => {
      if (drag?.id !== event.pointerId) return;
      drag.end = point(event);
      update();
    },
    { signal },
  );
  surface.addEventListener(
    'pointerup',
    (event) => {
      if (drag?.id !== event.pointerId) return;
      const { atMs, start } = drag;
      const region = rectangle(start, point(event));
      drag = undefined;
      if (region.left === region.right || region.top === region.bottom) return update();
      cancelDrawing();
      saveDraft({ atMs, region });
      form.querySelector('textarea')?.focus({ preventScroll: true });
    },
    { signal },
  );
  for (const event of ['pointercancel', 'lostpointercapture']) {
    surface.addEventListener(
      event,
      () => {
        if (drag) cancelDrawing();
      },
      { signal },
    );
  }
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || !drawing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancelDrawing();
    },
    { signal, capture: true },
  );
  video.addEventListener('play', cancelDrawing, { signal });
  for (const event of ['pause', 'seeking', 'seeked', 'timeupdate', 'emptied'])
    video.addEventListener(event, update, { signal });
  for (const event of ['loadeddata', 'resize']) video.addEventListener(event, layout, { signal });
  const observer = new ResizeObserver(layout);
  observer.observe(video);
  layout();
  return () => {
    observer.disconnect();
    listeners.abort();
    displayMark.delete(video);
  };
}
