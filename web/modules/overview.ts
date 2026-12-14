/** The overview timeline: every track laid out against the shots in edit order. */

import { frameSeconds, Html, html, info, markdown, stagePlaceholder, timecode } from './html.js';
import type { Asset, Batch, Project, Shot, TimedShot, Track, TrackEntry } from './model.js';
import {
  assetById,
  assets,
  batchOf,
  batchReady,
  batchTone,
  characterPortrait,
  entriesCovering,
  latestTake,
  mediaUrl,
  segmentRanges,
  selectedTake,
  shotCharacters,
  shotReferences,
  statusClass,
  statuses,
  takeCode,
  timedShots,
} from './model.js';
import { transitionSpec } from './transitions.js';

export type Target =
  | { kind: 'entry'; track: string; id: string }
  | { kind: 'track'; id: string }
  | { kind: 'batch'; id: string }
  | { kind: 'character'; id: string }
  | { kind: 'characters' }
  | { kind: 'locations' }
  | { kind: 'scenes' }
  | { kind: 'story' };

export function openAttributes(target: Target): Html {
  const track = 'track' in target ? target.track : undefined;
  const id = 'id' in target ? target.id : undefined;
  return html`data-action="open" data-kind="${target.kind}" ${id !== undefined && html`data-id="${id}"`} ${track !== undefined && html`data-track="${track}"`}`;
}

export function readTarget(element: HTMLElement): Target | undefined {
  const { kind, id, track } = element.dataset;
  switch (kind) {
    case 'entry':
      return track && id ? { kind, track, id } : undefined;
    case 'track':
    case 'batch':
    case 'character':
      return id ? { kind, id } : undefined;
    case 'characters':
    case 'locations':
    case 'scenes':
    case 'story':
      return { kind };
    default:
      return undefined;
  }
}

const zoomFactors = [1, 1.25, 1.6, 2, 2.5, 3.2, 4, 5, 7, 10, 14];
const lastZoomStep = zoomFactors.length - 1;

function zoomLabel(step: number): string {
  return `${Math.round(zoomFactors[step]! * 100)}%`;
}

function ruler(durationMs: number, scale: number): { ticks: string; grid: string } {
  const ideal = Math.max(250, durationMs / scale / 6);
  const magnitude = 10 ** Math.floor(Math.log10(ideal));
  const interval = [1, 2, 3, 5, 10].map((size) => size * magnitude).find((value) => value >= ideal)!;
  const tick = (at: number, edge = '') =>
    html`<span class="overview-tick${edge}" style="--start:${(at / durationMs) * 100}%">${timecode(Math.round(at), Math.round(at) % 1000 !== 0)}</span>`
      .value;
  const ticks = [tick(0, ' first')];
  for (let at = interval; at < durationMs - interval / 2; at += interval) ticks.push(tick(at));
  ticks.push(tick(durationMs, ' last'));
  return { ticks: ticks.join(''), grid: `${Math.min(100, (interval / durationMs) * 100)}%` };
}

/** Changes the zoom in place, keeping the time under `clientX` (or the centre) fixed. */
export function zoomOverview(root: HTMLElement, current: number, requested: number, clientX?: number): number {
  const next = Math.max(0, Math.min(lastZoomStep, requested));
  const viewport = root.querySelector<HTMLElement>('.overview-viewport');
  if (!viewport || next === current) return current;
  const board = viewport.querySelector<HTMLElement>('.overview-board')!;
  const track = board.querySelector<HTMLElement>('.overview-ruler .overview-track')!;
  const labelWidth = board.querySelector('.overview-ruler .overview-label')!.getBoundingClientRect().width;
  const visibleWidth = viewport.clientWidth - labelWidth;
  const anchor =
    clientX === undefined
      ? visibleWidth / 2
      : Math.max(
          0,
          Math.min(visibleWidth, clientX - viewport.getBoundingClientRect().left - viewport.clientLeft - labelWidth),
        );
  const previousWidth = track.getBoundingClientRect().width;
  const time = previousWidth > 0 ? (viewport.scrollLeft + anchor) / previousWidth : 0;
  const scale = zoomFactors[next]!;
  const nextWidth = previousWidth * (scale / (zoomFactors[current] || 1));
  const layout = ruler(Number(board.dataset.durationMs), scale);
  board.style.setProperty('--overview-scale', String(scale));
  board.style.setProperty('--overview-grid', layout.grid);
  track.innerHTML = layout.ticks;
  viewport.scrollLeft = next === 0 ? 0 : Math.max(0, time * nextWidth - anchor);
  const range = root.querySelector<HTMLInputElement>('#overview-zoom-range')!;
  range.value = String(next);
  range.setAttribute('aria-valuetext', zoomLabel(next));
  root.querySelector<HTMLOutputElement>('#overview-zoom-value')!.value = zoomLabel(next);
  root.querySelector<HTMLButtonElement>('[data-action=zoom-in]')!.disabled = next === lastZoomStep;
  root.querySelector<HTMLButtonElement>('[data-action=zoom-out]')!.disabled = next === 0;
  root.querySelector('[data-action=zoom-fit]')!.setAttribute('aria-pressed', String(next === 0));
  return next;
}

/** Moves the position cursor to `frame` and optionally scrolls it into view. */
export function showPosition(root: HTMLElement, project: Project, frame: number, reveal = false): string | undefined {
  const timing = timedShots(project);
  const total = timing.at(-1)?.end ?? 0;
  const cursor = root.querySelector<HTMLElement>('[data-overview-cursor]');
  const rulerTrack = root.querySelector<HTMLElement>('[data-timeline-ruler]');
  if (!cursor || !rulerTrack || total <= 0) return undefined;
  const position = Math.max(0, Math.min(total - 1, Math.floor(frame)));
  const part = timing.find(({ end }) => position < end)!;
  const share = position / total;
  const text = `${timecode(Math.round((position / project.fps) * 1000), true)} · ${part.shot.id}`;
  cursor.style.setProperty('--position-share', String(share));
  cursor.hidden = false;
  const output = root.querySelector<HTMLOutputElement>('[data-overview-position]');
  if (output) output.value = text;
  const jump = root.querySelector<HTMLSelectElement>('#overview-shot-jump');
  if (jump) jump.value = part.shot.id;
  rulerTrack.setAttribute('aria-valuemax', String(total - 1));
  rulerTrack.setAttribute('aria-valuenow', String(position));
  rulerTrack.setAttribute('aria-valuetext', text);
  if (reveal) {
    const viewport = rulerTrack.closest<HTMLElement>('.overview-viewport')!;
    const label = rulerTrack.parentElement!.querySelector<HTMLElement>('.overview-label')!;
    const bounds = rulerTrack.getBoundingClientRect();
    const left = viewport.getBoundingClientRect().left + viewport.clientLeft;
    const firstVisible = left + label.getBoundingClientRect().width;
    const lastVisible = left + viewport.clientWidth - 1;
    const x = bounds.left + share * bounds.width;
    if (x < firstVisible) viewport.scrollLeft += x - firstVisible;
    else if (x > lastVisible) viewport.scrollLeft += x - lastVisible;
  }
  return part.shot.id;
}

/** Frame under a pointer position on the ruler. */
export function frameAt(rulerTrack: HTMLElement, clientX: number, total: number): number {
  const bounds = rulerTrack.getBoundingClientRect();
  return Math.floor(Math.max(0, Math.min(0.999999, (clientX - bounds.left) / bounds.width)) * total);
}

function place(start: number, end: number, total: number): string {
  return `--start:${(start / total) * 100}%;--length:${((end - start) / total) * 100}%`;
}

function row(label: Html, content: Html, kind: string, attributes: Html = html``): Html {
  return html`<div class="overview-row overview-${kind}" ${attributes}>${label}<div class="overview-track" ${kind === 'ruler' && html`data-timeline-ruler tabindex="0" role="slider" aria-label="总览时间定位" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"`}>${content}</div></div>`;
}

export function thumb(project: Project, asset: Asset, width = 160): Html {
  return html`<img src="${mediaUrl(project, asset.id, width)}" alt="" loading="lazy" decoding="async">`;
}

function characterChips(project: Project, ids: readonly string[]): Html {
  return html`${project.draft.characters
    .filter((character) => ids.includes(character.id))
    .map((character) => {
      const portrait = characterPortrait(project, character);
      return html`<span class="marker-char-chip">${portrait && thumb(project, portrait, 64)}${character.name}</span>`;
    })}`;
}

function trackRow(project: Project, track: Track, timing: TimedShot[], total: number, selected?: string): Html {
  const byShot = new Map(timing.map((part) => [part.shot.id, part]));
  const markers = track.entries.map((entry) => {
    const part = byShot.get(entry.shot_id);
    if (!part) return '';
    const endPart = entry.end_shot_id ? byShot.get(entry.end_shot_id) : undefined;
    const point = entry.offset_frames !== null && !endPart;
    const start = endPart ? Math.min(part.start, endPart.start) : part.start + (point ? entry.offset_frames! : 0);
    const end = point ? start : endPart ? Math.max(part.end, endPart.end) : part.end;
    const image = assets(project, entry.image_asset_ids).find((asset) => asset.kind === 'image');
    const span = endPart
      ? `${entry.shot_id}→${endPart.shot.id}`
      : point
        ? `${entry.shot_id} · 第 ${entry.offset_frames} 帧`
        : entry.shot_id;
    const label = [track.title, span, entry.label, image?.name].filter(Boolean).join(' · ');
    const tone = entry.video_asset_ids.length
      ? ' has-video'
      : entry.audio_asset_ids.length && !image
        ? ' has-audio'
        : entry.character_ids.length && !image
          ? ' has-char'
          : endPart
            ? ' is-span'
            : '';
    return html`<button type="button" class="overview-segment overview-custom-marker${point ? ' overview-point' : ''}${image ? ' has-image' : ''}${tone}"
      style="${place(start, end, total)}" ${openAttributes({ kind: 'entry', track: track.id, id: entry.id })}
      aria-current="${selected === entry.shot_id}" aria-label="${label}" title="${label}">
      ${image && thumb(project, image)}${entry.audio_asset_ids.length > 0 && html`<span class="marker-icon">🔊</span>`}${entry.video_asset_ids.length > 0 && html`<span class="marker-icon">🎬</span>`}
      ${characterChips(project, entry.character_ids)}<span>${entry.label || (entry.character_ids.length ? '' : point ? '◆' : entry.shot_id)}</span></button>`;
  });
  const label = html`<button type="button" class="overview-label overview-custom-label" ${openAttributes({ kind: 'track', id: track.id })} title="${track.title}">${track.title}</button>`;
  return row(label, html`${markers}`, 'custom', html`data-track-id="${track.id}"`);
}

function shotRow(
  project: Project,
  timing: TimedShot[],
  total: number,
  selected: string | undefined,
  highlight: string | null,
): Html {
  const clips = timing.map(({ shot, start, end }) => {
    const batch = batchOf(project, shot.id);
    const step = batch ? batch.segments.findIndex((segment) => segment.shot_id === shot.id) + 1 : 0;
    const dimmed = highlight !== null && batch?.id !== highlight;
    const tone = batch && batchTone(batch.id);
    const label = `${shot.id} · ${shot.title} · ${frameSeconds(shot.duration_frames, project.fps)} 秒${batch ? ` · 批次 ${batch.id} 第 ${step}/${batch.segments.length} 段` : ''} · Shift+左键并入/移出高亮批次`;
    return html`<button type="button" class="overview-segment overview-clip${batch ? ` has-batch batch-border-${tone}` : ''}${batch && highlight === batch.id ? ' is-batch-highlighted' : ''}${dimmed ? ' is-batch-dimmed' : ''}"
      style="${place(start, end, total)}" data-action="select-shot" data-id="${shot.id}" aria-current="${selected === shot.id}" aria-label="${label}" title="${label}">
      <span class="clip-top"><strong>${shot.id}</strong>${batch && html`<span class="shot-batch-pill batch-tone-${tone}">${batch.id} ${step}/${batch.segments.length}</span>`}</span>
      <span class="clip-title">${shot.title}</span></button>`;
  });
  const cuts = timing.slice(1).map(({ shot, start }, index) => {
    const transition = shot.transition_in;
    const spec = transitionSpec(transition?.kind);
    const set = !!transition && (transition.kind !== 'cut' || !!transition.note);
    const tip = [
      `${timing[index]!.shot.id} → ${shot.id}`,
      `${spec.name} (${spec.en})`,
      transition?.duration_frames ? `${transition.duration_frames}帧` : '',
      transition?.note ?? '',
    ]
      .filter(Boolean)
      .join(' · ');
    return html`<span class="overview-cut-badge tone-${spec.tone}${set ? ' is-set' : ''}" style="--at:${(start / total) * 100}%" title="${tip}" aria-label="${tip}">${set ? spec.badge : '切'}</span>`;
  });
  return row(html`<div class="overview-label">分镜</div>`, html`${clips}${cuts}`, 'clips');
}

function batchBar(project: Project, highlight: string | null): Html {
  if (!project.batches.length) return html``;
  return html`<div class="overview-batch-bar" role="group" aria-label="生成批次"><span class="meta">生成批次</span>${project.batches.map(
    (batch) => {
      const take = selectedTake(batch) ?? latestTake(batch);
      const ready = batchReady(project, batch);
      const tip = `${batch.title}：${batch.segments.map((segment) => segment.shot_id).join(' → ')}${batch.after ? `（接 ${batch.after}${ready ? '' : '，等待上游通过'}）` : ''}${take ? ` · ${takeCode(take)} ${statuses[take.status]}` : ' · 尚无视频'}`;
      return html`<button type="button" class="shot-batch-pill batch-tone-${batchTone(batch.id)}${highlight === batch.id ? ' is-active' : ''}" ${openAttributes({ kind: 'batch', id: batch.id })}
      aria-pressed="${highlight === batch.id}" title="${tip}">${batch.after && html`<span aria-hidden="true">↳</span>`}${batch.id} <span class="batch-count">${batch.segments.length}镜</span>${take && html` <span class="status-${statusClass(take.status)}">${takeCode(take)}</span>`}</button>`;
    },
  )}</div>`;
}

function planning(project: Project): Html {
  const groups = [
    { kind: 'story', label: '剧情', count: project.draft.outline.trim() ? 1 : 0 },
    { kind: 'locations', label: '场景', count: project.draft.locations.length },
    { kind: 'scenes', label: '场次', count: project.draft.scenes.length },
    { kind: 'characters', label: '角色', count: project.draft.characters.length },
  ] as const;
  return html`<section class="overview-planning" aria-label="前期设定"><div class="actions">${groups.map(
    ({ kind, label, count }) =>
      html`<button class="button" type="button" ${openAttributes({ kind })}><span>${label}</span> <span class="meta">${count}</span></button>`,
  )}</div></section>`;
}

export function overviewView(project: Project, shot: Shot | undefined, zoom: number, highlight: string | null): Html {
  const timing = timedShots(project);
  const total = timing.at(-1)?.end ?? 0;
  if (!total) {
    return html`<main class="overview" data-project="${project.id}"><div class="panel-heading"><h1>${project.title}</h1></div>${planning(project)}
      <div class="empty-state"><h2>还没有分镜</h2><p>在 Agent 中通过 MCP 写入草稿后，这里会显示时间轴。</p></div></main>`;
  }
  const durationMs = (total / project.fps) * 1000;
  const scale = zoomFactors[zoom]!;
  const layout = ruler(durationMs, scale);
  const header = project.tracks
    .filter((track) => track.role === 'story' || track.role === 'scenes')
    .sort((a, b) => (a.role === 'story' ? 0 : 1) - (b.role === 'story' ? 0 : 1));
  const body = project.tracks.filter((track) => !header.includes(track));
  const pending = project.batches.filter((batch) => batch.takes.some((take) => take.status === 'pending')).length;
  const selectedCount = project.batches.filter((batch) => batch.selected_take_id).length;
  const current = shot ?? timing[0]!.shot;
  return html`<main class="overview" data-project="${project.id}"><div class="panel-heading overview-heading"><div><h1>${project.title}</h1>
    <p class="overview-summary"><span>${timing.length} 镜</span><span>${project.batches.length} 批次</span><span>${timecode(durationMs)}</span><span>${project.fps} fps</span><span>待审 ${pending} 批</span><span>已选 ${selectedCount} 批</span></p></div>
    <div class="overview-controls"><select id="overview-shot-jump" aria-label="按镜号定位">${timing.map(
      ({ shot: item }) =>
        html`<option value="${item.id}" ${item.id === current.id && 'selected'}>${item.id} · ${item.title}</option>`,
    )}</select>
      <output data-overview-position aria-label="当前时间定位"></output>
      <div class="overview-zoom" role="group" aria-label="时间轴缩放">
        <button type="button" class="button button-small" data-action="zoom-out" aria-label="缩小时间轴" ${zoom === 0 && 'disabled'}>−</button>
        <input type="range" id="overview-zoom-range" min="0" max="${lastZoomStep}" value="${zoom}" aria-label="缩放倍率" aria-valuetext="${zoomLabel(zoom)}">
        <button type="button" class="button button-small" data-action="zoom-in" aria-label="放大时间轴" ${zoom === lastZoomStep && 'disabled'}>+</button>
        <output id="overview-zoom-value" for="overview-zoom-range">${zoomLabel(zoom)}</output>
        <button type="button" class="button button-small" data-action="zoom-fit" aria-pressed="${zoom === 0}">全览</button></div>
      <button class="button button-small" type="button" ${openAttributes({ kind: 'characters' })}>角色</button></div></div>
    ${batchBar(project, highlight)}
    <div class="overview-viewport" aria-label="全片时间轴" role="region" tabindex="0"><div class="overview-board" data-duration-ms="${durationMs}" style="--overview-scale:${scale};--overview-grid:${layout.grid}">
      ${row(html`<div class="overview-label">时间</div>`, new Html(layout.ticks), 'ruler')}
      ${header.map((track) => trackRow(project, track, timing, total, shot?.id))}
      ${shotRow(project, timing, total, shot?.id, highlight)}
      ${body.map((track) => trackRow(project, track, timing, total, shot?.id))}
      <span class="overview-cursor" data-overview-cursor hidden aria-hidden="true"></span>
    </div></div>${shotDetail(project, current)}</main>`;
}

export interface GalleryRemoveContext {
  shotId?: string;
  batchId?: string;
}

/** A gallery of image thumbnails that open the full-size preview. */
export function gallery(project: Project, images: Asset[], primary = false, removable?: GalleryRemoveContext): Html {
  if (!images.length) return html``;
  return html`<div class="reference-gallery" data-gallery>${images.map(
    (asset, index) => html`<figure class="reference-card">
    <button type="button" class="reference-thumb" data-action="preview" data-url="${mediaUrl(project, asset.id)}" data-name="${asset.name}"
      ${removable && html`data-asset-id="${asset.id}"`} ${removable?.shotId && html`data-shot-id="${removable.shotId}"`} ${removable?.batchId && html`data-batch-id="${removable.batchId}"`}
      aria-label="预览 ${asset.name}">${thumb(project, asset, 320)}</button>
    ${
      removable &&
      html`<button type="button" class="reference-delete" data-action="delete-reference" data-asset-id="${asset.id}" data-name="${asset.name}"
      ${removable.shotId && html`data-shot-id="${removable.shotId}"`} ${removable.batchId && html`data-batch-id="${removable.batchId}"`}
      title="删除参考图 ${asset.name}" aria-label="删除参考图 ${asset.name}">×</button>`
    }
    <figcaption><span class="reference-name" title="${asset.name}">${asset.name}</span>${primary && index === 0 && html`<span class="reference-primary">主图</span>`}</figcaption></figure>`,
  )}</div>`;
}

export function entryCard(project: Project, track: Track, entry: TrackEntry): Html {
  const span = entry.end_shot_id
    ? `${entry.shot_id}–${entry.end_shot_id}`
    : entry.offset_frames !== null
      ? `${entry.shot_id} · 第 ${entry.offset_frames} 帧`
      : entry.shot_id;
  const notes = entry.notes
    .map((note) => (note.title.trim() ? `### ${note.title.trim()}\n${note.content}` : note.content))
    .join('\n\n');
  const removable = track.role === 'reference' ? { shotId: entry.shot_id } : undefined;
  return html`<div class="hooked-card-item"><div class="hooked-card-head"><span class="hooked-card-title">${entry.label || span}</span><span class="meta">${track.title} · ${span}</span>
      <button type="button" class="button button-small button-quiet" ${openAttributes({ kind: 'entry', track: track.id, id: entry.id })}>查看</button></div>
    ${gallery(project, assets(project, entry.image_asset_ids), track.role === 'reference', removable)}
    ${entry.character_ids.length > 0 && html`<div class="hooked-card-chars">${characterChips(project, entry.character_ids)}</div>`}
    ${markdown(notes)}
    ${assets(project, entry.audio_asset_ids).map((asset) => html`<audio controls preload="metadata" class="hooked-card-audio" src="${mediaUrl(project, asset.id)}" aria-label="${asset.name}"></audio>`)}
    ${assets(project, entry.video_asset_ids).map((asset) => html`<video controls preload="metadata" src="${mediaUrl(project, asset.id)}" aria-label="${asset.name}"></video>`)}</div>`;
}

/** A shot's source frames within its batch and its position in the generation order. */
export function batchWindow(
  project: Project,
  batch: Batch,
  shotId: string,
): { from: number; to: number; step: number } {
  const index = Math.max(
    0,
    batch.segments.findIndex((segment) => segment.shot_id === shotId),
  );
  const [from, to] = segmentRanges(project, batch)[index]!;
  return { from, to, step: index + 1 };
}

export function shotInfoSection(project: Project, shot: Shot): Html {
  const references = shotReferences(project, shot.id);
  const scene = project.draft.scenes.find((item) => item.id === shot.scene_id);
  const location = project.draft.locations.find((item) => item.id === scene?.location_id);
  const cards = entriesCovering(project, shot.id).filter(
    ({ track }) => track.show_in_shot_detail && !['story', 'scenes', 'cast', 'reference'].includes(track.role),
  );
  return html`<section class="inspector-section">${info('场景', location?.name ?? '')}${info('画面动作', shot.action)}${info('机位与镜头运动', shot.camera)}
    ${shot.reference_requirements.length > 0 && info('所需画面', shot.reference_requirements.join('\n'))}
    ${
      shotCharacters(project, shot.id).length > 0 &&
      html`<div class="info-block"><div class="info-label">出场角色</div><div class="hooked-card-chars">${characterChips(
        project,
        shotCharacters(project, shot.id).map((character) => character.id),
      )}</div></div>`
    }
    ${references.length > 0 && html`<div class="info-block"><div class="info-label">参考图（${references.length}）</div>${gallery(project, references, true, { shotId: shot.id })}</div>`}
    ${cards.length > 0 && html`<section class="hooked-cards-section" aria-label="本镜资料">${cards.map(({ track, entry }) => entryCard(project, track, entry))}</section>`}
  </section>`;
}

function shotDetail(project: Project, shot: Shot): Html {
  const batch = batchOf(project, shot.id);
  const take = batch && (selectedTake(batch) ?? latestTake(batch));
  const video = take && assetById(project, take.asset_id);
  const references = shotReferences(project, shot.id);
  const window = batch && batchWindow(project, batch, shot.id);
  const stage =
    video && window
      ? html`<video controls preload="metadata" playsinline data-start-frame="${window.from}" src="${mediaUrl(project, video.id)}" ${references[0] && html`poster="${mediaUrl(project, references[0].id)}"`} aria-label="${batch!.id} ${takeCode(take!)}"></video>`
      : references[0]
        ? html`<img src="${mediaUrl(project, references[0].id)}" alt="${shot.title}参考图">`
        : stagePlaceholder('暂无参考图和视频', 'Agent 通过 MCP 添加素材后会显示在这里');
  return html`<section class="overview-detail" aria-labelledby="overview-shot-title">
    <div class="panel-heading overview-detail-heading"><div class="heading-detail"><span class="shot-code">${shot.id}</span>
      ${batch && window && html`<span class="shot-batch-pill batch-tone-${batchTone(batch.id)}">${batch.id} · 第 ${window.step}/${batch.segments.length} 段${batch.after ? ` · 接 ${batch.after}` : ''}</span>`}
      <h2 id="overview-shot-title">${shot.title}</h2>
      ${take && html`<span class="pill status-${statusClass(take.status)}">${takeCode(take)} · ${statuses[take.status]}${batch!.selected_take_id === take.id ? ' · 选用' : ''}</span>`}</div>
      <div class="actions">${batch && html`<button type="button" class="button" ${openAttributes({ kind: 'batch', id: batch.id })}>批次详情</button>`}
        <button type="button" class="button button-primary" data-action="review-shot" data-id="${shot.id}" ${!batch?.takes.length && 'disabled'}>打开审查</button></div></div>
    <div class="overview-detail-body"><div class="stage">${stage}</div>
      <div class="overview-detail-notes">${shotInfoSection(project, shot)}</div></div></section>`;
}
