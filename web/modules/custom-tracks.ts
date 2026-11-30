import type { CustomTrack, CustomTrackEntry, Project, Shot } from './project.js';
import { escapeHtml } from './view.js';

function shotOptions(shots: Shot[], selected?: string): string {
  return shots.map((shot) => `<option value="${escapeHtml(shot.id)}" ${shot.id === selected ? 'selected' : ''}>${escapeHtml(`${shot.id} · ${shot.title}`)}</option>`).join('');
}

function entryRow(entry: CustomTrackEntry, shot: Shot): string {
  const id = escapeHtml(shot.id);
  return `<li class="custom-track-entry" data-shot-id="${id}">
    <label class="field"><span class="custom-track-shot"><span class="shot-code">${id}</span> ${escapeHtml(shot.title)}</span>
      <input name="label" value="${escapeHtml(entry.label)}" aria-label="${id} 标注" placeholder="填写标注（可选）"></label>
    <button type="button" class="button button-quiet button-small" data-custom-action="remove-shot" aria-label="移除 ${id} 的标注">移除</button>
  </li>`;
}

export function customTrackDialog(project: Project, track?: CustomTrack, activeShotId?: string): string {
  const byShot = new Map(project.draft.shots.map((shot) => [shot.id, shot]));
  const entries = track?.entries ?? [];
  const marked = new Set(entries.map((entry) => entry.shot_id));
  const choices = project.draft.shots.filter((shot) => !marked.has(shot.id));
  const disabled = choices.length ? '' : 'disabled';
  const title = track ? '编辑轨道' : '添加轨道';
  return `<dialog id="custom-track-dialog" class="custom-track-dialog" aria-labelledby="custom-track-dialog-title">
    <form class="stack" data-form="custom-track" data-track-id="${escapeHtml(track?.id ?? '')}">
      <div class="panel-heading"><h2 id="custom-track-dialog-title">${title}</h2>
        <button type="button" class="button button-icon" data-action="custom-track-close" aria-label="关闭">×</button></div>
      <label class="field">轨道名称<input name="title" value="${escapeHtml(track?.title ?? '')}" placeholder="例如灯光、道具" required autofocus></label>
      <div class="custom-track-add"><label class="field">选择镜头<select name="add_shot" ${disabled}>${shotOptions(choices, activeShotId)}</select></label>
        <button type="button" class="button" data-custom-action="add-shot" ${disabled}>加入轨道</button></div>
      <ul class="custom-track-entries">${entries.flatMap((entry) => {
        const shot = byShot.get(entry.shot_id);
        return shot ? [entryRow(entry, shot)] : [];
      }).join('')}</ul>
      <p class="custom-track-error" data-custom-track-error role="alert" hidden></p>
      <div class="actions custom-track-actions">${track ? `<button type="button" class="button button-quiet custom-track-delete" data-action="custom-track-delete" data-id="${escapeHtml(track.id)}">删除轨道</button>` : ''}
        <button type="button" class="button" data-action="custom-track-close">取消</button>
        <button type="submit" class="button button-primary">保存轨道</button></div>
    </form></dialog>`;
}

export function bindCustomTrackEditor(dialog: HTMLElement, project: Project): void {
  const list = dialog.querySelector<HTMLElement>('.custom-track-entries')!;
  const choice = dialog.querySelector<HTMLSelectElement>('[name=add_shot]')!;
  const add = dialog.querySelector<HTMLButtonElement>('[data-custom-action=add-shot]')!;
  const error = dialog.querySelector<HTMLElement>('[data-custom-track-error]')!;

  function refreshChoices(preferred?: string): void {
    const marked = new Set(Array.from(list.querySelectorAll<HTMLElement>('.custom-track-entry'), (row) => row.dataset.shotId));
    const remaining = project.draft.shots.filter((shot) => !marked.has(shot.id));
    choice.innerHTML = shotOptions(remaining, preferred);
    add.disabled = choice.disabled = !remaining.length;
    error.hidden = true;
  }

  dialog.addEventListener('input', () => { error.hidden = true; });
  add.addEventListener('click', () => {
    const shot = project.draft.shots.find((item) => item.id === choice.value);
    if (!shot) return;
    list.insertAdjacentHTML('beforeend', entryRow({ shot_id: shot.id, label: '' }, shot));
    refreshChoices();
    list.lastElementChild?.querySelector<HTMLInputElement>('[name=label]')?.focus();
  });
  list.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const row = event.target.closest('[data-custom-action=remove-shot]')?.closest<HTMLElement>('.custom-track-entry');
    if (!row) return;
    const id = row.dataset.shotId;
    row.remove();
    refreshChoices(id);
    choice.focus();
  });
}

export function readCustomTrack(form: HTMLFormElement): CustomTrack | undefined {
  const field = form.querySelector<HTMLInputElement>('[name=title]')!;
  const title = field.value.trim();
  if (!title) {
    const error = form.querySelector<HTMLElement>('[data-custom-track-error]')!;
    error.textContent = '请输入轨道名称。';
    error.hidden = false;
    field.focus();
    return;
  }
  const entries = Array.from(form.querySelectorAll<HTMLElement>('.custom-track-entry'), (row) => ({
    shot_id: row.dataset.shotId!, label: row.querySelector<HTMLInputElement>('[name=label]')!.value.trim(),
  }));
  return { id: form.dataset.trackId || crypto.randomUUID(), title, entries };
}
