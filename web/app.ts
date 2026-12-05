import { bindCharacterCardEditor, readNotesFromForm } from './modules/character-cards.js';
import { bindCustomTrackEditor } from './modules/custom-tracks.js';
import { canRetryMarkerImage, rebaseChange, unchangedShot } from './modules/edit-conflict.js';
import { EditorDrafts } from './modules/editor-drafts.js';
import { checkSelectedExport, downloadSelectedExport, exportChecklist, planExport } from './modules/export.js';
import { bindOverviewMarkers, overviewView, zoomOverview } from './modules/overview.js';
import { showOverviewPosition } from './modules/overview-position.js';
import { assetById, batchToneIndex, computeBatchRails, projectBatches, projectUrl, reviewOwnerShot, reviewedTake, sceneGroups, timedShots } from './modules/project.js';
import type { Asset, AssetKind, Change, CustomTrackEntry, Draft, Entity, LibraryCard, Project, ProjectSummary, ReviewRegion, Scene, Shot, Tab, Take, TakeStatus, TrackModule, TransitionKind } from './modules/project.js';
import { openImagePreview, openReferencePreview } from './modules/references.js';
import { currentVideo, restoreVideo, reviewComment, reviewPanel, reviewView, seekVideo, videoPosition } from './modules/review.js';
import { timelinePanel } from './modules/timeline-panel.js';
import type { TimelineKind, TimelineTarget } from './modules/timeline-panel.js';
import { transitionPanel, transitionSpec } from './modules/transitions.js';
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
const tabs: Record<Tab, string> = { overview: '总览', review: '视频审查' };
const uploadAccept: Record<AssetKind, string> = { image: 'image/*', audio: 'audio/*', video: 'video/mp4,video/webm,.mp4,.webm' };

let projects: ProjectSummary[] = [];
let libraryCards: LibraryCard[] = [];
let project: Project | null = null;
let tab: Tab = 'overview';
let selectedShotId: string | null = null;
let selectedTakeId: string | null = null;
let overviewZoom = 0;
let overviewScroll = 0;
let overviewFrame: number | null = null;
let sidebarScrollTop = 0;
let sidebarScrollLeft = 0;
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
let highlightedBatchId: string | null = null;
const collapsedParents = new Set<string>();
const collapsedBatches = new Set<string>();
const customEmptyBatches = new Set<string>();
let selectedReviewTransitionShotId: string | null = null;
let draggedShotId: string | null = null;
let pendingZoomRaf = 0;
let pendingZoomArgs: { requested: number; clientX?: number } | null = null;

function scheduleOverviewZoom(requested: number, clientX?: number): void {
  pendingZoomArgs = { requested, clientX };
  if (pendingZoomRaf) return;
  pendingZoomRaf = requestAnimationFrame(() => {
    pendingZoomRaf = 0;
    if (!pendingZoomArgs) return;
    const { requested: req, clientX: cx } = pendingZoomArgs;
    pendingZoomArgs = null;
    overviewZoom = zoomOverview(app, overviewZoom, req, cx);
  });
}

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

function activeReviewOwner(shot = activeShot()): Shot | undefined {
  return shot && project ? reviewOwnerShot(project, shot) : shot;
}

function activeTake(shot = activeShot()): Take | undefined {
  const owner = activeReviewOwner(shot);
  return owner ? reviewedTake(owner, selectedTakeId) : undefined;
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
    if (exportConflict && (exportConflict.projectId !== item.id || exportConflict.seen !== item.revision))
        exportConflict = null;
    if (project?.id !== item.id) {
        draftFailure = null;
        const reviewShot = item.draft.shots.find((shot) => shot.selected_take_id)
            ?? item.draft.shots.find((shot) => shot.takes.length > 0);
        selectedShotId = reviewShot?.id ?? null;
        selectedTakeId = null;
        overviewZoom = 0;
        overviewScroll = 0;
        overviewFrame = null;
        sidebarScrollTop = 0;
        sidebarScrollLeft = 0;
        timelineTarget = timelineReturn = null;
        tab = 'overview';
    }
    item.custom_tracks ??= [];
    project = item;
    selectedShotId = (activeShot() ?? shots()[0])?.id ?? null;
    selectedTakeId = activeTake()?.id ?? null;
    const summary = { id: item.id, title: item.title, revision: item.revision };
    const index = projects.findIndex((entry) => entry.id === item.id);
    if (index < 0)
        projects.push(summary);
    else
        projects[index] = summary;
    localStorage.setItem('director-console.project', item.id);
    render();
}
interface ChangeFocus { shotId?: string; timeline?: TimelineTarget }
function saveChange(change: Change, message = '已保存', focus?: ChangeFocus, form?: HTMLFormElement): Promise<void> {
  const item = project!;
  const send = (pending: Change): RevisionWrite => async (revision) => {
    const updated = await request<Project>(`${projectUrl(item.id)}/changes`, 'POST', {
      expected_revision: revision,
      change: pending,
    });
    if (focus?.shotId) selectedShotId = focus.shotId;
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
  selectedReviewTransitionShotId = null;
  selectedShotId = id;
  selectedTakeId = takeId;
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
  }
  return paintOverviewPosition(frame, reveal);
}

function projectBar(plan?: ReturnType<typeof planExport>): string {
    const tabButtons = Object.entries(tabs).map(([id, name]) => `<button type="button" class="tab" data-action="tab" data-tab="${id}" ${tab === id ? 'aria-current="page"' : ''}>${name}</button>`).join('');
    const action = !hasDraft()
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
  const item = project!;
  const draft = item.draft;
  const allShots = draft.shots;
  const indexById = new Map(allShots.map((s, idx) => [s.id, idx]));
  const rails = computeBatchRails(allShots);

  const renderStatusDot = (shot: Shot): string => {
    const owner = reviewOwnerShot(item, shot);
    const take = reviewedTake(owner);
    const inherited = owner.id !== shot.id;
    const statusText = take ? statuses[take.status] : '未导入视频';
    const title = inherited ? `继承自 ${owner.id} · ${statusText}` : statusText;
    return `<span class="shot-status${inherited ? ' is-inherited' : ''}" data-status="${take ? statusClass(take.status) : 'missing'}" title="${escapeHtml(title)}"></span>`;
  };

  // Top auto-sorted colored M-batch mounting bar (synced with Overview)
  const batchMap = new Map<string, { id: string; shots: Shot[]; tone: number }>();
  for (const b of projectBatches(item)) {
    batchMap.set(b.id, b);
    customEmptyBatches.delete(b.id);
  }
  for (const id of customEmptyBatches) {
    if (!batchMap.has(id)) batchMap.set(id, { id, shots: [], tone: batchToneIndex(id) });
  }
  const sortedBatches = [...batchMap.values()].sort((a, b) =>
    a.id.localeCompare(b.id, undefined, { numeric: true, sensitivity: 'base' }),
  );
  const activeBatch = highlightedBatchId && batchMap.has(highlightedBatchId) ? highlightedBatchId : null;

  const batchStrip = `<div class="sidebar-batch-strip" role="group" aria-label="M批次挂载栏">
    ${sortedBatches.map((b) => {
      const pressed = activeBatch === b.id;
      const removeBtn = b.shots.length === 0
        ? `<button type="button" class="batch-chip-remove" data-action="remove-empty-batch" data-batch-id="${escapeHtml(b.id)}" title="移除空批次">×</button>`
        : '';
      return `<span class="sidebar-batch-chip-wrap" data-drop-batch="${escapeHtml(b.id)}">
        <button type="button" class="shot-batch-pill batch-tone-${b.tone}${pressed ? ' is-active' : ''}" data-action="toggle-batch-highlight" data-batch-id="${escapeHtml(b.id)}" aria-pressed="${pressed}" title="点击高亮 ${escapeHtml(b.id)}，或把下方分镜拖到此标签挂载">${escapeHtml(b.id)} <span class="batch-count">${b.shots.length}</span></button>${removeBtn}
      </span>`;
    }).join('')}
    <span class="sidebar-batch-chip-wrap" data-drop-batch="">
      <span class="shot-batch-pill batch-tone-unmounted" title="把分镜拖到这里移出 M 批次">独立</span>
    </span>
    <button type="button" class="button button-small" data-action="create-batch" title="新建 M 生成批次">+ 批次</button>
  </div>`;

  // Strict storyboard order with algorithmic multi-lane colored rails (solid = member, dashed = pass-through)
  const laneCount = rails.laneCount;
  const groups = sceneGroups(item, timedShots(item)).map(({ scene, shots: sceneShots }) => {
    const sceneIdx = draft.scenes.indexOf(scene);
    const rows = sceneShots.map((shot) => {
      const idx = indexById.get(shot.id) ?? 0;
      const current = selectedShotId === shot.id;
      const bid = shot.batch_id?.trim() || null;
      const tone = bid ? batchToneIndex(bid) : null;
      const cells = rails.byShotIndex.get(idx) ?? [];
      const cellByLane = new Map(cells.map((c) => [c.lane, c]));

      const inActiveBatch = activeBatch !== null && bid === activeBatch;
      const dimmed = activeBatch !== null && bid !== activeBatch;

      // Render exact N lanes for active M-batches + 1 innermost standalone layer indicator
      const laneHtml = laneCount > 0
        ? `<div class="shot-rail-gutter" style="--rail-lanes:${laneCount}" aria-hidden="true">${Array.from({ length: laneCount }, (_, l) => {
            const cell = cellByLane.get(l);
            if (!cell) return '<span class="rail-lane"></span>';
            const hl = activeBatch === cell.batchId ? ' is-rail-highlighted' : (activeBatch ? ' is-rail-dimmed' : '');
            return `<span class="rail-lane rail-tone-${cell.tone} rail-${cell.kind}${hl}" title="${escapeHtml(cell.batchId)}"></span>`;
          }).join('')}</div>`
        : '';

      const batchTag = bid && tone !== null
        ? `<span class="shot-inline-batch batch-tone-${tone}">${escapeHtml(bid)}</span>`
        : '';
      const unmountBtn = bid
        ? `<button class="shot-unnest-btn" type="button" data-action="unmount-batch" data-id="${escapeHtml(shot.id)}" title="移出 ${escapeHtml(bid)} 回到独立分镜" aria-label="将 ${escapeHtml(shot.id)} 移出 ${escapeHtml(bid)}">×</button>`
        : '';

      const dropAttr = bid ? `data-drop-batch="${escapeHtml(bid)}"` : '';
      const rowClasses = [
        'shot-rail-row',
        bid && tone !== null ? `is-mounted batch-side-${tone}` : 'is-standalone',
        inActiveBatch ? 'is-batch-highlighted' : '',
        dimmed ? 'is-batch-dimmed' : '',
      ].filter(Boolean).join(' ');

      // Between-shot transition connector card (reuses Overview's shot.transition_in)
      let transitionConnector = '';
      if (idx > 0) {
        const prevShot = allShots[idx - 1]!;
        const tr = shot.transition_in;
        const spec = transitionSpec(tr?.kind);
        const trActive = selectedReviewTransitionShotId === shot.id;
        const isCustomTr = !!tr && tr.kind !== 'cut';
        const durLabel = tr?.duration_frames ? ` ${tr.duration_frames}帧` : '';
        const trTitle = `${prevShot.id} → ${shot.id}：${spec.name}${durLabel}${tr?.note ? ` · ${tr.note}` : ''}（点击编辑切镜手法）`;
        // Bridge vertical rails cleanly between idx-1 and idx
        const prevCells = new Map((rails.byShotIndex.get(idx - 1) ?? []).map((c) => [c.lane, c]));
        const bridgeGutter = laneCount > 0
          ? `<div class="shot-rail-gutter" style="--rail-lanes:${laneCount}" aria-hidden="true">${Array.from({ length: laneCount }, (_, l) => {
              const cur = cellByLane.get(l);
              const prev = prevCells.get(l);
              if (!cur || !prev || cur.batchId !== prev.batchId) return '<span class="rail-lane"></span>';
              const hl = activeBatch === cur.batchId ? ' is-rail-highlighted' : (activeBatch ? ' is-rail-dimmed' : '');
              const bridgeKind = (cur.kind === 'pass' || prev.kind === 'pass') ? 'pass' : 'mid-line';
              return `<span class="rail-lane rail-tone-${cur.tone} rail-${bridgeKind}${hl}"></span>`;
            }).join('')}</div>`
          : '';
        transitionConnector = `<div class="shot-transition-connector">
          ${bridgeGutter}
          <button type="button" class="review-transition-card tone-${spec.tone}${isCustomTr ? ' is-custom' : ''}${trActive ? ' is-active' : ''}" data-action="select-review-transition" data-shot-id="${escapeHtml(shot.id)}" title="${escapeHtml(trTitle)}" aria-pressed="${trActive}">
            <span class="transition-glyph tone-${spec.tone}">${escapeHtml(spec.badge)}</span>
            <span class="review-transition-name">${escapeHtml(spec.name)}${escapeHtml(durLabel)}</span>
          </button>
        </div>`;
      }

      return `${transitionConnector}<div class="${rowClasses}" ${dropAttr}>
        ${laneHtml}
        <div class="shot-item-wrap">
          <button class="shot-item" type="button" draggable="true" data-action="shot" data-id="${escapeHtml(shot.id)}" aria-current="${current && !selectedReviewTransitionShotId}">
            <span class="shot-code">${escapeHtml(shot.id)}</span>
            <span class="shot-item-text"><strong>${escapeHtml(shot.title)}</strong><small class="meta">${frameSeconds(shot.duration_frames, item.fps)} 秒${batchTag}</small></span>
            ${renderStatusDot(shot)}
          </button>
          ${unmountBtn}
        </div>
      </div>`;
    }).join('');
    return `<section class="scene-group"><div class="scene-label"><span class="meta">${String(sceneIdx + 1).padStart(2, '0')}</span><span title="${escapeHtml(scene.title)}">${escapeHtml(scene.title)}</span></div><div class="shot-group">${rows}</div></section>`;
  }).join('');

  const count = allShots.length;
  return `<aside class="shot-sidebar"><div class="sidebar-toolbar" title="严格按分镜顺序显示；拖拽分镜到上方 M 批次标签即可挂载，与总览颜色同步"><h2>镜头列表</h2><span class="shot-count">${count} 镜</span></div>
    ${batchStrip}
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
      ${field('生成批次（如 M03）', 'batch_id', shot.batch_id ?? '', { extra: 'placeholder="留空表示独立镜头"' })}
      <label class="field">上游接力镜头<select name="handoff_from_shot_id"><option value="">无（独立首帧）</option>${draft.shots.filter((other) => other.id !== shot.id).map((other) => `<option value="${escapeHtml(other.id)}" ${other.id === (shot.handoff_from_shot_id ?? '') ? 'selected' : ''}>${escapeHtml(`${other.id} · ${other.title}`)}</option>`).join('')}</select></label>
      ${field('接力要点', 'handoff_note', shot.handoff_note ?? '', { wide: true, extra: 'placeholder="例如：继承上一镜机位与姿势，顺势放金币栏"' })}
    </div>
    <div class="actions"><button class="button button-primary" type="submit">保存镜头</button></div>
  </form>`;
}
function storyPanel(): string {
    const draft = project!.draft;
    const failure = draftFailure?.projectId === project!.id ? draftFailure.message : '';
    return `<div class="stack">
    ${hasDraft() ? `<form class="card" data-form="outline"><h3>剧情大纲</h3>
      ${field('大纲', 'outline', draft.outline, { textarea: 5, extra: 'required' })}
      <div class="actions"><button class="button button-primary" type="submit">保存大纲</button></div>
    </form>` : ''}
    ${projectEditor()}
    <p class="draft-generation-error" data-draft-error role="alert" ${failure ? '' : 'hidden'}>${escapeHtml(failure)}</p>
    ${!hasDraft() ? '<div class="actions"><button class="button button-primary" type="button" data-action="generate-draft">根据原始剧情生成草稿</button></div>' : ''}
  </div>`;
}
function inspectorBody(): string {
    if (tab === 'review' && selectedReviewTransitionShotId && project) {
        const trShot = shots().find((s) => s.id === selectedReviewTransitionShotId);
        if (trShot) {
            return `<div class="inspector-heading"><div class="heading-detail"><h2>切镜手法</h2></div></div><div class="inspector-section">${transitionPanel(project, trShot)}</div>`;
        }
    }
    const shot = activeShot();
    if (!shot)
        return '<div class="inspector-heading"><h2>镜头信息</h2></div><div class="inspector-section"><p class="empty-text">从左侧选择镜头。</p></div>';
    const heading = `<div class="inspector-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2>${escapeHtml(shot.title)}</h2></div></div>`;
    const details = shotDetails(project!, shot);
    if (tab === 'review')
        return `${heading}${reviewPanel(project!, shot, activeTake(shot))}${details}`;
    return `${heading}${details}`;
}
function render(): void {
    const position = videoPosition();
    for (const video of app.querySelectorAll('video'))
        video.pause();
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
    const formerSidebar = formerWorkspace?.querySelector<HTMLElement>('.shot-sidebar');
    if (formerSidebar && formerWorkspace?.dataset.view?.startsWith(`${project?.id}/`)) {
        sidebarScrollTop = formerSidebar.scrollTop;
        sidebarScrollLeft = formerSidebar.querySelector<HTMLElement>('.scene-groups')?.scrollLeft ?? 0;
    }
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
            story: storyPanel,
            entity: entityForm,
            scene: (scene) => sceneForm(draft.locations, scene),
            shot: (shot) => shot ? shotEditor(shot, draft)
                : draft.scenes.length ? shotEditor(blankShot(draft, timelineTarget?.context?.id ?? activeShot()?.scene_id ?? draft.scenes[0].id, project!.fps), draft, true)
                    : '<p class="empty-text">先添加场次，再建立分镜。</p>',
        }, libraryCards) : '';
        app.innerHTML = `${projectBar()}${overviewView(project, activeShot(), overviewZoom, highlightedBatchId)}${details}`;
        const viewport = app.querySelector('.overview-viewport');
        if (viewport)
            viewport.scrollLeft = overviewScroll;
        releaseOverviewMarkers = bindOverviewMarkers(app);
        paintOverviewPosition(overviewFrame);
        const inspector = app.querySelector<HTMLElement>('.timeline-panel');
        if (inspector) {
            releaseTimelinePreview = bindCustomTrackEditor(inspector, project);
            bindCharacterCardEditor(inspector);
            inspector.querySelector('.timeline-panel-body')!.scrollTop = detailScroll;
        }
    }
    else {
        const shot = activeShot();
        const plan = planExport(project);
        const panel = reviewView(project, shot, activeTake(shot));
        app.innerHTML = `${projectBar(plan)}<div class="workspace" data-view="${escapeHtml(`${project.id}/${tab}/${selectedShotId}`)}">${shotList()}<main class="main-panel">${exportChecklist(plan)}${panel}</main><aside class="inspector" id="inspector" aria-label="镜头属性">${inspectorBody()}</aside></div>`;
    }
    for (const entry of app.querySelectorAll<HTMLDetailsElement>('details[data-group]')) {
        entry.open = groups.includes(entry.dataset.group);
    }
    if (retainScroll) {
        app.querySelector('main')!.scrollTop = formerMainScroll;
        app.querySelector('#inspector')!.scrollTop = formerInfoScroll;
    }
    const nextSidebar = app.querySelector<HTMLElement>('.shot-sidebar');
    if (nextSidebar) {
        nextSidebar.scrollTop = sidebarScrollTop;
        const nextSceneGroups = nextSidebar.querySelector<HTMLElement>('.scene-groups');
        if (nextSceneGroups) nextSceneGroups.scrollLeft = sidebarScrollLeft;
    }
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

async function refreshLibraryCards(): Promise<void> {
    try {
        libraryCards = await request<LibraryCard[]>('/api/character-cards');
    }
    catch {
        libraryCards = [];
    }
}
function chooseCharacterFile(kind: 'image' | 'audio', characterId: string): void {
    const item = project;
    if (!item)
        return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = uploadAccept[kind];
    input.hidden = true;
    document.body.append(input);
    input.addEventListener('cancel', () => input.remove(), { once: true });
    input.addEventListener('change', () => {
        const file = input.files?.[0];
        input.remove();
        if (!file)
            return;
        const label = kind === 'audio' ? (window.prompt('请输入声线标签（可留空使用文件名）', '主声线') ?? '') : '';
        const send: RevisionWrite = async (revision) => {
            const data = new FormData();
            data.append('kind', kind);
            data.append('file', file);
            data.append('expected_revision', String(revision));
            data.append('character_id', characterId);
            if (kind === 'audio' && label.trim())
                data.append('character_audio_label', label.trim());
            const { project: updated } = await request<{ project: Project; asset: Asset }>(`${projectUrl(item.id)}/assets`, 'POST', data);
            timelineTarget = { kind: 'cast', id: characterId, shotId: timelineTarget?.shotId };
            setProject(updated);
            notify(kind === 'image' ? '角色视觉图已上传' : '角色声线已上传');
        };
        void submitEdit({ base: item, label: '正在上传角色卡素材…', rebase: () => send }, send);
    }, { once: true });
    input.click();
}
function chooseLibraryCardFile(kind: 'image' | 'audio', cardId: string): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = uploadAccept[kind];
    input.hidden = true;
    document.body.append(input);
    input.addEventListener('cancel', () => input.remove(), { once: true });
    input.addEventListener('change', () => {
        const file = input.files?.[0];
        input.remove();
        if (!file)
            return;
        const label = kind === 'audio' ? (window.prompt('请输入声线标签（可留空使用文件名）', '主声线') ?? '') : '';
        void work('正在上传全局角色卡素材…', async () => {
            const data = new FormData();
            data.append('kind', kind);
            data.append('file', file);
            if (kind === 'audio' && label.trim())
                data.append('label', label.trim());
            await request(`/api/character-cards/${encodeURIComponent(cardId)}/media`, 'POST', data);
            await refreshLibraryCards();
            timelineTarget = { kind: 'library-card', id: cardId };
            render();
            notify(kind === 'image' ? '全局角色卡图片已上传' : '全局角色卡声线已上传');
        });
    }, { once: true });
    input.click();
}
function chooseFile(kind: AssetKind): void {
    const item = project!;
    const active = activeShot();
    if (!active)
        return;
    const shot = kind === 'video' ? reviewOwnerShot(item, active) : active;
    const audioOffset = document.querySelector<HTMLInputElement>('#audio-offset');
    if (kind === 'audio' && audioOffset && !audioOffset.reportValidity())
        return;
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
        if (!file)
            return;
        const send: RevisionWrite = async (revision) => {
            const data = new FormData();
            data.append('kind', kind);
            data.append('file', file);
            data.append('expected_revision', String(revision));
            data.append('shot_id', shot.id);
            if (kind === 'audio')
                data.append('offset_frames', String(offset));
            const { project: updated, asset } = await request<{ project: Project; asset: Asset }>(`${projectUrl(item.id)}/assets`, 'POST', data);
            if (kind === 'video')
                selectedTakeId = updated.draft.shots.find((entry) => entry.id === shot.id)?.takes.find((take) => take.asset_id === asset.id)?.id ?? null;
            if (tab === 'overview' && timelineTarget) {
                if (kind === 'audio') {
                    const cue = updated.audio.find((entry) => entry.asset_id === asset.id);
                    timelineTarget = { kind: 'audio', id: cue?.id, shotId: shot.id };
                }
                else
                    timelineTarget = { kind: kind === 'image' ? 'reference' : 'review', id: shot.id, entryId: kind === 'image' ? asset.id : selectedTakeId ?? undefined };
            }
            setProject(updated);
            notify(kind === 'video' ? '视频已导入为新版本' : '素材已关联到镜头');
        };
        void submitEdit({
            base: item, label: '正在导入素材…',
            rebase: (latest) => unchangedShot(item, latest, shot.id) ? send : null,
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
    if (trigger && !trigger.closest('.timeline-panel')) {
      const audio = target.kind === 'audio' ? project.audio.find((cue) => cue.id === target.id) : undefined;
      const mark = target.kind === 'custom' ? project.custom_tracks.find((track) => track.id === target.id)
        ?.entries.find((entry) => entry.id === target.entryId) : undefined;
    }
    selectedShotId = shot.id;
    selectedTakeId = target.kind === 'review' ? reviewedTake(shot, target.entryId)?.id ?? null : null;
  }
  render();
  const panel = app.querySelector<HTMLElement>('.timeline-panel')!;
  panel.querySelector('.timeline-panel-body')!.scrollTop = 0;
  panel.querySelector<HTMLElement>('#timeline-panel-title')?.focus({ preventScroll: true });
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
    if (!track)
        return;
    const entryId = form.dataset.entryId || crypto.randomUUID();
    const existing = track.entries.find((old) => old.id === entryId);
    const offset = formValue(fields, 'offset_frames');
    const hasCharField = !!form.querySelector('input[name="character_ids"]');
    const mdField = form.querySelector<HTMLTextAreaElement>('textarea[name="markdown"]');
    const hasNotesList = !!form.querySelector('[data-notes-list]');
    const nextNotes = mdField
        ? (mdField.value.trim() ? [{ id: 'md', title: '', content: mdField.value.trim() }] : [])
        : hasNotesList
            ? readNotesFromForm(form)
            : (existing?.notes ?? []);
    const entry = {
        id: entryId,
        shot_id: formValue(fields, 'shot_id'),
        end_shot_id: formValue(fields, 'end_shot_id') || null,
        label: formValue(fields, 'label'),
        offset_frames: offset ? Number(offset) : null,
        image_asset_id: existing?.image_asset_id ?? null,
        image_asset_ids: existing?.image_asset_ids ?? (existing?.image_asset_id ? [existing.image_asset_id] : []),
        audio_asset_ids: existing?.audio_asset_ids ?? [],
        video_asset_ids: existing?.video_asset_ids ?? [],
        character_ids: hasCharField ? fields.getAll('character_ids').map(String) : (existing?.character_ids ?? []),
        notes: nextNotes,
    };
    const target: TimelineTarget = { kind: 'custom', id: track.id, entryId: entry.id, shotId: entry.shot_id };
    const entries = track.entries.slice();
    const index = entries.findIndex((old) => old.id === entry.id);
    if (index < 0)
        entries.push(entry);
    else
        entries[index] = entry;
    void saveChange({ type: 'set_custom_tracks', tracks: item.custom_tracks.map((old) => old.id === track.id ? { ...track, entries } : old) }, '卡片已保存', { timeline: target, shotId: entry.shot_id }, form);
}
function chooseCustomEntryFile(trackId: string, entryId: string, kind: AssetKind): void {
    const item = project;
    if (!item)
        return;
    const track = item.custom_tracks.find((candidate) => candidate.id === trackId);
    const entry = track?.entries.find((candidate) => candidate.id === entryId);
    if (!track || !entry)
        return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = uploadAccept[kind];
    input.hidden = true;
    document.body.append(input);
    input.addEventListener('cancel', () => input.remove(), { once: true });
    input.addEventListener('change', () => {
        const file = input.files?.[0];
        input.remove();
        if (!file)
            return;
        const send: RevisionWrite = async (revision) => {
            const upload = new FormData();
            upload.append('expected_revision', String(revision));
            upload.append('kind', kind);
            upload.append('custom_track_id', track.id);
            upload.append('custom_entry', JSON.stringify(entry));
            upload.append('file', file);
            const { project: updated } = await request<{ project: Project; asset: Asset }>(`${projectUrl(item.id)}/assets`, 'POST', upload);
            timelineTarget = { kind: 'custom', id: track.id, entryId: entry.id, shotId: entry.shot_id };
            setProject(updated);
            notify('素材已上传到卡片');
        };
        void submitEdit({
            base: item, label: '正在上传卡片素材…',
            rebase: (latest) => canRetryMarkerImage(item, latest, track.id, entry) ? send : null,
        }, send);
    }, { once: true });
    input.click();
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
    if (!project)
        return;
    const save = (change: Change, message?: string, focus?: ChangeFocus) => saveChange(change, message, focus, form);
    const fields = new FormData(form);
    const id = form.dataset.id;
    const get = (key: string) => formValue(fields, key);
    const kind = form.dataset.form;
    if (kind === 'custom-track') {
        const title = get('title');
        if (!title) {
            notify('请输入轨道名称。', true);
            return;
        }
        const picked = fields.getAll('modules').map(String) as TrackModule[];
        const modules: TrackModule[] = picked.length ? picked : ['image', 'text'];
        const hookTargetRaw = get('hook_target_track_id').trim();
        const hook_target_track_id = modules.includes('hook') ? (hookTargetRaw || '__shots__') : null;
        const tracks = project.custom_tracks.slice();
        const index = tracks.findIndex((entry) => entry.id === form.dataset.trackId);
        const track = index < 0
            ? { id: crypto.randomUUID(), title, modules, hook_target_track_id, entries: [] }
            : { ...tracks[index], title, modules, hook_target_track_id };
        if (index < 0)
            tracks.push(track);
        else
            tracks[index] = track;
        void save({ type: 'set_custom_tracks', tracks }, '轨道规范已保存', { timeline: { kind: 'custom', id: track.id } });
        return;
    }
    if (kind === 'custom-entry') {
        saveCustomTimelineEntry(project, form, fields);
        return;
    }
    if (kind === 'custom-entry-attach') {
        const trackId = form.dataset.trackId;
        const entryId = form.dataset.entryId;
        const assetKind = form.dataset.kind;
        const assetId = get('asset_id');
        const track = project.custom_tracks.find((t) => t.id === trackId);
        const entry = track?.entries.find((e) => e.id === entryId);
        if (track && entry && assetId) {
            const updatedEntry = structuredClone(entry);
            if (assetKind === 'image') {
                updatedEntry.image_asset_ids = [...(updatedEntry.image_asset_ids ?? (updatedEntry.image_asset_id ? [updatedEntry.image_asset_id] : []))];
                if (!updatedEntry.image_asset_ids.includes(assetId))
                    updatedEntry.image_asset_ids.push(assetId);
                updatedEntry.image_asset_id = updatedEntry.image_asset_ids[0] ?? null;
            }
            else if (assetKind === 'audio') {
                updatedEntry.audio_asset_ids = [...(updatedEntry.audio_asset_ids ?? [])];
                if (!updatedEntry.audio_asset_ids.includes(assetId))
                    updatedEntry.audio_asset_ids.push(assetId);
            }
            else if (assetKind === 'video') {
                updatedEntry.video_asset_ids = [...(updatedEntry.video_asset_ids ?? [])];
                if (!updatedEntry.video_asset_ids.includes(assetId))
                    updatedEntry.video_asset_ids.push(assetId);
            }
            const tracks = project.custom_tracks.map((t) => t.id === track.id
                ? { ...t, entries: t.entries.map((e) => e.id === entry.id ? updatedEntry : e) } : t);
            void save({ type: 'set_custom_tracks', tracks }, '素材已关联到卡片', { timeline: { kind: 'custom', id: track.id, entryId: entry.id, shotId: entry.shot_id } });
        }
        return;
    }
    if (kind === 'timeline-reference' && id) {
        const entryId = get('asset_id');
        if (entryId)
            void save({ type: 'add_reference', shot_id: id, asset_id: entryId }, '参考图已关联', { timeline: { kind: 'reference', id, entryId } });
        return;
    }
    if (kind === 'timeline-cast-jump' && id) {
        const shotId = get('shot_id');
        if (shotId)
            openTimeline({ kind: 'cast', id, shotId });
        return;
    }
    if (kind === 'shot-cast') {
        const shotId = form.dataset.shotId;
        if (shotId) {
            const character_ids = fields.getAll('character_ids').map(String);
            void save({ type: 'set_shot_characters', shot_id: shotId, character_ids }, '本镜角色已保存', { timeline: { kind: 'shot-cast', shotId } });
        }
        return;
    }
    if (kind === 'shot-transition') {
        const shotId = form.dataset.shotId;
        if (shotId) {
            const transitionKind = (get('kind') || 'cut') as TransitionKind;
            const rawDuration = get('duration_frames').trim();
            const duration_frames = rawDuration ? Math.max(0, Math.round(Number(rawDuration))) : null;
            const note = get('note');
            void save({
                type: 'set_shot_transition',
                shot_id: shotId,
                transition: { kind: transitionKind, duration_frames, note },
            }, '转场效果已保存', tab === 'overview' ? { timeline: { kind: 'transition', shotId } } : { shotId });
        }
        return;
    }
    if (kind === 'character-attach-image' && id) {
        const asset_id = get('asset_id');
        if (asset_id)
            void save({ type: 'add_character_image', character_id: id, asset_id }, '图片已关联到角色卡', { timeline: { kind: 'cast', id, shotId: timelineTarget?.shotId } });
        return;
    }
    if (kind === 'character-attach-audio' && id) {
        const asset_id = get('asset_id');
        if (asset_id)
            void save({ type: 'add_character_audio', character_id: id, asset_id, label: get('label') }, '音频已关联到角色卡', { timeline: { kind: 'cast', id, shotId: timelineTarget?.shotId } });
        return;
    }
    if (kind === 'new-library-card' || kind === 'library-card') {
        const payload = { name: get('name'), description: get('description'), notes: readNotesFromForm(form) };
        void work('正在保存全局角色卡…', async () => {
            const saved = kind === 'new-library-card'
                ? await request<LibraryCard>('/api/character-cards', 'POST', payload)
                : await request<LibraryCard>(`/api/character-cards/${encodeURIComponent(id!)}`, 'PUT', payload);
            await refreshLibraryCards();
            timelineTarget = { kind: 'library-card', id: saved.id };
            render();
            notify('全局角色卡已保存');
        });
        return;
    }
    if (kind === 'project') {
        void save({ type: 'update_project', title: get('title'), premise: get('premise') });
        return;
    }
    if (kind === 'comment') {
        const take = activeTake();
        const owner = activeReviewOwner();
        if (!owner || !take)
            return;
        void save(reviewComment(owner, take, get('text'), form), '意见已记录');
        return;
    }
    if (kind === 'move-audio' && id) {
        void save({ type: 'move_audio', cue_id: id, offset_frames: Math.round(Number(get('offset')) * project.fps) }, '音频起点已保存');
        return;
    }
    const draft = structuredClone(project.draft);
    let focus: { shotId?: string; timeline?: TimelineTarget } | undefined;
    if (kind === 'outline')
        draft.outline = get('outline');
    else if (kind === 'entity' || kind === 'new-entity') {
        const collection = form.dataset.collection as 'characters' | 'locations';
        const properties = { name: get('name'), description: get('description') };
        if (kind === 'new-entity') {
            const entity = { id: nextId(draft[collection], collection === 'characters' ? 'C' : 'L'), ...properties };
            draft[collection].push(entity);
            if (tab === 'overview')
                focus = { timeline: { kind: collection === 'characters' ? 'cast' : 'location', id: entity.id } };
        }
        else {
            const entity = draft[collection].find((item) => item.id === id);
            if (!entity)
                return;
            Object.assign(entity, properties);
        }
    }
    else if (kind === 'scene' || kind === 'new-scene') {
        const properties = { title: get('title'), location_id: get('location_id'), description: get('description') };
        if (kind === 'new-scene') {
            const scene = { id: nextId(draft.scenes, 'A'), ...properties };
            draft.scenes.push(scene);
            if (tab === 'overview')
                focus = { timeline: { kind: 'scene', id: scene.id } };
        }
        else {
            const scene = draft.scenes.find((item) => item.id === id);
            if (!scene)
                return;
            Object.assign(scene, properties);
        }
    }
    else if (kind === 'shot' || kind === 'new-shot') {
        const sceneId = get('scene_id');
        const shot = kind === 'new-shot' ? blankShot(draft, sceneId, project.fps) : draft.shots.find((item) => item.id === id);
        if (!shot)
            return;
        Object.assign(shot, {
            title: get('title'), action: get('action'), camera: get('camera'), scene_id: sceneId,
            duration_frames: Math.max(1, Math.round(Number(get('duration')) * project.fps)),
            batch_id: get('batch_id').trim() || null,
            handoff_from_shot_id: get('handoff_from_shot_id').trim() || null,
            handoff_note: get('handoff_note').trim(),
        });
        if (kind === 'new-shot') {
            const previous = draft.shots.filter((item) => item.scene_id === sceneId).at(-1);
            const tail = previous ? draft.shots.indexOf(previous) : -1;
            draft.shots.splice(tail < 0 ? draft.shots.length : tail + 1, 0, shot);
            focus = { shotId: shot.id, timeline: { kind: 'shot', id: shot.id } };
        }
    }
    else if (kind === 'new-character-card' || kind === 'character-card') {
        const notes = readNotesFromForm(form);
        if (kind === 'new-character-card') {
            const character = {
                id: nextId(draft.characters, 'C'),
                name: get('name'),
                description: get('description'),
                notes,
                image_asset_ids: [],
                audio_refs: [],
                library_card_id: null,
            };
            draft.characters.push(character);
            focus = { timeline: { kind: 'cast', id: character.id } };
        }
        else {
            const character = draft.characters.find((item) => item.id === id);
            if (!character)
                return;
            character.name = get('name');
            character.description = get('description');
            character.notes = notes;
            focus = { timeline: { kind: 'cast', id: character.id, shotId: timelineTarget?.shotId } };
        }
    }
    else if (kind === 'timeline-cast' && id) {
        const shot = draft.shots.find((item) => item.id === form.dataset.shotId);
        if (!shot)
            return;
        if (!fields.has('appears'))
            shot.character_ids = shot.character_ids.filter((person) => person !== id);
        else if (!shot.character_ids.includes(id))
            shot.character_ids.push(id);
    }
    else
        return;
    void save({ type: 'edit_draft', draft }, '已保存', focus);
}
function switchTab(next: Tab, fromTimeline = false, reviewTarget?: { shotId: string; takeId: string }): void {
    if (tab === next || !confirmLeavingEditors())
        return;
    if (fromTimeline) {
        timelineReturn = {
            shotId: selectedShotId, takeId: selectedTakeId, zoom: overviewZoom,
            scroll: app.querySelector<HTMLElement>('.overview-viewport')?.scrollLeft ?? 0,
        };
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
document.addEventListener('click', (event) => {
    if (busy || !(event.target instanceof Element))
        return;
    const button = event.target.closest<HTMLButtonElement>('button[data-action]');
    if (!button || button.disabled)
        return;
    const action = button.dataset.action;
    const id = button.dataset.id;
    if (action === 'edit-conflict-retry') {
        const conflict = editConflict;
        if (conflict?.intent && !conflict.inputChanged) {
            if (conflict.version === null)
                void work('正在重新核对项目修订', () => inspectConflict(conflict.base, conflict.intent));
            else if (conflict.retry)
                void sendEdit(conflict.intent, conflict.retry, conflict.version);
        }
        return;
    }
    if (action === 'edit-conflict-reload') {
        reloadConflict();
        return;
    }
    if (editConflict && action !== 'preview-reference' && action !== 'timeline-preview-image')
        return;
    const shot = activeShot();
    const take = activeTake(shot);
    switch (action) {
        case 'new-project':
            projectDialog.showModal();
            break;
        case 'close-new-project':
            projectDialog.close();
            break;
        case 'tab':
            switchTab(button.dataset.tab as Tab);
            break;
        case 'export-selected':
            exportSelected();
            break;
        case 'export-refresh':
            refreshExportReview();
            break;
        case 'shot':
            if (id) {
                if (tab === 'overview' && timelineTarget) {
                    openTimeline({ kind: 'shot', id }, button);
                    break;
                }
                if (selection(id)) {
                    if (tab === 'overview')
                        app.querySelector<HTMLElement>('.overview-clip[aria-current=true]')?.focus({ preventScroll: true });
                    if (button.hasAttribute('data-export-shot'))
                        app.querySelector<HTMLElement>('#review-shot-title')?.focus();
                }
            }
            break;
        case 'overview-zoom-in':
            overviewZoom = zoomOverview(app, overviewZoom, overviewZoom + 1);
            break;
        case 'overview-zoom-out':
            overviewZoom = zoomOverview(app, overviewZoom, overviewZoom - 1);
            break;
        case 'overview-zoom-fit':
            overviewZoom = zoomOverview(app, overviewZoom, 0);
            break;
        case 'timeline-open':
            openTimeline({ kind: button.dataset.kind as TimelineKind, id, shotId: button.dataset.shotId, entryId: button.dataset.itemId }, button);
            break;
        case 'timeline-add':
            openTimeline({ kind: 'add', context: timelineTarget?.kind === 'add' ? timelineTarget.context : timelineTarget ?? undefined }, button);
            break;
        case 'timeline-create': {
            const kind = button.dataset.kind as TimelineKind;
            const shotId = button.dataset.shotId ?? selectedShotId ?? undefined;
            const owner = kind === 'reference' || kind === 'review' ? shotId : undefined;
            const context: TimelineTarget | undefined = kind === 'shot' && id ? { kind: 'scene', id } : undefined;
            openTimeline({ kind, id: owner, shotId, context });
            break;
        }
        case 'timeline-close':
            closeTimeline();
            break;
        case 'timeline-cancel':
            render();
            app.querySelector<HTMLElement>('#timeline-panel-title')?.focus({ preventScroll: true });
            break;
        case 'editor-cancel':
            render();
            app.querySelector<HTMLElement>('.tab[aria-current]')?.focus({ preventScroll: true });
            break;
        case 'timeline-custom-entry-add':
            if (id ?? timelineTarget?.id)
                openTimeline({ kind: 'custom', id: id ?? timelineTarget?.id, entryId: '', shotId: button.dataset.shotId });
            break;
        case 'timeline-custom-delete':
            if (id ?? timelineTarget?.id)
                removeCustomTimelineItem((id ?? timelineTarget?.id)!);
            break;
        case 'timeline-custom-move': {
            const trackId = id ?? timelineTarget?.id;
            const step = Number(button.dataset.step);
            if (project && trackId && step) {
                const tracks = project.custom_tracks.slice();
                const idx = tracks.findIndex((t) => t.id === trackId);
                const next = idx + step;
                if (idx >= 0 && next >= 0 && next < tracks.length) {
                    [tracks[idx], tracks[next]] = [tracks[next], tracks[idx]];
                    void saveChange({ type: 'set_custom_tracks', tracks }, '轨道顺序已更新', { timeline: { kind: 'custom', id: trackId } });
                }
            }
            break;
        }
        case 'timeline-entry-delete': {
            const trackId = id ?? timelineTarget?.id;
            const entryId = button.dataset.itemId ?? timelineTarget?.entryId;
            if (trackId && entryId)
                removeCustomTimelineItem(trackId, entryId);
            break;
        }
        case 'custom-entry-upload': {
            const trackId = id ?? timelineTarget?.id;
            const entryId = button.dataset.itemId ?? timelineTarget?.entryId;
            const assetKind = button.dataset.kind as AssetKind;
            if (trackId && entryId && assetKind)
                chooseCustomEntryFile(trackId, entryId, assetKind);
            break;
        }
        case 'custom-entry-remove-asset': {
            const trackId = id ?? timelineTarget?.id;
            const entryId = button.dataset.itemId ?? timelineTarget?.entryId;
            const assetKind = button.dataset.kind as AssetKind;
            const assetId = button.dataset.asset;
            const track = project?.custom_tracks.find((t) => t.id === trackId);
            const entry = track?.entries.find((e) => e.id === entryId);
            if (project && track && entry && assetId) {
                const updatedEntry = structuredClone(entry);
                if (assetKind === 'image') {
                    const imgs = (updatedEntry.image_asset_ids ?? (updatedEntry.image_asset_id ? [updatedEntry.image_asset_id] : [])).filter((x) => x !== assetId);
                    updatedEntry.image_asset_ids = imgs;
                    updatedEntry.image_asset_id = imgs[0] ?? null;
                }
                else if (assetKind === 'audio') {
                    updatedEntry.audio_asset_ids = (updatedEntry.audio_asset_ids ?? []).filter((x) => x !== assetId);
                }
                else if (assetKind === 'video') {
                    updatedEntry.video_asset_ids = (updatedEntry.video_asset_ids ?? []).filter((x) => x !== assetId);
                }
                const tracks = project.custom_tracks.map((t) => t.id === track.id
                    ? { ...t, entries: t.entries.map((e) => e.id === entry.id ? updatedEntry : e) } : t);
                void saveChange({ type: 'set_custom_tracks', tracks }, '素材已移除', { timeline: { kind: 'custom', id: track.id, entryId: entry.id, shotId: entry.shot_id } });
            }
            break;
        }
        case 'timeline-preview-image': {
            const asset = project && button.dataset.asset ? assetById(project, button.dataset.asset) : undefined;
            if (project && asset?.kind === 'image')
                openImagePreview(project, [asset], asset.id);
            break;
        }
        case 'timeline-full-review':
            switchTab('review', true);
            break;
        case 'timeline-return':
            switchTab('overview');
            break;
        case 'overview-edit':
        case 'overview-review':
            if (id) {
                openTimeline({ kind: action === 'overview-edit' ? 'shot' : 'review', id, entryId: button.dataset.take }, button);
            }
            break;
        case 'take':
            if (tab === 'overview' && shot && timelineTarget?.kind === 'review')
                openTimeline({ kind: 'review', id: shot.id, entryId: id });
            else if (id !== take?.id && confirmLeavingEditors()) {
                selectedTakeId = id ?? null;
                render();
            }
            break;
        case 'generate-draft':
            void generateDraft();
            break;
        case 'move-shot':
            moveShot(Number(button.dataset.step));
            break;
        case 'add-shot':
            if (button.dataset.scene)
                addShot(button.dataset.scene, button.dataset.after);
            break;
        case 'preview-reference': {
            const assetId = button.dataset.asset;
            const owner = shots().find((item) => item.id === id);
            if (!project || !owner || !assetId)
                break;
            if (owner.id !== selectedShotId && !timelineTarget && !editConflict) {
                if (!selection(owner.id))
                    break;
                app.querySelector<HTMLElement>(`.overview-reference[data-id="${CSS.escape(owner.id)}"]`)?.focus({ preventScroll: true });
            }
            currentVideo()?.pause();
            openReferencePreview(project, owner, assetId);
            break;
        }
        case 'upload':
            chooseFile(button.dataset.kind as AssetKind);
            break;
        case 'remove-reference':
            if (id && shot)
                void saveChange({ type: 'remove_reference', shot_id: shot.id, asset_id: id });
            break;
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
            if (id)
                void saveChange({ type: 'remove_audio', cue_id: id }, '音频已移除', { timeline: tab === 'overview' ? { kind: 'audio', shotId: shot?.id } : undefined });
            break;
        case 'take-status': {
            const owner = activeReviewOwner(shot);
            if (owner && take)
                void saveChange({ type: 'set_take_status', shot_id: owner.id, take_id: take.id, status: button.dataset.status as TakeStatus });
            break;
        }
        case 'select-take': {
            const owner = activeReviewOwner(shot);
            if (owner && take)
                void saveChange({ type: 'select_take', shot_id: owner.id, take_id: take.id }, '已选用此版本');
            break;
        }
        case 'toggle-batch-group': {
            const bid = button.dataset.batchId;
            if (bid) {
                if (collapsedBatches.has(bid)) collapsedBatches.delete(bid);
                else collapsedBatches.add(bid);
                render();
            }
            break;
        }
        case 'create-batch': {
            if (!project) break;
            const existing = new Set([...projectBatches(project).map((b) => b.id), ...customEmptyBatches]);
            let nextNum = 1;
            while (existing.has(`M${String(nextNum).padStart(2, '0')}`)) nextNum += 1;
            const suggested = `M${String(nextNum).padStart(2, '0')}`;
            const entered = window.prompt('输入新的生成批次编号（如 M01、M13）：', suggested)?.trim();
            if (entered) {
                customEmptyBatches.add(entered);
                collapsedBatches.delete(entered);
                render();
            }
            break;
        }
        case 'remove-empty-batch': {
            const bid = button.dataset.batchId;
            if (bid) {
                customEmptyBatches.delete(bid);
                render();
            }
            break;
        }
        case 'unmount-batch': {
            if (id && project) {
                const target = shots().find((s) => s.id === id);
                if (target) {
                    void saveChange(
                        {
                            type: 'set_shot_handoff',
                            shot_id: id,
                            batch_id: null,
                            handoff_from_shot_id: target.handoff_from_shot_id ?? null,
                            handoff_note: target.handoff_note ?? '',
                        },
                        `${id} 已移出批次回到独立分镜`,
                    );
                }
            }
            break;
        }
        case 'toggle-shot-children':
            if (id) {
                if (collapsedParents.has(id)) collapsedParents.delete(id);
                else collapsedParents.add(id);
                render();
            }
            break;
        case 'unnest-shot':
            if (id)
                void saveChange({ type: 'set_shot_parent', shot_id: id, parent_shot_id: null }, `${id} 已移出为一级镜头`);
            break;
        case 'select-review-transition': {
            const targetShotId = button.dataset.shotId;
            if (targetShotId && confirmLeavingEditors()) {
                selectedReviewTransitionShotId = targetShotId;
                selectedShotId = targetShotId;
                render();
            }
            break;
        }
        case 'clear-shot-transition': {
            const targetShotId = button.dataset.shotId;
            if (targetShotId) {
                void saveChange({ type: 'set_shot_transition', shot_id: targetShotId, transition: null }, '已恢复默认硬切', tab === 'overview' ? { timeline: { kind: 'transition', shotId: targetShotId } } : { shotId: targetShotId });
            }
            break;
        }
        case 'toggle-batch-highlight': {
            const nextBatch = button.dataset.batchId || null;
            highlightedBatchId = highlightedBatchId === nextBatch ? null : nextBatch;
            render();
            break;
        }
        case 'extract-handoff-frame': {
            const targetShotId = button.dataset.shotId ?? activeReviewOwner(shot)?.id;
            if (!targetShotId || !project)
                break;
            void (async () => {
                busy = true;
                render();
                try {
                    const result = await request<{ project: Project; asset: { id: string; name: string } }>(`${projectUrl(project.id)}/shots/${encodeURIComponent(targetShotId)}/handoff-frame`, 'POST', { expected_revision: project.revision });
                    project = result.project;
                    notify(`已提取上游尾帧并设为 ${targetShotId} 主参考图`);
                }
                catch (error) {
                    notify(error instanceof Error ? error.message : '提取尾帧失败', true);
                }
                finally {
                    busy = false;
                    render();
                }
            })();
            break;
        }
        case 'remove-take': {
            const targetShotId = button.dataset.shotId ?? activeReviewOwner(shot)?.id;
            const targetTakeId = id ?? take?.id;
            if (targetShotId && targetTakeId && window.confirm('确定删除这个视频版本吗？')) {
                void saveChange({ type: 'remove_take', shot_id: targetShotId, take_id: targetTakeId }, '视频版本已删除', { timeline: tab === 'overview' ? { kind: 'review', id: targetShotId } : undefined });
            }
            break;
        }
        case 'character-upload-image':
            if (id)
                chooseCharacterFile('image', id);
            break;
        case 'character-upload-audio':
            if (id)
                chooseCharacterFile('audio', id);
            break;
        case 'character-primary-image':
            if (id && button.dataset.asset)
                void saveChange({ type: 'set_primary_character_image', character_id: id, asset_id: button.dataset.asset }, '主视觉图已更新', { timeline: { kind: 'cast', id, shotId: timelineTarget?.shotId } });
            break;
        case 'character-remove-image':
            if (id && button.dataset.asset)
                void saveChange({ type: 'remove_character_image', character_id: id, asset_id: button.dataset.asset }, '图片已移除', { timeline: { kind: 'cast', id, shotId: timelineTarget?.shotId } });
            break;
        case 'character-remove-audio':
            if (id && button.dataset.asset)
                void saveChange({ type: 'remove_character_audio', character_id: id, asset_id: button.dataset.asset }, '声线音频已移除', { timeline: { kind: 'cast', id, shotId: timelineTarget?.shotId } });
            break;
        case 'character-publish':
            if (id && project) {
                const base = project;
                const send: RevisionWrite = async (revision) => {
                    const res = await request<{ project: Project; card: LibraryCard }>(`${projectUrl(base.id)}/characters/${encodeURIComponent(id)}/publish`, 'POST', { expected_revision: revision });
                    await refreshLibraryCards();
                    timelineTarget = { kind: 'cast', id, shotId: timelineTarget?.shotId };
                    setProject(res.project);
                    notify(`角色卡「${res.card.name}」已同步到全局角色卡库`);
                };
                void submitEdit({ base, label: '正在发布到全局角色卡库…', rebase: () => send }, send);
            }
            break;
        case 'library-card-import':
            if (id && project) {
                const base = project;
                const character_id = button.dataset.characterId;
                const send: RevisionWrite = async (revision) => {
                    const updated = await request<Project>(`${projectUrl(base.id)}/character-cards/import`, 'POST', { expected_revision: revision, card_id: id, character_id: character_id || undefined });
                    const imported = updated.draft.characters.find((c) => c.library_card_id === id);
                    timelineTarget = imported ? { kind: 'cast', id: imported.id } : { kind: 'characters' };
                    setProject(updated);
                    notify('已从全局角色卡库引用到本项目');
                };
                void submitEdit({ base, label: '正在引用全局角色卡…', rebase: () => send }, send);
            }
            break;
        case 'library-card-upload-image':
            if (id)
                chooseLibraryCardFile('image', id);
            break;
        case 'library-card-upload-audio':
            if (id)
                chooseLibraryCardFile('audio', id);
            break;
        case 'library-card-remove-media':
            if (id && button.dataset.asset) {
                void work('正在移除全局角色卡素材…', async () => {
                    await request<LibraryCard>(`/api/character-cards/${encodeURIComponent(id)}/media/${encodeURIComponent(button.dataset.asset!)}`, 'DELETE');
                    await refreshLibraryCards();
                    timelineTarget = { kind: 'library-card', id };
                    render();
                    notify('素材已移除');
                });
            }
            break;
        case 'library-card-delete':
            if (id && window.confirm('确定从全局角色卡库删除这张角色卡吗？（不会影响已导入到各项目的副本）')) {
                void work('正在删除全局角色卡…', async () => {
                    await fetch(`/api/character-cards/${encodeURIComponent(id)}`, { method: 'DELETE' });
                    await refreshLibraryCards();
                    timelineTarget = { kind: 'characters' };
                    render();
                    notify('全局角色卡已删除');
                });
            }
            break;
        case 'seek-video': {
            const data = button.dataset.reviewRegion;
            seekVideo(Number(button.dataset.ms), data ? JSON.parse(data) : undefined);
            break;
        }
    }
});
document.addEventListener('focusin', (event) => {
    if (event.target instanceof HTMLTextAreaElement && event.target.form?.dataset.form === 'comment')
        currentVideo()?.pause();
});
document.addEventListener('submit', (event) => {
    if (!(event.target instanceof HTMLFormElement))
        return;
    event.preventDefault();
    if (busy)
        return;
    const form = event.target;
    if (editConflict && form !== editConflict.form)
        return;
    if (form === createProjectForm) {
        if (!confirmLeavingEditors())
            return;
        const data = new FormData(form);
        void work('正在创建项目', async () => {
            const item = await request<Project>('/api/projects', 'POST', { title: formValue(data, 'title'), premise: formValue(data, 'premise') });
            projectDialog.close();
            createProjectForm.reset();
            setProject(item);
        });
    }
    else
        submitEditor(form);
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
    if (!(event.target instanceof Element) || !event.target.closest('form[data-form]:not([data-navigation])'))
        return;
    invalidateConflictRetry(event.target);
    const error = event.target.closest('.timeline-panel')?.querySelector<HTMLElement>('[data-timeline-error]');
    if (error)
        error.hidden = true;
    updateDraftControls();
}
for (const kind of ['input', 'change', 'editor-change'])
    document.addEventListener(kind, editorChanged);
document.addEventListener('input', (event) => {
    if (!(event.target instanceof HTMLInputElement))
        return;
    if (event.target.id === 'overview-zoom-range' && !busy)
        scheduleOverviewZoom(event.target.valueAsNumber);
});
app.addEventListener('wheel', (event) => {
    if (busy || !event.ctrlKey || !event.deltaY || !(event.target instanceof Element) || !event.target.closest('.overview-viewport'))
        return;
    event.preventDefault();
    const base = pendingZoomArgs ? pendingZoomArgs.requested : overviewZoom;
    scheduleOverviewZoom(base + (event.deltaY < 0 ? 1 : -1), event.clientX);
}, { passive: false });
app.addEventListener('change', (event) => {
    if (busy || !(event.target instanceof HTMLSelectElement) || event.target.id !== 'overview-shot-jump')
        return;
    const id = event.target.value;
    const part = project && timedShots(project).find(({ shot }) => shot.id === id);
    if (editConflict || !part || !seekOverview(part.start, true)) {
        paintOverviewPosition(overviewFrame);
        return;
    }
    app.querySelector<HTMLElement>('#overview-shot-jump')?.focus({ preventScroll: true });
});
app.addEventListener('click', (event) => {
    if (busy || editConflict || !project || !(event.target instanceof Element))
        return;
    const ruler = event.target.closest('[data-timeline-ruler]');
    if (!ruler)
        return;
    const { left, width } = ruler.getBoundingClientRect();
    const timing = timedShots(project);
    const end = timing.at(-1)?.end ?? 0;
    if (!width || !end)
        return;
    const frame = Math.floor((event.clientX - left) / width * end);
    if (seekOverview(frame))
        app.querySelector<HTMLElement>('[data-timeline-ruler]')?.focus({ preventScroll: true });
});
picker.addEventListener('change', (event) => {
    if (!(event.target instanceof HTMLSelectElement) || busy || editConflict)
        return;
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
    if (tab !== 'overview' || !project || !(event.target instanceof Element) || !event.target.matches('[data-timeline-ruler]'))
        return false;
    const current = overviewFrame ?? 0;
    const total = timedShots(project).at(-1)?.end ?? 0;
    const keys: Record<string, number> = {
        ArrowLeft: current - 1, ArrowDown: current - 1, ArrowRight: current + 1, ArrowUp: current + 1,
        Home: 0, End: total - 1, PageDown: current - project.fps, PageUp: current + project.fps,
    };
    if (!Object.hasOwn(keys, event.key))
        return false;
    event.preventDefault();
    if (seekOverview(keys[event.key], true))
        app.querySelector<HTMLElement>('[data-timeline-ruler]')?.focus({ preventScroll: true });
    return true;
}
document.addEventListener('keydown', (event) => {
    if (busy || editConflict || !project || document.querySelector('dialog[open]') || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)
        return;
    if (overviewKeyboardPosition(event))
        return;
    if (tab === 'overview' && timelineTarget) {
        if (event.key === 'Escape')
            closeTimeline();
        return;
    }
    if (event.target instanceof Element && event.target.closest('button,input,select,textarea,a,video,summary'))
        return;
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
function clearShotDragState(): void {
  draggedShotId = null;
  for (const el of app.querySelectorAll('.is-dragging, .is-drop-target, .is-dragging-shot, .is-dragging-child')) {
    el.classList.remove('is-dragging', 'is-drop-target', 'is-dragging-shot', 'is-dragging-child');
  }
}

app.addEventListener('dragstart', (event) => {
  if (busy || editConflict || !project || !(event.target instanceof Element)) return;
  const item = event.target.closest<HTMLElement>('.shot-item[data-id]');
  const shotId = item?.dataset.id;
  if (!item || !shotId) return;
  const shot = shots().find((s) => s.id === shotId);
  if (!shot) return;
  draggedShotId = shotId;
  event.dataTransfer?.setData('text/plain', shotId);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
  item.classList.add('is-dragging');
  const sidebar = item.closest('.shot-sidebar');
  if (sidebar) {
    sidebar.classList.add('is-dragging-shot');
  }
});

app.addEventListener('dragover', (event) => {
  if (!draggedShotId || !project || !(event.target instanceof Element)) return;
  const sidebar = event.target.closest('.shot-sidebar');
  if (!sidebar) return;
  const batchZone = event.target.closest<HTMLElement>('[data-drop-batch]');
  for (const el of sidebar.querySelectorAll('.is-drop-target')) el.classList.remove('is-drop-target');
  const dragged = shots().find((s) => s.id === draggedShotId);
  if (!dragged || !batchZone) return;
  const targetBatchId = batchZone.dataset.dropBatch?.trim() || null;
  const currentBatchId = dragged.batch_id?.trim() || null;
  if (targetBatchId !== currentBatchId) {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    batchZone.classList.add('is-drop-target');
  }
});

app.addEventListener('drop', (event) => {
  if (!draggedShotId || !project || !(event.target instanceof Element)) return;
  const shotId = draggedShotId;
  const dragged = shots().find((s) => s.id === shotId);
  const batchZone = event.target.closest<HTMLElement>('[data-drop-batch]');
  clearShotDragState();
  if (!dragged || !batchZone) return;
  const targetBatchId = batchZone.dataset.dropBatch?.trim() || null;
  const currentBatchId = dragged.batch_id?.trim() || null;
  if (targetBatchId === currentBatchId) return;
  event.preventDefault();
  if (targetBatchId) collapsedBatches.delete(targetBatchId);
  void saveChange(
    {
      type: 'set_shot_handoff',
      shot_id: shotId,
      batch_id: targetBatchId,
      handoff_from_shot_id: dragged.handoff_from_shot_id ?? null,
      handoff_note: dragged.handoff_note ?? '',
    },
    targetBatchId ? `${shotId} 已挂载到 ${targetBatchId}` : `${shotId} 已移回独立分镜`,
  );
});

app.addEventListener('dragend', () => { clearShotDragState(); });

render();
void work('正在读取项目', async () => {
    [projects] = await Promise.all([
        request<ProjectSummary[]>('/api/projects'),
        refreshLibraryCards(),
    ]);
    const last = localStorage.getItem('director-console.project');
    const entry = projects.find((item) => item.id === last) ?? projects[0];
    if (entry)
        setProject(await request<Project>(projectUrl(entry.id)));
    else
        render();
});
