import { assetById, mediaUrl, referenceImage, sceneGroups, timedShots } from './project.js';
import type { Project, Shot, TimedShot } from './project.js';
import { videoPlayer } from './review.js';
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

function overviewTrack(label: string, content: string, kind: string, title = label): string {
  return `<div class="overview-row overview-${kind}"><div class="overview-label" title="${escapeHtml(title)}">${escapeHtml(label)}</div><div class="overview-track">${content}</div></div>`;
}

function overviewShot(selectedShotId: string | undefined, { shot, start, end }: TimedShot, total: number, label: string, content: string, className: string, assetId?: string): string {
  const action = assetId ? `data-action="preview-reference" data-asset="${escapeHtml(assetId)}"` : 'data-action="shot"';
  return `<button type="button" class="overview-segment ${className}" style="${trackPosition(start, end, total)}" ${action} data-id="${escapeHtml(shot.id)}" aria-current="${shot.id === selectedShotId}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${content}</button>`;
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
      return `<button type="button" class="overview-segment overview-batch-marker${batch.trial ? ' trial' : ''}" style="${trackPosition(start, end, total)}"
        data-action="generation-select" data-id="${escapeHtml(batch.id)}" data-shot-id="${escapeHtml(segment.shot_id)}" aria-current="${selectedShotId === segment.shot_id}"
        aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${escapeHtml(segment.shot_id)}</button>`;
    }).join('');
    return overviewTrack(`${batch.id}${batch.trial ? ' 可试' : ''}`, handoffs + members, 'generation', title);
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
      const label = escapeHtml(entry.label || entry.shot_id);
      const description = escapeHtml(`${track.title} · ${entry.shot_id}${entry.label ? ` · ${entry.label}` : ''}`);
      return `<button type="button" class="overview-segment overview-custom-marker" style="${trackPosition(part.start, part.end, total)}"
        data-action="custom-track-edit" data-id="${id}" data-shot-id="${escapeHtml(entry.shot_id)}" aria-current="${selectedShotId === entry.shot_id}"
        title="${description}" aria-label="${description}" aria-haspopup="dialog">${label}</button>`;
    }).join('');
    return `<div class="overview-row overview-custom" data-track-id="${id}"><button type="button" class="overview-label overview-custom-label"
      data-action="custom-track-edit" data-id="${id}" title="编辑轨道 ${name}" aria-label="编辑轨道 ${name}" aria-haspopup="dialog">${name}</button><div class="overview-track">${markers}</div></div>`;
  }).join('');
  return `<div role="group" aria-label="自定义轨道" class="overview-custom-tracks">${rows}</div>`;
}

function overviewAudio(item: Project, timing: TimedShot[], total: number, selectedShotId?: string): string {
  const byShot = new Map(timing.map((part) => [part.shot.id, part]));
  const cues = item.audio.flatMap((cue) => {
    const part = byShot.get(cue.shot_id);
    const asset = assetById(item, cue.asset_id);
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
    lane.clips.push(overviewShot(selectedShotId, cue, total, `${cue.shot.id} · ${cue.name}`, escapeHtml(cue.name), 'overview-audio-clip'));
  }
  return lanes.length
    ? lanes.map((lane, index) => overviewTrack(index ? `声音 ${index + 1}` : '声音', lane.clips.join(''), 'audio')).join('')
    : overviewTrack('声音', '<span class="overview-empty-track">暂无临时音轨</span>', 'audio');
}

function overviewDetail(item: Project, shot: Shot): string {
  const take = shot.takes.at(-1);
  const asset = take && assetById(item, take.asset_id);
  const art = referenceImage(item, shot);
  const selected = shot.takes.find((entry) => entry.id === shot.selected_take_id);
  const buttons = `<button type="button" class="button" data-action="overview-edit" data-id="${escapeHtml(shot.id)}">编辑分镜</button>
    <button type="button" class="button button-primary" data-action="overview-review" data-id="${escapeHtml(shot.id)}" ${take ? `data-take="${escapeHtml(take.id)}"` : ''}>打开审查</button>`;
  return `<section class="overview-detail" aria-labelledby="overview-shot-title">
    <div class="panel-heading overview-detail-heading"><div class="heading-detail"><span class="shot-code">${escapeHtml(shot.id)}</span><h2 id="overview-shot-title">${escapeHtml(shot.title)}</h2>
    ${take ? `<span class="pill status-${statusClass(take.status)}">${takeCode(take)} · ${statuses[take.status]}</span>` : ''}${selected ? `<span class="meta">已选 ${takeCode(selected)}</span>` : ''}</div><div class="actions">${buttons}</div></div>
    <div class="overview-detail-body"><div class="stage">${take && asset ? videoPlayer(item, shot, take, asset, art)
      : art ? `<img src="${escapeHtml(mediaUrl(item, art.id))}" alt="${escapeHtml(shot.title)}参考图">`
      : stagePlaceholder('暂无参考图和视频', '打开镜头可添加素材')}</div>
      <div class="overview-detail-notes">${referencesPanel(item, shot, false)}${shotDetails(item, shot)}</div></div></section>`;
}

export function overviewView(item: Project, shot: Shot | undefined, zoom: number): string {
  const selectedShotId = shot?.id;
  const timing = timedShots(item);
  const total = timing.at(-1)?.end ?? 0;
  if (!total) return noShots('生成草稿后，可在这里查看全片镜序和素材。');
  const scenes = sceneGroups(item, timing);
  const durationMs = total / item.fps * 1000;
  const scale = zoomFactors[zoom];
  const ruler = timelineRuler(durationMs, scale);
  const sceneBands = scenes.map(({ scene, start, end, shots: clips }) =>
    overviewShot(selectedShotId, { shot: clips[0]!, start, end }, total, scene.title, escapeHtml(scene.title), 'overview-scene-band')).join('');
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
      : '<span>缺参考图</span>', 'overview-reference', art?.id);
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
    return overviewTrack(character.name, appearances.map((part) => overviewShot(selectedShotId, part, total,
      `${character.name} · ${part.shot.id}`, escapeHtml(part.shot.id), 'overview-appearance')).join(''), 'cast');
  }).join('');
  const pending = timing.filter(({ shot }) => shot.takes.some((take) => take.status === 'pending')).length;
  const selected = timing.filter(({ shot }) => shot.selected_take_id).length;
  const jumpOptions = timing.map(({ shot }) => `<option value="${escapeHtml(shot.id)}" ${shot.id === selectedShotId ? 'selected' : ''}>${escapeHtml(`${shot.id} · ${shot.title}`)}</option>`).join('');
  return `<main class="overview" data-project="${escapeHtml(item.id)}"><div class="panel-heading overview-heading"><div><h1>${escapeHtml(item.title)}</h1>
    <p class="overview-summary"><span>${item.draft.scenes.length} 场</span><span>${timing.length} 镜</span><span>${timecode(durationMs)}</span><span>${item.fps} fps</span><span>待审 ${pending} 镜</span><span>已选 ${selected} 镜</span></p></div>
    <div class="overview-controls"><select id="overview-shot-jump" aria-label="按镜号定位">${jumpOptions}</select><div class="overview-zoom" role="group" aria-label="时间轴缩放">
      <button type="button" class="button button-small" data-action="overview-zoom-out" aria-label="缩小时间轴" ${zoom === 0 ? 'disabled' : ''}>−</button>
      <input type="range" id="overview-zoom-range" min="0" max="${lastZoomStep}" value="${zoom}" aria-label="缩放倍率" aria-valuetext="${zoomLabel(zoom)}">
      <button type="button" class="button button-small" data-action="overview-zoom-in" aria-label="放大时间轴" ${zoom === lastZoomStep ? 'disabled' : ''}>+</button>
      <output id="overview-zoom-value" for="overview-zoom-range">${zoomLabel(zoom)}</output>
      <button type="button" class="button button-small" data-action="overview-zoom-fit" aria-pressed="${zoom === 0}">全览</button></div>
      <button type="button" class="button" data-action="custom-track-new" aria-haspopup="dialog">＋ 添加轨道</button></div></div>
    <div class="overview-viewport" aria-label="全片时间轴" role="region" tabindex="0"><div class="overview-board" data-duration-ms="${durationMs}" style="--overview-scale:${scale};--overview-grid:${ruler.grid}">
      ${overviewTrack('时间', ruler.ticks, 'ruler')}${overviewTrack('场次', sceneBands, 'scenes')}${overviewTrack('分镜', clips, 'clips')}${overviewGeneration(item, timing, total, selectedShotId)}${overviewCustomTracks(item, timing, total, selectedShotId)}${overviewTrack('参考图', references, 'references')}
      ${overviewTrack('视频审查', review, 'reviews')}${overviewAudio(item, timing, total, selectedShotId)}${cast}
    </div></div>${overviewDetail(item, shot ?? timing[0]!.shot)}</main>`;
}
