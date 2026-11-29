type Tab = 'overview' | 'draft' | 'preview' | 'review';
type AssetKind = 'image' | 'audio' | 'video';
type TakeStatus = 'pending' | 'approved' | 'changes_requested';

interface ProjectSummary { id: string; title: string; revision: number }
interface Entity { id: string; name: string; description: string }
interface Scene { id: string; title: string; location_id: string; description: string }
interface Comment { id: string; at_ms: number; text: string }
interface Take {
  id: string;
  asset_id: string;
  version: number;
  status: TakeStatus;
  comments: Comment[];
}
interface Shot {
  id: string;
  scene_id: string;
  title: string;
  action: string;
  camera: string;
  duration_frames: number;
  character_ids: string[];
  reference_requirements: string[];
  reference_asset_ids: string[];
  takes: Take[];
  selected_take_id: string | null;
}
interface Draft { outline: string; characters: Entity[]; locations: Entity[]; scenes: Scene[]; shots: Shot[] }
interface Asset { id: string; kind: AssetKind; name: string; filename: string; duration_ms: number | null }
interface AudioCue { id: string; asset_id: string; shot_id: string; offset_frames: number }
interface Project extends ProjectSummary { premise: string; fps: number; draft: Draft; assets: Asset[]; audio: AudioCue[] }
interface TimedShot { shot: Shot; start: number; end: number }
interface SceneGroup { scene: Scene; shots: Shot[]; start: number; end: number }
type Change =
  | { type: 'edit_draft'; draft: Draft }
  | { type: 'update_project'; title: string; premise: string }
  | { type: 'remove_reference'; shot_id: string; asset_id: string }
  | { type: 'move_audio'; cue_id: string; offset_frames: number }
  | { type: 'remove_audio'; cue_id: string }
  | { type: 'set_take_status'; shot_id: string; take_id: string; status: TakeStatus }
  | { type: 'select_take'; shot_id: string; take_id: string }
  | { type: 'add_comment'; shot_id: string; take_id: string; at_ms: number; text: string };

const app = document.querySelector<HTMLDivElement>('#app')!;
const picker = document.querySelector<HTMLDivElement>('#project-picker')!;
const workStatus = document.querySelector<HTMLSpanElement>('#work-status')!;
const notifications = document.querySelector<HTMLDivElement>('#notifications')!;
const projectDialog = document.querySelector<HTMLDialogElement>('#project-dialog')!;
const createProjectForm = document.querySelector<HTMLFormElement>('#create-project')!;
const tabs: Record<Tab, string> = { overview: '总览', draft: '剧情与分镜', preview: '有声预演', review: '视频审查' };
const statuses: Record<TakeStatus, string> = { pending: '待审', approved: '通过', changes_requested: '返工' };
const uploadAccept: Record<AssetKind, string> = { image: 'image/*', audio: 'audio/*', video: 'video/mp4,.mp4' };

let projects: ProjectSummary[] = [];
let project: Project | null = null;
let tab: Tab = 'draft';
let selectedShotId: string | null = null;
let selectedTakeId: string | null = null;
let overviewExpanded = false;
let busy = false;
let notificationTimeout = 0;

function escapeHtml(value: string | number): string {
  const escaped: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return String(value).replace(/[&<>"']/g, (character) => escaped[character]);
}

function projectUrl(id = project!.id): string {
  return `/api/projects/${encodeURIComponent(id)}`;
}

function mediaUrl(assetId: string, item: Project = project!): string {
  return `${projectUrl(item.id)}/media/${encodeURIComponent(assetId)}`;
}

function assetById(id: string): Asset | undefined {
  return project?.assets.find((item) => item.id === id);
}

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

function timecode(milliseconds: number, precise = false): string {
  const whole = Math.max(0, Math.floor(milliseconds));
  const minutes = String(Math.floor(whole / 60_000)).padStart(2, '0');
  const seconds = String(Math.floor((whole / 1000) % 60)).padStart(2, '0');
  return `${minutes}:${seconds}${precise ? `.${String(whole % 1000).padStart(3, '0')}` : ''}`;
}

function frameSeconds(frames: number): string {
  return (frames / project!.fps).toFixed(2).replace(/\.?0+$/, '');
}

function timedShots(item: Project = project!): TimedShot[] {
  let start = 0;
  return (item.draft?.shots ?? []).map((shot) => {
    const end = start + shot.duration_frames;
    const timing = { shot, start, end };
    start = end;
    return timing;
  });
}

function sceneGroups(timing: TimedShot[]): SceneGroup[] {
  const groups: SceneGroup[] = [];
  for (const { shot, start, end } of timing) {
    const tail = groups.at(-1);
    if (tail?.scene.id === shot.scene_id) {
      tail.shots.push(shot);
      tail.end = end;
      continue;
    }
    const scene = project!.draft.scenes.find((item) => item.id === shot.scene_id);
    if (scene) groups.push({ scene, shots: [shot], start, end });
  }
  return groups;
}

function takeCode(take: Take): string { return `v${String(take.version).padStart(2, '0')}`; }

function statusClass(status: TakeStatus): string { return status === 'changes_requested' ? 'revise' : status; }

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
        setProject(await request<Project>(projectUrl()));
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
    overviewExpanded = false;
    tab = item.draft.shots.length ? 'overview' : 'draft';
  }
  project = item;
  selectedShotId = (activeShot() ?? shots()[0])?.id ?? null;
  selectedTakeId = activeTake()?.id ?? null;
  preview.frame = timedShots().find(({ shot }) => shot.id === selectedShotId)?.start ?? 0;
  const summary = { id: item.id, title: item.title, revision: item.revision };
  const index = projects.findIndex((entry) => entry.id === item.id);
  if (index < 0) projects.push(summary);
  else projects[index] = summary;
  localStorage.setItem('director-console.project', item.id);
  render();
}

function saveChange(change: Change, message = '已保存', focusShotId?: string): Promise<void> {
  const item = project!;
  return work('正在保存', async () => {
    const updated = await request<Project>(`${projectUrl(item.id)}/changes`, 'POST', {
      expected_revision: item.revision,
      change,
    });
    if (focusShotId) selectedShotId = focusShotId;
    setProject(updated);
    notify(message);
  });
}

function selection(id: string, takeId: string | null = null): void {
  preview.pause();
  selectedShotId = id;
  selectedTakeId = takeId;
  preview.frame = timedShots().find(({ shot }) => shot.id === id)?.start ?? 0;
  render();
}

function referenceImage(shot: Shot): Asset | undefined {
  return shot.reference_asset_ids.map(assetById).find((item) => item?.kind === 'image');
}

function projectBar(): string {
  const tabButtons = Object.entries(tabs).map(([id, name]) =>
    `<button type="button" class="tab" data-action="tab" data-tab="${id}" ${tab === id ? 'aria-current="page"' : ''}>${name}</button>`).join('');
  const hasSelection = shots().some((shot) => shot.selected_take_id);
  const action = tab === 'draft' && !hasDraft()
    ? '<button class="button button-primary" type="button" data-action="generate-draft">生成整套草稿</button>'
    : tab === 'review' && hasSelection
      ? `<a class="button button-primary" href="${escapeHtml(`${projectUrl()}/export`)}" download>导出选用素材</a>`
      : '';
  return `<div class="project-bar"><nav class="tabs" aria-label="项目工作区">${tabButtons}</nav><div class="project-actions">${action}</div></div>`;
}

function shotList(): string {
  const draft = project!.draft;
  const groups = sceneGroups(timedShots()).map(({ scene, shots: sceneShots }) => {
    const index = draft.scenes.indexOf(scene);
    const buttons = sceneShots.map((shot) => {
      const take = shot.takes.find((entry) => entry.id === shot.selected_take_id) ?? shot.takes.at(-1);
      const current = selectedShotId === shot.id;
      return `<button class="shot-item" type="button" data-action="shot" data-id="${escapeHtml(shot.id)}" aria-current="${current}">
        <span class="shot-code">${escapeHtml(shot.id)}</span><span class="shot-item-text"><strong>${escapeHtml(shot.title)}</strong><small class="meta">${frameSeconds(shot.duration_frames)} 秒</small></span>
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

function stagePlaceholder(title: string, help: string): string {
  return `<div class="stage-placeholder"><span class="stage-icon" aria-hidden="true"></span><strong>${title}</strong><span>${help}</span></div>`;
}

function noShots(message: string): string {
  return `<div class="empty-state"><h2>还没有分镜</h2><p>${message}</p><button type="button" data-action="tab" data-tab="draft" class="button">返回剧情与分镜</button></div>`;
}

function trackPosition(start: number, end: number, total: number): string {
  return `--start:${start / total * 100}%;--length:${(end - start) / total * 100}%`;
}

function overviewTrack(label: string, content: string, kind: string): string {
  return `<div class="overview-row overview-${kind}"><div class="overview-label" title="${escapeHtml(label)}">${escapeHtml(label)}</div><div class="overview-track">${content}</div></div>`;
}

function overviewShot({ shot, start, end }: TimedShot, total: number, label: string, content: string, className: string): string {
  return `<button type="button" class="overview-segment ${className}" style="${trackPosition(start, end, total)}" data-action="shot" data-id="${escapeHtml(shot.id)}" aria-current="${shot.id === selectedShotId}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${content}</button>`;
}

function overviewAudio(timing: TimedShot[], total: number): string {
  const item = project!;
  const byShot = new Map(timing.map((part) => [part.shot.id, part]));
  const cues = item.audio.flatMap((cue) => {
    const part = byShot.get(cue.shot_id);
    const asset = assetById(cue.asset_id);
    if (!part || !asset?.duration_ms) return [];
    const start = part.start + cue.offset_frames;
    const end = Math.min(total, start + asset.duration_ms * item.fps / 1000);
    return [{ shot: part.shot, start, end, name: asset.name }];
  }).sort((first, second) => first.start - second.start);
  const lanes: { end: number; clips: string[] }[] = [];
  for (const cue of cues) {
    let lane = lanes.find((entry) => entry.end <= cue.start);
    if (!lane) {
      lane = { end: 0, clips: [] };
      lanes.push(lane);
    }
    lane.end = cue.end;
    lane.clips.push(overviewShot(cue, total, `${cue.shot.id} · ${cue.name}`, escapeHtml(cue.name), 'overview-audio-clip'));
  }
  return lanes.length
    ? lanes.map((lane, index) => overviewTrack(index ? `声音 ${index + 1}` : '声音', lane.clips.join(''), 'audio')).join('')
    : overviewTrack('声音', '<span class="overview-empty-track">暂无临时音轨</span>', 'audio');
}

function videoPlayer(shot: Shot, take: Take, asset: Asset, art?: Asset): string {
  return `<video id="review-video" controls preload="metadata" playsinline data-asset="${escapeHtml(asset.id)}" src="${escapeHtml(mediaUrl(asset.id))}" ${art ? `poster="${escapeHtml(mediaUrl(art.id))}"` : ''} aria-label="${escapeHtml(shot.title)} ${takeCode(take)}"></video>`;
}

function overviewDetail(shot: Shot): string {
  const take = shot.takes.at(-1);
  const asset = take && assetById(take.asset_id);
  const art = referenceImage(shot);
  const selected = shot.takes.find((entry) => entry.id === shot.selected_take_id);
  const buttons = `<button type="button" class="button" data-action="overview-edit" data-id="${escapeHtml(shot.id)}">编辑分镜</button>
    <button type="button" class="button button-primary" data-action="overview-review" data-id="${escapeHtml(shot.id)}" ${take ? `data-take="${escapeHtml(take.id)}"` : ''}>打开审查</button>`;
  return `<section class="overview-detail" aria-labelledby="overview-shot-title">
    <div class="panel-heading overview-detail-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2 id="overview-shot-title">${escapeHtml(shot.title)}</h2>
    ${take ? `<span class="pill status-${statusClass(take.status)}">${takeCode(take)} · ${statuses[take.status]}</span>` : ''}${selected ? `<span class="meta">已选 ${takeCode(selected)}</span>` : ''}</div><div class="actions">${buttons}</div></div>
    <div class="overview-detail-body"><div class="stage">${take && asset ? videoPlayer(shot, take, asset, art)
      : art ? `<img src="${escapeHtml(mediaUrl(art.id))}" alt="${escapeHtml(shot.title)}参考图">`
      : stagePlaceholder('暂无参考图和视频', '打开镜头可添加素材')}</div>
      <div class="overview-detail-notes">${shotDetails(shot)}<div class="info-block overview-reference-info"><div class="info-label">参考图</div>
      ${art ? `<a href="${escapeHtml(mediaUrl(art.id))}" target="_blank" rel="noopener">${escapeHtml(art.name)}</a>` : '<span class="description">未关联</span>'}</div></div></div></section>`;
}

function overviewView(): string {
  const item = project!;
  const timing = timedShots(item);
  const total = timing.at(-1)?.end ?? 0;
  if (!total) return noShots('生成草稿后，可在这里查看全片镜序和素材。');
  const scenes = sceneGroups(timing);
  const durationMs = total / item.fps * 1000;
  const divisions = Math.min(6, Math.max(1, Math.floor(durationMs / 1000)));
  const ruler = Array.from({ length: divisions + 1 }, (_, index) => {
    const edge = index === 0 ? ' first' : index === divisions ? ' last' : '';
    return `<span class="overview-tick${edge}" style="--start:${index / divisions * 100}%">${timecode(durationMs * index / divisions)}</span>`;
  }).join('');
  const sceneBands = scenes.map(({ scene, start, end, shots: clips }) =>
    overviewShot({ shot: clips[0]!, start, end }, total, scene.title, escapeHtml(scene.title), 'overview-scene-band')).join('');
  const clips = timing.map((part) => {
    const { shot } = part;
    return overviewShot(part, total, `${shot.id} · ${shot.title} · ${frameSeconds(shot.duration_frames)} 秒`,
      `<strong>${escapeHtml(shot.id)}</strong><span>${escapeHtml(shot.title)}</span>`, 'overview-clip');
  }).join('');
  const references = timing.map((part) => {
    const shot = part.shot;
    const art = referenceImage(shot);
    return overviewShot(part, total, `${shot.id} · ${art?.name ?? '缺参考图'}`, art
      ? `<img src="${escapeHtml(mediaUrl(art.id))}" alt="" loading="lazy" decoding="async">`
      : '<span>缺参考图</span>', 'overview-reference');
  }).join('');
  const review = timing.map((part) => {
    const { shot } = part;
    const take = shot.takes.at(-1);
    return `<button type="button" class="overview-segment overview-review-button ${take ? `status-${statusClass(take.status)}` : ''}" style="${trackPosition(part.start, part.end, total)}"
      data-action="overview-review" data-id="${escapeHtml(shot.id)}" ${take ? `data-take="${escapeHtml(take.id)}"` : ''} title="${escapeHtml(`${shot.id} · ${take ? `${takeCode(take)} ${statuses[take.status]}` : '未导入视频'}`)}">
      ${take ? `${takeCode(take)} · ${statuses[take.status]}` : '无视频'}</button>`;
  }).join('');
  const cast = item.draft.characters.map((character) => {
    const appearances = timing.filter(({ shot }) => shot.character_ids.includes(character.id));
    return overviewTrack(character.name, appearances.map((part) => overviewShot(part, total,
      `${character.name} · ${part.shot.id}`, escapeHtml(part.shot.id), 'overview-appearance')).join(''), 'cast');
  }).join('');
  const pending = timing.filter(({ shot }) => shot.takes.some((take) => take.status === 'pending')).length;
  const selected = timing.filter(({ shot }) => shot.selected_take_id).length;
  const jumpOptions = timing.map(({ shot }) => `<option value="${escapeHtml(shot.id)}" ${shot.id === selectedShotId ? 'selected' : ''}>${escapeHtml(`${shot.id} · ${shot.title}`)}</option>`).join('');
  const width = overviewExpanded ? `${Math.max(1080, timing.length * 92 + 100)}px` : '100%';
  return `<main class="overview" data-project="${escapeHtml(item.id)}"><div class="panel-heading overview-heading"><div><h1>${escapeHtml(item.title)}</h1>
    <p class="overview-summary"><span>${item.draft.scenes.length} 场</span><span>${timing.length} 镜</span><span>${timecode(durationMs)}</span><span>${item.fps} fps</span><span>待审 ${pending} 镜</span><span>已选 ${selected} 镜</span></p></div>
    <div class="overview-controls"><select id="overview-shot-jump" aria-label="按镜号定位">${jumpOptions}</select><div class="overview-zoom" aria-label="时间轴范围">
      <button type="button" class="button button-small" data-action="overview-zoom" data-expanded="false" aria-pressed="${!overviewExpanded}">全览</button>
      <button type="button" class="button button-small" data-action="overview-zoom" data-expanded="true" aria-pressed="${overviewExpanded}">展开</button></div></div></div>
    <div class="overview-viewport" aria-label="全片时间轴" role="region" tabindex="0"><div class="overview-board" style="--overview-width:${width};--overview-grid:${100 / divisions}%">
      ${overviewTrack('时间', ruler, 'ruler')}${overviewTrack('场次', sceneBands, 'scenes')}${overviewTrack('分镜', clips, 'clips')}${overviewTrack('参考图', references, 'references')}
      ${overviewTrack('视频审查', review, 'reviews')}${overviewAudio(timing, total)}${cast}
    </div></div>${overviewDetail(activeShot() ?? timing[0]!.shot)}</main>`;
}

function previewView(): string {
  const shot = activeShot();
  if (!shot) return noShots('生成草稿后，从分镜列表选择第一镜开始预演。');
  const timing = timedShots();
  const total = timing.at(-1)!.end;
  const clips = timing.map(({ shot: item, start }) => {
    const asset = referenceImage(item);
    const background = asset ? `;--shot-art:url('${mediaUrl(asset.id)}')` : '';
    return `<button type="button" class="timeline-clip${asset ? ' has-art' : ''}" data-action="shot" data-id="${escapeHtml(item.id)}" data-start="${start}" aria-current="${item.id === shot.id}" title="${escapeHtml(item.title)}" style="--shot-flex:${item.duration_frames}${escapeHtml(background)}"><span class="shot-code">${escapeHtml(item.id)}</span><span class="meta">${frameSeconds(item.duration_frames)} 秒</span></button>`;
  }).join('');
  return `<div class="panel-heading editor-bar"><div class="heading-detail"><h1>有声预演</h1><span class="meta">${project!.fps} fps</span></div></div>
    <div class="stage"><img id="preview-image" alt="" hidden><div class="stage-frame" id="preview-shot">${escapeHtml(shot.id)}</div><div id="preview-placeholder">${stagePlaceholder('等待分镜图', '这一镜先按计划时长占位')}</div></div>
    <div class="transport"><button class="button button-primary" type="button" data-action="toggle-preview" id="preview-play">播放</button>
      <input id="preview-seek" type="range" min="0" max="${total}" step="1" value="0" aria-label="预演播放位置">
      <span class="clock meta"><span id="preview-clock">00:00</span> / ${timecode(total / project!.fps * 1000)}</span>
    </div><section class="timeline" aria-label="分镜时间轴"><div class="timeline-scroll"><div class="timeline-strip" id="timeline-strip">${clips}<div class="playhead" id="preview-playhead" aria-hidden="true"></div></div></div></section>`;
}

function reviewView(): string {
  const shot = activeShot();
  if (!shot) return noShots('先创建分镜，再把视频导入对应镜头。');
  const take = activeTake(shot);
  const asset = take ? assetById(take.asset_id) : undefined;
  const art = referenceImage(shot);
  return `<div class="panel-heading editor-bar"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h1>${escapeHtml(shot.title)}</h1>${take ? `<span class="pill status-${statusClass(take.status)}">${takeCode(take)} · ${statuses[take.status]}</span>` : ''}</div>
    <button type="button" class="button ${asset ? '' : 'button-primary'}" data-action="upload" data-kind="video">导入视频版本</button></div>
    <div class="stage">${take && asset
      ? videoPlayer(shot, take, asset, art)
      : stagePlaceholder('等待分镜视频', '导入这一镜的 MP4 开始审查')}</div>
    ${asset ? `<p class="media-filename">${escapeHtml(asset.name)}${asset.duration_ms ? ` · ${timecode(asset.duration_ms, true)}` : ''}</p>` : ''}`;
}

function info(label: string, value: string): string {
  return `<div class="info-block"><div class="info-label">${label}</div><p class="description">${escapeHtml(value || '待补')}</p></div>`;
}

function shotDetails(shot: Shot): string {
  const draft = project!.draft!;
  const scene = draft.scenes.find((item) => item.id === shot.scene_id);
  const location = draft.locations.find((item) => item.id === scene?.location_id);
  const names = shot.character_ids.map((id) => draft.characters.find((item) => item.id === id)?.name ?? `${id}（缺少设定）`);
  return `<section class="inspector-section">${info('出场人物', names.join('、') || '无')}${info('场景', location?.name ?? '')}${info('画面动作', shot.action)}${info('机位与镜头运动', shot.camera)}</section>`;
}

function referencesPanel(shot: Shot): string {
  const resources = shot.reference_asset_ids.map(assetById).filter((item): item is Asset => !!item);
  return `<section class="inspector-section"><div class="panel-heading"><h3>参考图</h3><button type="button" class="button button-small" data-action="upload" data-kind="image">添加图片</button></div>
    ${shot.reference_requirements.length ? `<div class="info-block"><div class="info-label">所需画面</div><p class="description">${escapeHtml(shot.reference_requirements.join('\n'))}</p></div>` : ''}
    ${resources.length ? `<div class="asset-list">${resources.map((asset) => `<div class="asset-row"><a href="${escapeHtml(mediaUrl(asset.id))}" target="_blank" rel="noopener">${escapeHtml(asset.name)}</a><button type="button" class="button button-small" data-action="remove-reference" data-id="${escapeHtml(asset.id)}" aria-label="移除 ${escapeHtml(asset.name)}">移除</button></div>`).join('')}</div>` : '<p class="empty-text">待补参考图</p>'}
  </section>`;
}

function audioPanel(shot: Shot): string {
  const cues = project!.audio.filter((item) => item.shot_id === shot.id);
  return `<section class="inspector-section"><h3>临时音轨</h3>
    ${cues.length ? `<div class="asset-list">${cues.map((cue) => {
      const asset = assetById(cue.asset_id);
      return `<form class="asset-row audio-cue" data-form="move-audio" data-id="${escapeHtml(cue.id)}"><span class="cue-name">${escapeHtml(asset?.name ?? '素材缺失')}</span><label class="field">起点（秒）<input type="number" name="offset" min="0" max="${(shot.duration_frames - 1) / project!.fps}" step="any" value="${cue.offset_frames / project!.fps}" required></label><button class="button button-small" type="submit">应用</button><button class="button button-small" data-action="remove-audio" data-id="${escapeHtml(cue.id)}" type="button">移除</button></form>`;
    }).join('')}</div>` : '<p class="empty-text">这一镜暂无临时声音</p>'}
    <div class="actions audio-upload"><label class="field">镜内起点（秒）<input id="audio-offset" type="number" min="0" max="${(shot.duration_frames - 1) / project!.fps}" step="any" value="0"></label><button type="button" class="button button-small" data-action="upload" data-kind="audio">添加音频</button></div>
  </section>`;
}

function reviewPanel(shot: Shot): string {
  const take = activeTake(shot);
  if (!take) return '<section class="inspector-section"><h3>视频版本</h3><p class="empty-text">导入后可切换版本并添加时间点意见。</p></section>';
  const choices = shot.takes.map((entry) => {
    const name = assetById(entry.asset_id)?.name ?? '素材缺失';
    return `<li><button class="take-button" type="button" data-action="take" data-id="${escapeHtml(entry.id)}" aria-current="${entry.id === take.id}" title="${escapeHtml(name)}"><span class="take-id">${takeCode(entry)}</span><span class="take-name">${escapeHtml(name)}</span><span class="status-${statusClass(entry.status)}">${statuses[entry.status]}${shot.selected_take_id === entry.id ? ' · 选用' : ''}</span></button></li>`;
  }).join('');
  const notes = take.comments.map((comment) => `<li class="note"><button type="button" class="note-time meta" data-action="seek-video" data-ms="${comment.at_ms}">${timecode(comment.at_ms, true)}</button><p>${escapeHtml(comment.text)}</p></li>`).join('');
  return `<section class="inspector-section"><h3>视频版本</h3><ul class="take-list">${choices}</ul></section>
    <section class="inspector-section"><h3>${takeCode(take)} 审查意见</h3><form class="stack" data-form="comment">
      <label class="field">时间点 <output id="review-clock" class="meta">00:00.000</output><textarea name="text" rows="3" placeholder="写下这版视频需要调整的地方" required></textarea></label>
      <div class="actions"><button type="submit" class="button">添加意见</button></div>
    </form>${notes ? `<ul class="notes">${notes}</ul>` : ''}</section>
    <section class="inspector-section"><h3>审查决定</h3><div class="actions">
      <button type="button" class="button button-small" data-action="take-status" data-status="approved" aria-pressed="${take.status === 'approved'}">通过</button>
      <button type="button" class="button button-small" data-action="take-status" data-status="changes_requested" aria-pressed="${take.status === 'changes_requested'}">返工</button>
      <button type="button" class="button button-primary button-small" data-action="select-take" ${take.id === shot.selected_take_id || take.status !== 'approved' ? 'disabled' : ''}>${take.id === shot.selected_take_id ? '已选用' : '选用此版'}</button>
    </div></section>`;
}

function inspectorBody(): string {
  const shot = activeShot();
  if (!shot) return '<div class="inspector-heading"><h2>镜头信息</h2></div><div class="inspector-section"><p class="empty-text">从左侧选择镜头。</p></div>';
  const heading = `<div class="inspector-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2>${escapeHtml(shot.title)}</h2></div></div>`;
  if (tab === 'review') return `${heading}${reviewPanel(shot)}${shotDetails(shot)}${referencesPanel(shot)}`;
  return `${heading}${shotDetails(shot)}${referencesPanel(shot)}${tab === 'preview' ? audioPanel(shot) : ''}`;
}

function currentVideo(): HTMLVideoElement | null { return document.querySelector('#review-video'); }

function render(): void {
  const oldVideo = currentVideo();
  const priorTime = oldVideo?.currentTime ?? 0;
  const priorAsset = oldVideo?.dataset.asset;
  const formerOverview = app.querySelector<HTMLElement>('.overview');
  const overviewScroll = formerOverview?.querySelector('.overview-viewport')?.scrollLeft ?? 0;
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
    app.innerHTML = `${projectBar()}${overviewView()}`;
    const viewport = app.querySelector('.overview-viewport');
    if (viewport && formerOverview?.dataset.project === project.id) viewport.scrollLeft = overviewScroll;
  } else {
    const panel = { draft: draftView, preview: previewView, review: reviewView }[tab]();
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
  const video = currentVideo();
  if (video) {
    if (priorAsset === video.dataset.asset && priorTime > 0) video.currentTime = priorTime;
    video.addEventListener('timeupdate', () => {
      if (!video.isConnected) return;
      const output = document.querySelector<HTMLOutputElement>('#review-clock');
      if (output) output.value = timecode(video.currentTime * 1000, true);
    });
    video.addEventListener('error', () => {
      if (video.isConnected) notify('浏览器无法播放这个视频。请试试 H.264 编码的 MP4。', true);
    });
  }
}

class Preview {
  frame = 0;
  loading = false;
  private generation = 0;
  private context?: AudioContext;
  private readonly buffers = new Map<string, Promise<AudioBuffer>>();
  private sources: AudioBufferSourceNode[] = [];
  private playing?: { startTime: number; startFrame: number; item: Project; end: number };
  private animation = 0;

  get active(): boolean { return !!this.playing || this.loading; }

  private buffer(url: string, context: AudioContext): Promise<AudioBuffer> {
    let buffer = this.buffers.get(url);
    if (!buffer) {
      buffer = fetch(url).then(async (response) => {
        if (!response.ok) throw new Error(`读取声音失败（${response.status}）`);
        return context.decodeAudioData(await response.arrayBuffer());
      }).catch((error) => {
        this.buffers.delete(url);
        throw error;
      });
      this.buffers.set(url, buffer);
    }
    return buffer;
  }

  async play(item: Project): Promise<void> {
    const timing = timedShots(item);
    const end = timing.at(-1)?.end ?? 0;
    if (!end || this.active) return;
    if (this.frame >= end) this.frame = 0;
    const generation = ++this.generation;
    this.loading = true;
    this.refresh();
    try {
      const context = this.context ??= new AudioContext();
      await context.resume();
      const cues = await Promise.allSettled(item.audio.map(async (cue) => {
        const shot = timing.find((entry) => entry.shot.id === cue.shot_id)!;
        const buffer = await this.buffer(mediaUrl(cue.asset_id, item), context);
        return { buffer, start: (shot.start + cue.offset_frames) / item.fps };
      }));
      if (generation !== this.generation) return;
      const unavailable = cues.filter((cue) => cue.status === 'rejected').length;
      if (unavailable) notify(`${unavailable} 段临时声音读取失败`, true);
      const position = this.frame / item.fps;
      const startTime = context.currentTime + 0.05;
      for (const cue of cues) {
        if (cue.status !== 'fulfilled') continue;
        const { buffer, start } = cue.value;
        const first = Math.max(position, start);
        const last = Math.min(end / item.fps, start + buffer.duration);
        if (first >= last) continue;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.start(startTime + first - position, first - start, last - first);
        this.sources.push(source);
      }
      this.loading = false;
      this.playing = { startTime, startFrame: this.frame, item, end };
      this.tick();
    } catch (error) {
      if (generation !== this.generation) return;
      this.pause();
      notify(error instanceof Error ? error.message : String(error), true);
    }
  }

  private currentFrame(): number {
    const playback = this.playing;
    if (!playback) return this.frame;
    const elapsed = Math.max(0, this.context!.currentTime - playback.startTime);
    return Math.min(playback.end, playback.startFrame + elapsed * playback.item.fps);
  }

  private tick = (): void => {
    if (!this.playing) return;
    this.frame = this.currentFrame();
    if (this.frame >= this.playing.end) {
      this.pause();
      return;
    }
    this.refresh();
    this.animation = requestAnimationFrame(this.tick);
  };

  pause(): void {
    this.frame = this.currentFrame();
    this.generation++;
    this.loading = false;
    this.playing = undefined;
    cancelAnimationFrame(this.animation);
    for (const source of this.sources) {
      source.stop();
      source.disconnect();
    }
    this.sources = [];
    this.refresh();
  }

  seek(frame: number): void {
    this.pause();
    this.frame = frame;
    this.refresh();
  }

  refresh(): void {
    if (tab !== 'preview' || !project) return;
    const slider = document.querySelector<HTMLInputElement>('#preview-seek');
    if (!slider) return;
    slider.value = String(Math.floor(this.frame));
    const position = timecode(this.frame / project.fps * 1000);
    const clock = document.querySelector<HTMLElement>('#preview-clock')!;
    if (clock.textContent !== position) clock.textContent = position;
    const play = document.querySelector<HTMLButtonElement>('#preview-play')!;
    const label = this.loading ? '取消加载' : this.playing ? '暂停' : '播放';
    if (play.textContent !== label) play.textContent = label;
    const sequence = timedShots();
    const current = sequence.find(({ end }) => this.frame < end) ?? sequence.at(-1)!;
    const image = document.querySelector<HTMLImageElement>('#preview-image')!;
    if (image.dataset.shot !== current.shot.id) {
      image.dataset.shot = current.shot.id;
      const art = referenceImage(current.shot);
      const placeholder = document.querySelector<HTMLElement>('#preview-placeholder')!;
      if (art) {
        image.src = mediaUrl(art.id);
        image.alt = `${current.shot.id} ${current.shot.title}`;
      } else {
        image.removeAttribute('src');
      }
      image.hidden = !art;
      placeholder.hidden = !!art;
      document.querySelector<HTMLElement>('#preview-shot')!.textContent = current.shot.id;
      selectedShotId = current.shot.id;
      selectedTakeId = null;
      document.querySelector<HTMLElement>('#inspector')!.innerHTML = inspectorBody();
      for (const button of app.querySelectorAll<HTMLButtonElement>('[data-action=shot]')) {
        button.setAttribute('aria-current', String(button.dataset.id === selectedShotId));
      }
    }
    const strip = document.querySelector<HTMLElement>('#timeline-strip')!;
    const clip = Array.from(strip.querySelectorAll<HTMLButtonElement>('.timeline-clip'))
      .find((button) => button.dataset.id === current.shot.id)!;
    const progress = (this.frame - current.start) / (current.end - current.start);
    document.querySelector<HTMLElement>('#preview-playhead')!.style.left = `${clip.offsetLeft + progress * clip.clientWidth}px`;
  }
}

const preview = new Preview();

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
  void saveChange({ type: 'edit_draft', draft }, '已添加镜头', id);
}

function formValue(form: FormData, name: string): string { return String(form.get(name) ?? '').trim(); }

function submitEditor(form: HTMLFormElement): void {
  if (!project) return;
  const fields = new FormData(form);
  const id = form.dataset.id;
  const get = (key: string) => formValue(fields, key);
  const kind = form.dataset.form;
  if (kind === 'project') {
    void saveChange({ type: 'update_project', title: get('title'), premise: get('premise') });
    return;
  }
  if (kind === 'comment') {
    const take = activeTake();
    const shot = activeShot();
    if (!shot || !take) return;
    const video = currentVideo();
    video?.pause();
    void saveChange({ type: 'add_comment', shot_id: shot.id, take_id: take.id, at_ms: Math.floor((video?.currentTime ?? 0) * 1000), text: get('text') }, '意见已记录');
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
    case 'overview-zoom':
      overviewExpanded = button.dataset.expanded === 'true';
      render();
      app.querySelector<HTMLElement>('[data-action=overview-zoom][aria-pressed=true]')?.focus({ preventScroll: true });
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
    case 'upload': chooseFile(button.dataset.kind as AssetKind); break;
    case 'remove-reference': if (id && shot) void saveChange({ type: 'remove_reference', shot_id: shot.id, asset_id: id }); break;
    case 'remove-audio': if (id) void saveChange({ type: 'remove_audio', cue_id: id }, '音频已移除'); break;
    case 'take-status': if (shot && take) void saveChange({ type: 'set_take_status', shot_id: shot.id, take_id: take.id, status: button.dataset.status as TakeStatus }); break;
    case 'select-take': if (shot && take) void saveChange({ type: 'select_take', shot_id: shot.id, take_id: take.id }, '已选用此版本'); break;
    case 'seek-video': {
      const video = currentVideo();
      if (!video) break;
      video.pause();
      video.currentTime = Number(button.dataset.ms) / 1000;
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
  if (event.target instanceof HTMLInputElement && event.target.id === 'preview-seek') preview.seek(event.target.valueAsNumber);
});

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
  if (busy || !project || projectDialog.open || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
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

render();
void work('正在读取项目', async () => {
  projects = await request<ProjectSummary[]>('/api/projects');
  const last = localStorage.getItem('director-console.project');
  const entry = projects.find((item) => item.id === last) ?? projects[0];
  if (entry) setProject(await request<Project>(projectUrl(entry.id)));
  else render();
});
