/** Full-size image preview with previous/next navigation. */

const dialog = document.querySelector<HTMLDialogElement>('#reference-preview')!;
const image = dialog.querySelector<HTMLImageElement>('#reference-preview-image')!;
const name = dialog.querySelector<HTMLElement>('#reference-preview-name')!;
const position = dialog.querySelector<HTMLOutputElement>('#reference-preview-position')!;
const original = dialog.querySelector<HTMLAnchorElement>('#reference-preview-original')!;
const error = dialog.querySelector<HTMLElement>('#reference-preview-error')!;
const previous = dialog.querySelector<HTMLButtonElement>('[data-action=reference-preview-prev]')!;
const next = dialog.querySelector<HTMLButtonElement>('[data-action=reference-preview-next]')!;

export interface PreviewImage { name: string; url: string }

let gallery: PreviewImage[] = [];
let index = 0;

function show(): void {
  const entry = gallery[index]!;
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

function move(direction: number): void {
  const candidate = index + direction;
  if (candidate < 0 || candidate >= gallery.length) return;
  index = candidate;
  show();
}

export function openImagePreview(images: PreviewImage[], selected: number): void {
  if (!images[selected]) return;
  gallery = images;
  index = selected;
  show();
  if (!dialog.open) dialog.showModal();
}

dialog.querySelector('#reference-preview-close')!.addEventListener('click', () => dialog.close());
previous.addEventListener('click', () => move(-1));
next.addEventListener('click', () => move(1));
dialog.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  event.stopPropagation();
  move(event.key === 'ArrowLeft' ? -1 : 1);
});
dialog.addEventListener('close', () => {
  image.removeAttribute('src');
  gallery = [];
});
image.addEventListener('error', () => {
  if (!dialog.open) return;
  image.hidden = true;
  error.hidden = false;
});
