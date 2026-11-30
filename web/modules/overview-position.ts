import { timecode } from './view.js';

export function showOverviewPosition(
  root: HTMLElement, frame: number, total: number, fps: number, shotId: string, reveal = false,
): void {
  const cursor = root.querySelector<HTMLElement>('[data-overview-cursor]');
  const ruler = root.querySelector<HTMLElement>('[data-timeline-ruler]');
  if (!cursor || !ruler || total <= 0 || fps <= 0 || !Number.isFinite(frame)) return;

  const position = Math.max(0, Math.min(total - 1, Math.floor(frame)));
  const share = position / total;
  const text = `${timecode(Math.round(position / fps * 1000), true)} · ${shotId}`;
  cursor.style.setProperty('--position-share', String(share));
  cursor.hidden = false;
  const output = root.querySelector<HTMLOutputElement>('[data-overview-position]');
  if (output) {
    output.value = text;
    output.dataset.shotId = shotId;
  }
  ruler.setAttribute('aria-valuemax', String(total - 1));
  ruler.setAttribute('aria-valuenow', String(position));
  ruler.setAttribute('aria-valuetext', text);

  if (!reveal) return;
  const viewport = ruler.closest<HTMLElement>('.overview-viewport');
  const label = ruler.parentElement?.querySelector<HTMLElement>('.overview-label');
  if (!viewport || !label) return;
  const bounds = ruler.getBoundingClientRect();
  const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
  const firstVisible = left + label.getBoundingClientRect().width;
  const lastVisible = left + viewport.clientWidth - 1;
  const positionX = bounds.left + share * bounds.width;
  if (positionX < firstVisible) viewport.scrollLeft += positionX - firstVisible;
  else if (positionX > lastVisible) viewport.scrollLeft += positionX - lastVisible;
}
