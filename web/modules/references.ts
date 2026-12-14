/** Full-size image preview with previous/next navigation and optional deletion. */

const dialog = document.querySelector<HTMLDialogElement>('#reference-preview')!;
const image = dialog.querySelector<HTMLImageElement>('#reference-preview-image')!;
const name = dialog.querySelector<HTMLElement>('#reference-preview-name')!;
const position = dialog.querySelector<HTMLOutputElement>('#reference-preview-position')!;
const original = dialog.querySelector<HTMLAnchorElement>('#reference-preview-original')!;
const error = dialog.querySelector<HTMLElement>('#reference-preview-error')!;
const previous = dialog.querySelector<HTMLButtonElement>('[data-action=reference-preview-prev]')!;
const next = dialog.querySelector<HTMLButtonElement>('[data-action=reference-preview-next]')!;
const removeButton = dialog.querySelector<HTMLButtonElement>('#reference-preview-delete')!;

export interface PreviewImage {
  name: string;
  url: string;
  assetId?: string;
  shotId?: string;
  batchId?: string;
}

type DeleteHandler = (entry: PreviewImage) => Promise<boolean>;

let gallery: PreviewImage[] = [];
let index = 0;
let deleteHandler: DeleteHandler | undefined;
let deleting = false;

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
  removeButton.hidden = !entry.assetId || !deleteHandler;
  removeButton.disabled = deleting;
}

function move(direction: number): void {
  const candidate = index + direction;
  if (candidate < 0 || candidate >= gallery.length) return;
  index = candidate;
  show();
}

async function deleteCurrent(): Promise<void> {
  const entry = gallery[index];
  if (!entry?.assetId || !deleteHandler || deleting) return;
  deleting = true;
  removeButton.disabled = true;
  try {
    const ok = await deleteHandler(entry);
    if (!ok) return;
    gallery.splice(index, 1);
    if (!gallery.length) {
      dialog.close();
      return;
    }
    if (index >= gallery.length) index = gallery.length - 1;
    show();
  } finally {
    deleting = false;
    if (dialog.open && gallery[index]) removeButton.disabled = false;
  }
}

export function openImagePreview(images: PreviewImage[], selected: number, onDelete?: DeleteHandler): void {
  if (!images[selected]) return;
  gallery = [...images];
  index = selected;
  deleteHandler = onDelete;
  show();
  if (!dialog.open) dialog.showModal();
}

dialog.querySelector('#reference-preview-close')!.addEventListener('click', () => dialog.close());
previous.addEventListener('click', () => move(-1));
next.addEventListener('click', () => move(1));
removeButton.addEventListener('click', () => {
  void deleteCurrent();
});
dialog.addEventListener('keydown', (event) => {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    event.stopPropagation();
    move(event.key === 'ArrowLeft' ? -1 : 1);
  } else if (event.key === 'Delete' && !removeButton.hidden && !deleting) {
    event.preventDefault();
    event.stopPropagation();
    void deleteCurrent();
  }
});
dialog.addEventListener('close', () => {
  image.removeAttribute('src');
  gallery = [];
  deleteHandler = undefined;
});
image.addEventListener('error', () => {
  if (!dialog.open) return;
  image.hidden = true;
  error.hidden = false;
});
