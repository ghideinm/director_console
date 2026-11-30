import { bindCustomTrackEditor } from './modules/custom-tracks.js';
import { canRetryMarkerImage, rebaseChange, unchangedBatch, unchangedShot } from './modules/edit-conflict.js';
import { EditorDrafts } from './modules/editor-drafts.js';
import { checkSelectedExport, downloadSelectedExport, exportChecklist, planExport } from './modules/export.js';
import { bindGenerationEditor, generationView, readGenerationBatch } from './modules/generation.js';
import { bindOverviewMarkers, overviewView, zoomOverview } from './modules/overview.js';
import { showOverviewPosition } from './modules/overview-position.js';
import { audioPanel, Preview, previewView } from './modules/preview.js';
import { assetById, projectUrl, reviewedTake, sceneGroups, timedShots } from './modules/project.js';
import type { Asset, AssetKind, Change, CustomTrackEntry, Draft, Entity, Project, ProjectSummary, ReviewRegion, Scene, Shot, Tab, Take, TakeStatus } from './modules/project.js';
import { openImagePreview, openReferencePreview, referencesPanel } from './modules/references.js';
import { currentVideo, restoreVideo, reviewComment, reviewPanel, reviewView, seekVideo, videoPosition } from './modules/review.js';
import { timelinePanel } from './modules/timeline-panel.js';
import type { TimelineKind, TimelineTarget } from './modules/timeline-panel.js';
import { escapeHtml, frameSeconds, shotDetails, statusClass, statuses } from './modules/view.js';

const app = document.querySelector<HTMLDivElement>('#app')!;
const picker = document.querySelector<HTMLDivElement>('#project-picker')!;
const workStatus = document.querySelector<HTMLSpanElement>('#work-status')!;
const notifications = document.querySelector<HTMLDivElement>('#notifications')!;
const conflictPanel = document.querySelector<HTMLElement>('.edit-conflict')!;
const conflictMessage = conflictPanel.querySelector<HTMLElement>('[data-edit-conflict-message]')!;
const conflictRetry = conflictPanel.querySelector<HTMLButtonElement>('[data-action=edit-conflict-retry]')!;
const conflictReload = conflictPanel.querySelector<HTMLButtonElement>('[data-action=edit-conflict-reload]')!;
const projectDialog = document.querySelector<HTMLDialogElement>('#project-dialog')!;
const createProjectForm = document.querySelector<HTMLFormElement>('#create-project')!;
const drafts = new EditorDrafts();
const tabs: Record<Tab, string> = { overview: '总览', draft: '剧情与分镜', generation: '生成批次', preview: '有声预演', review: '视频审查' };
const uploadAccept: Record<AssetKind, string> = { image: 'image/*', audio: 'audio/*', video: 'video/mp4,video/webm,.mp4,.webm' };

let projects: ProjectSummary[] = [];
let project: Project | null = null;
let tab: Tab = 'draft';
let selectedShotId: string | null = null;
let selectedTakeId: string | null = null;
let selectedBatchId: string | null = null;
let overviewZoom = 0;
let overviewScroll = 0;
let overviewFrame: number | null = null;
let timelineTarget: TimelineTarget | null = null;
let timelineTrigger: HTMLButtonElement | undefined;
let releaseTimelinePreview: (() => void) | undefined;
let releaseOverviewMarkers: (() => void) | undefined;
let releaseReviewRegion: (() => void) | undefined;
let timelineReturn: { shotId: string | null; takeId: string | null; zoom: number; scroll: number } | null = null;
let busy = false;
let notificationTimeout = 0;
let unloadGuard = false;
let exportConflict: { projectId: string; seen: number; latest: string | null } | null = null;
let draftFailure: { projectId: string; message: string } | null = null;

type RevisionWrite = (revision: number) => Promise<void>;

interface ProjectEdit {
  base: Project;
  label: string;
  form?: HTMLFormElement;
  rebase: (latest: Project) => RevisionWrite | null;
}

interface EditConflict {
  base: Project;
  intent?: ProjectEdit;
  form?: HTMLFormElement;
  version: number | null;
  retry: RevisionWrite | null;
  inputChanged: boolean;
}

let editConflict: EditConflict | null = null;

function shots(): Shot[] { return project?.draft?.shots ?? []; }

function hasDraft(item = project): boolean {
  if (!item) return false;
  const { outline, shots, scenes, locations, characters } = item.draft;
  return !!(outline.trim() || shots.length || scenes.length || locations.length || characters.length);
}

function activeShot(): Shot | undefined { return shots().find((shot) => shot.id === selectedShotId); }

function activeTake(shot = activeShot()): Take | undefined {
  return shot ? reviewedTake(shot, selectedTakeId) : undefined;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function request<T>(url: string, method = 'GET', body?: object): Promise<T> {
  const form = body instanceof FormData;
  const response = await fetch(url, {
    method,
    cache: method === 'GET' ? 'no-store' : undefined,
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
  const editorError = error && app.querySelector<HTMLElement>('.timeline-panel [data-timeline-error]');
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

function updateConflictPanel(): void {
  const conflict = editConflict;
  conflictPanel.hidden = !conflict;
  const recheck = conflict?.version === null && !!conflict.intent && !conflict.inputChanged;
  conflictRetry.textContent = recheck ? '重新核对最新版' : '保留修改并重试';
  conflictRetry.disabled = busy || (!recheck && (!conflict?.retry || conflict.inputChanged));
  conflictReload.disabled = busy;
  for (const form of app.querySelectorAll<HTMLFormElement>('form')) {
    form.inert = !!conflict && conflict.form !== form;
  }
  const projectPicker = picker.querySelector('select');
  if (projectPicker) projectPicker.disabled = busy || !!conflict;
  if (!conflict) return;
  if (conflict.inputChanged) {
    conflictMessage.textContent = '已保留你后来输入的修改，点原表单的保存按钮重新核对。';
  } else if (conflict.version === null) {
    conflictMessage.textContent = '暂时无法读取最新版，你的输入和已选文件仍在。连接恢复后再核对或载入最新版。';
  } else if (conflict.retry) {
    conflictMessage.textContent = `项目已更新到修订 ${conflict.version}。这次修改可以在最新版上重试。`;
  } else {
    conflictMessage.textContent = `项目已更新到修订 ${conflict.version}，当前操作无法安全重试。你的输入仍在，可先核对或复制，再载入最新版。`;
  }
}

async function inspectConflict(base: Project, intent?: ProjectEdit): Promise<void> {
  const latest = await request<Project>(projectUrl(base.id)).catch(() => null);
  editConflict = {
    base, intent,
    form: intent ? intent.form : app.querySelector<HTMLFormElement>('form[data-form=project]') ?? undefined,
    version: latest?.revision ?? null,
    retry: latest && intent && latest.revision > base.revision ? intent.rebase(latest) : null,
    inputChanged: false,
  };
  updateConflictPanel();
}

async function work(label: string, action: () => Promise<void>, edit?: ProjectEdit): Promise<void> {
  if (busy) return;
  const focused = document.activeElement;
  busy = true;
  app.inert = true;
  createProjectForm.inert = true;
  preview.pause();
  workStatus.textContent = label;
  picker.querySelector('select')?.setAttribute('disabled', '');
  conflictRetry.disabled = conflictReload.disabled = true;
  try {
    await action();
  } catch (error) {
    if (error instanceof HttpError && error.status === 409 && project) {
      await inspectConflict(edit?.base ?? project, edit);
    } else {
      notify(error instanceof Error ? error.message : String(error), true);
    }
  } finally {
    busy = false;
    app.inert = false;
    createProjectForm.inert = false;
    workStatus.textContent = '';
    updateConflictPanel();
    updateDraftControls();
    if (focused instanceof HTMLElement && focused.isConnected && focused !== document.body && document.activeElement === document.body) {
      focused.focus({ preventScroll: true });
    }
  }
}

function sendEdit(edit: ProjectEdit, write: RevisionWrite, revision: number): Promise<void> {
  return work(edit.label, async () => {
    if (editConflict) editConflict.retry = null;
    await write(revision);
    editConflict = null;
  }, edit);
}

function submitEdit(edit: ProjectEdit, write: RevisionWrite): Promise<void> {
  if (editConflict) return work('正在重新核对项目修订', () => inspectConflict(edit.base, edit));
  if (!confirmLeavingEditors(edit.form)) return Promise.resolve();
  return sendEdit(edit, write, edit.base.revision);
}

function reloadConflict(): void {
  const conflict = editConflict;
  if (!conflict || !window.confirm('载入最新版会放弃当前未保存的修改。继续吗？')) return;
  void work('正在载入最新版', async () => {
    const latest = await request<Project>(projectUrl(conflict.base.id));
    editConflict = null;
    timelineTarget = null;
    timelineTrigger = undefined;
    setProject(latest);
  });
}

function setProject(item: Project): void {
  preview.pause();
  if (exportConflict && (exportConflict.projectId !== item.id || exportConflict.seen !== item.revision)) exportConflict = null;
  if (project?.id !== item.id) {
    draftFailure = null;
    const reviewShot = item.draft.shots.find((shot) => shot.selected_take_id)
      ?? item.draft.shots.find((shot) => shot.takes.length > 0);
    selectedShotId = reviewShot?.id ?? null;
    selectedTakeId = null;
    selectedBatchId = null;
    overviewZoom = 0;
    overviewScroll = 0;
    overviewFrame = null;
    timelineTarget = timelineReturn = null;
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

interface ChangeFocus { shotId?: string; batchId?: string | null; timeline?: TimelineTarget }

function saveChange(change: Change, message = '已保存', focus?: ChangeFocus, form?: HTMLFormElement): Promise<void> {
  const item = project!;
  const send = (pending: Change): RevisionWrite => async (revision) => {
    const updated = await request<Project>(`${projectUrl(item.id)}/changes`, 'POST', {
      expected_revision: revision,
      change: pending,
    });
    if (focus?.shotId) selectedShotId = focus.shotId;
    if (focus?.batchId !== undefined) selectedBatchId = focus.batchId;
    if (focus?.timeline) timelineTarget = focus.timeline;
    setProject(updated);
    if (pending.type === 'add_comment' && pending.region) seekVideo(pending.at_ms, pending.region);
    notify(message);
  };
  return submitEdit({
    base: item, label: '正在保存', form,
    rebase: (latest) => {
      const merged = rebaseChange(item, change, latest);
      return merged ? send(merged) : null;
    },
  }, send(change));
}

function selection(id: string, takeId: string | null = null): boolean {
  if (!confirmLeavingEditors()) return false;
  preview.pause();
  selectedShotId = id;
  selectedTakeId = takeId;
  preview.frame = timedShots(project!).find(({ shot }) => shot.id === id)?.start ?? 0;
  if (tab === 'overview') overviewFrame = preview.frame;
  render();
  return true;
}

function paintOverviewPosition(frame: number | null, reveal = false): boolean {
  if (!project || tab !== 'overview') return false;
  const timing = timedShots(project);
  const total = timing.at(-1)?.end ?? 0;
  if (!total) return false;
  const fallback = timing.find(({ shot }) => shot.id === selectedShotId)?.start ?? 0;
  const at = Math.max(0, Math.min(total - 1, Math.floor(frame ?? fallback)));
  const part = timing.find(({ end }) => at < end)!;
  overviewFrame = at;
  showOverviewPosition(app, at, total, project.fps, part.shot.id, reveal);
  const jump = app.querySelector<HTMLSelectElement>('#overview-shot-jump');
  if (jump) jump.value = part.shot.id;
  return true;
}

function seekOverview(frame: number, reveal = false): boolean {
  if (!project || !Number.isFinite(frame)) return false;
  if (!timelineTarget) {
    const timing = timedShots(project);
    const at = timing.find(({ end }) => frame < end) ?? timing.at(-1);
    if (!at || (at.shot.id !== selectedShotId && !selection(at.shot.id))) return false;
    preview.frame = Math.max(at.start, Math.min(at.end - 1, frame));
  }
  return paintOverviewPosition(frame, reveal);
}

function projectBar(plan?: ReturnType<typeof planExport>): string {
  const tabButtons = Object.entries(tabs).map(([id, name]) =>
    `<button type="button" class="tab" data-action="tab" data-tab="${id}" ${tab === id ? 'aria-current="page"' : ''}>${name}</button>`).join('');
  const action = tab === 'draft' && !hasDraft()
    ? '<button class="button button-primary" type="button" data-action="generate-draft">生成整套草稿</button>'
    : plan?.selected
      ? `<button class="button button-primary" type="button" data-action="export-selected" data-revision="${project!.revision}">下载 ${plan.selected}${plan.selected < plan.total ? ` / ${plan.total}` : ''} 镜 ZIP</button>`
      : '';
  const back = timelineReturn && tab !== 'overview' ? '<button type="button" class="button" data-action="timeline-return">返回总览定位</button>' : '';
  const cancel = tab !== 'overview' ? '<button type="button" class="button" data-action="editor-cancel" hidden>取消本页修改</button>' : '';
  const status = tab === 'review' ? `<aside class="export-conflict" data-export-conflict ${exportConflict ? '' : 'hidden'}>
    <p role="status" data-export-message>${escapeHtml(exportConflictMessage())}</p>
    <button type="button" class="button" data-action="export-refresh">载入最新审查</button></aside>` : '';
  return `<div class="project-bar"><nav class="tabs" aria-label="项目工作区">${tabButtons}</nav><div class="project-actions">${back}${cancel}${action}</div></div>${status}`;
}

function exportConflictMessage(): string {
  if (!exportConflict) return '';
  const { seen, latest } = exportConflict;
  const newer = latest && /^\d+$/.test(latest) ? `项目已更新到修订 ${latest}` : '项目已更新';
  return `当前审查页显示修订 ${seen}，${newer}。请载入最新版核对镜序和选用版本后再导出。`;
}

function exportSelected(): void {
  const item = project;
  if (!item || tab !== 'review') return;
  void work('正在核对交剪修订', async () => {
    const result = await checkSelectedExport(item);
    if ('currentRevision' in result) {
      exportConflict = { projectId: item.id, seen: item.revision, latest: result.currentRevision };
      const status = app.querySelector<HTMLElement>('[data-export-conflict]');
      if (status) {
        status.querySelector<HTMLElement>('[data-export-message]')!.textContent = exportConflictMessage();
        status.hidden = false;
      }
      return;
    }
    downloadSelectedExport(result.url);
    notify('正在生成交剪包，完成后由浏览器下载。');
  });
}

function refreshExportReview(): void {
  const item = project;
  if (!item || tab !== 'review' || !confirmLeavingEditors()) return;
  void work('正在载入最新审查', async () => {
    const latest = await request<Project>(projectUrl(item.id));
    selectedTakeId = latest.draft.shots.find((shot) => shot.id === selectedShotId)?.selected_take_id ?? null;
    exportConflict = null;
    setProject(latest);
  });
}

function shotList(): string {
  const draft = project!.draft;
  const groups = sceneGroups(project!, timedShots(project!)).map(({ scene, shots: sceneShots }) => {
    const index = draft.scenes.indexOf(scene);
    const buttons = sceneShots.map((shot) => {
      const take = reviewedTake(shot);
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

function entityForm(collection: 'characters' | 'locations', item?: Entity): string {
  const label = collection === 'characters' ? '人物' : '场景';
  return `<form class="draft-row stack" data-form="${item ? 'entity' : 'new-entity'}" data-collection="${collection}" data-id="${escapeHtml(item?.id ?? '')}">
    ${field(`${label}名称`, 'name', item?.name ?? '', { extra: 'required' })}
    ${field('设定', 'description', item?.description ?? '', { textarea: 2 })}
    <div class="actions"><button class="button button-small" type="submit">${item ? '保存' : '添加'}${label}</button></div>
  </form>`;
}

function namedEditor(items: Entity[], collection: 'characters' | 'locations'): string {
  const label = collection === 'characters' ? '人物' : '场景';
  return `<details class="card draft-block" data-group="${collection}"><summary>${label}（${items.length}）</summary><div class="draft-rows">
    ${items.map((item) => entityForm(collection, item)).join('')}
    <details class="draft-row append-editor"><summary>添加${label}</summary>${entityForm(collection)}</details></div></details>`;
}

function locationField(locations: Entity[], selected = ''): string {
  return `<label class="field">所属场景<select name="location_id" required>${locations.map((location) => `<option value="${escapeHtml(location.id)}" ${location.id === selected ? 'selected' : ''}>${escapeHtml(location.name)}</option>`).join('')}</select></label>`;
}

function sceneForm(locations: Entity[], scene?: Scene): string {
  if (!locations.length) return '<p class="empty-text">先添加一个场景，再建立场次。</p>';
  return `<form class="draft-row stack" data-form="${scene ? 'scene' : 'new-scene'}" data-id="${escapeHtml(scene?.id ?? '')}">
    ${field('场次名', 'title', scene?.title ?? '', { extra: 'required' })}
    ${locationField(locations, scene?.location_id)}
    ${field('发生的事', 'description', scene?.description ?? '', { textarea: 2 })}
    <div class="actions"><button class="button button-small" type="submit">${scene ? '保存场次' : '添加场次'}</button>
    ${scene ? `<button class="button button-small" type="button" data-action="add-shot" data-scene="${escapeHtml(scene.id)}">在本场加镜头</button>` : ''}</div>
  </form>`;
}

function sceneEditor(scenes: Scene[], locations: Entity[]): string {
  return `<details class="card draft-block" data-group="scenes"><summary>场次（${scenes.length}）</summary><div class="draft-rows">
    ${scenes.map((scene) => sceneForm(locations, scene)).join('')}
    ${locations.length ? `<details class="draft-row append-editor"><summary>添加场次</summary>${sceneForm(locations)}</details>` : sceneForm(locations)}</div></details>`;
}

function shotEditor(shot: Shot, draft: Draft, create = false): string {
  const index = draft.shots.indexOf(shot);
  const canMove = (offset: number) => !!draft.shots[index + offset];
  return `<form class="card" data-form="${create ? 'new-shot' : 'shot'}" data-id="${escapeHtml(shot.id)}">
    <div class="panel-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2>镜头要求</h2></div>
      ${create ? '' : `<div class="actions"><button class="button button-small" type="button" data-action="move-shot" data-step="-1" ${canMove(-1) ? '' : 'disabled'}>前移</button><button class="button button-small" type="button" data-action="move-shot" data-step="1" ${canMove(1) ? '' : 'disabled'}>后移</button><button class="button button-small" type="button" data-action="add-shot" data-scene="${escapeHtml(shot.scene_id)}" data-after="${escapeHtml(shot.id)}">加一镜</button></div>`}</div>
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
    const failure = draftFailure?.projectId === project!.id ? draftFailure.message : '';
    return `<div class="stack"><div class="editor-bar"><h1>剧情与分镜</h1></div>${projectEditor()}
      <p class="draft-generation-error" data-draft-error role="alert" ${failure ? '' : 'hidden'}>${escapeHtml(failure)}</p>
      <div class="actions"><button class="button" type="button" data-action="tab" data-tab="overview">从总览手动搭建</button></div></div>`;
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
  for (const video of app.querySelectorAll('video')) video.pause();
  releaseTimelinePreview?.();
  releaseTimelinePreview = undefined;
  releaseOverviewMarkers?.();
  releaseOverviewMarkers = undefined;
  releaseReviewRegion?.();
  releaseReviewRegion = undefined;
  const detailScroll = app.querySelector('.timeline-panel-body')?.scrollTop ?? 0;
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
    drafts.capture(document);
    updateDraftControls();
    return;
  }
  if (tab === 'overview') {
    const draft = project.draft;
    const details = timelineTarget ? timelinePanel(project, timelineTarget, activeShot(), {
      entity: entityForm,
      scene: (scene) => sceneForm(draft.locations, scene),
      shot: (shot) => shot ? shotEditor(shot, draft)
        : draft.scenes.length ? shotEditor(blankShot(draft, timelineTarget?.context?.id ?? activeShot()?.scene_id ?? draft.scenes[0].id, project!.fps), draft, true)
          : '<p class="empty-text">先添加场次，再建立分镜。</p>',
    }) : '';
    app.innerHTML = `${projectBar()}${overviewView(project, activeShot(), overviewZoom)}${details}`;
    const viewport = app.querySelector('.overview-viewport');
    if (viewport) viewport.scrollLeft = overviewScroll;
    releaseOverviewMarkers = bindOverviewMarkers(app);
    paintOverviewPosition(overviewFrame);
    const inspector = app.querySelector<HTMLElement>('.timeline-panel');
    if (inspector) {
      releaseTimelinePreview = bindCustomTrackEditor(inspector, project);
      bindGenerationEditor(inspector, project);
      inspector.querySelector('.timeline-panel-body')!.scrollTop = detailScroll;
    }
  } else if (tab === 'generation') {
    app.innerHTML = `${projectBar()}${generationView(project, selectedBatchId)}`;
    bindGenerationEditor(app, project);
  } else {
    const shot = activeShot();
    const plan = tab === 'review' ? planExport(project) : undefined;
    const panel = tab === 'draft' ? draftView()
      : tab === 'preview' ? previewView(project, shot)
      : reviewView(project, shot, activeTake(shot));
    app.innerHTML = `${projectBar(plan)}<div class="workspace" data-view="${escapeHtml(`${project.id}/${tab}/${selectedShotId}`)}">${shotList()}<main class="main-panel">${plan ? exportChecklist(plan) : ''}${panel}</main><aside class="inspector" id="inspector" aria-label="镜头属性">${inspectorBody()}</aside></div>`;
  }
  for (const entry of app.querySelectorAll<HTMLDetailsElement>('details[data-group]')) {
    entry.open = groups.includes(entry.dataset.group);
  }
  if (retainScroll) {
    app.querySelector('main')!.scrollTop = formerMainScroll;
    app.querySelector('#inspector')!.scrollTop = formerInfoScroll;
  }
  if (tab === 'preview') preview.refresh();
  releaseReviewRegion = restoreVideo(position, notify);
  drafts.capture(document);
  updateDraftControls();
}

function generateDraft(): Promise<void> {
  if (!project || hasDraft()) return Promise.resolve();
  const input = app.querySelector<HTMLFormElement>('form[data-form=project]');
  if (input && !input.reportValidity()) return Promise.resolve();
  const base = project;
  const fields = input ? new FormData(input) : null;
  const desired = { type: 'update_project' as const, title: fields ? formValue(fields, 'title') : base.title,
    premise: fields ? formValue(fields, 'premise') : base.premise };
  const showFailure = (message: string) => {
    draftFailure = message ? { projectId: base.id, message } : null;
    const notice = app.querySelector<HTMLElement>('[data-draft-error]');
    if (notice) {
      notice.textContent = message;
      notice.hidden = !message;
    }
  };
  const attempt = (snapshot: Project, change: typeof desired): RevisionWrite => async (revision) => {
    showFailure('');
    let item = snapshot;
    try {
      if (change.title !== item.title || change.premise !== item.premise) {
        item = await request<Project>(`${projectUrl(item.id)}/changes`, 'POST', { expected_revision: revision, change });
      }
      if (item !== project) {
        setProject(item);
        edit.form = app.querySelector<HTMLFormElement>('form[data-form=project]') ?? undefined;
      }
      const drafted = await request<Project>(`${projectUrl(item.id)}/draft`, 'POST', { expected_revision: item.revision });
      setProject(drafted);
      notify('草稿已生成');
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) throw error;
      showFailure(error instanceof Error ? error.message : String(error));
    }
  };
  const edit: ProjectEdit = {
    base, label: '正在生成草稿…', form: input ?? undefined,
    rebase: (latest) => {
      if (hasDraft(latest)) return null;
      const merged = rebaseChange(base, desired, latest);
      return merged?.type === 'update_project' && merged.premise === desired.premise ? attempt(latest, merged) : null;
    },
  };
  return submitEdit(edit, attempt(base, desired));
}

function chooseFile(kind: AssetKind, batchId?: string): void {
  const item = project!;
  const batch = batchId && item.generation_batches.find((entry) => entry.id === batchId);
  const shot = activeShot();
  if (batchId ? !batch || batch.mode !== 'shared_clip' || kind !== 'video' : !shot) return;
  if (batch && drafts.hasChanges(app)) {
    notify('请先保存批次区间，再导入共用原片。', true);
    return;
  }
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
    const send: RevisionWrite = async (revision) => {
      const data = new FormData();
      data.append('kind', kind);
      data.append('file', file);
      data.append('expected_revision', String(revision));
      if (batch) data.append('generation_batch_id', batch.id);
      else data.append('shot_id', shot!.id);
      if (kind === 'audio') data.append('offset_frames', String(offset));
      const { project: updated, asset } = await request<{ project: Project; asset: Asset }>(`${projectUrl(item.id)}/assets`, 'POST', data);
      if (!batch && kind === 'video') selectedTakeId = updated.draft.shots.find((entry) => entry.id === shot!.id)?.takes.find((take) => take.asset_id === asset.id)?.id ?? null;
      if (!batch && shot && tab === 'overview' && timelineTarget) {
        if (kind === 'audio') {
          const cue = updated.audio.find((entry) => entry.asset_id === asset.id);
          timelineTarget = { kind: 'audio', id: cue?.id, shotId: shot.id };
        } else timelineTarget = { kind: kind === 'image' ? 'reference' : 'review', id: shot.id, entryId: kind === 'image' ? asset.id : selectedTakeId ?? undefined };
      }
      setProject(updated);
      notify(batch ? `共用原片已导入，${batch.segments.length} 镜可审查` : kind === 'video' ? '视频已导入为新版本' : '素材已关联到镜头');
    };
    void submitEdit({
      base: item, label: batch ? '正在读取原片帧区间' : '正在导入素材…',
      rebase: (latest) => (batch ? unchangedBatch(item, latest, batch.id) : unchangedShot(item, latest, shot!.id)) ? send : null,
    }, send);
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

function blankShot(draft: Draft, sceneId: string, fps: number): Shot {
  return { id: nextId(draft.shots, 'S'), scene_id: sceneId, title: '新镜头', action: '', camera: '', duration_frames: fps * 3,
    character_ids: [], reference_requirements: [], reference_asset_ids: [], takes: [], selected_take_id: null };
}

function addShot(sceneId: string, after?: string): void {
  const draft = structuredClone(project!.draft);
  const previous = after ?? draft.shots.filter((shot) => shot.scene_id === sceneId).at(-1)?.id;
  const index = draft.shots.findIndex((shot) => shot.id === previous);
  const shot = blankShot(draft, sceneId, project!.fps);
  draft.shots.splice(index < 0 ? draft.shots.length : index + 1, 0, shot);
  void saveChange({ type: 'edit_draft', draft }, '已添加镜头', {
    shotId: shot.id, timeline: tab === 'overview' ? { kind: 'shot', id: shot.id } : undefined,
  });
}

function formValue(form: FormData, name: string): string { return String(form.get(name) ?? '').trim(); }

function confirmLeavingEditors(except?: HTMLFormElement, root: ParentNode = app): boolean {
  return !drafts.hasChanges(root, except) || window.confirm('有未保存的修改。放弃修改并继续吗？');
}

function openTimeline(target: TimelineTarget, trigger?: HTMLButtonElement): boolean {
  if (!project || tab !== 'overview' || !confirmLeavingEditors()) return false;
  if (trigger && !trigger.closest('.timeline-panel')) timelineTrigger = trigger;
  timelineTarget = target;
  const shotId = target.shotId ?? (['shot', 'reference', 'review'].includes(target.kind) ? target.id : undefined);
  const shot = shots().find((item) => item.id === shotId);
  if (shot) {
    preview.frame = timedShots(project).find((part) => part.shot.id === shot.id)?.start ?? 0;
    if (trigger && !trigger.closest('.timeline-panel')) {
      const audio = target.kind === 'audio' ? project.audio.find((cue) => cue.id === target.id) : undefined;
      const mark = target.kind === 'custom' ? project.custom_tracks.find((track) => track.id === target.id)
        ?.entries.find((entry) => entry.id === target.entryId) : undefined;
      overviewFrame = preview.frame + (audio?.offset_frames ?? mark?.offset_frames ?? 0);
    }
    selectedShotId = shot.id;
    selectedTakeId = target.kind === 'review' ? reviewedTake(shot, target.entryId)?.id ?? null : null;
  }
  render();
  const panel = app.querySelector<HTMLElement>('.timeline-panel')!;
  panel.querySelector('.timeline-panel-body')!.scrollTop = 0;
  panel.querySelector<HTMLElement>('#timeline-panel-title')?.focus({ preventScroll: true });
  if (target.kind === 'batch' && target.shotId) {
    const row = panel.querySelector<HTMLElement>(`.generation-segment[data-shot-id="${CSS.escape(target.shotId)}"]`);
    const body = panel.querySelector<HTMLElement>('.timeline-panel-body')!;
    if (row) body.scrollTop += row.getBoundingClientRect().top - body.getBoundingClientRect().top;
  }
  return true;
}

function closeTimeline(): void {
  if (!confirmLeavingEditors()) return;
  timelineTarget = null;
  render();
  const trigger = timelineTrigger;
  const same = trigger && [...app.querySelectorAll<HTMLButtonElement>('.overview button[data-action]')].find((button) =>
    ['action', 'kind', 'id', 'itemId', 'shotId'].every((key) => button.dataset[key] === trigger.dataset[key]));
  (same ?? app.querySelector<HTMLElement>('[data-action=timeline-add]'))?.focus({ preventScroll: true });
  timelineTrigger = undefined;
}

function saveCustomTimelineEntry(item: Project, form: HTMLFormElement, fields: FormData): void {
  const track = item.custom_tracks.find((candidate) => candidate.id === form.dataset.trackId);
  if (!track) return;
  const offset = formValue(fields, 'offset_frames');
  const entry: CustomTrackEntry = {
    id: form.dataset.entryId || crypto.randomUUID(),
    shot_id: formValue(fields, 'shot_id'),
    label: formValue(fields, 'label'),
    offset_frames: offset ? Number(offset) : null,
    image_asset_id: formValue(fields, 'image_asset_id') || null,
  };
  const target: TimelineTarget = { kind: 'custom', id: track.id, entryId: entry.id, shotId: entry.shot_id };
  const file = fields.get('file');
  if (file instanceof File && file.name) {
    const send: RevisionWrite = async (revision) => {
      const upload = new FormData();
      upload.append('expected_revision', String(revision));
      upload.append('kind', 'image');
      upload.append('custom_track_id', track.id);
      upload.append('custom_entry', JSON.stringify(entry));
      upload.append('file', file);
      const { project: updated } = await request<{ project: Project }>(`${projectUrl(item.id)}/assets`, 'POST', upload);
      timelineTarget = target;
      selectedShotId = entry.shot_id;
      setProject(updated);
      notify('标注和图片已保存');
    };
    void submitEdit({
      base: item, label: '正在保存标注及图片…', form,
      rebase: (latest) => canRetryMarkerImage(item, latest, track.id, entry) ? send : null,
    }, send);
    return;
  }
  const entries = track.entries.slice();
  const index = entries.findIndex((old) => old.id === entry.id);
  if (index < 0) entries.push(entry);
  else entries[index] = entry;
  void saveChange({ type: 'set_custom_tracks', tracks: item.custom_tracks.map((old) => old.id === track.id ? { ...track, entries } : old) },
    '标注已保存', { timeline: target, shotId: entry.shot_id }, form);
}

function removeCustomTimelineItem(trackId: string, entryId?: string): void {
  if (!project) return;
  const track = project.custom_tracks.find((item) => item.id === trackId);
  if (!track) return;
  if (entryId === undefined) {
    if (!window.confirm(`删除轨道「${track.title}」及其标注？`)) return;
    const tracks = project.custom_tracks.filter((item) => item.id !== trackId);
    void saveChange({ type: 'set_custom_tracks', tracks }, '轨道已删除', { timeline: { kind: 'add' } });
    return;
  }
  if (!window.confirm('移除这条标注？')) return;
  const tracks = project.custom_tracks.map((item) =>
    item.id === trackId ? { ...item, entries: item.entries.filter((entry) => entry.id !== entryId) } : item);
  void saveChange({ type: 'set_custom_tracks', tracks }, '标注已移除', { timeline: { kind: 'custom', id: trackId } });
}

function submitEditor(form: HTMLFormElement): void {
  if (!project) return;
  const save = (change: Change, message?: string, focus?: ChangeFocus) => saveChange(change, message, focus, form);
  const fields = new FormData(form);
  const id = form.dataset.id;
  const get = (key: string) => formValue(fields, key);
  const kind = form.dataset.form;
  if (kind === 'custom-track') {
    const title = get('title');
    if (!title) { notify('请输入轨道名称。', true); return; }
    const tracks = project.custom_tracks.slice();
    const index = tracks.findIndex((entry) => entry.id === form.dataset.trackId);
    const track = index < 0 ? { id: crypto.randomUUID(), title, entries: [] } : { ...tracks[index], title };
    if (index < 0) tracks.push(track);
    else tracks[index] = track;
    void save({ type: 'set_custom_tracks', tracks }, '轨道已保存', { timeline: { kind: 'custom', id: track.id } });
    return;
  }
  if (kind === 'custom-entry') {
    saveCustomTimelineEntry(project, form, fields);
    return;
  }
  if (kind === 'timeline-reference' && id) {
    const entryId = get('asset_id');
    if (entryId) void save({ type: 'add_reference', shot_id: id, asset_id: entryId }, '参考图已关联',
      { timeline: { kind: 'reference', id, entryId } });
    return;
  }
  if (kind === 'timeline-cast-jump' && id) {
    const shotId = get('shot_id');
    if (shotId) openTimeline({ kind: 'cast', id, shotId });
    return;
  }
  if (kind === 'generation-batch') {
    const batch = readGenerationBatch(form, project);
    if (!batch) return;
    const batches = project.generation_batches.slice();
    const index = batches.findIndex((entry) => entry.id === batch.id);
    if (index < 0) batches.push(batch);
    else batches[index] = batch;
    void save({ type: 'set_generation_batches', batches }, '生成批次已保存',
      { batchId: batch.id, timeline: tab === 'overview' ? { kind: 'batch', id: batch.id, shotId: timelineTarget?.shotId } : undefined });
    return;
  }
  if (kind === 'project') {
    void save({ type: 'update_project', title: get('title'), premise: get('premise') });
    return;
  }
  if (kind === 'comment') {
    const take = activeTake();
    const shot = activeShot();
    if (!shot || !take) return;
    void save(reviewComment(shot, take, get('text'), form), '意见已记录');
    return;
  }
  if (kind === 'move-audio' && id) {
    void save({ type: 'move_audio', cue_id: id, offset_frames: Math.round(Number(get('offset')) * project.fps) }, '音频起点已保存');
    return;
  }
  const draft = structuredClone(project.draft);
  let focus: { shotId?: string; timeline?: TimelineTarget } | undefined;
  if (kind === 'outline') draft.outline = get('outline');
  else if (kind === 'entity' || kind === 'new-entity') {
    const collection = form.dataset.collection as 'characters' | 'locations';
    const properties = { name: get('name'), description: get('description') };
    if (kind === 'new-entity') {
      const entity = { id: nextId(draft[collection], collection === 'characters' ? 'C' : 'L'), ...properties };
      draft[collection].push(entity);
      if (tab === 'overview') focus = { timeline: { kind: collection === 'characters' ? 'cast' : 'location', id: entity.id } };
    }
    else {
      const entity = draft[collection].find((item) => item.id === id);
      if (!entity) return;
      Object.assign(entity, properties);
    }
  } else if (kind === 'scene' || kind === 'new-scene') {
    const properties = { title: get('title'), location_id: get('location_id'), description: get('description') };
    if (kind === 'new-scene') {
      const scene = { id: nextId(draft.scenes, 'A'), ...properties };
      draft.scenes.push(scene);
      if (tab === 'overview') focus = { timeline: { kind: 'scene', id: scene.id } };
    }
    else {
      const scene = draft.scenes.find((item) => item.id === id);
      if (!scene) return;
      Object.assign(scene, properties);
    }
  } else if (kind === 'shot' || kind === 'new-shot') {
    const sceneId = get('scene_id');
    const shot = kind === 'new-shot' ? blankShot(draft, sceneId, project.fps) : draft.shots.find((item) => item.id === id);
    if (!shot) return;
    Object.assign(shot, {
      title: get('title'), action: get('action'), camera: get('camera'), scene_id: sceneId,
      duration_frames: Math.max(1, Math.round(Number(get('duration')) * project.fps)),
      character_ids: fields.getAll('character_ids').map(String),
      reference_requirements: get('reference_requirements').split('\n').map((line) => line.trim()).filter(Boolean),
    });
    if (kind === 'new-shot') {
      const previous = draft.shots.filter((item) => item.scene_id === sceneId).at(-1);
      const tail = previous ? draft.shots.indexOf(previous) : -1;
      draft.shots.splice(tail < 0 ? draft.shots.length : tail + 1, 0, shot);
      focus = { shotId: shot.id, timeline: { kind: 'shot', id: shot.id } };
    }
  } else if (kind === 'timeline-cast' && id) {
    const shot = draft.shots.find((item) => item.id === form.dataset.shotId);
    if (!shot) return;
    if (!fields.has('appears')) shot.character_ids = shot.character_ids.filter((person) => person !== id);
    else if (!shot.character_ids.includes(id)) shot.character_ids.push(id);
  } else return;
  void save({ type: 'edit_draft', draft }, '已保存', focus);
}

function switchTab(next: Tab, fromTimeline = false, reviewTarget?: { shotId: string; takeId: string }): void {
  if (tab === next || !confirmLeavingEditors()) return;
  preview.pause();
  if (fromTimeline) {
    timelineReturn = {
      shotId: selectedShotId, takeId: selectedTakeId, zoom: overviewZoom,
      scroll: app.querySelector('.overview-viewport')?.scrollLeft ?? 0,
    };
    if (next === 'preview' && project) {
      const start = timedShots(project).find(({ shot }) => shot.id === selectedShotId)?.start ?? 0;
      const cue = project.audio.find((item) => item.id === timelineTarget?.id);
      preview.frame = start + (cue?.offset_frames ?? 0);
    }
  }
  if (next === 'overview' && timelineReturn) {
    selectedShotId = timelineReturn.shotId;
    selectedTakeId = timelineReturn.takeId;
    overviewZoom = timelineReturn.zoom;
    overviewScroll = timelineReturn.scroll;
    timelineReturn = null;
  }
  if (reviewTarget) {
    selectedShotId = reviewTarget.shotId;
    selectedTakeId = reviewTarget.takeId;
  }
  tab = next;
  render();
}

function togglePreview(): void {
  if (preview.active) preview.pause();
  else if (project) {
    if (drafts.hasChanges(app)) {
      if (!confirmLeavingEditors()) return;
      render();
    }
    void preview.play(project);
  }
}

document.addEventListener('click', (event) => {
  if (busy || !(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>('button[data-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  const id = button.dataset.id;
  if (action === 'edit-conflict-retry') {
    const conflict = editConflict;
    if (conflict?.intent && !conflict.inputChanged) {
      if (conflict.version === null) void work('正在重新核对项目修订', () => inspectConflict(conflict.base, conflict.intent));
      else if (conflict.retry) void sendEdit(conflict.intent, conflict.retry, conflict.version);
    }
    return;
  }
  if (action === 'edit-conflict-reload') { reloadConflict(); return; }
  if (editConflict && action !== 'preview-reference' && action !== 'timeline-preview-image') return;
  const shot = activeShot();
  const take = activeTake(shot);
  switch (action) {
    case 'new-project': projectDialog.showModal(); break;
    case 'close-new-project': projectDialog.close(); break;
    case 'tab': switchTab(button.dataset.tab as Tab); break;
    case 'export-selected': exportSelected(); break;
    case 'export-refresh': refreshExportReview(); break;
    case 'shot':
      if (id) {
        if (tab === 'overview' && timelineTarget) {
          openTimeline({ kind: 'shot', id }, button);
          break;
        }
        if (selection(id)) {
          if (tab === 'overview') app.querySelector<HTMLElement>('.overview-clip[aria-current=true]')?.focus({ preventScroll: true });
          if (button.hasAttribute('data-export-shot')) app.querySelector<HTMLElement>('#review-shot-title')?.focus();
        }
      }
      break;
    case 'overview-zoom-in': overviewZoom = zoomOverview(app, overviewZoom, overviewZoom + 1); break;
    case 'overview-zoom-out': overviewZoom = zoomOverview(app, overviewZoom, overviewZoom - 1); break;
    case 'overview-zoom-fit': overviewZoom = zoomOverview(app, overviewZoom, 0); break;
    case 'timeline-open':
      openTimeline({ kind: button.dataset.kind as TimelineKind, id, shotId: button.dataset.shotId, entryId: button.dataset.itemId }, button);
      break;
    case 'timeline-add': openTimeline({ kind: 'add', context: timelineTarget?.kind === 'add' ? timelineTarget.context : timelineTarget ?? undefined }, button); break;
    case 'timeline-create': {
      const kind = button.dataset.kind as TimelineKind;
      const shotId = button.dataset.shotId ?? selectedShotId ?? undefined;
      const owner = kind === 'reference' || kind === 'review' ? shotId : undefined;
      const context = kind === 'shot' && id ? { kind: 'scene' as const, id } : undefined;
      openTimeline({ kind, id: owner, shotId, context });
      break;
    }
    case 'timeline-close': closeTimeline(); break;
    case 'timeline-cancel':
      render();
      app.querySelector<HTMLElement>('#timeline-panel-title')?.focus({ preventScroll: true });
      break;
    case 'editor-cancel':
      render();
      app.querySelector<HTMLElement>('.tab[aria-current]')?.focus({ preventScroll: true });
      break;
    case 'timeline-custom-entry-add':
      if (id ?? timelineTarget?.id) openTimeline({ kind: 'custom', id: id ?? timelineTarget?.id, entryId: '', shotId: button.dataset.shotId });
      break;
    case 'timeline-custom-delete': if (id ?? timelineTarget?.id) removeCustomTimelineItem((id ?? timelineTarget?.id)!); break;
    case 'timeline-entry-delete': {
      const trackId = id ?? timelineTarget?.id;
      const entryId = button.dataset.itemId ?? timelineTarget?.entryId;
      if (trackId && entryId) removeCustomTimelineItem(trackId, entryId);
      break;
    }
    case 'timeline-preview-image': {
      const asset = project && button.dataset.asset ? assetById(project, button.dataset.asset) : undefined;
      if (project && asset?.kind === 'image') openImagePreview(project, [asset], asset.id);
      break;
    }
    case 'timeline-full-preview': switchTab('preview', true); break;
    case 'timeline-full-review': switchTab('review', true); break;
    case 'timeline-return': switchTab('overview'); break;
    case 'generation-new':
      if (confirmLeavingEditors()) { selectedBatchId = ''; render(); }
      break;
    case 'generation-select':
      if (id && !button.matches('[aria-current=true]') && confirmLeavingEditors()) {
        selectedBatchId = id;
        render();
      }
      break;
    case 'generation-review':
      if (id && button.dataset.take) switchTab('review', tab === 'overview', { shotId: id, takeId: button.dataset.take });
      break;
    case 'upload-generation-source': if (project && id) chooseFile('video', id); break;
    case 'generation-delete':
      if (id && project) {
        const batches = project.generation_batches.filter((batch) => batch.id !== id);
        void saveChange({ type: 'set_generation_batches', batches }, '生成批次已移除',
          { batchId: null, timeline: tab === 'overview' ? { kind: 'add' } : undefined });
      }
      break;
    case 'overview-edit':
    case 'overview-review':
      if (id) {
        openTimeline({ kind: action === 'overview-edit' ? 'shot' : 'review', id, entryId: button.dataset.take }, button);
      }
      break;
    case 'take':
      if (tab === 'overview' && shot && timelineTarget?.kind === 'review') openTimeline({ kind: 'review', id: shot.id, entryId: id });
      else if (id !== take?.id && confirmLeavingEditors()) { selectedTakeId = id ?? null; render(); }
      break;
    case 'generate-draft': void generateDraft(); break;
    case 'move-shot': moveShot(Number(button.dataset.step)); break;
    case 'add-shot': if (button.dataset.scene) addShot(button.dataset.scene, button.dataset.after); break;
    case 'toggle-preview': togglePreview(); break;
    case 'preview-reference': {
      const assetId = button.dataset.asset;
      const owner = shots().find((item) => item.id === id);
      if (!project || !owner || !assetId) break;
      if (owner.id !== selectedShotId && !timelineTarget && !editConflict) {
        if (!selection(owner.id)) break;
        app.querySelector<HTMLElement>(`.overview-reference[data-id="${CSS.escape(owner.id)}"]`)?.focus({ preventScroll: true });
      }
      if (preview.active) preview.pause();
      currentVideo()?.pause();
      openReferencePreview(project, owner, assetId);
      break;
    }
    case 'upload': chooseFile(button.dataset.kind as AssetKind); break;
    case 'remove-reference': if (id && shot) void saveChange({ type: 'remove_reference', shot_id: shot.id, asset_id: id }); break;
    case 'set-primary-reference': {
      const owner = button.dataset.shotId;
      if (id && owner) {
        const timeline = tab === 'overview' && timelineTarget?.kind === 'reference' && timelineTarget.id === owner
          ? { ...timelineTarget, entryId: id } : undefined;
        void saveChange({ type: 'set_primary_reference', shot_id: owner, asset_id: id }, '主参考图已更新', { timeline });
      }
      break;
    }
    case 'remove-audio':
      if (id) void saveChange({ type: 'remove_audio', cue_id: id }, '音频已移除',
        { timeline: tab === 'overview' ? { kind: 'audio', shotId: shot?.id } : undefined });
      break;
    case 'take-status': if (shot && take) void saveChange({ type: 'set_take_status', shot_id: shot.id, take_id: take.id, status: button.dataset.status as TakeStatus }); break;
    case 'select-take': if (shot && take) void saveChange({ type: 'select_take', shot_id: shot.id, take_id: take.id }, '已选用此版本'); break;
    case 'seek-video': {
      const data = button.dataset.reviewRegion;
      seekVideo(Number(button.dataset.ms), data ? JSON.parse(data) as ReviewRegion : undefined);
      break;
    }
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
  if (editConflict && form !== editConflict.form) return;
  if (form === createProjectForm) {
    if (!confirmLeavingEditors()) return;
    const data = new FormData(form);
    void work('正在创建项目', async () => {
      const item = await request<Project>('/api/projects', 'POST', { title: formValue(data, 'title'), premise: formValue(data, 'premise') });
      projectDialog.close();
      createProjectForm.reset();
      setProject(item);
    });
  } else submitEditor(form);
});

function guardUnload(event: BeforeUnloadEvent): void {
  if (!drafts.hasChanges(document)) return;
  event.preventDefault();
  event.returnValue = '';
}

function updateDraftControls(): void {
  const changed = drafts.hasChanges(app);
  const cancel = app.querySelector<HTMLButtonElement>('[data-action=timeline-cancel],[data-action=editor-cancel]');
  if (cancel) cancel.hidden = !changed || !!editConflict;
  const pageChanged = changed || drafts.hasChanges(projectDialog);
  if (pageChanged === unloadGuard) return;
  unloadGuard = pageChanged;
  if (pageChanged) window.addEventListener('beforeunload', guardUnload);
  else window.removeEventListener('beforeunload', guardUnload);
}

function invalidateConflictRetry(target: Element): void {
  if (!editConflict?.form?.contains(target) || editConflict.inputChanged) return;
  editConflict.inputChanged = true;
  updateConflictPanel();
}

function editorChanged(event: Event): void {
  if (!(event.target instanceof Element) || !event.target.closest('form[data-form]:not([data-navigation])')) return;
  invalidateConflictRetry(event.target);
  const error = event.target.closest('.timeline-panel')?.querySelector<HTMLElement>('[data-timeline-error]');
  if (error) error.hidden = true;
  updateDraftControls();
}

for (const kind of ['input', 'change', 'editor-change']) document.addEventListener(kind, editorChanged);

document.addEventListener('input', (event) => {
  if (!(event.target instanceof HTMLInputElement)) return;
  if (event.target.id === 'preview-seek' && project && !busy) {
    const frame = event.target.valueAsNumber;
    const timing = timedShots(project);
    const shot = timing.find(({ end }) => frame < end)?.shot ?? timing.at(-1)?.shot;
    if ((editConflict || (shot?.id !== selectedShotId && !confirmLeavingEditors()))) {
      event.target.value = String(Math.floor(preview.frame));
    } else preview.seek(frame);
  }
  if (event.target.id === 'overview-zoom-range' && !busy) overviewZoom = zoomOverview(app, overviewZoom, event.target.valueAsNumber);
});

app.addEventListener('wheel', (event) => {
  if (busy || !event.ctrlKey || !event.deltaY || !(event.target instanceof Element) || !event.target.closest('.overview-viewport')) return;
  event.preventDefault();
  overviewZoom = zoomOverview(app, overviewZoom, overviewZoom + (event.deltaY < 0 ? 1 : -1), event.clientX);
}, { passive: false });

app.addEventListener('change', (event) => {
  if (busy || !(event.target instanceof HTMLSelectElement) || event.target.id !== 'overview-shot-jump') return;
  const id = event.target.value;
  const part = project && timedShots(project).find(({ shot }) => shot.id === id);
  if (editConflict || !part || !seekOverview(part.start, true)) {
    paintOverviewPosition(overviewFrame);
    return;
  }
  app.querySelector<HTMLElement>('#overview-shot-jump')?.focus({ preventScroll: true });
});

app.addEventListener('click', (event) => {
  if (busy || editConflict || !project || !(event.target instanceof Element)) return;
  const ruler = event.target.closest('[data-timeline-ruler]');
  if (!ruler) return;
  const { left, width } = ruler.getBoundingClientRect();
  const timing = timedShots(project);
  const end = timing.at(-1)?.end ?? 0;
  if (!width || !end) return;
  const frame = Math.floor((event.clientX - left) / width * end);
  if (seekOverview(frame)) app.querySelector<HTMLElement>('[data-timeline-ruler]')?.focus({ preventScroll: true });
});

picker.addEventListener('change', (event) => {
  if (!(event.target instanceof HTMLSelectElement) || busy || editConflict) return;
  const id = event.target.value;
  if (!confirmLeavingEditors()) {
    event.target.value = project?.id ?? '';
    return;
  }
  void work('正在打开项目', async () => {
    setProject(await request<Project>(projectUrl(id)));
  });
});

function overviewKeyboardPosition(event: KeyboardEvent): boolean {
  if (tab !== 'overview' || !project || !(event.target instanceof Element) || !event.target.matches('[data-timeline-ruler]')) return false;
  const current = overviewFrame ?? 0;
  const total = timedShots(project).at(-1)?.end ?? 0;
  const keys: Record<string, number> = {
    ArrowLeft: current - 1, ArrowDown: current - 1, ArrowRight: current + 1, ArrowUp: current + 1,
    Home: 0, End: total - 1, PageDown: current - project.fps, PageUp: current + project.fps,
  };
  if (!Object.hasOwn(keys, event.key)) return false;
  event.preventDefault();
  if (seekOverview(keys[event.key], true)) app.querySelector<HTMLElement>('[data-timeline-ruler]')?.focus({ preventScroll: true });
  return true;
}

document.addEventListener('keydown', (event) => {
  if (busy || editConflict || !project || tab === 'generation' || document.querySelector('dialog[open]') || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (overviewKeyboardPosition(event)) return;
  if (tab === 'overview' && timelineTarget) {
    if (event.key === 'Escape') closeTimeline();
    return;
  }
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
  const inspector = app.querySelector<HTMLElement>('#inspector')!;
  inspector.innerHTML = inspectorBody();
  drafts.capture(inspector);
  updateDraftControls();
}, notify);

render();
void work('正在读取项目', async () => {
  projects = await request<ProjectSummary[]>('/api/projects');
  const last = localStorage.getItem('director-console.project');
  const entry = projects.find((item) => item.id === last) ?? projects[0];
  if (entry) setProject(await request<Project>(projectUrl(entry.id)));
  else render();
});
