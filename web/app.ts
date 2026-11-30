import { bindCustomTrackEditor, customTrackDialog, readCustomTrack } from './modules/custom-tracks.js';
import { bindGenerationEditor, generationView, readGenerationBatch } from './modules/generation.js';
import { overviewView, zoomOverview } from './modules/overview.js';
import { audioPanel, Preview, previewView } from './modules/preview.js';
import { projectUrl, sceneGroups, timedShots } from './modules/project.js';
import type { Asset, AssetKind, Change, Draft, Entity, Project, ProjectSummary, Scene, Shot, Tab, Take, TakeStatus } from './modules/project.js';
import { openReferencePreview, referencesPanel } from './modules/references.js';
import { currentVideo, restoreVideo, reviewComment, reviewPanel, reviewView, seekVideo, videoPosition } from './modules/review.js';
import { escapeHtml, frameSeconds, shotDetails, statusClass, statuses } from './modules/view.js';

const app = document.querySelector<HTMLDivElement>('#app')!;
const picker = document.querySelector<HTMLDivElement>('#project-picker')!;
const workStatus = document.querySelector<HTMLSpanElement>('#work-status')!;
const notifications = document.querySelector<HTMLDivElement>('#notifications')!;
const projectDialog = document.querySelector<HTMLDialogElement>('#project-dialog')!;
const createProjectForm = document.querySelector<HTMLFormElement>('#create-project')!;
const tabs: Record<Tab, string> = { overview: '总览', draft: '剧情与分镜', generation: '生成批次', preview: '有声预演', review: '视频审查' };
const uploadAccept: Record<AssetKind, string> = { image: 'image/*', audio: 'audio/*', video: 'video/mp4,.mp4' };

let projects: ProjectSummary[] = [];
let project: Project | null = null;
let tab: Tab = 'draft';
let selectedShotId: string | null = null;
let selectedTakeId: string | null = null;
let selectedBatchId: string | null = null;
let overviewZoom = 0;
let overviewScroll = 0;
let busy = false;
let notificationTimeout = 0;

function shots(): Shot[] { return project?.draft?.shots ?? []; }

function hasDraft(): boolean {
  if (!project) return false;
  const { outline, shots, scenes, locations, characters } = project.draft;
  return !!(outline || shots.length || scenes.length || locations.length || characters.length);
}

function activeShot(): Shot | undefined { return shots().find((shot) => shot.id === selectedShotId); }

function activeTake(shot = activeShot()): Take | undefined {
  return shot?.takes.find((take) => take.id === selectedTakeId)
    ?? shot?.takes.find((take) => take.id === shot?.selected_take_id)
    ?? shot?.takes.at(-1);
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function request<T>(url: string, method = 'GET', body?: object): Promise<T> {
  const form = body instanceof FormData;
  const response = await fetch(url, {
    method,
    headers: body && !form ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? (form ? body : JSON.stringify(body)) : undefined,
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({})) as { error?: string };
    throw new HttpError(response.status, detail.error ?? `请求失败（${response.status}）`);
  }
  return response.json() as Promise<T>;
}

function notify(message: string, error = false): void {
  const editorError = error && app.querySelector<HTMLElement>('#custom-track-dialog[open] [data-custom-track-error]');
  if (editorError) {
    editorError.textContent = message;
    editorError.hidden = false;
    return;
  }
  clearTimeout(notificationTimeout);
  const notification = document.createElement('div');
  notification.className = `notification${error ? ' error' : ''}`;
  notification.textContent = message;
  notifications.replaceChildren(notification);
  notificationTimeout = window.setTimeout(() => notifications.replaceChildren(), error ? 9000 : 3100);
}

async function work(label: string, action: () => Promise<void>): Promise<void> {
  if (busy) return;
  busy = true;
  workStatus.textContent = label;
  picker.querySelector('select')?.setAttribute('disabled', '');
  try {
    await action();
  } catch (error) {
    if (error instanceof HttpError && error.status === 409 && project) {
      try {
        setProject(await request<Project>(projectUrl(project.id)));
        notify('项目刚被另一个入口修改，已载入最新版。请核对后重新提交。', true);
      } catch (refreshError) {
        notify(`载入最新版失败：${String(refreshError)}`, true);
      }
    } else {
      notify(error instanceof Error ? error.message : String(error), true);
    }
  } finally {
    busy = false;
    workStatus.textContent = '';
    picker.querySelector('select')?.removeAttribute('disabled');
  }
}

function setProject(item: Project): void {
  preview.pause();
  if (project?.id !== item.id) {
    const reviewShot = item.draft.shots.find((shot) => shot.selected_take_id)
      ?? item.draft.shots.find((shot) => shot.takes.length > 0);
    selectedShotId = reviewShot?.id ?? null;
    selectedTakeId = null;
    selectedBatchId = null;
    overviewZoom = 0;
    overviewScroll = 0;
    tab = item.draft.shots.length ? 'overview' : 'draft';
  }
  item.generation_batches ??= [];
  item.custom_tracks ??= [];
  project = item;
  selectedShotId = (activeShot() ?? shots()[0])?.id ?? null;
  selectedTakeId = activeTake()?.id ?? null;
  preview.frame = timedShots(project!).find(({ shot }) => shot.id === selectedShotId)?.start ?? 0;
  const summary = { id: item.id, title: item.title, revision: item.revision };
  const index = projects.findIndex((entry) => entry.id === item.id);
  if (index < 0) projects.push(summary);
  else projects[index] = summary;
  localStorage.setItem('director-console.project', item.id);
  render();
}

function saveChange(change: Change, message = '已保存', focus?: { shotId?: string; batchId?: string | null; trackId?: string | null }): Promise<void> {
  const item = project!;
  return work('正在保存', async () => {
    const updated = await request<Project>(`${projectUrl(item.id)}/changes`, 'POST', {
      expected_revision: item.revision,
      change,
    });
    if (focus?.shotId) selectedShotId = focus.shotId;
    if (focus?.batchId !== undefined) selectedBatchId = focus.batchId;
    setProject(updated);
    if (focus?.trackId !== undefined) {
      const selector = focus.trackId ? `.overview-custom-label[data-id="${CSS.escape(focus.trackId)}"]` : '[data-action=custom-track-new]';
      app.querySelector<HTMLElement>(selector)?.focus();
    }
    notify(message);
  });
}

function selection(id: string, takeId: string | null = null): void {
  preview.pause();
  selectedShotId = id;
  selectedTakeId = takeId;
  preview.frame = timedShots(project!).find(({ shot }) => shot.id === id)?.start ?? 0;
  render();
}

function projectBar(): string {
  const tabButtons = Object.entries(tabs).map(([id, name]) =>
    `<button type="button" class="tab" data-action="tab" data-tab="${id}" ${tab === id ? 'aria-current="page"' : ''}>${name}</button>`).join('');
  const hasSelection = shots().some((shot) => shot.selected_take_id);
  const action = tab === 'draft' && !hasDraft()
    ? '<button class="button button-primary" type="button" data-action="generate-draft">生成整套草稿</button>'
    : tab === 'review' && hasSelection
      ? `<a class="button button-primary" href="${escapeHtml(`${projectUrl(project!.id)}/export`)}" download>导出选用素材</a>`
      : '';
  return `<div class="project-bar"><nav class="tabs" aria-label="项目工作区">${tabButtons}</nav><div class="project-actions">${action}</div></div>`;
}

function shotList(): string {
  const draft = project!.draft;
  const groups = sceneGroups(project!, timedShots(project!)).map(({ scene, shots: sceneShots }) => {
    const index = draft.scenes.indexOf(scene);
    const buttons = sceneShots.map((shot) => {
      const take = shot.takes.find((entry) => entry.id === shot.selected_take_id) ?? shot.takes.at(-1);
      const current = selectedShotId === shot.id;
      return `<button class="shot-item" type="button" data-action="shot" data-id="${escapeHtml(shot.id)}" aria-current="${current}">
        <span class="shot-code">${escapeHtml(shot.id)}</span><span class="shot-item-text"><strong>${escapeHtml(shot.title)}</strong><small class="meta">${frameSeconds(shot.duration_frames, project!.fps)} 秒</small></span>
        <span class="shot-status" data-status="${take ? statusClass(take.status) : 'missing'}" title="${take ? statuses[take.status] : '未导入视频'}"></span>
      </button>`;
    }).join('');
    return `<section class="scene-group"><div class="scene-label"><span class="meta">${String(index + 1).padStart(2, '0')}</span><span title="${escapeHtml(scene.title)}">${escapeHtml(scene.title)}</span></div><div class="shot-group">${buttons}</div></section>`;
  }).join('');
  const count = shots().length;
  return `<aside class="shot-sidebar"><div class="sidebar-toolbar"><h2>镜头列表</h2><span class="shot-count">${count} 镜</span></div>
    ${groups ? `<div class="scene-groups">${groups}</div>` : '<p class="sidebar-empty">等待生成分镜</p>'}</aside>`;
}

function field(label: string, name: string, value: string | number, options: { textarea?: number; wide?: boolean; kind?: string; extra?: string } = {}): string {
  const input = options.textarea
    ? `<textarea name="${name}" rows="${options.textarea}" ${options.extra ?? ''}>${escapeHtml(value)}</textarea>`
    : `<input name="${name}" type="${options.kind ?? 'text'}" value="${escapeHtml(value)}" ${options.extra ?? ''}>`;
  return `<label class="field${options.wide ? ' wide' : ''}">${label}${input}</label>`;
}

function projectEditor(): string {
  return `<form class="card" data-form="project">
    <h2>剧情原稿</h2>
    ${field('项目名', 'title', project!.title, { extra: 'required maxlength="160"' })}
    ${field('剧情梗概', 'premise', project!.premise, { textarea: 4, extra: 'required' })}
    <div class="actions"><button class="button" type="submit">保存原稿</button></div>
  </form>`;
}

function namedEditor(items: Entity[], collection: 'characters' | 'locations'): string {
  const label = collection === 'characters' ? '人物' : '场景';
  return `<details class="card draft-block" data-group="${collection}"><summary>${label}（${items.length}）</summary><div class="draft-rows">
    ${items.map((item) => `<form class="draft-row stack" data-form="entity" data-collection="${collection}" data-id="${escapeHtml(item.id)}">
      ${field(`${label}名称`, 'name', item.name, { extra: 'required' })}
      ${field('设定', 'description', item.description, { textarea: 2 })}
      <div class="actions"><button class="button button-small" type="submit">保存${label}</button></div>
    </form>`).join('')}
    <details class="draft-row append-editor"><summary>添加${label}</summary>
      <form class="stack" data-form="new-entity" data-collection="${collection}">
        ${field(`${label}名称`, 'name', '', { extra: 'required' })}
        ${field('设定', 'description', '', { textarea: 2 })}
        <div class="actions"><button class="button button-small" type="submit">添加${label}</button></div>
      </form>
    </details></div></details>`;
}

function locationField(locations: Entity[], selected = ''): string {
  return `<label class="field">所属场景<select name="location_id" required>${locations.map((location) => `<option value="${escapeHtml(location.id)}" ${location.id === selected ? 'selected' : ''}>${escapeHtml(location.name)}</option>`).join('')}</select></label>`;
}

function sceneEditor(scenes: Scene[], locations: Entity[]): string {
  return `<details class="card draft-block" data-group="scenes"><summary>场次（${scenes.length}）</summary><div class="draft-rows">
    ${scenes.map((scene) => `<form class="draft-row stack" data-form="scene" data-id="${escapeHtml(scene.id)}">
      ${field('场次名', 'title', scene.title, { extra: 'required' })}
      ${locationField(locations, scene.location_id)}
      ${field('发生的事', 'description', scene.description, { textarea: 2 })}
      <div class="actions"><button class="button button-small" type="submit">保存场次</button><button class="button button-small" type="button" data-action="add-shot" data-scene="${escapeHtml(scene.id)}">在本场加镜头</button></div>
    </form>`).join('')}
    ${locations.length ? `<details class="draft-row append-editor"><summary>添加场次</summary>
    <form class="stack" data-form="new-scene">
      ${field('场次名', 'title', '', { extra: 'required' })}
      ${locationField(locations)}
      ${field('发生的事', 'description', '', { textarea: 2 })}
      <div class="actions"><button class="button button-small" type="submit">添加场次</button></div>
    </form></details>` : '<p class="empty-text">先添加一个场景，再建立场次。</p>'}</div></details>`;
}

function shotEditor(shot: Shot, draft: Draft): string {
  const index = draft.shots.indexOf(shot);
  const canMove = (offset: number) => !!draft.shots[index + offset];
  return `<form class="card" data-form="shot" data-id="${escapeHtml(shot.id)}">
    <div class="panel-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2>镜头要求</h2></div>
      <div class="actions"><button class="button button-small" type="button" data-action="move-shot" data-step="-1" ${canMove(-1) ? '' : 'disabled'}>前移</button><button class="button button-small" type="button" data-action="move-shot" data-step="1" ${canMove(1) ? '' : 'disabled'}>后移</button><button class="button button-small" type="button" data-action="add-shot" data-scene="${escapeHtml(shot.scene_id)}" data-after="${escapeHtml(shot.id)}">加一镜</button></div></div>
    <div class="form-grid">
      ${field('镜头名', 'title', shot.title, { extra: 'required' })}
      ${field('时长（秒）', 'duration', shot.duration_frames / project!.fps, { kind: 'number', extra: 'required min="0.04" step="any"' })}
      ${field('画面动作', 'action', shot.action, { textarea: 3, wide: true, extra: 'required' })}
      ${field('机位与镜头运动', 'camera', shot.camera, { textarea: 2, wide: true })}
      <label class="field wide">所属场次<select name="scene_id" required>${draft.scenes.map((scene) => `<option value="${escapeHtml(scene.id)}" ${scene.id === shot.scene_id ? 'selected' : ''}>${escapeHtml(scene.title)}</option>`).join('')}</select></label>
      <fieldset class="field-group wide"><legend>出场人物</legend><div class="check-grid">${draft.characters.map((character) => `<label><input type="checkbox" name="character_ids" value="${escapeHtml(character.id)}" ${shot.character_ids.includes(character.id) ? 'checked' : ''}>${escapeHtml(character.name)}</label>`).join('') || '<span class="empty-text">暂无人物</span>'}</div></fieldset>
      ${field('参考图要求（每行一条）', 'reference_requirements', shot.reference_requirements.join('\n'), { textarea: 3, wide: true })}
    </div>
    <div class="actions"><button class="button button-primary" type="submit">保存镜头</button></div>
  </form>`;
}

function draftView(): string {
  const draft = project!.draft;
  const shot = activeShot();
  if (!hasDraft()) {
    return `<div class="stack"><div class="editor-bar"><h1>剧情与分镜</h1></div>${projectEditor()}<p class="description">生成草稿后，可以逐项调整场次、人物、场景和镜头要求。</p></div>`;
  }
  return `<div class="stack"><div class="editor-bar"><h1>剧情与分镜</h1></div>
    ${shot ? shotEditor(shot, draft) : ''}
    <form class="card" data-form="outline"><h2>剧情大纲</h2>
      ${field('大纲', 'outline', draft.outline, { textarea: 4, extra: 'required' })}
      <div class="actions"><button class="button" type="submit">保存大纲</button></div>
    </form>
    ${sceneEditor(draft.scenes, draft.locations)}
    ${namedEditor(draft.characters, 'characters')}
    ${namedEditor(draft.locations, 'locations')}
    ${projectEditor()}</div>`;
}

function inspectorBody(): string {
  const shot = activeShot();
  if (!shot) return '<div class="inspector-heading"><h2>镜头信息</h2></div><div class="inspector-section"><p class="empty-text">从左侧选择镜头。</p></div>';
  const heading = `<div class="inspector-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2>${escapeHtml(shot.title)}</h2></div></div>`;
  const references = referencesPanel(project!, shot);
  const details = shotDetails(project!, shot);
  if (tab === 'review') return `${heading}${reviewPanel(project!, shot, activeTake(shot))}${references}${details}`;
  return `${heading}${references}${details}${tab === 'preview' ? audioPanel(project!, shot) : ''}`;
}

function render(): void {
  const position = videoPosition();
  const formerOverview = app.querySelector<HTMLElement>('.overview');
  if (formerOverview && formerOverview.dataset.project === project?.id) {
    overviewScroll = formerOverview.querySelector('.overview-viewport')?.scrollLeft ?? 0;
  }
  const formerWorkspace = app.querySelector<HTMLElement>('.workspace');
  const retainScroll = formerWorkspace?.dataset.view === `${project?.id}/${tab}/${selectedShotId}`;
  const formerMainScroll = formerWorkspace?.querySelector('main')?.scrollTop ?? 0;
  const formerInfoScroll = formerWorkspace?.querySelector('.inspector')?.scrollTop ?? 0;
  const groups = Array.from(app.querySelectorAll<HTMLDetailsElement>('details[data-group][open]'), (entry) => entry.dataset.group);
  picker.innerHTML = projects.length ? `<select aria-label="切换项目" ${busy ? 'disabled' : ''}>${projects.map((item) => `<option value="${escapeHtml(item.id)}" ${item.id === project?.id ? 'selected' : ''}>${escapeHtml(item.title)}</option>`).join('')}</select>` : '';
  document.title = project ? `${project.title} · 导演台` : '导演台';
  if (!project) {
    app.innerHTML = '<main class="empty-state"><h1>从一个新故事开始</h1><p>写下剧情梗概，生成分镜草稿，再导入视频逐镜审查。</p><button type="button" class="button button-primary" data-action="new-project">新建项目</button></main>';
    return;
  }
  if (tab === 'overview') {
    app.innerHTML = `${projectBar()}${overviewView(project, activeShot(), overviewZoom)}`;
    const viewport = app.querySelector('.overview-viewport');
    if (viewport) viewport.scrollLeft = overviewScroll;
  } else if (tab === 'generation') {
    app.innerHTML = `${projectBar()}${generationView(project, selectedBatchId)}`;
    bindGenerationEditor(app, project);
  } else {
    const shot = activeShot();
    const panel = tab === 'draft' ? draftView()
      : tab === 'preview' ? previewView(project, shot)
      : reviewView(project, shot, activeTake(shot));
    app.innerHTML = `${projectBar()}<div class="workspace" data-view="${escapeHtml(`${project.id}/${tab}/${selectedShotId}`)}">${shotList()}<main class="main-panel">${panel}</main><aside class="inspector" id="inspector" aria-label="镜头属性">${inspectorBody()}</aside></div>`;
  }
  for (const entry of app.querySelectorAll<HTMLDetailsElement>('details[data-group]')) {
    entry.open = groups.includes(entry.dataset.group);
  }
  if (retainScroll) {
    app.querySelector('main')!.scrollTop = formerMainScroll;
    app.querySelector('#inspector')!.scrollTop = formerInfoScroll;
  }
  if (tab === 'preview') preview.refresh();
  restoreVideo(position, notify);
}

function generateDraft(): Promise<void> {
  return work('正在生成草稿…', async () => {
    let item = project!;
    const input = app.querySelector<HTMLFormElement>('form[data-form=project]');
    if (input && !input.reportValidity()) return;
    if (input) {
      const fields = new FormData(input);
      const title = formValue(fields, 'title');
      const premise = formValue(fields, 'premise');
      if (title !== item.title || premise !== item.premise) {
        const change: Change = { type: 'update_project', title, premise };
        item = await request<Project>(`${projectUrl(item.id)}/changes`, 'POST', { expected_revision: item.revision, change });
        setProject(item);
      }
    }
    const drafted = await request<Project>(`${projectUrl(item.id)}/draft`, 'POST', { expected_revision: item.revision });
    setProject(drafted);
    notify('草稿已生成');
  });
}

function chooseFile(kind: AssetKind): void {
  const item = project!;
  const shot = activeShot()!;
  const audioOffset = document.querySelector<HTMLInputElement>('#audio-offset');
  if (kind === 'audio' && audioOffset && !audioOffset.reportValidity()) return;
  const offset = Math.round((audioOffset?.valueAsNumber || 0) * item.fps);
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = uploadAccept[kind];
  input.hidden = true;
  document.body.append(input);
  input.addEventListener('cancel', () => input.remove(), { once: true });
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    void work('正在导入素材…', async () => {
      const data = new FormData();
      data.append('kind', kind);
      data.append('file', file);
      data.append('expected_revision', String(item.revision));
      data.append('shot_id', shot.id);
      if (kind === 'audio') data.append('offset_frames', String(offset));
      const { project: updated, asset } = await request<{ project: Project; asset: Asset }>(`${projectUrl(item.id)}/assets`, 'POST', data);
      if (kind === 'video') selectedTakeId = updated.draft.shots.find((entry) => entry.id === shot.id)?.takes.find((take) => take.asset_id === asset.id)?.id ?? null;
      setProject(updated);
      notify(kind === 'video' ? '视频已导入为新版本' : '素材已关联到镜头');
    });
  }, { once: true });
  input.click();
}

function moveShot(offset: number): void {
  const draft = structuredClone(project!.draft);
  const index = draft.shots.findIndex((shot) => shot.id === selectedShotId);
  const shot = draft.shots[index];
  const other = draft.shots[index + offset];
  if (!shot || !other) return;
  [draft.shots[index], draft.shots[index + offset]] = [other, shot];
  void saveChange({ type: 'edit_draft', draft }, '镜序已更新');
}

function nextId(items: { id: string }[], prefix: string): string {
  const highest = items.reduce((value, item) => {
    const suffix = item.id.slice(prefix.length);
    return item.id.startsWith(prefix) && /^\d{1,9}$/.test(suffix) ? Math.max(value, Number(suffix)) : value;
  }, 0);
  const used = new Set(items.map((item) => item.id));
  let number = highest + 1;
  let candidate = `${prefix}${String(number).padStart(2, '0')}`;
  while (used.has(candidate)) {
    number++;
    candidate = `${prefix}${String(number).padStart(2, '0')}`;
  }
  return candidate;
}

function addShot(sceneId: string, after?: string): void {
  const draft = structuredClone(project!.draft);
  const previous = after ?? draft.shots.filter((shot) => shot.scene_id === sceneId).at(-1)?.id;
  const index = draft.shots.findIndex((shot) => shot.id === previous);
  const id = nextId(draft.shots, 'S');
  const shot: Shot = {
    id, scene_id: sceneId, title: '新镜头', action: '', camera: '', duration_frames: project!.fps * 3,
    character_ids: [], reference_requirements: [], reference_asset_ids: [], takes: [], selected_take_id: null,
  };
  draft.shots.splice(index < 0 ? draft.shots.length : index + 1, 0, shot);
  void saveChange({ type: 'edit_draft', draft }, '已添加镜头', { shotId: id });
}

function formValue(form: FormData, name: string): string { return String(form.get(name) ?? '').trim(); }

function openCustomTrackEditor(trigger: HTMLButtonElement, trackId?: string): void {
  if (!project || tab !== 'overview') return;
  const track = project.custom_tracks.find((entry) => entry.id === trackId);
  if (trackId && !track) return;
  app.querySelector('#custom-track-dialog')?.remove();
  const shotId = trigger.dataset.shotId;
  app.insertAdjacentHTML('beforeend', customTrackDialog(project, track, shotId ?? selectedShotId ?? undefined));
  const dialog = app.querySelector<HTMLDialogElement>('#custom-track-dialog')!;
  bindCustomTrackEditor(dialog, project);
  dialog.addEventListener('close', () => {
    dialog.remove();
    trigger.focus({ preventScroll: true });
  }, { once: true });
  dialog.showModal();
  if (shotId) dialog.querySelector<HTMLInputElement>(`.custom-track-entry[data-shot-id="${CSS.escape(shotId)}"] [name=label]`)?.focus();
}

function submitEditor(form: HTMLFormElement): void {
  if (!project) return;
  const fields = new FormData(form);
  const id = form.dataset.id;
  const get = (key: string) => formValue(fields, key);
  const kind = form.dataset.form;
  if (kind === 'custom-track') {
    const track = readCustomTrack(form);
    if (!track) return;
    const tracks = project.custom_tracks.slice();
    const index = tracks.findIndex((entry) => entry.id === track.id);
    if (index < 0) tracks.push(track);
    else tracks[index] = track;
    void saveChange({ type: 'set_custom_tracks', tracks }, '轨道已保存', { trackId: track.id });
    return;
  }
  if (kind === 'generation-batch') {
    const batch = readGenerationBatch(form, project);
    if (!batch) return;
    const batches = project.generation_batches.slice();
    const index = batches.findIndex((entry) => entry.id === batch.id);
    if (index < 0) batches.push(batch);
    else batches[index] = batch;
    void saveChange({ type: 'set_generation_batches', batches }, '生成批次已保存', { batchId: batch.id });
    return;
  }
  if (kind === 'project') {
    void saveChange({ type: 'update_project', title: get('title'), premise: get('premise') });
    return;
  }
  if (kind === 'comment') {
    const take = activeTake();
    const shot = activeShot();
    if (!shot || !take) return;
    void saveChange(reviewComment(shot, take, get('text')), '意见已记录');
    return;
  }
  if (kind === 'move-audio' && id) {
    void saveChange({ type: 'move_audio', cue_id: id, offset_frames: Math.round(Number(get('offset')) * project.fps) }, '音频起点已保存');
    return;
  }
  if (!hasDraft()) return;
  const draft = structuredClone(project.draft);
  if (kind === 'outline') draft.outline = get('outline');
  else if (kind === 'entity' || kind === 'new-entity') {
    const collection = form.dataset.collection as 'characters' | 'locations';
    const properties = { name: get('name'), description: get('description') };
    if (kind === 'new-entity') draft[collection].push({ id: nextId(draft[collection], collection === 'characters' ? 'C' : 'L'), ...properties });
    else {
      const entity = draft[collection].find((item) => item.id === id);
      if (!entity) return;
      Object.assign(entity, properties);
    }
  } else if (kind === 'scene' || kind === 'new-scene') {
    const properties = { title: get('title'), location_id: get('location_id'), description: get('description') };
    if (kind === 'new-scene') draft.scenes.push({ id: nextId(draft.scenes, 'A'), ...properties });
    else {
      const scene = draft.scenes.find((item) => item.id === id);
      if (!scene) return;
      Object.assign(scene, properties);
    }
  } else if (kind === 'shot') {
    const shot = draft.shots.find((item) => item.id === id);
    if (!shot) return;
    Object.assign(shot, {
      title: get('title'), action: get('action'), camera: get('camera'), scene_id: get('scene_id'),
      duration_frames: Math.max(1, Math.round(Number(get('duration')) * project.fps)),
      character_ids: fields.getAll('character_ids').map(String),
      reference_requirements: get('reference_requirements').split('\n').map((line) => line.trim()).filter(Boolean),
    });
  } else return;
  void saveChange({ type: 'edit_draft', draft });
}

function switchTab(next: Tab): void {
  if (tab === next) return;
  preview.pause();
  tab = next;
  render();
}

function togglePreview(): void {
  if (preview.active) preview.pause();
  else if (project) void preview.play(project);
}

document.addEventListener('click', (event) => {
  if (busy || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('button[data-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  const id = button.dataset.id;
  const shot = activeShot();
  const take = activeTake(shot);
  switch (action) {
    case 'new-project': projectDialog.showModal(); break;
    case 'close-new-project': projectDialog.close(); break;
    case 'tab': switchTab(button.dataset.tab as Tab); break;
    case 'shot':
      if (id) {
        selection(id);
        if (tab === 'overview') app.querySelector<HTMLElement>('.overview-clip[aria-current=true]')?.focus({ preventScroll: true });
      }
      break;
    case 'overview-zoom-in': overviewZoom = zoomOverview(app, overviewZoom, overviewZoom + 1); break;
    case 'overview-zoom-out': overviewZoom = zoomOverview(app, overviewZoom, overviewZoom - 1); break;
    case 'overview-zoom-fit': overviewZoom = zoomOverview(app, overviewZoom, 0); break;
    case 'custom-track-new': openCustomTrackEditor(button); break;
    case 'custom-track-edit': if (id) openCustomTrackEditor(button, id); break;
    case 'custom-track-close': button.closest('dialog')?.close(); break;
    case 'custom-track-delete': {
      const track = project?.custom_tracks.find((entry) => entry.id === id);
      if (track && project && window.confirm(`删除轨道「${track.title}」及其标注？`)) {
        const tracks = project.custom_tracks.filter((entry) => entry.id !== track.id);
        void saveChange({ type: 'set_custom_tracks', tracks }, '轨道已删除', { trackId: null });
      }
      break;
    }
    case 'generation-new': selectedBatchId = ''; render(); break;
    case 'generation-select':
      if (id) {
        selectedBatchId = id;
        if (tab === 'generation') render();
        else switchTab('generation');
      }
      break;
    case 'generation-delete':
      if (id && project) {
        const batches = project.generation_batches.filter((batch) => batch.id !== id);
        void saveChange({ type: 'set_generation_batches', batches }, '生成批次已移除', { batchId: null });
      }
      break;
    case 'overview-edit':
    case 'overview-review':
      if (id) {
        tab = action === 'overview-edit' ? 'draft' : 'review';
        selection(id, button.dataset.take ?? null);
      }
      break;
    case 'take': selectedTakeId = id ?? null; render(); break;
    case 'generate-draft': void generateDraft(); break;
    case 'move-shot': moveShot(Number(button.dataset.step)); break;
    case 'add-shot': if (button.dataset.scene) addShot(button.dataset.scene, button.dataset.after); break;
    case 'toggle-preview': togglePreview(); break;
    case 'preview-reference': {
      const assetId = button.dataset.asset;
      const owner = shots().find((item) => item.id === id);
      if (!project || !owner || !assetId) break;
      if (owner.id !== selectedShotId) {
        selection(owner.id);
        app.querySelector<HTMLElement>(`.overview-reference[data-id="${CSS.escape(owner.id)}"]`)?.focus({ preventScroll: true });
      }
      if (preview.active) preview.pause();
      currentVideo()?.pause();
      openReferencePreview(project, owner, assetId);
      break;
    }
    case 'upload': chooseFile(button.dataset.kind as AssetKind); break;
    case 'remove-reference': if (id && shot) void saveChange({ type: 'remove_reference', shot_id: shot.id, asset_id: id }); break;
    case 'remove-audio': if (id) void saveChange({ type: 'remove_audio', cue_id: id }, '音频已移除'); break;
    case 'take-status': if (shot && take) void saveChange({ type: 'set_take_status', shot_id: shot.id, take_id: take.id, status: button.dataset.status as TakeStatus }); break;
    case 'select-take': if (shot && take) void saveChange({ type: 'select_take', shot_id: shot.id, take_id: take.id }, '已选用此版本'); break;
    case 'seek-video': seekVideo(Number(button.dataset.ms)); break;
  }
});

document.addEventListener('focusin', (event) => {
  if (event.target instanceof HTMLTextAreaElement && event.target.form?.dataset.form === 'comment') currentVideo()?.pause();
  if (event.target instanceof HTMLInputElement && tab === 'preview' && event.target.closest('.inspector') && preview.active) preview.pause();
});

document.addEventListener('submit', (event) => {
  if (!(event.target instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (busy) return;
  const form = event.target;
  if (form === createProjectForm) {
    const data = new FormData(form);
    void work('正在创建项目', async () => {
      const item = await request<Project>('/api/projects', 'POST', { title: formValue(data, 'title'), premise: formValue(data, 'premise') });
      projectDialog.close();
      createProjectForm.reset();
      setProject(item);
    });
  } else submitEditor(form);
});

document.addEventListener('input', (event) => {
  if (!(event.target instanceof HTMLInputElement)) return;
  if (event.target.id === 'preview-seek') preview.seek(event.target.valueAsNumber);
  if (event.target.id === 'overview-zoom-range' && !busy) overviewZoom = zoomOverview(app, overviewZoom, event.target.valueAsNumber);
});

app.addEventListener('wheel', (event) => {
  if (busy || !event.ctrlKey || !event.deltaY || !(event.target instanceof Element) || !event.target.closest('.overview-viewport')) return;
  event.preventDefault();
  overviewZoom = zoomOverview(app, overviewZoom, overviewZoom + (event.deltaY < 0 ? 1 : -1), event.clientX);
}, { passive: false });

app.addEventListener('change', (event) => {
  if (busy || !(event.target instanceof HTMLSelectElement) || event.target.id !== 'overview-shot-jump') return;
  selection(event.target.value);
  const clip = app.querySelector<HTMLElement>('.overview-clip[aria-current=true]');
  clip?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  app.querySelector<HTMLElement>('#overview-shot-jump')?.focus({ preventScroll: true });
});

picker.addEventListener('change', (event) => {
  if (!(event.target instanceof HTMLSelectElement) || busy) return;
  const id = event.target.value;
  void work('正在打开项目', async () => {
    setProject(await request<Project>(projectUrl(id)));
  });
});

document.addEventListener('keydown', (event) => {
  if (busy || !project || tab === 'generation' || document.querySelector('dialog[open]') || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (event.target instanceof Element && event.target.closest('button,input,select,textarea,a,video,summary')) return;
  if (tab === 'preview' && event.code === 'Space' && shots().length) {
    event.preventDefault();
    togglePreview();
  }
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    const offset = event.key === 'ArrowLeft' ? -1 : 1;
    const index = shots().findIndex((shot) => shot.id === selectedShotId);
    const target = shots()[index + offset];
    if (target) {
      event.preventDefault();
      selection(target.id);
    }
  }
});

const preview = new Preview(app, () => project, (id) => {
  selectedShotId = id;
  selectedTakeId = null;
  app.querySelector<HTMLElement>('#inspector')!.innerHTML = inspectorBody();
}, notify);

render();
void work('正在读取项目', async () => {
  projects = await request<ProjectSummary[]>('/api/projects');
  const last = localStorage.getItem('director-console.project');
  const entry = projects.find((item) => item.id === last) ?? projects[0];
  if (entry) setProject(await request<Project>(projectUrl(entry.id)));
  else render();
});
