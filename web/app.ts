import { html } from './modules/html.js';
import type { LibraryCard, Project, ProjectSummary, Take } from './modules/model.js';
import { batchById, batchOf, projectUrl, timedShots } from './modules/model.js';
import type { Target } from './modules/overview.js';
import { batchWindow, frameAt, overviewView, readTarget, showPosition, zoomOverview } from './modules/overview.js';
import { detailPanel } from './modules/panel.js';
import { openImagePreview } from './modules/references.js';
import type { ReviewAction } from './modules/review.js';
import {
  bindReview,
  commentAction,
  currentPinSummary,
  currentVideo,
  reviewView,
  seekFrame,
  seekVideo,
} from './modules/review.js';

type View = 'overview' | 'review';

const app = document.querySelector<HTMLDivElement>('#app')!;
const picker = document.querySelector<HTMLDivElement>('#project-picker')!;
const workStatus = document.querySelector<HTMLSpanElement>('#work-status')!;
const notifications = document.querySelector<HTMLDivElement>('#notifications')!;
const openProjectDialog = document.querySelector<HTMLDialogElement>('#open-project-dialog')!;
const openProjectInput = document.querySelector<HTMLInputElement>('#open-project-path')!;
const openProjectError = document.querySelector<HTMLParagraphElement>('#open-project-error')!;
const views: Record<View, string> = { overview: '总览', review: '视频审查' };
const POLL_MS = 2000;

const state = {
  projects: [] as ProjectSummary[],
  cards: [] as LibraryCard[],
  project: null as Project | null,
  view: 'overview' as View,
  shotId: null as string | null,
  batchId: null as string | null,
  takeId: null as string | null,
  target: null as Target | null,
  highlight: null as string | null,
  zoom: 0,
  frame: null as number | null,
  scroll: 0,
  sidebarScroll: 0,
  reviewShotId: null as string | null,
  /** Revision waiting to be shown while a review note is being written. */
  pending: null as number | null,
  busy: false,
};
let releaseReview: (() => void) | undefined;
let notificationTimeout = 0;

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(url: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(url, {
    method,
    cache: 'no-store',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new HttpError(data.error ?? `请求失败（${response.status}）`, response.status);
  return data;
}

function notify(message: string, error = false): void {
  window.clearTimeout(notificationTimeout);
  notifications.innerHTML =
    html`<p class="notification${error ? ' notification-error' : ''}" role="${error ? 'alert' : 'status'}">${message}</p>`.value;
  notificationTimeout = window.setTimeout(
    () => {
      notifications.innerHTML = '';
    },
    error ? 8000 : 3000,
  );
}

async function work(label: string, action: () => Promise<void>): Promise<void> {
  if (state.busy) return;
  state.busy = true;
  workStatus.textContent = label;
  try {
    await action();
  } catch (error) {
    notify(error instanceof Error ? error.message : String(error), true);
  } finally {
    state.busy = false;
    workStatus.textContent = '';
  }
}

function setProject(project: Project): void {
  if (state.project?.id !== project.id) {
    Object.assign(state, {
      shotId: null,
      batchId: null,
      takeId: null,
      target: null,
      highlight: null,
      zoom: 0,
      frame: null,
      scroll: 0,
    });
  }
  state.project = project;
  state.pending = null;
  if (!project.draft.shots.some((shot) => shot.id === state.shotId)) state.shotId = project.draft.shots[0]?.id ?? null;
  const index = state.projects.findIndex((entry) => entry.id === project.id);
  const existing = index >= 0 ? state.projects[index] : undefined;
  const summary: ProjectSummary = {
    id: project.id,
    title: project.title,
    revision: project.revision,
    ...(existing?.path ? { path: existing.path } : {}),
  };
  if (index < 0) state.projects.push(summary);
  else state.projects[index] = summary;
  localStorage.setItem('director_console.project', project.id);
  render();
}

/** A note in progress must survive refreshes caused by agent edits. */
function writingNote(): boolean {
  const form = app.querySelector<HTMLFormElement>('form[data-form="comment"]');
  if (!form) return false;
  const data = new FormData(form);
  return !!String(data.get('text') ?? '').trim() || !!data.get('region_mark');
}

function render(): void {
  const project = state.project;
  const playing = currentVideo();
  const previous = playing ? { take: playing.dataset.takeId, time: playing.currentTime } : undefined;
  releaseReview?.();
  releaseReview = undefined;
  const viewport = app.querySelector<HTMLElement>('.overview-viewport');
  if (viewport) state.scroll = viewport.scrollLeft;
  const sidebarEl = app.querySelector<HTMLElement>('.shot-sidebar');
  if (sidebarEl) state.sidebarScroll = sidebarEl.scrollTop;

  const currentSummary = project ? state.projects.find((item) => item.id === project.id) : undefined;
  picker.innerHTML = html`${
    state.projects.length > 0 &&
    html`<select id="project-select" aria-label="切换项目">${state.projects.map(
      (item) => html`<option value="${item.id}" ${item.id === project?.id && 'selected'}>${item.title}</option>`,
    )}</select>`
  }<button type="button" class="button button-small" data-action="open-project-dialog" title="打开任意位置的本地项目">打开本地…</button>${
    currentSummary?.path &&
    html`<button type="button" class="button button-small" data-action="close-project" title="仅从列表移出，不删除原文件（${currentSummary.path}）">移出列表</button>`
  }`.value;
  document.title = project ? `${project.title} · 导演台` : '导演台';
  if (!project) {
    app.innerHTML =
      html`<main class="empty-state"><h1>还没有项目</h1><p>在 Agent 中通过 director_console 的 MCP 工具创建项目，或直接打开本机已有的项目目录。</p><p><button type="button" class="button button-primary" data-action="open-project-dialog">打开本地项目</button></p></main>`.value;
    return;
  }
  const tabs = html`<div class="project-bar"><nav class="tabs" aria-label="项目工作区">${(
    Object.keys(views) as View[]
  ).map(
    (view) =>
      html`<button type="button" class="tab" data-action="tab" data-view="${view}" ${state.view === view && 'aria-current="page"'}>${views[view]}</button>`,
  )}</nav>
    <div class="project-actions">${state.pending !== null && html`<span class="meta">项目已更新到修订 ${state.pending}</span><button type="button" class="button" data-action="reload">载入最新</button>`}
      <span class="meta">修订 ${project.revision}</span></div></div>`;
  if (state.view === 'overview') {
    const shot = project.draft.shots.find((item) => item.id === state.shotId);
    app.innerHTML =
      html`${tabs}${overviewView(project, shot, state.zoom, state.highlight)}${state.target && detailPanel(project, state.target, state.cards)}`.value;
    const next = app.querySelector<HTMLElement>('.overview-viewport');
    if (next) next.scrollLeft = state.scroll;
    const start = timedShots(project).find((part) => part.shot.id === state.shotId)?.start ?? 0;
    showPosition(app, project, state.frame ?? start);
    const preview = app.querySelector<HTMLVideoElement>('.overview-detail video[data-start-frame]');
    if (preview) void seekFrame(preview, Number(preview.dataset.startFrame)).catch(() => undefined);
  } else {
    app.innerHTML = html`${tabs}${reviewView(project, state.batchId, state.takeId, state.reviewShotId)}`.value;
    const nextSidebar = app.querySelector<HTMLElement>('.shot-sidebar');
    if (nextSidebar) nextSidebar.scrollTop = state.sidebarScroll;
    state.batchId = app.querySelector<HTMLElement>('.workspace')?.dataset.batch ?? null;
    const activeBatch = batchById(project, state.batchId);
    const same = previous && currentVideo()?.dataset.takeId === previous.take;
    releaseReview = bindReview(
      project,
      activeBatch,
      notify,
      (batchId, ranges) => review({ type: 'set_batch_segments', batch_id: batchId, ranges }, '已保存分镜切点'),
      same ? previous.time : undefined,
    );
  }
}

async function loadProject(id: string): Promise<void> {
  setProject(await request<Project>(projectUrl(id)));
}

async function poll(): Promise<void> {
  const project = state.project;
  if (!project || state.busy || document.hidden || app.querySelector('[data-pin-panel][data-dragging="true"]')) return;
  try {
    const { revision } = await request<{ revision: number }>(`${projectUrl(project.id)}/revision`);
    if (revision === project.revision || state.project?.id !== project.id) return;
    if (writingNote()) {
      if (state.pending !== revision) {
        state.pending = revision;
        const bar = app.querySelector('.project-actions');
        if (bar)
          bar.insertAdjacentHTML(
            'afterbegin',
            html`<span class="meta">项目已更新到修订 ${revision}</span><button type="button" class="button" data-action="reload">载入最新</button>`
              .value,
          );
      }
      return;
    }
    await loadProject(project.id);
  } catch {
    // The next poll retries; a stopped server is reported by the next user action.
  }
}

function review(action: ReviewAction, message: string): void {
  const project = state.project;
  if (!project) return;
  void work('正在保存审查', async () => {
    setProject(await request<Project>(`${projectUrl(project.id)}/review`, 'POST', action));
    notify(message);
  });
}

function currentTake(): { batchId: string; take: Take } | undefined {
  const batch = batchById(state.project!, state.batchId);
  const id = currentVideo()?.dataset.takeId;
  const take = batch?.takes.find((item) => item.id === id);
  return batch && take ? { batchId: batch.id, take } : undefined;
}

function selectShot(id: string): void {
  const project = state.project!;
  state.shotId = id;
  state.frame = timedShots(project).find((part) => part.shot.id === id)?.start ?? null;
  state.view = 'overview';
  render();
  showPosition(app, project, state.frame ?? 0, true);
}

function selectFrame(frame: number, reveal = false): void {
  const project = state.project;
  if (!project) return;
  state.frame = frame;
  const shotId = showPosition(app, project, frame, reveal);
  if (shotId && shotId !== state.shotId) {
    state.shotId = shotId;
    render();
  }
}

function toggleShotInBatch(shotId: string, targetBatchId: string | null): void {
  const project = state.project;
  if (!project || !shotId) return;
  if (!targetBatchId) {
    notify('请先左键选中一个目标批次，再按 Shift+左键调整分镜', true);
    return;
  }
  const batch = batchById(project, targetBatchId);
  if (!batch) return;
  const inTarget = batch.segments.some((s) => s.shot_id === shotId);
  const message = inTarget ? `已将 ${shotId} 移出 ${targetBatchId}` : `已将 ${shotId} 并入 ${targetBatchId}`;
  review({ type: 'toggle_shot_batch', batch_id: targetBatchId, shot_id: shotId }, message);
}

const actions: Record<string, (element: HTMLElement, event: MouseEvent) => void> = {
  tab: (element) => {
    state.view = element.dataset.view as View;
    render();
  },
  reload: () => {
    if (state.project) void work('正在载入最新版', () => loadProject(state.project!.id));
  },
  'select-shot': (element, event) => {
    const sid = element.dataset.id ?? '';
    if (event.shiftKey) {
      toggleShotInBatch(sid, state.highlight);
      return;
    }
    selectShot(sid);
  },
  open: (element) => {
    const target = readTarget(element);
    if (!target) return;
    if (target.kind === 'batch')
      state.highlight = state.highlight === target.id && state.target?.kind === 'batch' ? null : target.id;
    state.target = target;
    render();
    app.querySelector<HTMLElement>('#timeline-panel-title')?.focus({ preventScroll: true });
  },
  'close-panel': () => {
    state.target = null;
    state.highlight = null;
    render();
  },
  'zoom-in': () => {
    state.zoom = zoomOverview(app, state.zoom, state.zoom + 1);
  },
  'zoom-out': () => {
    state.zoom = zoomOverview(app, state.zoom, state.zoom - 1);
  },
  'zoom-fit': () => {
    state.zoom = zoomOverview(app, state.zoom, 0);
  },
  'review-shot': (element, event) => {
    const project = state.project!;
    const sid = element.dataset.id ?? '';
    if (event.shiftKey) {
      toggleShotInBatch(sid, state.batchId);
      return;
    }
    const batch = batchOf(project, sid);
    if (!batch) return;
    const sameBatch = state.batchId === batch.id;
    Object.assign(state, {
      view: 'review',
      batchId: batch.id,
      takeId: sameBatch ? state.takeId : null,
      reviewShotId: sid,
    });
    render();
    const video = currentVideo();
    const { from } = batchWindow(project, batch, sid);
    if (video) void seekFrame(video, from).catch(() => undefined);
  },
  'review-loose-shot': (element, event) => {
    const sid = element.dataset.id ?? '';
    if (event.shiftKey) {
      toggleShotInBatch(sid, state.batchId);
      return;
    }
    Object.assign(state, { view: 'review', batchId: null, takeId: null, reviewShotId: sid || null });
    render();
  },
  'review-batch': (element) => {
    Object.assign(state, {
      view: 'review',
      batchId: element.dataset.id ?? null,
      takeId: element.dataset.take ?? null,
      reviewShotId: null,
    });
    render();
  },
  take: (element) => {
    state.takeId = element.dataset.id ?? null;
    render();
  },
  'seek-frame': (element) => {
    const video = currentVideo();
    if (video) void seekFrame(video, Number(element.dataset.frame)).catch((error) => notify(error.message, true));
  },
  'seek-video': (element) => {
    const region = element.dataset.reviewRegion ? JSON.parse(element.dataset.reviewRegion) : undefined;
    seekVideo(Number(element.dataset.ms), region);
  },
  'reset-batch-pins': () => {
    const batch = batchById(state.project!, state.batchId);
    if (batch) review({ type: 'set_batch_segments', batch_id: batch.id, ranges: [] }, '已恢复按分镜计划时长分配');
  },
  'insert-pin-note': () => {
    const summary = currentPinSummary();
    const textarea = app.querySelector<HTMLTextAreaElement>('form[data-form="comment"] textarea[name="text"]');
    if (!summary || !textarea) return;
    const prev = textarea.value.trim();
    textarea.value = prev ? `${prev}\n${summary}` : `${summary}\n`;
    textarea.focus();
    textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
    notify('已将当前分镜切点写入意见框');
  },
  'take-status': (element) => {
    const current = currentTake();
    const status = element.dataset.status as Take['status'];
    if (current)
      review(
        { type: 'set_take_status', batch_id: current.batchId, take_id: current.take.id, status },
        status === 'approved' ? '已标记通过' : '已标记返工',
      );
  },
  'select-take': () => {
    const current = currentTake();
    if (current) review({ type: 'select_take', batch_id: current.batchId, take_id: current.take.id }, '已选用这一版');
  },
  'delete-take': (element) => {
    const batchId = element.dataset.batch;
    const takeId = element.dataset.id;
    const label = element.dataset.label ?? '';
    if (!batchId || !takeId) return;
    if (!window.confirm(`确定删除视频版本 ${label}？此操作不可撤销。`)) return;
    if (state.takeId === takeId) state.takeId = null;
    review({ type: 'remove_take', batch_id: batchId, take_id: takeId }, `已删除 ${label}`);
  },
  'delete-reference': (element) => {
    const assetId = element.dataset.assetId;
    const shotId = element.dataset.shotId;
    const batchId = element.dataset.batchId;
    const label = element.dataset.name ?? '';
    if (!assetId) return;
    review(
      { type: 'remove_reference_image', asset_id: assetId, shot_id: shotId, batch_id: batchId },
      `已删除参考图 ${label}`,
    );
  },
  preview: (element) => {
    const items = [
      ...(element.closest('[data-gallery]') ?? element.parentElement!).querySelectorAll<HTMLElement>(
        '[data-action="preview"]',
      ),
    ];
    const entries = items.map((item) => ({
      name: item.dataset.name ?? '',
      url: item.dataset.url ?? '',
      assetId: item.dataset.assetId,
      shotId: item.dataset.shotId,
      batchId: item.dataset.batchId,
    }));
    openImagePreview(entries, items.indexOf(element), async (entry) => {
      const project = state.project;
      if (!project || !entry.assetId) return false;
      let ok = false;
      await work('正在删除参考图', async () => {
        const updated = await request<Project>(`${projectUrl(project.id)}/review`, 'POST', {
          type: 'remove_reference_image',
          asset_id: entry.assetId,
          shot_id: entry.shotId,
          batch_id: entry.batchId,
        });
        setProject(updated);
        notify(`已删除参考图 ${entry.name}`);
        ok = true;
      });
      return ok;
    });
  },
  'open-project-dialog': () => {
    openProjectInput.value = '';
    openProjectError.hidden = true;
    openProjectError.textContent = '';
    if (!openProjectDialog.open) openProjectDialog.showModal();
    openProjectInput.focus();
  },
  'close-open-project-dialog': () => {
    if (openProjectDialog.open) openProjectDialog.close();
  },
  'close-project': () => {
    const project = state.project;
    if (!project) return;
    void work('正在移出列表', async () => {
      await request<{ closed: string }>(`${projectUrl(project.id)}/close`, 'POST');
      state.projects = state.projects.filter((item) => item.id !== project.id);
      const next = state.projects[0]?.id;
      if (next) {
        await loadProject(next);
      } else {
        state.project = null;
        localStorage.removeItem('director_console.project');
        render();
      }
      notify(`已将「${project.title}」移出列表（原文件保留在磁盘）`);
    });
  },
};

document.addEventListener('mousedown', (event) => {
  if (event.shiftKey && (event.target as Element).closest('.shot-item, .overview-clip')) {
    event.preventDefault();
  }
});

document.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLElement>('[data-action]');
  if (!button || (button as HTMLButtonElement).disabled || state.busy) return;
  const action = actions[button.dataset.action ?? ''];
  if (!action) return;
  event.preventDefault();
  action(button, event);
});

document.addEventListener('change', (event) => {
  const element = event.target as HTMLElement;
  if (element.id === 'project-select')
    void work('正在打开项目', () => loadProject((element as HTMLSelectElement).value));
  if (element.id === 'overview-shot-jump') selectShot((element as HTMLSelectElement).value);
});

document.addEventListener('input', (event) => {
  const element = event.target as HTMLInputElement;
  if (element.id === 'overview-zoom-range') state.zoom = zoomOverview(app, state.zoom, element.valueAsNumber);
});

document.addEventListener('submit', (event) => {
  const form = event.target as HTMLFormElement;
  if (form.dataset.form === 'open-project') {
    event.preventDefault();
    const path = String(new FormData(form).get('path') ?? '').trim();
    if (!path) return;
    openProjectError.hidden = true;
    openProjectError.textContent = '';
    void work('正在打开本地项目', async () => {
      try {
        const summary = await request<ProjectSummary>('/api/projects/open', 'POST', { path });
        const index = state.projects.findIndex((entry) => entry.id === summary.id);
        if (index < 0) state.projects.push(summary);
        else state.projects[index] = summary;
        if (openProjectDialog.open) openProjectDialog.close();
        await loadProject(summary.id);
        notify(`已打开本地项目「${summary.title}」`);
      } catch (error) {
        openProjectError.textContent = error instanceof Error ? error.message : String(error);
        openProjectError.hidden = false;
      }
    });
    return;
  }
  if (form.dataset.form !== 'comment') return;
  event.preventDefault();
  const current = currentTake();
  const text = String(new FormData(form).get('text') ?? '').trim();
  const batch = batchById(state.project!, state.batchId);
  if (current && batch && text) review(commentAction(batch, current.take, text, form), '意见已保存');
});

app.addEventListener('pointerdown', (event) => {
  const ruler = (event.target as Element).closest<HTMLElement>('[data-timeline-ruler]');
  const project = state.project;
  if (!ruler || !project || event.button !== 0) return;
  selectFrame(frameAt(ruler, event.clientX, timedShots(project).at(-1)?.end ?? 0));
});

app.addEventListener('keydown', (event) => {
  const ruler = (event.target as Element).closest<HTMLElement>('[data-timeline-ruler]');
  const project = state.project;
  if (!ruler || !project) return;
  const total = timedShots(project).at(-1)?.end ?? 0;
  const step = event.shiftKey ? project.fps : 1;
  const frame = state.frame ?? 0;
  const next = { ArrowLeft: frame - step, ArrowRight: frame + step, Home: 0, End: total - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  selectFrame(Math.max(0, Math.min(total - 1, next)), true);
  app.querySelector<HTMLElement>('[data-timeline-ruler]')?.focus({ preventScroll: true });
});

app.addEventListener(
  'wheel',
  (event) => {
    if (!event.ctrlKey || !(event.target as Element).closest('.overview-viewport')) return;
    event.preventDefault();
    state.zoom = zoomOverview(app, state.zoom, state.zoom + (event.deltaY < 0 ? 1 : -1), event.clientX);
  },
  { passive: false },
);

async function start(): Promise<void> {
  [state.projects, state.cards] = await Promise.all([
    request<ProjectSummary[]>('/api/projects'),
    request<LibraryCard[]>('/api/character-cards').catch(() => []),
  ]);
  const remembered = localStorage.getItem('director_console.project');
  const id = state.projects.find((item) => item.id === remembered)?.id ?? state.projects[0]?.id;
  if (id) await loadProject(id);
  else render();
  window.setInterval(() => {
    void poll();
  }, POLL_MS);
}

void work('正在载入', start);
