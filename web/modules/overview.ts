import { assetById, latestTake, mediaUrl, referenceImage, reviewedTake, sceneGroups, timedShots } from './project.js';
import type { Project, Shot, TimedShot } from './project.js';
import { timelineAttributes } from './timeline-panel.js';
import type { TimelineTarget } from './timeline-panel.js';
import { reviewVersionInfo, videoPlayer } from './review.js';
import { referencesPanel } from './references.js';
import { escapeHtml, frameSeconds, noShots, shotDetails, stagePlaceholder, statusClass, statuses, takeCode, timecode } from './view.js';

const zoomFactors = [1, 1.25, 1.6, 2, 2.5, 3.2, 4, 5, 7, 10, 14];
const lastZoomStep = zoomFactors.length - 1;

function zoomLabel(step: number): string { return `${Math.round(zoomFactors[step] * 100)}%`; }

function timelineRuler(durationMs: number, scale: number): { ticks: string; grid: string } {
  const ideal = Math.max(250, durationMs / scale / 6);
  const magnitude = 10 ** Math.floor(Math.log10(ideal));
  const interval = [1, 2, 3, 5, 10].map((size) => size * magnitude).find((value) => value >= ideal)!;
  const tick = (at: number, edge = '') => `<span class="overview-tick${edge}" style="--start:${at / durationMs * 100}%">${timecode(Math.round(at), Math.round(at) % 1000 !== 0)}</span>`;
  const ticks = [tick(0, ' first')];
  for (let at = interval; at < durationMs - interval / 2; at += interval) ticks.push(tick(at));
  ticks.push(tick(durationMs, ' last'));
  return { ticks: ticks.join(''), grid: `${Math.min(100, interval / durationMs * 100)}%` };
}

export function zoomOverview(root: HTMLElement, current: number, requested: number, clientX?: number): number {
  const next = Math.max(0, Math.min(lastZoomStep, requested));
  const viewport = root.querySelector<HTMLElement>('.overview-viewport');
  if (!viewport || next === current) return current;
  const board = viewport.querySelector<HTMLElement>('.overview-board')!;
  const track = board.querySelector<HTMLElement>('.overview-ruler .overview-track')!;
  const labelWidth = board.querySelector('.overview-ruler .overview-label')!.getBoundingClientRect().width;
  const visibleWidth = viewport.clientWidth - labelWidth;
  const anchor = clientX === undefined ? visibleWidth / 2
    : Math.max(0, Math.min(visibleWidth, clientX - viewport.getBoundingClientRect().left - viewport.clientLeft - labelWidth));
  const time = (viewport.scrollLeft + anchor) / track.getBoundingClientRect().width;
  const scale = zoomFactors[next];
  const ruler = timelineRuler(Number(board.dataset.durationMs), scale);
  board.style.setProperty('--overview-scale', String(scale));
  board.style.setProperty('--overview-grid', ruler.grid);
  track.innerHTML = ruler.ticks;
  viewport.scrollLeft = next === 0 ? 0 : time * track.getBoundingClientRect().width - anchor;

  const range = root.querySelector<HTMLInputElement>('#overview-zoom-range')!;
  range.value = String(next);
  range.setAttribute('aria-valuetext', zoomLabel(next));
  root.querySelector<HTMLOutputElement>('#overview-zoom-value')!.value = zoomLabel(next);
  root.querySelector<HTMLButtonElement>('[data-action=overview-zoom-in]')!.disabled = next === lastZoomStep;
  root.querySelector<HTMLButtonElement>('[data-action=overview-zoom-out]')!.disabled = next === 0;
  root.querySelector('[data-action=overview-zoom-fit]')!.setAttribute('aria-pressed', String(next === 0));
  return next;
}

function trackPosition(start: number, end: number, total: number): string {
  return `--start:${start / total * 100}%;--length:${(end - start) / total * 100}%`;
}

function overviewTrack(label: string, content: string, kind: string, target?: TimelineTarget, title = label): string {
  const safeTitle = escapeHtml(title);
  const name = escapeHtml(label);
  const header = target
    ? `<button type="button" class="overview-label overview-custom-label" ${timelineAttributes(target)} title="${safeTitle}">${name}</button>`
    : `<div class="overview-label" title="${safeTitle}">${name}</div>`;
  const ruler = kind === 'ruler' ? ' data-timeline-ruler tabindex="0" role="slider" aria-label="总览时间定位" aria-valuemin="0" aria-valuemax="0" aria-valuenow="0"' : '';
  return `<div class="overview-row overview-${kind}">${header}<div class="overview-track"${ruler}>${content}</div></div>`;
}

function overviewItem(start: number, end: number, total: number, target: TimelineTarget, label: string, content: string, className: string, current = false): string {
  const description = escapeHtml(label);
  return `<button type="button" class="overview-segment ${className}" style="${trackPosition(start, end, total)}" ${timelineAttributes(target)} aria-current="${current}" aria-label="${description}" title="${description}">${content}</button>`;
}

function overviewShot(selectedShotId: string | undefined, { shot, start, end }: TimedShot, total: number, label: string, content: string, className: string, target: TimelineTarget = { kind: 'shot', id: shot.id }): string {
  return overviewItem(start, end, total, target, label, content, className, selectedShotId === shot.id);
}

function overviewGeneration(item: Project, timing: TimedShot[], total: number, selectedShotId?: string): string {
  const byShot = new Map(timing.map((part, index) => [part.shot.id, { ...part, index }]));
  const rows = item.generation_batches.map((batch) => {
    const mode = batch.mode === 'shared_clip' ? '共用一条原片' : '分段生成';
    const title = `${batch.id} · ${batch.title} · ${mode}${batch.trial ? ' · 可试' : ''}`;
    const handoffs = batch.handoffs.map(({ before, after }) => {
      const source = byShot.get(before)!;
      const target = byShot.get(after)!;
      const from = (source.start + source.end) / 2;
      const to = (target.start + target.end) / 2;
      const gap = Math.abs(target.index - source.index) > 1;
      return `<span class="overview-handoff${gap ? ' across-cut' : ''}${to < from ? ' reverse' : ''}" style="${trackPosition(Math.min(from, to), Math.max(from, to), total)}" data-before="${escapeHtml(before)}" data-after="${escapeHtml(after)}" aria-hidden="true"></span>`;
    }).join('');
    const members = batch.segments.map((segment) => {
      const { start, end } = byShot.get(segment.shot_id)!;
      const label = `${title} · ${segment.shot_id} · 源帧 [${segment.from_frame}, ${segment.to_frame})`;
      return overviewItem(start, end, total, { kind: 'batch', id: batch.id, shotId: segment.shot_id },
        label, escapeHtml(segment.shot_id), `overview-batch-marker${batch.trial ? ' trial' : ''}`, selectedShotId === segment.shot_id);
    }).join('');
    return overviewTrack(`${batch.id}${batch.trial ? ' 可试' : ''}`, handoffs + members, 'generation', { kind: 'batch', id: batch.id }, title);
  }).join('');
  return rows ? `<div role="group" aria-label="生成批次" class="overview-generation-tracks">${rows}</div>` : '';
}

function overviewCustomTracks(item: Project, timing: TimedShot[], total: number, selectedShotId?: string): string {
  if (!item.custom_tracks.length) return '';
  const byShot = new Map(timing.map((part) => [part.shot.id, part]));
  const rows = item.custom_tracks.map((track) => {
    const id = escapeHtml(track.id);
    const name = escapeHtml(track.title);
    const markers = track.entries.flatMap((entry) => {
      const part = byShot.get(entry.shot_id);
      if (!part) return [];
      const point = entry.offset_frames != null;
      const start = part.start + (entry.offset_frames ?? 0);
      const asset = entry.image_asset_id ? assetById(item, entry.image_asset_id) : undefined;
      const art = asset ? `<img src="${escapeHtml(mediaUrl(item, asset.id))}" alt="" loading="lazy">` : '';
      const label = `${track.title} · ${entry.shot_id}${point ? ` · 镜内第 ${entry.offset_frames} 帧` : ' · 整镜'}${entry.label ? ` · ${entry.label}` : ''}${asset ? ` · ${asset.name}` : ''}`;
      return overviewItem(start, point ? start : part.end, total,
        { kind: 'custom', id: track.id, shotId: entry.shot_id, entryId: entry.id }, label,
        `${art}<span>${escapeHtml(entry.label || (point ? '◆' : entry.shot_id))}</span>`,
        `overview-custom-marker${point ? ' overview-point' : ''}${asset ? ' has-image' : ''}`,
        selectedShotId === entry.shot_id);
    }).join('');
    return `<div class="overview-row overview-custom" data-track-id="${id}"><button type="button" class="overview-label overview-custom-label"
      ${timelineAttributes({ kind: 'custom', id: track.id })} title="编辑轨道 ${name}">${name}</button><div class="overview-track">${markers}</div></div>`;
  }).join('');
  return `<div role="group" aria-label="自定义轨道" class="overview-custom-tracks">${rows}</div>`;
}

export function bindOverviewMarkers(root: HTMLElement): (() => void) | undefined {
  const board = root.querySelector<HTMLElement>('.overview-board');
  const rows = board && [...board.querySelectorAll<HTMLElement>('.overview-custom')].map((row) => ({
    row, markers: [...row.querySelectorAll<HTMLElement>('.overview-custom-marker')],
  }));
  const axis = rows?.[0]?.row.querySelector('.overview-track');
  if (!axis || !rows) return;
  let lastWidth = 0;

  const layout = () => {
    const width = axis.getBoundingClientRect().width;
    if (!width || width === lastWidth) return;
    lastWidth = width;
    const tracks = rows.map(({ row, markers }) => ({
      row,
      items: markers.map((marker) => {
        const { left, right } = marker.getBoundingClientRect();
        return { marker, left, right };
      }).sort((first, second) => first.left - second.left),
    }));
    for (const { row, items } of tracks) {
      const ends: number[] = [];
      for (const { marker, left, right } of items) {
        // Pack visible hit rectangles. Frame distance alone cannot distinguish nearby points at fit zoom.
        const free = ends.findIndex((end) => end + 2 <= left);
        const lane = free < 0 ? ends.length : free;
        ends[lane] = right;
        marker.style.setProperty('--entry-lane', String(lane));
      }
      row.style.setProperty('--entry-lanes', String(Math.max(1, ends.length)));
    }
  };

  layout();
  const observer = new ResizeObserver(layout);
  observer.observe(axis);
  return () => observer.disconnect();
}

function overviewAudio(item: Project, timing: TimedShot[], total: number, selectedShotId?: string): string {
  const byShot = new Map(timing.map((part) => [part.shot.id, part]));
  const cues = item.audio.flatMap((cue) => {
    const part = byShot.get(cue.shot_id);
    const asset = assetById(item, cue.asset_id);
    if (!part || !asset?.duration_ms) return [];
    const start = part.start + cue.offset_frames;
    const end = Math.min(total, start + asset.duration_ms * item.fps / 1000);
    return [{ shot: part.shot, start, end, name: asset.name, id: cue.id }];
  }).sort((first, second) => first.start - second.start);
  const lanes: { end: number; clips: string[] }[] = [];
  for (const cue of cues) {
    let lane = lanes.find((entry) => entry.end <= cue.start);
    if (!lane) {
      lane = { end: 0, clips: [] };
      lanes.push(lane);
    }
    lane.end = cue.end;
    lane.clips.push(overviewShot(selectedShotId, cue, total, `${cue.shot.id} · ${cue.name}`, escapeHtml(cue.name),
      'overview-audio-clip', { kind: 'audio', id: cue.id, shotId: cue.shot.id }));
  }
  return lanes.length
    ? lanes.map((lane, index) => overviewTrack(index ? `声音 ${index + 1}` : '声音', lane.clips.join(''), 'audio', { kind: 'sounds' })).join('')
    : overviewTrack('声音', '<span class="overview-empty-track">暂无临时音轨</span>', 'audio', { kind: 'sounds' });
}

function overviewDetail(item: Project, shot: Shot): string {
  const take = reviewedTake(shot);
  const asset = take && assetById(item, take.asset_id);
  const art = referenceImage(item, shot);
  const buttons = `<button type="button" class="button" data-action="overview-edit" data-id="${escapeHtml(shot.id)}">编辑分镜</button>
    <button type="button" class="button button-primary" data-action="overview-review" data-id="${escapeHtml(shot.id)}" ${take ? `data-take="${escapeHtml(take.id)}"` : ''}>打开审查</button>`;
  return `<section class="overview-detail" aria-labelledby="overview-shot-title">
    <div class="panel-heading overview-detail-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2 id="overview-shot-title">${escapeHtml(shot.title)}</h2>
    ${reviewVersionInfo(shot, take)}</div><div class="actions">${buttons}</div></div>
    <div class="overview-detail-body"><div class="stage">${take && asset ? videoPlayer(item, shot, take, asset, art)
      : art ? `<img src="${escapeHtml(mediaUrl(item, art.id))}" alt="${escapeHtml(shot.title)}参考图">`
      : stagePlaceholder('暂无参考图和视频', '打开镜头可添加素材')}</div>
      <div class="overview-detail-notes">${referencesPanel(item, shot, false)}${shotDetails(item, shot)}</div></div></section>`;
}

function overviewPlanning(item: Project): string {
  const groups = [
    { kind: 'locations', label: '场景', count: item.draft.locations.length },
    { kind: 'scenes', label: '场次', count: item.draft.scenes.length },
    { kind: 'characters', label: '人物', count: item.draft.characters.length },
  ] as const;
  return `<section class="overview-planning" aria-label="前期设定"><div class="actions">
    ${groups.map(({ kind, label, count }) => `<button class="button" type="button" ${timelineAttributes({ kind })}>
      <span>${label}</span> <span class="meta">${count}</span></button>`).join('')}</div></section>`;
}

export function overviewView(item: Project, shot: Shot | undefined, zoom: number): string {
  const selectedShotId = shot?.id;
  const timing = timedShots(item);
  const total = timing.at(-1)?.end ?? 0;
  const add = '<button type="button" class="button" data-action="timeline-add">＋ 添加</button>';
  if (!total) return `<main class="overview" data-project="${escapeHtml(item.id)}">
    <div class="panel-heading"><h1>${escapeHtml(item.title)}</h1>${add}</div>
    ${overviewPlanning(item)}
    ${item.custom_tracks.length ? `<div class="overview-viewport"><div class="overview-board">${overviewCustomTracks(item, timing, 1)}</div></div>` : ''}
    ${noShots(item.draft.scenes.length ? '打开场次，为已有场次添加分镜。' : '先建立场景和场次，再添加分镜。')}</main>`;
  const scenes = sceneGroups(item, timing);
  const durationMs = total / item.fps * 1000;
  const scale = zoomFactors[zoom];
  const ruler = timelineRuler(durationMs, scale);
  const sceneBands = scenes.map(({ scene, start, end, shots: clips }) =>
    overviewShot(selectedShotId, { shot: clips[0]!, start, end }, total, scene.title, escapeHtml(scene.title), 'overview-scene-band',
      { kind: 'scene', id: scene.id, shotId: clips[0]?.id })).join('');
  const clips = timing.map((part) => {
    const { shot } = part;
    return overviewShot(selectedShotId, part, total, `${shot.id} · ${shot.title} · ${frameSeconds(shot.duration_frames, item.fps)} 秒`,
      `<strong>${escapeHtml(shot.id)}</strong><span>${escapeHtml(shot.title)}</span>`, 'overview-clip');
  }).join('');
  const references = timing.map((part) => {
    const shot = part.shot;
    const art = referenceImage(item, shot);
    return overviewShot(selectedShotId, part, total, `${shot.id} · ${art?.name ?? '缺参考图'}`, art
      ? `<img src="${escapeHtml(mediaUrl(item, art.id))}" alt="" loading="lazy" decoding="async">`
      : '<span>缺参考图</span>', 'overview-reference', { kind: 'reference', id: shot.id, entryId: art?.id });
  }).join('');
  const review = timing.map((part) => {
    const { shot } = part;
    const take = reviewedTake(shot);
    const latest = latestTake(shot);
    const roles = take && [take.id === shot.selected_take_id ? '选用' : '', take.id === latest?.id ? '最新' : ''].filter(Boolean);
    const label = take ? `${takeCode(take)} · ${statuses[take.status]} · ${roles?.join(' · ')}` : '无视频';
    const alternate = latest && latest.id !== take?.id ? `最新 ${takeCode(latest)} · ${statuses[latest.status]}` : '';
    const pending = shot.takes.filter((candidate) => candidate.id !== take?.id && candidate.id !== latest?.id && candidate.status === 'pending').length;
    const description = [shot.id, label, alternate, pending ? `另有 ${pending} 版待审` : ''].filter(Boolean).join(' · ');
    const content = escapeHtml(label) + (alternate ? `<span class="overview-review-alternate"> · ${escapeHtml(alternate)}</span>` : '');
    return overviewItem(part.start, part.end, total, { kind: 'review', id: shot.id, entryId: take?.id },
      description, content, `overview-review-button ${take ? `status-${statusClass(take.status)}` : ''}`, shot.id === selectedShotId);
  }).join('');
  const cast = item.draft.characters.map((character) => {
    const appearances = timing.filter(({ shot }) => shot.character_ids.includes(character.id));
    return overviewTrack(character.name, appearances.map((part) => overviewShot(selectedShotId, part, total,
      `${character.name} · ${part.shot.id}`, escapeHtml(part.shot.id), 'overview-appearance',
      { kind: 'cast', id: character.id, shotId: part.shot.id })).join(''), 'cast', { kind: 'cast', id: character.id });
  }).join('');
  const pending = timing.filter(({ shot }) => shot.takes.some((take) => take.status === 'pending')).length;
  const selected = timing.filter(({ shot }) => shot.selected_take_id).length;
  const jumpOptions = timing.map(({ shot }) => `<option value="${escapeHtml(shot.id)}" ${shot.id === selectedShotId ? 'selected' : ''}>${escapeHtml(`${shot.id} · ${shot.title}`)}</option>`).join('');
  return `<main class="overview" data-project="${escapeHtml(item.id)}"><div class="panel-heading overview-heading"><div><h1>${escapeHtml(item.title)}</h1>
    <p class="overview-summary"><span>${item.draft.scenes.length} 场</span><span>${timing.length} 镜</span><span>${timecode(durationMs)}</span><span>${item.fps} fps</span><span>待审 ${pending} 镜</span><span>已选 ${selected} 镜</span></p></div>
    <div class="overview-controls"><select id="overview-shot-jump" aria-label="按镜号定位">${jumpOptions}</select><output data-overview-position aria-label="当前时间定位"></output><div class="overview-zoom" role="group" aria-label="时间轴缩放">
      <button type="button" class="button button-small" data-action="overview-zoom-out" aria-label="缩小时间轴" ${zoom === 0 ? 'disabled' : ''}>−</button>
      <input type="range" id="overview-zoom-range" min="0" max="${lastZoomStep}" value="${zoom}" aria-label="缩放倍率" aria-valuetext="${zoomLabel(zoom)}">
      <button type="button" class="button button-small" data-action="overview-zoom-in" aria-label="放大时间轴" ${zoom === lastZoomStep ? 'disabled' : ''}>+</button>
      <output id="overview-zoom-value" for="overview-zoom-range">${zoomLabel(zoom)}</output>
      <button type="button" class="button button-small" data-action="overview-zoom-fit" aria-pressed="${zoom === 0}">全览</button></div>
      <button class="button button-small" type="button" ${timelineAttributes({ kind: 'locations' })}>场景</button>${add}</div></div>
    <div class="overview-viewport" aria-label="全片时间轴" role="region" tabindex="0"><div class="overview-board" data-duration-ms="${durationMs}" style="--overview-scale:${scale};--overview-grid:${ruler.grid}">
      ${overviewTrack('时间', ruler.ticks, 'ruler')}${overviewTrack('场次', sceneBands, 'scenes', { kind: 'scenes' })}${overviewTrack('分镜', clips, 'clips', { kind: 'shots' })}${overviewGeneration(item, timing, total, selectedShotId)}${overviewCustomTracks(item, timing, total, selectedShotId)}${overviewTrack('参考图', references, 'references', { kind: 'references' })}
      ${overviewTrack('视频审查', review, 'reviews', { kind: 'reviews' })}${overviewAudio(item, timing, total, selectedShotId)}${cast}
      <span class="overview-cursor" data-overview-cursor hidden aria-hidden="true"></span>
    </div></div>${overviewDetail(item, shot ?? timing[0]!.shot)}</main>`;
}
